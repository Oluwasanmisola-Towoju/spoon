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
import { SECRET_ADVISORY_MARKER } from "../src/services/secret-advisory.js";
import { runSecretScan } from "../src/services/secret-scan.js";
import { closeScan, createScanDispatcher, loadPendingScan, moveRequestedBase, startAttempt } from "../src/services/secret-scan-store.js";
import { createSecretScanWorker } from "../src/workers/secret-scan-worker.js";
import { createWebhookWorker } from "../src/workers/webhook-worker.js";
import { fakeGitHub, SCAN_APP_ID } from "./fixtures/fake-github.js";
import { pullRequestEvent, sign } from "./fixtures/webhook.js";

// This suite drives signed webhooks through real queues and workers against a simulated GitHub.
const secret = randomUUID(); // ephemeral signing key for this suite only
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
  await pool.query("DELETE FROM secret_scans WHERE repository_github_id = $1", [REPO.id]);
  await pool.query("DELETE FROM secret_scan_pull_requests WHERE repository_github_id = $1", [REPO.id]);
  await pool.query("DELETE FROM pull_request_warnings WHERE repository_github_id = $1", [REPO.id]);
  await pool.query("DELETE FROM repository_widget_visibility WHERE repository_github_id = $1", [REPO.id]);
  await pool.query("DELETE FROM repositories WHERE github_id = $1", [REPO.id]);
  await pool.query("DELETE FROM installation_comment_cooldowns WHERE installation_id = $1", [INSTALLATION]);
  await pool.query("DELETE FROM pr_advisory_observations WHERE github_id IN (7500100, 7500101)");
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
      return createScanClient(github.octokit(), github.octokit(), installationId, { appId: SCAN_APP_ID, getBotLogin: async () => "spoon[bot]" });
    };
    const hookWorker = createWebhookWorker(pool, env.REDIS_URL, { queueName: webhookQueueName, scans: { enabled: () => enabled, dispatcher } });
    const scanWorker = createSecretScanWorker(pool, env.REDIS_URL, {
      queueName: scanQueueName, apiFor, dispatcher, enabled: () => enabled, recoveryMs, retryDelayMs: 20,
    });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: webhooks.add });
    return {
      scanWorker: scanWorker.worker,
      scanQueueName, dispatcher,
      async deliver(opts: Parameters<typeof pullRequestEvent>[0] = {}, id = `scan-test-${randomUUID()}`) {
        const payload = JSON.stringify(pullRequestEvent({
          repo: REPO, installationId: INSTALLATION, prId: 7_500_100, number: 5, headRef: "topic", headSha: github.head, baseSha: github.base, ...opts,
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
    expect(github.count("/compare/")).toBe(1);
  });

  it.each(["edited", "closed", "converted_to_draft", "ready_for_review"])("ignores a %s event", async (action) => {
    await stack.deliver({ action, closed: action === "closed" });
    expect(await scan(A)).toBeUndefined();
    expect(github.requests).toEqual([]);
  });

  it("accepts a delayed push after a metadata-only edit", async () => {
    await stack.scanWorker.pause();
    await stack.deliver({ action: "edited", updatedAt: "2026-04-03T00:00:00Z" });
    const id = await stack.deliver({ action: "synchronize" });
    expect(await scan(A)).toMatchObject({ status: "pending", delivery_id: id });
  });

  it("keeps a pending comparison from before the migration across two delayed pushes", async () => {
    await stack.scanWorker.pause();
    const latest = await stack.deliver({ baseSha: C, updatedAt: "2026-04-03T00:00:00Z" });
    // An upgraded PR has a stats observation but no separate comparison timestamp yet.
    await pool.query("UPDATE secret_scan_pull_requests SET comparison_updated_at = NULL WHERE repository_github_id = $1", [REPO.id]);
    await stack.deliver({ baseSha: B });
    await stack.deliver({ baseSha: B, updatedAt: "2026-04-02T00:00:00Z" });
    expect(await scan(A)).toMatchObject({ delivery_id: latest, requested_base_sha: C });
  });

  it("refuses a stale close after another worker retargets", async () => {
    await stack.scanWorker.pause();
    await stack.deliver();
    const pending = await loadPendingScan(pool, { repositoryId: REPO.id, number: 5, headSha: A });
    await moveRequestedBase(pool, pending!, B);
    expect(await closeScan(pool, pending!, "superseded", "pull request base changed")).toBe(false);
    expect(await scan(A)).toMatchObject({ status: "pending", requested_base_sha: B });
  });

  it("only lets a fresher webhook replace an unattempted comparison", async () => {
    await stack.scanWorker.pause();
    await stack.deliver();
    await stack.deliver({ baseSha: B });
    expect((await scan(A)).requested_base_sha).toBe(github.base);
    const latest = await stack.deliver({ baseSha: C, updatedAt: "2026-04-02T00:00:00Z" });
    await stack.deliver({ baseSha: B });
    expect(await scan(A)).toMatchObject({ requested_base_sha: C, delivery_id: latest, attempts: 0 });
  });

  it("keeps a renewed request authoritative over a deferred retarget", async () => {
    await stack.scanWorker.pause();
    await stack.deliver();
    const job = { repositoryId: REPO.id, number: 5, headSha: A };
    const pending = await loadPendingScan(pool, job);
    // Simulate the interval between the worker rollback and its deferred update.
    const owner = randomUUID();
    await startAttempt(pool, pending!, owner);
    const latest = await stack.deliver({ updatedAt: "2026-04-02T00:00:00Z" });
    await moveRequestedBase(pool, { ...pending!, owner }, C);
    expect((await scan(A)).requested_base_sha).toBe(github.base);
    await stack.deliver({ baseSha: B });
    expect(await scan(A)).toMatchObject({ requested_base_sha: github.base, delivery_id: latest });
  });

  it("coalesces rapid pushes into one scan of the live head", async () => {
    github.head = C;
    await Promise.all([A, B, C].map((headSha) => stack.deliver({ action: "synchronize", headSha })));
    await settled(C, "completed");
    await settled(A, "superseded");
    await settled(B, "superseded");
    expect(github.count("/compare/")).toBe(1);
  });

  it("drops a result when the head moves mid-scan and scans the new head without waiting for its webhook", async () => {
    await stack.close();
    stack = await start(60_000); // rule out the periodic sweep as the reason this works
    github.intercept = (request) => { if (request.includes("/compare/")) github.head = B; };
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
    await vi.waitFor(() => expect(github.count("/compare/")).toBe(3), 10_000);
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
    expect(github.requests.filter((request) => request.includes("/compare/"))).toEqual([]);
  });

  it("does not scan a PR that closed before the job ran", async () => {
    github.open = false;
    await stack.deliver();
    await settled(A, "superseded");
    expect(github.count("/compare/")).toBe(0);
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
    const failed = vi.fn();
    stack.scanWorker.on("failed", failed);
    github.intercept = (request) => { if (request.includes("/compare/")) throw new Error(`socket closed near ${TOKEN}`); };
    await stack.deliver();
    const row = await settled(A, "failed");
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
    expect(row.attempts).toBe(5);
    expect(github.count("/compare/")).toBe(5);
    expect(JSON.stringify(row)).not.toContain(TOKEN);
  });

  it("waits for GitHub's retry time after a rate limit", async () => {
    let limitedAt = 0;
    github.intercept = (request) => {
      if (!request.includes("/compare/") || limitedAt) return;
      limitedAt = Date.now();
      return Response.json({}, { status: 429, headers: { "retry-after": "1" } });
    };
    await stack.deliver();
    expect((await settled(A, "completed")).attempts).toBe(2);
    expect(Date.now() - limitedAt).toBeGreaterThanOrEqual(950);
    // A read limit delays only this scan. The installation's comment cooldown stays untouched.
    const { rowCount } = await pool.query("SELECT 1 FROM installation_comment_cooldowns WHERE installation_id = $1", [INSTALLATION]);
    expect(rowCount).toBe(0);
  });

  it("rejects malformed scan jobs permanently before any API request", async () => {
    const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
    const queue = new Queue(stack.scanQueueName, { connection });
    const failed = vi.fn();
    stack.scanWorker.on("failed", failed);
    try {
      await queue.add("scan", { repositoryId: REPO.id, number: 5, headSha: "invalid" }, { attempts: 5 });
      await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
      expect(failed.mock.calls[0][1].name).toBe("UnrecoverableError");
      expect(github.requests).toEqual([]);
    } finally {
      await queue.close();
      connection.disconnect();
    }
  });

  it("queues identifiers only and keeps source out of the database and logs", async () => {
    const output = ["log", "warn", "error", "info"].map((method) => vi.spyOn(console, method as "log").mockImplementation(() => {}));
    const jobs = new Queue(stack.scanQueueName, { connection: new Redis(env.REDIS_URL, { maxRetriesPerRequest: null }) });
    let queued: unknown;
    github.addFile(`${TOKEN}.ts`, SOURCE, TOKEN);
    github.intercept = async (request) => { if (request.includes("/compare/")) queued = (await jobs.getActive()).map(({ data }) => data); };
    try {
      await stack.deliver();
      await settled(A, "completed");
      expect(queued).toEqual([{ repositoryId: REPO.id, number: 5, headSha: A }]);
      expect(github.comments).toHaveLength(1);
      expect(JSON.stringify(github.comments)).not.toContain(TOKEN);
      // Check all persistent data using static identifiers. Fail if a new table needs coverage.
      const tables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
      const records = await pool.query(`SELECT
        (SELECT json_agg(t) FROM forkers t) AS forkers,
        (SELECT json_agg(t) FROM forks t) AS forks,
        (SELECT json_agg(t) FROM installation_comment_cooldowns t) AS installation_comment_cooldowns,
        (SELECT json_agg(t) FROM pr_advisory_observations t) AS pr_advisory_observations,
        (SELECT json_agg(t) FROM pull_request_warnings t) AS pull_request_warnings,
        (SELECT json_agg(t) FROM pull_requests t) AS pull_requests,
        (SELECT json_agg(t) FROM repositories t) AS repositories,
        (SELECT json_agg(t) FROM repository_slug_claims t) AS repository_slug_claims,
        (SELECT json_agg(t) FROM repository_widget_visibility t) AS repository_widget_visibility,
        (SELECT json_agg(t) FROM schema_migrations t) AS schema_migrations,
        (SELECT json_agg(t) FROM secret_advisory_edits t) AS secret_advisory_edits,
        (SELECT json_agg(t) FROM secret_scan_pull_requests t) AS secret_scan_pull_requests,
        (SELECT json_agg(t) FROM secret_scans t) AS secret_scans,
        (SELECT json_agg(t) FROM webhook_deliveries t) AS webhook_deliveries,
        (SELECT json_agg(t) FROM webhook_delivery_warnings t) AS webhook_delivery_warnings`);
      expect(Object.keys(records.rows[0]).sort()).toEqual(tables.rows.map(row => row.table_name).sort());
      const contents = JSON.stringify(records.rows);
      expect(contents.includes(TOKEN)).toBe(false);
      expect(contents.includes(SOURCE)).toBe(false);
      expect(JSON.stringify(output.flatMap((spy) => spy.mock.calls))).not.toContain(TOKEN);
    } finally {
      output.forEach((spy) => spy.mockRestore());
      await jobs.close();
    }
  });

  // Read what Spoon recorded about its one comment and about a delivery's scan.
  const claim = async () => (await pool.query(
    "SELECT state, comment_id FROM pull_request_warnings WHERE repository_github_id = $1 AND marker = $2", [REPO.id, SECRET_ADVISORY_MARKER])).rows[0];
  const deliveryOutcome = async (id: string) => (await pool.query(
    "SELECT outcome FROM webhook_delivery_warnings WHERE delivery_id = $1 AND warning = 'secret-scan'", [id])).rows[0]?.outcome;
  // Move the PR to a new head with different files, as a push would.
  const push = async (headSha: string, ...files: Array<[string, ...string[]]>) => {
    github.head = headSha;
    github.files = [];
    for (const [name, ...lines] of files) github.addFile(name, ...lines);
    return stack.deliver({ action: "synchronize" });
  };

  describe("publishing one advisory", () => {
    beforeEach(() => { github.addFile("src/a.ts", SOURCE, TOKEN); });

    it("updates an owned advisory on incomplete coverage even without a local claim", async () => {
      github.comments.push({ id: 42, appId: SCAN_APP_ID, body: SECRET_ADVISORY_MARKER });
      github.files = [{ filename: "binary", status: "modified", additions: 0 }];
      await stack.deliver();
      await settled(A, "completed");
      expect(github.comments[0].body).toContain("Incomplete scan");
    });

    it("never treats malformed comment listings as proof of absence", async () => {
      github.intercept = request => request.endsWith("/comments") && request.startsWith("GET")
        ? Response.json("invalid") : undefined;
      await stack.deliver();
      await settled(A, "failed");
      expect(github.count("POST")).toBe(0);
    });

    it("posts once, then edits the same comment when findings change", async () => {
      const id = await stack.deliver();
      await settled(A, "completed");
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("| GitHub token | `src/a.ts` | 2 |");
      expect(github.comments[0].body).not.toContain(TOKEN);
      expect(await claim()).toEqual({ state: "posted", comment_id: "9000" });
      expect(await deliveryOutcome(id)).toBe("posted");

      await push(B, ["src/b.ts", TOKEN]);
      await settled(B, "completed");
      await stack.deliver({ action: "synchronize" });
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("`src/b.ts` | 1 |");
      expect(github.comments[0].body).not.toContain("src/a.ts");
      expect([github.count("POST"), github.count("PATCH")]).toEqual([1, 1]);
    });

    it("stays silent for a clean scan and for an incomplete scan with nothing to show", async () => {
      github.files = [];
      const id = await stack.deliver();
      await settled(A, "completed");
      expect(await deliveryOutcome(id)).toBe("skipped");
      await push(B);
      await settled(B, "completed");
      expect((await scan(B)).complete).toBe(false);
      expect(github.requests.filter((request) => !request.startsWith("GET"))).toEqual([]);
    });

    it("discloses an incomplete scan on an existing advisory without resolving it", async () => {
      await stack.deliver();
      await settled(A, "completed");
      await push(B);
      await settled(B, "completed");
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("does not mean earlier findings are resolved");
      expect(github.comments[0].body).toContain("Incomplete scan");
    });

    it("leaves an existing advisory unchanged after a complete clean scan", async () => {
      await stack.deliver();
      await settled(A, "completed");
      const before = github.comments[0].body;
      await push(B, ["clean.ts", "ordinary code"]);
      await settled(B, "completed");
      expect(github.comments.map(({ body }) => body)).toEqual([before]);
    });

    it("never publishes a result whose head moved during the comment lookup", async () => {
      github.intercept = (request) => {
        if (!request.startsWith("GET") || !request.endsWith("/comments") || github.head === B) return;
        github.head = B;
        github.files = [];
        github.addFile("src/b.ts", TOKEN);
      };
      await stack.deliver();
      await settled(B, "completed");
      await settled(A, "superseded");
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("src/b.ts");
      expect([github.count("POST"), github.count("PATCH")]).toEqual([1, 0]);
    });

    it("corrects stale findings when the head changes to clean during publication", async () => {
      github.afterWrite = () => {
        github.head = B;
        github.files = [];
        github.addFile("clean.ts", "ok");
      };
      await stack.deliver();
      await settled(B, "completed");
      expect(github.comments[0].body).toContain("latest scan found no potential credentials");
    });

    it("repairs a retarget during the fifth attempt without resetting the budget", async () => {
      github.intercept = request => {
        if (request.includes("/compare/") && github.count("/compare/") < 5) throw new Error("offline");
      };
      github.afterWrite = () => {
        github.base = B;
        github.files = [];
        github.addFile("new.ts", TOKEN);
      };
      await stack.deliver();
      await vi.waitFor(async () => expect((await scan(A)).attempts).toBeGreaterThanOrEqual(5), 4000);
      await vi.waitFor(async () => expect((await scan(A)).status).not.toBe("pending"), 4000);
      expect(await scan(A)).toMatchObject({ status: "completed", attempts: 6, base_sha: B });
      expect(github.comments[0].body).toContain("new.ts");
    });

    it("stops after one unsuccessful repair even if the advisory stays dirty", async () => {
      github.intercept = request => {
        if (request.includes("/compare/") && github.count("/compare/") !== 5) throw new Error("offline");
      };
      github.afterWrite = () => { github.base = B; };
      await stack.deliver();
      expect(await settled(A, "failed")).toMatchObject({ attempts: 6, requested_base_sha: B });
      expect(github.count("POST")).toBe(1);
    });

    it("retries a limited edit without deferring unrelated advisories", async () => {
      await stack.deliver();
      await settled(A, "completed");
      github.intercept = request => {
        if (request.startsWith("PATCH") && github.count("PATCH") === 1) {
          return Response.json({}, { status: 429, headers: { "retry-after": "1" } });
        }
      };
      await push(B, ["edit.ts", TOKEN]);
      expect((await settled(B, "completed")).attempts).toBe(2);
      expect((await pool.query("SELECT 1 FROM installation_comment_cooldowns WHERE installation_id = $1", [INSTALLATION])).rowCount).toBe(0);
    });

    it("follows up when the head moves while the comment is being posted", async () => {
      github.afterWrite = () => {
        if (github.head === B) return;
        github.head = B;
        github.files = [];
        github.addFile("src/b.ts", TOKEN);
      };
      await stack.deliver();
      await settled(B, "completed");
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("src/b.ts");
    });

    it.each([
      ["the switch is turned off", () => { enabled = false; }, "pending"],
      ["write permission is withdrawn", () => { github.permission = "read"; }, "blocked"],
      ["the repository turns private", () => { github.private = true; }, "blocked"],
      ["the PR closes", () => { github.open = false; }, "superseded"],
    ])("writes nothing when %s just before publishing", async (_name, change, status) => {
      github.intercept = (request) => { if (request.endsWith("/comments")) change(); };
      await stack.deliver();
      await vi.waitFor(() => expect(github.count("/comments")).toBeGreaterThan(0), 10_000);
      await settled(A, status);
      expect(github.comments).toEqual([]);
    });

    it("does not adopt or edit a marker that someone else posted", async () => {
      github.comments.push({ id: 1, body: SECRET_ADVISORY_MARKER, appId: SCAN_APP_ID + 1 });
      await stack.deliver();
      await settled(A, "completed");
      expect(github.comments[0].body).toBe(SECRET_ADVISORY_MARKER);
      expect(github.comments).toHaveLength(2);
    });

    it("reconciles a post whose response was lost instead of posting again", async () => {
      let lost = false;
      github.afterWrite = () => { if (!lost) { lost = true; throw new Error("connection reset"); } };
      const id = await stack.deliver();
      expect((await settled(A, "completed")).attempts).toBe(2);
      expect(github.count("POST")).toBe(1);
      expect(await claim()).toEqual({ state: "posted", comment_id: "9000" });
      expect(await deliveryOutcome(id)).toBe("posted");
    });

    it("never reposts while it is unknown whether GitHub accepted the first post", async () => {
      github.intercept = (request) => { if (request.startsWith("POST")) throw new Error("connection reset"); };
      const id = await stack.deliver();
      await settled(A, "failed");
      expect(github.count("POST")).toBe(1);
      expect((await claim()).state).toBe("sending");
      expect(await deliveryOutcome(id)).toBe("unresolved");
      await push(B, ["src/b.ts", TOKEN]);
      await settled(B, "failed");
      expect(github.count("POST")).toBe(1);
    });

    it.each([
      ["the connection was never made", () => { throw Object.assign(new Error(), { code: "ECONNREFUSED" }); }],
      ["GitHub rate limited it", () => Response.json({}, { status: 429, headers: { "retry-after": "1" } })],
    ])("posts again when %s", async (_name, fail) => {
      github.intercept = (request) => request.startsWith("POST") && github.count("POST") === 1 ? fail() : undefined;
      await stack.deliver();
      expect((await settled(A, "completed")).attempts).toBe(2);
      expect(github.comments).toHaveLength(1);
      expect(github.count("POST")).toBe(2);
      expect((await pool.query("SELECT 1 FROM installation_comment_cooldowns WHERE installation_id = $1", [INSTALLATION])).rowCount).toBe(0);
    });

    it("blocks without retrying when GitHub rejects the comment", async () => {
      github.intercept = (request) => request.startsWith("POST") ? Response.json({ message: TOKEN }, { status: 403 }) : undefined;
      const id = await stack.deliver();
      const row = await settled(A, "blocked");
      expect(row.detail).toContain("403");
      expect(row.detail).not.toContain(TOKEN);
      expect((await claim()).state).toBe("failed");
      expect(await deliveryOutcome(id)).toBe("failed");
      await push(B, ["src/b.ts", TOKEN]);
      await settled(B, "blocked");
      expect(github.count("POST")).toBe(1);
    });

    it("retries an edit that failed and applies it once", async () => {
      await stack.deliver();
      await settled(A, "completed");
      github.intercept = (request) => { if (request.startsWith("PATCH") && github.count("PATCH") === 1) throw new Error("reset"); };
      await push(B, ["src/b.ts", TOKEN]);
      await settled(B, "completed");
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("src/b.ts");
      expect(github.count("PATCH")).toBe(2);
    });

    it("does not recreate an advisory that someone deleted", async () => {
      await stack.deliver();
      await settled(A, "completed");
      github.comments = [];
      const id = await push(B, ["src/b.ts", TOKEN]);
      await settled(B, "completed");
      expect(github.comments).toEqual([]);
      expect(await deliveryOutcome(id)).toBe("skipped");
    });

    it("corrects the comment when an edit's response is lost and the branch returns to its old head", async () => {
      await stack.deliver();
      await settled(A, "completed");
      const filesForA = github.files;
      github.afterWrite = () => {
        github.afterWrite = undefined;
        github.head = A;
        github.files = filesForA;
        throw new Error("connection reset");
      };
      await push(B, ["src/b.ts", TOKEN]);
      await settled(B, "superseded");
      await vi.waitFor(() => expect(github.comments[0].body).toContain("src/a.ts"), 10_000);
      expect(github.comments).toHaveLength(1);
    });

    it("rejects patches that belong to a different head than the one being scanned", async () => {
      // GitHub's file list describes another head once, while the PR itself still reports this one.
      const filesForA = github.files;
      github.files = [];
      github.addFile("src/clean.ts", "ok");
      github.filesHead = B;
      github.intercept = (request) => {
        if (!request.includes("/compare/") || github.count("/compare/") < 2) return;
        github.files = filesForA;
        github.filesHead = undefined;
      };
      await stack.deliver();
      expect(await settled(A, "completed")).toMatchObject({ finding_count: 1, attempts: 2 });
    });

    it("does not publish stale findings when a newer comparison arrives during patch reads", async () => {
      github.intercept = async request => {
        if (request.includes("/compare/") && github.count("/compare/") === 1) {
          await stack.deliver({ baseSha: C, updatedAt: "2026-04-02T00:00:00Z" });
        }
      };
      await stack.deliver();
      await settled(A, "superseded");
      expect(github.comments).toHaveLength(0);
    });

    it("revokes publication when a newer push arrives before GitHub shows its head", async () => {
      github.intercept = async request => {
        if (request.includes("/compare/") && github.count("/compare/") === 1) {
          await stack.deliver({ action: "synchronize", headSha: B, updatedAt: "2026-04-02T00:00:00Z" });
        }
      };
      await stack.deliver();
      await settled(B, "superseded");
      await settled(A, "superseded");
      expect(github.comments).toHaveLength(0);
    });

    it("serializes a second worker's deferred retarget with publication", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      const pending = await loadPendingScan(pool, { repositoryId: REPO.id, number: 5, headSha: A });
      let move: Promise<void> | undefined;
      github.intercept = async request => {
        if (!request.endsWith("/comments") || move) return;
        // A previous attempt rolled back and is following a retarget during this lookup.
        move = moveRequestedBase(pool, { ...pending!, owner: (await scan(A)).attempt_owner }, B);
        await Promise.race([move, new Promise(resolve => setTimeout(resolve, 100))]);
      };
      stack.scanWorker.resume();
      await vi.waitFor(async () => expect((await scan(A)).status).not.toBe("pending"), 5000);
      expect(move).toBeDefined();
      await move;
      expect(await scan(A)).toMatchObject({ status: "completed", requested_base_sha: github.base });
    });

    it("keeps a rate-limited marker lookup out of the installation cooldown", async () => {
      github.intercept = request => {
        if (request.endsWith("/comments") && github.count("/comments") === 1) {
          return Response.json({}, { status: 429, headers: { "retry-after": "1" } });
        }
      };
      await stack.deliver();
      expect((await settled(A, "completed")).attempts).toBe(2);
      expect((await pool.query("SELECT 1 FROM installation_comment_cooldowns WHERE installation_id = $1", [INSTALLATION])).rowCount).toBe(0);
    });

    it("checks the base on reopen even when the edit webhook was missed", async () => {
      await stack.deliver();
      await settled(A, "completed");
      github.base = C;
      await stack.deliver({ action: "reopened" });
      expect((await settled(A, "completed")).base_sha).toBe(C);
      expect(github.count("/compare/")).toBe(2);
    });

    it("never credits a delivery with an older comparison than the base it reported", async () => {
      await stack.deliver();
      await settled(A, "completed");
      // The webhook already reports base C while GitHub's reads still agree on the old base.
      const id = await stack.deliver({ action: "reopened", baseSha: C });
      const outcome = await vi.waitFor(async () => {
        const value = await deliveryOutcome(id);
        expect(["posted", "skipped"]).toContain(value);
        return value;
      }, { timeout: 4_000, interval: 25 });
      expect({ outcome, ...(await scan(A)) }).toMatchObject({ outcome: "skipped", status: "superseded", detail: "pull request base changed" });
      expect(github.count("POST")).toBe(1); // only the first scan's advisory
      expect(github.count("PATCH")).toBe(0);
    });

    it("rescans a reopened comparison after a base change at the same head", async () => {
      await stack.deliver();
      await settled(A, "completed");
      github.base = B;
      github.files = [];
      github.addFile("new-base.ts", TOKEN);
      await stack.deliver({ action: "edited", previousBase: "d".repeat(40) });
      expect((await scan(A)).status).toBe("superseded");
      expect(github.count("/compare/")).toBe(1);
      await stack.deliver({ action: "reopened" });
      expect((await settled(A, "completed")).base_sha).toBe(B);
      expect(github.comments[0].body).toContain("new-base.ts");
      expect(github.count("POST")).toBe(1);
    });

    it.each(["GET", "POST"])("rechecks a comparison retargeted during %s comments", async method => {
      github.intercept = request => {
        if (request.startsWith(method) && request.endsWith("/comments") && github.base !== B) {
          github.base = B;
          github.files = [];
          github.addFile("new-base.ts", TOKEN);
        }
      };
      await stack.deliver();
      await settled(A, "completed");
      expect(github.comments[0].body).toContain("new-base.ts");
      expect(github.count("POST")).toBe(1);
      expect(github.count("PATCH")).toBe(method === "POST" ? 1 : 0);
    });

    it("scans a head once even when another event for it arrives during the scan", async () => {
      let arrived = false;
      github.intercept = async (request) => {
        if (!request.includes("/compare/") || arrived) return;
        arrived = true;
        await stack.deliver({ action: "synchronize" });
      };
      await stack.deliver();
      await settled(A, "completed");
      expect((await scan(A)).attempts).toBe(1);
      expect(await deliveryOutcome((await scan(A)).delivery_id)).toBe("posted");
      expect(github.count("/compare/")).toBe(1);
      expect(github.comments).toHaveLength(1);
    });

    it.each([true, false])("grants one recovered edit after six attempts (success %s)", async succeeds => {
      await stack.deliver();
      await settled(A, "completed");
      await stack.scanWorker.pause();
      // A late PATCH overwrote the result of an already completed sixth attempt.
      github.comments[0].body = SECRET_ADVISORY_MARKER;
      await pool.query("UPDATE secret_scans SET attempts = 6 WHERE repository_github_id = $1", [REPO.id]);
      await pool.query(`INSERT INTO secret_advisory_edits (repository_github_id, pull_request_number, recover_at)
        VALUES ($1, 5, now())`, [REPO.id]);
      if (!succeeds) github.intercept = request => {
        if (request.startsWith("PATCH")) throw new Error("offline");
      };
      await stack.dispatcher.recover();
      expect(await scan(A)).toMatchObject({ status: "pending", attempts: 6 });
      stack.scanWorker.resume();
      await vi.waitFor(async () => expect((await scan(A)).status).not.toBe("pending"), 4000);
      await stack.dispatcher.recover();
      expect(github.count("PATCH")).toBe(1);
      expect(await scan(A)).toMatchObject({ status: succeeds ? "completed" : "failed", attempts: 7 });
      if (succeeds) expect(github.comments[0].body).toContain("src/a.ts");
    });

    it("repairs a late PATCH after its lock is lost and another head completes", async () => {
      await stack.deliver();
      await settled(A, "completed");
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let lost = false;
      github.intercept = async request => {
        if (!request.startsWith("PATCH") || lost) return;
        // Drop only the worker that just verified its publication lock.
        const killed = await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE state = 'idle in transaction' AND datname = current_database() AND query = 'SELECT 1 /* secret advisory lock */'`);
        lost = killed.rowCount === 1;
        await held;
      };
      try {
        await push(B, ["late.ts", TOKEN]);
        await vi.waitFor(() => expect(lost).toBe(true), 3000);
        await push(C, ["current.ts", TOKEN]);
        await settled(C, "completed");
      } finally {
        release();
      }
      await vi.waitFor(() => {
        expect(github.count("PATCH")).toBeGreaterThanOrEqual(3);
        expect(github.comments[0].body).toContain("current.ts");
      }, 3500);
    }, 12000);

    it("survives losing its database connection while publishing", async () => {
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => void uncaught.push(error);
      process.on("uncaughtException", onUncaught);
      github.intercept = async (request) => {
        if (!request.startsWith("GET") || !request.endsWith("/comments") || github.count("/comments") > 1) return;
        await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE state = 'idle in transaction' AND datname = current_database() AND query LIKE '%SELECT installation_id, delivery_id, requests%FROM secret_scans%'`);
      };
      try {
        await stack.deliver();
        expect((await settled(A, "completed")).attempts).toBe(2);
        expect(github.comments).toHaveLength(1);
        expect(uncaught).toEqual([]);
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    });

    // Run the stored scan directly, as a second worker process would.
    const run = () => runSecretScan({
      db: pool, enabled: () => true,
      apiFor: () => createScanClient(github.octokit(), github.octokit(), INSTALLATION, { appId: SCAN_APP_ID, getBotLogin: async () => "spoon[bot]" }),
    }, { repositoryId: REPO.id, number: 5, headSha: A });
    const expireClaim = () => pool.query("UPDATE secret_scans SET attempt_expires_at = now() WHERE repository_github_id = $1", [REPO.id]);
    // Leave a pending repair of an overwritten comment whose ordinary budget is already spent.
    const grantRepair = async () => {
      await stack.deliver();
      await settled(A, "completed");
      await stack.scanWorker.pause();
      github.comments[0].body = SECRET_ADVISORY_MARKER;
      await pool.query("UPDATE secret_scans SET attempts = 6 WHERE repository_github_id = $1", [REPO.id]);
      await pool.query(`INSERT INTO secret_advisory_edits (repository_github_id, pull_request_number, recover_at)
        VALUES ($1, 5, now())`, [REPO.id]);
      await stack.dispatcher.recover();
      github.requests = [];
    };

    it("posts one comment when a slow worker overlaps the one that took over", async () => {
      // Hold both runs at the patch read so they reach the publishing lock together.
      enqueueFails = true;
      await stack.close();
      stack = await start(60_000);
      await stack.deliver();
      let waiting = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => { release = resolve; });
      let second: ReturnType<typeof run> | undefined;
      github.intercept = async (request) => {
        if (!request.includes("/compare/")) return;
        if (++waiting === 2) release();
        else { await expireClaim(); second = run(); }
        await both;
      };
      await run();
      await second;
      expect(await run()).toEqual({ retry: false }); // nothing is left to do afterwards
      expect(github.count("GET /repositories/" + REPO.id + "/issues/5/comments")).toBe(1);
      expect((await scan(A)).status).toBe("completed");
      expect(github.comments).toHaveLength(1);
      expect(github.count("POST")).toBe(1);
    });

    it.each(["recovered repair", "fifth attempt"])("does not let a duplicate run cancel a running %s", async (kind) => {
      if (kind === "recovered repair") await grantRepair();
      else {
        await stack.scanWorker.pause();
        await stack.deliver();
        await pool.query("UPDATE secret_scans SET attempts = 4 WHERE repository_github_id = $1", [REPO.id]);
      }
      const { attempts } = await scan(A);
      let duplicate: unknown;
      github.intercept = async (request) => {
        if (!request.includes("/compare/")) return;
        duplicate = await run();
        expect(await scan(A)).toMatchObject({ status: "pending", attempts: attempts + 1 });
      };
      expect(await run()).toEqual({ retry: false });
      expect(duplicate).toEqual({ retry: true, attempt: 1 });
      expect(await scan(A)).toMatchObject({ status: "completed", attempts: attempts + 1, attempt_owner: null });
      expect(github.comments[0].body).toContain("src/a.ts");
    });

    it.each(["recovered repair", "fifth attempt"])("keeps the result of a %s that outlived its claim", async (kind) => {
      if (kind === "recovered repair") {
        await grantRepair();
        await pool.query("UPDATE secret_scans SET attempts = 8 WHERE repository_github_id = $1", [REPO.id]); // the last start
      } else {
        await stack.scanWorker.pause();
        await stack.deliver();
        await pool.query("UPDATE secret_scans SET attempts = 4 WHERE repository_github_id = $1", [REPO.id]);
      }
      let taken = false;
      github.intercept = async (request) => {
        if (!request.includes("/compare/") || taken) return;
        taken = true; // this worker has not reached the publication lock yet
        await expireClaim();
        expect(await run()).toMatchObject({ terminal: true });
        expect((await scan(A)).status).toBe("failed");
      };
      expect(await run()).toEqual({ retry: false });
      expect((await scan(A)).status).toBe("completed");
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0].body).toContain("src/a.ts");
      expect(await deliveryOutcome((await scan(A)).delivery_id)).toBe("posted");
    });

    it.each(["retarget", "error"])("corrects the comment when a %s interrupts a worker that outlived its claim", async (kind) => {
      await stack.scanWorker.pause();
      await stack.deliver();
      await pool.query("UPDATE secret_scans SET attempts = 4 WHERE repository_github_id = $1", [REPO.id]);
      let taken = false;
      github.intercept = async (request) => {
        if (!request.includes("/compare/") || taken) return;
        taken = true;
        await expireClaim();
        await run(); // closes the scan as failed
        if (kind === "error") github.intercept = (later) => {
          if (later.includes("/pulls/") && github.comments.length) { github.intercept = undefined; throw new Error("offline"); }
        };
      };
      github.afterWrite = () => { github.afterWrite = undefined; if (kind === "retarget") github.base = B; };
      expect(await run()).toMatchObject({ retry: true });
      expect((await scan(A)).status).toBe("pending");
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", base_sha: github.base, attempts: 7 });
      expect(github.comments[0].body).toContain(github.base.slice(0, 12));
      expect(github.comments).toHaveLength(1);
    });

    it("reconciles a comment when the process dies right after a late worker posted it", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      await pool.query("UPDATE secret_scans SET attempts = 4 WHERE repository_github_id = $1", [REPO.id]);
      let taken = false;
      let posted!: () => void;
      let release!: () => void;
      const written = new Promise<void>((resolve) => { posted = resolve; });
      const held = new Promise<void>((resolve) => { release = resolve; });
      github.intercept = async (request) => {
        if (!request.includes("/compare/") || taken) return;
        taken = true;
        await expireClaim();
        await run(); // closes the scan as failed
      };
      github.afterWrite = async () => { github.afterWrite = undefined; posted(); await held; };
      const dead = run().catch(() => {});
      try {
        await written;
        // The process is gone: its transaction ends and its claim runs out, with no cleanup code.
        await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction'
          AND datname = current_database() AND query = 'SELECT 1 /* secret advisory lock */'`);
        await expireClaim();
        expect((await scan(A)).status).toBe("pending");
        github.base = B; // and the PR was retargeted meanwhile
        expect(await run()).toEqual({ retry: false });
        expect(await scan(A)).toMatchObject({ status: "completed", base_sha: B });
        expect(github.comments).toHaveLength(1);
        expect(github.comments[0].body).toContain(B.slice(0, 12));
      } finally {
        release();
        await dead;
      }
    });

    it("follows a retarget that the worker which confirmed the base could not record", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      github.intercept = (request) => { if (request.includes("/compare/")) throw new Error("offline"); };
      expect(await run()).toMatchObject({ retry: true });
      github.intercept = undefined;
      github.base = B;
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", base_sha: B, attempts: 1 });
    });

    it("gives a retarget that a worker observes on its last attempt a new budget", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      await pool.query("UPDATE secret_scans SET attempts = 4, confirmed_base_sha = requested_base_sha WHERE repository_github_id = $1", [REPO.id]);
      github.base = B;
      github.intercept = (request) => { if (request.includes("/compare/")) throw new Error("offline"); };
      expect(await run()).toMatchObject({ retry: true, attempt: 1 });
      expect(await scan(A)).toMatchObject({ status: "pending", requested_base_sha: B, attempts: 1 });
      github.intercept = undefined;
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", base_sha: B, attempts: 2 });
    });

    it("reopens a scan that closed because GitHub showed the new base before the retarget event", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      github.base = B;
      expect(await run()).toMatchObject({ retry: true });
      expect(await run()).toMatchObject({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "superseded", detail: "pull request base changed" });
      await stack.deliver({ action: "edited", previousBase: "d".repeat(40), updatedAt: "2026-04-02T00:00:00Z" });
      expect(await scan(A)).toMatchObject({ status: "pending", requested_base_sha: B, attempts: 0 });
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", base_sha: B });
    });

    it("reopens such a scan when its head also has a result from an earlier request", async () => {
      await stack.deliver();
      await settled(A, "completed");
      await push(B, ["src/b.ts", TOKEN]);
      await settled(B, "completed");
      await stack.scanWorker.pause();
      github.head = A; // a force push back to the first head
      await stack.deliver({ action: "synchronize", headSha: A, updatedAt: "2026-04-02T00:00:00Z" });
      github.base = C;
      await run();
      expect(await run()).toMatchObject({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "superseded", detail: "pull request base changed" });
      await stack.deliver({ action: "edited", baseSha: C, previousBase: "d".repeat(40), updatedAt: "2026-04-03T00:00:00Z" });
      expect(await scan(A)).toMatchObject({ status: "pending", requested_base_sha: C, attempts: 0 });
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", base_sha: C });
    });

    it("does not request an intermediate head after a newer push replaced the scan", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      await pool.query("UPDATE secret_scans SET attempts = 1 WHERE repository_github_id = $1", [REPO.id]);
      github.head = C; // GitHub's reads still trail the push to B
      github.intercept = async (request) => {
        if (!/\/pulls\/\d+$/.test(request)) return;
        github.intercept = undefined;
        await stack.deliver({ action: "synchronize", headSha: B, updatedAt: "2026-04-02T00:00:00Z" });
      };
      await run();
      expect(await scan(C)).toBeUndefined();
      expect((await scan(A)).status).toBe("superseded");
      expect((await scan(B)).status).toBe("pending");
    });

    it("corrects an edit that GitHub applies after its answer was lost and a retry succeeded", async () => {
      await stack.deliver();
      await settled(A, "completed");
      const stale = github.comments[0].body;
      github.intercept = (request) => { if (request.startsWith("PATCH") && github.count("PATCH") === 1) throw new Error("timed out"); };
      await push(B, ["src/b.ts", TOKEN]);
      await settled(B, "completed");
      github.comments[0].body = stale; // the lost edit lands last
      expect((await pool.query("UPDATE secret_advisory_edits SET recover_at = now() WHERE repository_github_id = $1", [REPO.id])).rowCount).toBe(1);
      await stack.dispatcher.recover();
      await vi.waitFor(() => expect(github.comments[0].body).toContain("src/b.ts"), 5000);
      await settled(B, "completed");
      expect((await pool.query("SELECT 1 FROM secret_advisory_edits WHERE repository_github_id = $1", [REPO.id])).rowCount).toBe(0);
    });

    it("moves a pending scan to the new base when the retarget event arrives first", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      github.base = B;
      await stack.deliver({ action: "edited", previousBase: "d".repeat(40), updatedAt: "2026-04-02T00:00:00Z" });
      expect(await scan(A)).toMatchObject({ status: "pending", requested_base_sha: B });
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", base_sha: B });
    });

    it.each(["edited", "reopened"])("gives a comparison that a newer %s event brings its own retry budget", async (action) => {
      await stack.scanWorker.pause();
      await stack.deliver();
      await pool.query("UPDATE secret_scans SET attempts = 4 WHERE repository_github_id = $1", [REPO.id]);
      github.intercept = async (request) => {
        if (!request.includes("/compare/")) return;
        github.intercept = undefined;
        github.base = B;
        await stack.deliver({ action, previousBase: "d".repeat(40), updatedAt: "2026-04-02T00:00:00Z" });
      };
      expect(await run()).toMatchObject({ retry: true }); // the fifth attempt read the old comparison
      expect(github.comments).toEqual([]);
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", base_sha: B, attempts: 1 });
    });

    it("keeps webhook slots free while a scan is publishing", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      const publishing = await pool.connect();
      let blocked: Array<Promise<string>> = [];
      try {
        await publishing.query("BEGIN");
        await publishing.query("SELECT 1 FROM secret_scan_pull_requests WHERE repository_github_id = $1 FOR UPDATE", [REPO.id]);
        blocked = Array.from({ length: 5 }, () => stack.deliver({ action: "reopened" })); // as many as the worker has slots
        await new Promise((resolve) => setTimeout(resolve, 200));
        await stack.deliver({ number: 6, prId: 7_500_101 });
        expect((await pool.query("SELECT 1 FROM webhook_deliveries WHERE delivery_id LIKE 'scan-test-%' AND processed_at IS NULL")).rowCount).toBe(5);
      } finally {
        await publishing.query("COMMIT");
        publishing.release();
        await Promise.all(blocked);
      }
    });

    it.each([
      ["push", { action: "synchronize", headSha: B }],
      ["retarget", { action: "edited", baseSha: C, previousBase: "d".repeat(40) }],
    ])("drops the result of a worker that outlived its claim when a newer %s arrived", async (_name, event) => {
      await stack.scanWorker.pause();
      await stack.deliver();
      await pool.query("UPDATE secret_scans SET attempts = 4 WHERE repository_github_id = $1", [REPO.id]);
      let taken = false;
      github.intercept = async (request) => {
        if (!request.includes("/compare/") || taken) return;
        taken = true;
        await expireClaim();
        await run(); // closes the scan as failed
        await stack.deliver({ ...event, updatedAt: "2026-04-02T00:00:00Z" }); // GitHub's reads still show the old state
      };
      expect(await run()).toEqual({ retry: false });
      expect((await scan(A)).status).toBe("failed");
      expect(github.comments).toEqual([]);
    });

    it("follows a retarget that happens during a repair beyond the normal budget", async () => {
      await grantRepair();
      github.afterWrite = () => {
        github.afterWrite = undefined;
        github.base = B;
        github.files = [];
        github.addFile("new-base.ts", TOKEN);
      };
      expect(await run()).toMatchObject({ retry: true });
      expect(await scan(A)).toMatchObject({ status: "pending", requested_base_sha: B });
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", base_sha: B, attempts: 8 });
      expect(github.comments[0].body).toContain("new-base.ts");
    });

    it("lets a worker waiting to publish finish before an exhausted duplicate can close the scan", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      await pool.query("UPDATE secret_scans SET attempts = 4 WHERE repository_github_id = $1", [REPO.id]);
      const waiting = (count: number) => vi.waitFor(async () => expect((await pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%secret_scan_pull_requests%'`)).rowCount).toBe(count), 5000);
      const other = await pool.connect(); // stands in for a scan of another head that is publishing
      let runs: Array<ReturnType<typeof run>> = [];
      try {
        await other.query("BEGIN");
        await other.query("SELECT 1 FROM secret_scan_pull_requests WHERE repository_github_id = $1 FOR UPDATE", [REPO.id]);
        runs = [run()];
        await waiting(1);
        await expireClaim();
        runs.push(run());
        await waiting(2);
      } finally {
        await other.query("COMMIT");
        other.release();
        await Promise.all(runs);
      }
      expect(await scan(A)).toMatchObject({ status: "completed", attempts: 6 });
      expect(github.count("POST")).toBe(1);
    });

    it("resumes a granted repair after its worker dies, but not forever", async () => {
      await grantRepair();
      const job = { repositoryId: REPO.id, number: 5, headSha: A };
      const die = async () => { await startAttempt(pool, (await loadPendingScan(pool, job))!, randomUUID()); };
      await die();
      expect(await run()).toEqual({ retry: true, attempt: 1 }); // the claim still counts as running
      await expireClaim();
      expect(await run()).toEqual({ retry: false });
      expect(await scan(A)).toMatchObject({ status: "completed", attempts: 8 });
      expect(github.comments[0].body).toContain("src/a.ts");

      await grantRepair();
      for (let i = 0; i < 3; i++) { await die(); await expireClaim(); }
      expect(await run()).toMatchObject({ retry: false, terminal: true });
      expect((await scan(A)).status).toBe("failed");
      expect(github.requests).toEqual([]);
    });

    it("does not let a worker that lost its claim close or redirect the scan", async () => {
      await stack.scanWorker.pause();
      await stack.deliver();
      const pending = (await loadPendingScan(pool, { repositoryId: REPO.id, number: 5, headSha: A }))!;
      const [slow, next] = [randomUUID(), randomUUID()];
      await startAttempt(pool, pending, slow);
      await expireClaim();
      await startAttempt(pool, pending, next);
      expect(await closeScan(pool, { ...pending, owner: slow }, "failed", "late")).toBe(false);
      await moveRequestedBase(pool, { ...pending, owner: slow }, B);
      expect((await scan(A)).requested_base_sha).toBe(github.base);
      expect(await closeScan(pool, { ...pending, owner: next }, "failed", "current")).toBe(true);
    });

    it("names the comparison an advisory covers", async () => {
      await stack.deliver();
      await settled(A, "completed");
      expect(github.comments[0].body).toContain(`commit \`${A.slice(0, 12)}\` against base \`${github.base.slice(0, 12)}\``);
    });
  });

  it("keeps the legacy warning outcome separate from its own", async () => {
    github.addFile("src/a.ts", TOKEN);
    const id = await stack.deliver({ headRef: "main" });
    await settled(A, "completed");
    const { rows } = await pool.query("SELECT warning_outcome FROM webhook_deliveries WHERE delivery_id = $1", [id]);
    expect(rows[0].warning_outcome).toBe("skipped"); // the legacy column still describes the webhook worker only
    expect(await deliveryOutcome(id)).toBe("posted");
  });
});

// Keep the oldest batch pending, as BullMQ does when delayed jobs already exist.
it("rotates recovery past 500 delayed jobs and wraps around", async () => {
  const db = new pg.Pool({ connectionString: env.DATABASE_URL });
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO secret_scans
      (repository_github_id, pull_request_number, head_sha, installation_id, delivery_id)
      SELECT $1, n, $2, $3, n::text FROM generate_series(1, 501) n`, [REPO.id, A, INSTALLATION]);
    const seen: number[] = [];
    const dispatcher = createScanDispatcher(client, {
      async add(job) { seen.push(job.number); }, async close() {},
    });
    await dispatcher.recover();
    expect(seen).toHaveLength(500);
    await dispatcher.dispatch("10");
    await dispatcher.recover();
    await dispatcher.recover();
    expect(seen.slice(500, 503)).toEqual([10, 501, 1]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await db.end();
  }
});
