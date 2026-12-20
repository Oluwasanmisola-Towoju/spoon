import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { migrate } from "../src/db/migrate.js";
import { createSecretScanQueue } from "../src/queue/secret-scan-queue.js";
import { createWebhookQueue } from "../src/queue/webhook-queue.js";
import { createScanClient } from "../src/services/scan-client.js";
import { createScanDispatcher } from "../src/services/secret-scan-store.js";
import { createSecretScanWorker } from "../src/workers/secret-scan-worker.js";
import { createWebhookWorker } from "../src/workers/webhook-worker.js";
import { fakeGitHub } from "./fixtures/fake-github.js";
import { pullRequestEvent, sign } from "./fixtures/webhook.js";

// This suite drives signed webhooks through real queues and workers against a simulated GitHub.
const secret = "local-scan-test-signing-key";
const REPO = { id: 7_500_001, owner: "spoon-demo", name: "scan-demo" };
const INSTALLATION = 7_599;
const TOKEN = "gh" + "p_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const SOURCE = "unmistakable_source_text";
const [A, B, C] = ["a", "b", "c"].map((letter) => letter.repeat(40));
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });

// Skip loudly without Redis, matching the webhook worker suite.
const probe = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
probe.on("error", () => {});
const up = await probe.connect().then(() => true, () => false);
probe.disconnect();
if (!up) console.warn("\n⚠ Redis is not reachable at REDIS_URL: skipping the secret scan tests.\n");

async function cleanUp() {
  for (const table of ["secret_scans", "secret_scan_pull_requests", "pull_request_warnings", "repository_widget_visibility"]) {
    await pool.query(`DELETE FROM ${table} WHERE repository_github_id = $1`, [REPO.id]);
  }
  await pool.query("DELETE FROM repositories WHERE github_id = $1", [REPO.id]);
  await pool.query("DELETE FROM installation_comment_cooldowns WHERE installation_id = $1", [INSTALLATION]);
  await pool.query("DELETE FROM pr_advisory_observations WHERE github_id = 7500100");
  await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id LIKE 'scan-test-%'");
}

describe.skipIf(!up)("signed webhook -> secret scan", () => {
  let github: ReturnType<typeof fakeGitHub>;
  let enabled: boolean;
  let enqueueFails: boolean;
  let stack: Awaited<ReturnType<typeof start>>;

  // Start both workers on private queues, with short delays so retries finish quickly.
  async function start(recoveryMs = 300) {
    const scanQueueName = `scan-${randomUUID()}`;
    const webhookQueueName = `hooks-${randomUUID()}`;
    const webhooks = createWebhookQueue(env.REDIS_URL, webhookQueueName);
    const realQueue = createSecretScanQueue(env.REDIS_URL, scanQueueName);
    const queue = { ...realQueue, add: async (key: Parameters<typeof realQueue.add>[0]) => {
      if (enqueueFails) throw new Error("redis is down");
      await realQueue.add(key);
    } };
    const dispatcher = createScanDispatcher(pool, queue);
    const apiFor = (installationId: number) => {
      expect(installationId).toBe(INSTALLATION);
      return createScanClient(github.octokit(), github.octokit(), installationId);
    };
    const hookWorker = createWebhookWorker(pool, env.REDIS_URL, { queueName: webhookQueueName, scans: { enabled: () => enabled, dispatcher } });
    const scanWorker = createSecretScanWorker(pool, env.REDIS_URL, {
      queueName: scanQueueName, apiFor, dispatcher, enabled: () => enabled, recoveryMs, retryDelayMs: 20,
    });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: webhooks.add });
    return {
      scanQueueName, dispatcher,
      async deliver(opts: Parameters<typeof pullRequestEvent>[0] = {}, id = `scan-test-${randomUUID()}`) {
        const payload = JSON.stringify(pullRequestEvent({
          repo: REPO, installationId: INSTALLATION, prId: 7_500_100, number: 5, headRef: "topic", headSha: github.head, ...opts,
        }));
        const response = await app.inject({ method: "POST", url: "/webhooks/github", payload, headers: {
          "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": id,
          "x-hub-signature-256": sign(secret, payload),
        } });
        expect(response.statusCode).toBeLessThan(300);
        await vi.waitFor(async () => expect((await pool.query(
          "SELECT 1 FROM webhook_deliveries WHERE delivery_id = $1 AND warning_outcome IS NOT NULL", [id])).rowCount).toBe(1), 10_000);
        return id;
      },
      async close() {
        await app.close();
        await hookWorker.close();
        await scanWorker.close();
        await webhooks.close();
        await realQueue.close();
      },
    };
  }

  // Read the stored scan for one head, which is what an operator would inspect.
  const scan = async (headSha: string) => (await pool.query(
    "SELECT * FROM secret_scans WHERE repository_github_id = $1 AND head_sha = $2", [REPO.id, headSha])).rows[0];
  const settled = (headSha: string, status: string) => vi.waitFor(async () => {
    const row = await scan(headSha);
    expect(row?.status).toBe(status);
    return row;
  }, { timeout: 10_000, interval: 25 });

  beforeAll(async () => { await migrate(pool); });
  beforeEach(async () => {
    await cleanUp();
    github = fakeGitHub();
    enabled = true;
    enqueueFails = false;
    stack = await start();
  });
  afterEach(async () => { await stack.close(); });
  afterAll(async () => {
    await cleanUp();
    await pool.end();
  });

  it.each([
    ["an opened fork PR", { action: "opened" }],
    ["a reopened draft", { action: "reopened", draft: true }],
    ["a push to a same-repository PR", { action: "synchronize", fromFork: false }],
  ])("scans %s once and stores counts only", async (_name, opts) => {
    github.addFile("src/a.ts", SOURCE, TOKEN);
    github.files.push({ filename: "logo.png", status: "added", additions: 0 });
    const id = await stack.deliver(opts);
    expect(await settled(A, "completed")).toMatchObject({ finding_count: 1, skipped_files: 1, more_files: false, complete: false });
    await stack.deliver(opts, id); // the same delivery again
    await stack.deliver(opts); // another delivery for the same head
    await stack.deliver({ action: "edited" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(github.count("/files")).toBe(1);
  });

  it.each(["edited", "closed", "converted_to_draft", "ready_for_review"])("ignores a %s event", async (action) => {
    await stack.deliver({ action, closed: action === "closed" });
    expect(await scan(A)).toBeUndefined();
    expect(github.requests).toEqual([]);
  });

  it("coalesces rapid pushes into one scan of the live head", async () => {
    github.head = C;
    await Promise.all([A, B, C].map((headSha) => stack.deliver({ action: "synchronize", headSha })));
    await settled(C, "completed");
    await settled(A, "superseded");
    await settled(B, "superseded");
    expect(github.count("/files")).toBe(1);
  });

  it("drops a result when the head moves mid-scan and scans the new head without waiting for its webhook", async () => {
    await stack.close();
    stack = await start(60_000); // rule out the periodic sweep as the reason this works
    github.intercept = (request) => { if (request.endsWith("/files")) github.head = B; };
    await stack.deliver();
    await settled(A, "superseded");
    await settled(B, "completed");
  });

  it("scans a head again after the branch moved away and back", async () => {
    await stack.deliver();
    await settled(A, "completed");
    github.head = B;
    await stack.deliver({ action: "synchronize" });
    await settled(B, "completed");
    github.head = A;
    await stack.deliver({ action: "synchronize" });
    await vi.waitFor(() => expect(github.count("/files")).toBe(3), 10_000);
    await settled(A, "completed");
  });

  it.each([
    ["a private repository", () => { github.private = true; }, "private"],
    ["a missing write grant", () => { github.permission = "read"; }, "permission"],
    ["a suspended installation", () => { github.suspended = true; }, "suspended"],
    ["lost repository access", () => { github.intercept = (r) => r.includes("/pulls/") ? Response.json({}, { status: 404 }) : undefined; }, "404"],
  ])("blocks on %s before reading any patch", async (_name, arrange, reason) => {
    arrange();
    await stack.deliver();
    expect((await settled(A, "blocked")).detail).toContain(reason);
    expect(github.requests.filter((request) => request.endsWith("/files"))).toEqual([]);
  });

  it("does not scan a PR that closed before the job ran", async () => {
    github.open = false;
    await stack.deliver();
    await settled(A, "superseded");
    expect(github.count("/files")).toBe(0);
  });

  it("requests nothing while disabled and resumes queued work once enabled again", async () => {
    enabled = false;
    await stack.deliver();
    expect(await scan(A)).toBeUndefined();
    enabled = true;
    enqueueFails = true;
    await stack.deliver();
    enabled = false;
    enqueueFails = false;
    await stack.dispatcher.recover(); // the job reaches the queue while the feature is off
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await scan(A)).toMatchObject({ status: "pending", attempts: 0 });
    expect(github.requests).toEqual([]);
    enabled = true;
    await settled(A, "completed");
  });

  it("recovers a scan whose job never reached Redis", async () => {
    enqueueFails = true;
    await stack.deliver();
    expect((await scan(A)).status).toBe("pending");
    enqueueFails = false;
    await settled(A, "completed");
  });

  it("recovers an interrupted scan on a fresh worker and empty queue", async () => {
    await stack.close();
    await pool.query(`INSERT INTO secret_scans (repository_github_id, pull_request_number, head_sha, installation_id, attempts)
      VALUES ($1, 5, $2, $3, 1)`, [REPO.id, A, INSTALLATION]);
    stack = await start();
    expect((await settled(A, "completed")).attempts).toBe(2);
  });

  it("stops after five transient failures and keeps the reason safe", async () => {
    github.intercept = (request) => { if (request.endsWith("/files")) throw new Error(`socket closed near ${TOKEN}`); };
    await stack.deliver();
    const row = await settled(A, "failed");
    expect(row.attempts).toBe(5);
    expect(github.count("/files")).toBe(5);
    expect(JSON.stringify(row)).not.toContain(TOKEN);
  });

  it("waits for GitHub's retry time after a rate limit", async () => {
    let limitedAt = 0;
    github.intercept = (request) => {
      if (!request.endsWith("/files") || limitedAt) return;
      limitedAt = Date.now();
      return Response.json({}, { status: 429, headers: { "retry-after": "1" } });
    };
    await stack.deliver();
    expect((await settled(A, "completed")).attempts).toBe(2);
    expect(Date.now() - limitedAt).toBeGreaterThanOrEqual(950);
  });

  it("queues identifiers only and keeps source out of the database and logs", async () => {
    const output = ["log", "warn", "error", "info"].map((method) => vi.spyOn(console, method as "log").mockImplementation(() => {}));
    const jobs = new Queue(stack.scanQueueName, { connection: new Redis(env.REDIS_URL, { maxRetriesPerRequest: null }) });
    let queued: unknown;
    github.addFile(`${TOKEN}.ts`, SOURCE, TOKEN);
    github.intercept = async (request) => { if (request.endsWith("/files")) queued = (await jobs.getActive()).map(({ data }) => data); };
    try {
      await stack.deliver();
      await settled(A, "completed");
      expect(queued).toEqual([{ repositoryId: REPO.id, number: 5, headSha: A }]);
      const tables = (await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).rows;
      for (const { table_name } of tables) {
        const contents = JSON.stringify((await pool.query(`SELECT * FROM "${table_name}"`)).rows);
        expect(contents).not.toContain(TOKEN);
        expect(contents).not.toContain(SOURCE);
      }
      expect(JSON.stringify(output.flatMap((spy) => spy.mock.calls))).not.toContain(TOKEN);
    } finally {
      output.forEach((spy) => spy.mockRestore());
      await jobs.close();
    }
  });
});
