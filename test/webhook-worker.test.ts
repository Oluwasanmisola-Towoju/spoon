import { randomUUID } from "node:crypto";
import pg from "pg";
import { Redis } from "ioredis";
import { Octokit } from "@octokit/rest";
import { Queue } from "bullmq";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { env } from "../src/config/env.js";
import { migrate } from "../src/db/migrate.js";
import { createWebhookQueue } from "../src/queue/webhook-queue.js";
import { createRedisConnection } from "../src/queue/connections.js";
import { createWebhookWorker } from "../src/workers/webhook-worker.js";
import { buildApp } from "../src/app.js";
import { syncRepository } from "../src/services/sync.js";
import { SwrCache } from "../src/services/cache.js";
import { AvatarService } from "../src/services/avatars.js";
import { createPrCommentApi } from "../src/services/github-app.js";
import { RepoNotFoundError } from "../src/services/github.js";
import { CommentRejectedError, CommentUnsentError, MAIN_BRANCH_MARKER, runPullRequestChecks, type PrCommentApi } from "../src/services/pr-checks.js";
import { DEMO_REPO, forkEvent, pullRequestEvent, sign } from "./fixtures/webhook.js";
import type { FastifyInstance } from "fastify";
import type { WebhookJob } from "../src/types/webhook.js";

// This file tests the REAL pipeline: BullMQ, Redis, the worker, and Postgres.
// If Redis isn't running we skip it loudly instead of failing everything.
async function redisIsUp(): Promise<boolean> {
  const probe = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
  probe.on("error", () => {});
  try {
    await probe.connect();
    await probe.ping();
    return true;
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

const up = await redisIsUp();
if (!up) console.warn("\n⚠ Redis is not reachable at REDIS_URL: skipping the queue + worker test.\n");

const pool = new pg.Pool({ connectionString: env.DATABASE_URL });

// Poll until the database shows the job was handled (or give up).
async function waitFor<T>(check: () => Promise<T | undefined>, ms = 10_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out waiting for the worker");
}

// Sign and deliver the same body to Fastify that the worker will eventually receive.
const secret = "local-worker-test-signing-key";
const visibilityRaceRepoId = DEMO_REPO.id + 10;
const appPullRequest = (opts: Parameters<typeof pullRequestEvent>[0]) => pullRequestEvent({ installationId: 99, ...opts });
async function deliver(app: FastifyInstance, event: string, data: unknown, id = `worker-test-${randomUUID()}`) {
  const payload = JSON.stringify(data);
  const response = await app.inject({ method: "POST", url: "/webhooks/github", payload, headers: {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": id,
    "x-hub-signature-256": sign(secret, payload),
  } });
  return { id, response };
}

// Wait for the recorded stats outcome so widget reads happen after the worker commit.
async function storedDelivery(id: string) {
  return waitFor(async () => {
    const { rows } = await pool.query("SELECT * FROM webhook_deliveries WHERE delivery_id = $1 AND processed_at IS NOT NULL", [id]);
    return rows[0];
  });
}

// The warning can change on a later attempt while the committed stats outcome stays put.
async function waitForWarning(id: string, ...statuses: string[]) {
  return waitFor(async () => {
    const row = await storedDelivery(id);
    return row.warning_outcome && (!statuses.length || statuses.includes(row.warning_outcome)) ? row : undefined;
  });
}

describe.skipIf(!up)("queue -> worker -> database", () => {
  // A unique queue name per run, so leftover jobs from other runs can't interfere.
  const queueName = `test-${randomUUID()}`;
  const queue = createWebhookQueue(env.REDIS_URL, queueName);
  let commentApi: ((installationId: number) => PrCommentApi) | undefined;
  const checkerFor = (db: pg.Pool) => (payload: unknown, deliveryId: string) => commentApi
    ? runPullRequestChecks(db, commentApi, payload, deliveryId)
    : Promise.resolve({ status: "skipped" as const, detail: "GitHub App not configured" });
  const { worker, close } = createWebhookWorker(pool, env.REDIS_URL, { queueName, checker: checkerFor(pool), concurrency: 1 });

  beforeAll(async () => {
    await migrate(pool);
  });
  afterAll(async () => {
    await close();
    await queue.close();
    await pool.query("DELETE FROM pr_advisory_observations WHERE github_id BETWEEN 7300001 AND 7300099");
    await pool.query("DELETE FROM installation_comment_cooldowns WHERE installation_id = 99");
    await pool.query("DELETE FROM pull_request_warnings WHERE repository_github_id = $1", [DEMO_REPO.id]);
    await pool.query("DELETE FROM repositories WHERE github_id = ANY($1)", [[DEMO_REPO.id, visibilityRaceRepoId]]);
    await pool.query("DELETE FROM repository_widget_visibility WHERE repository_github_id = ANY($1)", [[DEMO_REPO.id, visibilityRaceRepoId]]);
    await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id LIKE 'worker-test-%'");
    await pool.end();
  });

  it("keeps filtered PR jobs out of the legacy worker queue", async () => {
    const producer = createWebhookQueue(env.REDIS_URL);
    const app = await buildApp({ enqueueWebHook: producer.add, webhookSecret: secret });
    const connection = createRedisConnection(env.REDIS_URL);
    const legacy = new Queue("github-webhooks", { connection });
    const current = new Queue("github-webhooks-v2", { connection });
    try {
      for (const deletedFork of [false, true]) {
        const { id, response } = await deliver(app, "pull_request", appPullRequest({ deletedFork }));
        const oldJob = await legacy.getJob(id);
        const newJob = await current.getJob(id);
        await oldJob?.remove();
        await newJob?.remove();
        expect(response.statusCode).toBe(202);
        expect(Boolean(oldJob)).toBe(false);
        expect(Boolean(newJob)).toBe(true);
      }
    } finally {
      await app.close();
      await producer.close();
      await legacy.close();
      await current.close();
      connection.disconnect();
    }
  });

  it("processes a queued fork event and records the outcome", async () => {
    const deliveryId = `worker-test-${randomUUID()}`;
    await pool.query("INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, 'fork')", [deliveryId]);
    await queue.add({ deliveryId, event: "fork", payload: forkEvent() });

    const row = await waitFor(async () => {
      const { rows } = await pool.query("SELECT outcome FROM webhook_deliveries WHERE delivery_id = $1 AND processed_at IS NOT NULL", [deliveryId]);
      return rows[0];
    });
    expect(row.outcome).toBe("stored fork");

    const { rows } = await pool.query("SELECT 1 FROM forks WHERE github_id = 7200001");
    expect(rows).toHaveLength(1);
  });

  it("keeps the processed delivery when the receiver loses the queue acknowledgement", async () => {
    const app = await buildApp({
      webhookSecret: secret,
      enqueueWebHook: async (job) => {
        await queue.add(job);
        await storedDelivery(job.deliveryId);
        throw new Error("simulated acknowledgement loss");
      },
    });
    try {
      const payload = forkEvent();
      const delivery = await deliver(app, "fork", payload);
      expect(delivery.response.statusCode).toBe(500);
      const repeated = await deliver(app, "fork", payload, delivery.id);
      expect(repeated.response.json()).toEqual({ status: "duplicate" });
      expect((await storedDelivery(delivery.id)).outcome).toBe("stored fork");
    } finally {
      await app.close();
    }
  });

  it("records the error for a malformed payload and does not retry it", async () => {
    const deliveryId = `worker-test-${randomUUID()}`;
    await pool.query("INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, 'fork')", [deliveryId]);
    await queue.add({ deliveryId, event: "fork", payload: { forkee: "nonsense" } });

    const row = await waitFor(async () => {
      const { rows } = await pool.query("SELECT error, processed_at FROM webhook_deliveries WHERE delivery_id = $1 AND error IS NOT NULL", [deliveryId]);
      return rows[0];
    });
    expect(row.error).toContain("Malformed fork payload");
    expect(row.processed_at).toBeNull();
  });

  it("stops serving the widget when GitHub reports that the repository became private", async () => {
    // Backfill from the GitHub boundary, then use the public routes to observe access.
    await syncRepository(pool, {
      getRepo: async () => ({ ...DEMO_REPO, forksCount: 12, private: false }),
      listForks: async () => ({ items: [], complete: true }),
      listForkPullRequests: async () => ({ items: [], complete: true }),
    }, DEMO_REPO.owner, DEMO_REPO.name);
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    const url = `/widget/${DEMO_REPO.owner}/${DEMO_REPO.name}.svg`;
    try {
      expect((await app.inject(url)).statusCode).toBe(200);
      const { id, response } = await deliver(app, "repository", {
        action: "privatized", repository: { id: DEMO_REPO.id, private: true },
      });
      expect(response.statusCode).toBe(202);
      await storedDelivery(id);
      expect((await app.inject(url)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("keeps a widget private when a visibility event arrives during its first backfill", async () => {
    const repo = { ...DEMO_REPO, id: visibilityRaceRepoId, name: "visibility-race" };
    let reachedHistory!: () => void;
    let releaseHistory!: () => void;
    const fetching = new Promise<void>((resolve) => { reachedHistory = resolve; });
    const release = new Promise<void>((resolve) => { releaseHistory = resolve; });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    // GitHub first says public, then the worker sees a privacy change before sync commits.
    let observationSecond: string | undefined;
    const pendingSync = syncRepository(pool, {
      getRepo: async () => ({ ...repo, forksCount: 12, private: false }),
      async listForks() {
        const { rows } = await pool.query("SELECT date_trunc('second', clock_timestamp()) AS observed");
        observationSecond = rows[0].observed.toISOString();
        reachedHistory();
        await release;
        return { items: [], complete: true };
      },
      listForkPullRequests: async () => ({ items: [], complete: true }),
    }, repo.owner, repo.name).catch((error: unknown) => error);
    try {
      await Promise.race([fetching, pendingSync.then(result => { throw result; })]);
      const { id } = await deliver(app, "repository", { action: "privatized", repository: { id: repo.id, private: true, updated_at: observationSecond } });
      await storedDelivery(id);
      releaseHistory();
      const result = await pendingSync;
      expect((await app.inject(`/widget/${repo.owner}/${repo.name}.svg`)).statusCode).toBe(404);
      expect(result).toBeInstanceOf(RepoNotFoundError);
    } finally {
      releaseHistory();
      await pendingSync;
      await app.close();
    }
  });

  it("refreshes warm cards in both themes after signed fork and merge deliveries", async () => {
    // Backfill one historic fork and allow only avatar HTTP after sync.
    const repo = { ...DEMO_REPO, name: "live-widget" };
    await syncRepository(pool, {
      getRepo: async () => ({ ...repo, forksCount: 12, private: false }),
      listForks: async () => ({ complete: true, items: [{
        id: 7200002, createdAt: "2026-01-01T00:00:00Z", owner: { id: 7100002, login: "historic-forker", avatarUrl: null },
      }] }),
      listForkPullRequests: async () => ({ items: [], complete: true }),
    }, repo.owner, repo.name);
    const redis = new Redis(env.REDIS_URL);
    const cache = new SwrCache(redis, { freshSeconds: 1800, keepSeconds: 86400 });
    const downloads: string[] = [];
    const avatars = new AvatarService(cache, async (input) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe("avatars.githubusercontent.com");
      downloads.push(url.pathname);
      return url.pathname === "/historic-forker"
        ? new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } })
        : new Response(null, { status: 404 });
    });
    await redis.del("avatar:historic-forker");
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add, widgetServices: { cache, avatars } });
    const url = `/widget/${repo.owner}/${repo.name}.svg`;
    const readCards = async (forks: number, merged: number) => {
      for (const theme of ["dark", "light"]) {
        const response = await app.inject(`${url}?theme=${theme}`);
        expect(response.statusCode).toBe(200);
        expect(response.body.match(/x="25" y="78"[^>]*>(\d+)</)?.[1]).toBe(String(forks));
        expect(response.body.match(/x="250" y="78"[^>]*>(\d+)</)?.[1]).toBe(String(merged));
        expect(response.body).toContain("data:image/png;base64,AQID");
        if (forks === 13) expect(response.body).toMatch(/x="35"[^>]*>N<\/text>/);
      }
    };
    try {
      await readCards(12, 0);
      const fork = forkEvent({ repo: { ...repo, forksCount: 13 } });
      const accepted = await deliver(app, "fork", fork);
      expect(accepted.response.statusCode).toBe(202);
      await storedDelivery(accepted.id);
      await readCards(13, 0);

      const merged = await deliver(app, "pull_request", pullRequestEvent({
        repo, action: "closed", merged: true, updatedAt: "2026-04-02T00:00:00Z",
      }));
      expect(merged.response.statusCode).toBe(202);
      await storedDelivery(merged.id);
      await readCards(13, 1);
      const repeated = await deliver(app, "fork", fork, accepted.id);
      expect(repeated.response.json()).toEqual({ status: "duplicate" });
      const older = await deliver(app, "pull_request", pullRequestEvent({ repo }));
      await storedDelivery(older.id);
      await readCards(13, 1);

      // Reading the current card again needs neither an avatar retry nor a new download.
      const count = downloads.length;
      await readCards(13, 1);
      expect(downloads).toHaveLength(count);
      expect(downloads.filter((login) => login === "/historic-forker")).toHaveLength(1);
    } finally {
      await app.close();
      await redis.del("avatar:historic-forker");
      redis.disconnect();
    }
  });

  it("advises only eligible openings and stops looking through comments once it finds its warning", async () => {
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    const requests: string[] = [];
    const posted: string[] = [];
    const prId = 7300011;
    const number = 11;
    const octokit = new Octokit({ request: { fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(`${init?.method} ${url.pathname}${url.searchParams.has("page") ? " next page" : ""}`);
      if (init?.method === "POST") {
        const row = await pool.query("SELECT state FROM pull_requests WHERE github_id = $1", [prId]);
        expect(row.rows[0]?.state).toBe("open");
        posted.push(JSON.parse(String(init.body)).body);
        return Response.json({ id: 1 }, { status: 201 });
      }
      const headers = !url.searchParams.has("page") && posted.length
        ? { link: `<${url.origin}${url.pathname}?page=2>; rel="next"` } : undefined;
      // A contributor's marker cannot suppress the advisory. Only this App's comment can.
      const comments = url.pathname.includes("/issues/11/")
        ? [{ body: MAIN_BRANCH_MARKER, performed_via_github_app: { id: 101 } }]
        : posted.map((body) => ({ body, user: { type: "Bot", login: "spoon[bot]" } }));
      return Response.json(comments, { headers });
    } } });
    commentApi = (installationId) => {
      expect(installationId).toBe(99);
      return createPrCommentApi(octokit, 100, async () => "spoon[bot]");
    };
    // Wait for the warning phase as well as the already committed stats.
    const check = async (overrides: Parameters<typeof pullRequestEvent>[0]) => {
      const { id, response } = await deliver(app, "pull_request", appPullRequest({ prId, number, ...overrides }));
      expect(response.statusCode).toBe(202);
      await waitFor(async () => {
        const row = await storedDelivery(id);
        return row.warning_outcome ? row : undefined;
      });
    };
    try {
      await check({ headRef: "topic" });
      // Both names redact to the same string, but only an actual match is eligible.
      const prefix = "gh" + "p_";
      await check({ headRef: prefix + "a".repeat(36), defaultBranch: prefix + "b".repeat(36) });
      await check({ fromFork: false });
      await check({ action: "edited" });
      expect(requests).toEqual([]);

      await check({ headRef: "trunk", defaultBranch: "trunk" });
      await check({ headRef: "trunk", defaultBranch: "trunk" });
      // GitHub can already have a marker for a PR first seen by this database.
      await check({ headRef: "trunk", defaultBranch: "trunk", number: 13, prId: 7300013 });
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain(MAIN_BRANCH_MARKER);
      expect(posted[0]).toContain("create a new branch from the default branch");
      const comments = "/repositories/7000001/issues/11/comments";
      expect(requests).toEqual([`GET ${comments}`, `POST ${comments}`, "GET /repositories/7000001/issues/13/comments"]);
    } finally {
      commentApi = undefined;
      await app.close();
    }
  });

  it("allows only one post when two workers see the same eligible PR concurrently", async () => {
    // Hold both GitHub lookups until both workers have observed that the marker is absent.
    let releaseLookups!: () => void;
    const bothLookups = new Promise<void>((resolve) => { releaseLookups = resolve; });
    let lookups = 0;
    const posted: string[] = [];
    commentApi = () => ({
      async hasComment() {
        if (++lookups === 2) releaseLookups();
        await bothLookups;
        return false;
      },
      async createComment(_repositoryId, _number, body) { posted.push(body); },
    });
    const otherPool = new pg.Pool({ connectionString: env.DATABASE_URL });
    const other = createWebhookWorker(otherPool, env.REDIS_URL, { queueName, checker: checkerFor(otherPool), concurrency: 1 });
    const completed = new Set<string>();
    const onCompleted = (job: { id?: string }) => { if (job.id) completed.add(job.id); };
    worker.on("completed", onCompleted);
    other.worker.on("completed", onCompleted);
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    try {
      const pr = appPullRequest({ prId: 7300012, number: 12 });
      const [first, second] = await Promise.all([deliver(app, "pull_request", pr), deliver(app, "pull_request", pr)]);
      expect([first.response.statusCode, second.response.statusCode]).toEqual([202, 202]);
      await waitFor(async () => completed.has(first.id) && completed.has(second.id) ? true : undefined);
      expect(posted).toHaveLength(1);
      const { rows } = await pool.query("SELECT * FROM webhook_deliveries WHERE delivery_id = ANY($1)", [[first.id, second.id]]);
      expect(rows.map((row) => row.outcome)).toEqual(["stored pull request", "stored pull request"]);
      expect(rows.map((row) => row.warning_outcome)).toContain("posted");
    } finally {
      releaseLookups();
      worker.off("completed", onCompleted);
      await other.close();
      await otherPool.end();
      await app.close();
      commentApi = undefined;
    }
  });

  it("turns three receipts of one delivery into one processed delivery, one comment and two duplicates", async () => {
    const posted: string[] = [];
    commentApi = () => ({
      hasComment: async () => posted.length > 0,
      async createComment(_repositoryId, _number, body) { posted.push(body); },
    });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    try {
      const pr = appPullRequest({ prId: 7300009, number: 9 });
      const { id } = await deliver(app, "pull_request", pr);
      const processed = await waitForWarning(id, "posted");
      await Promise.all([deliver(app, "pull_request", pr, id), deliver(app, "pull_request", pr, id)]);
      const row = await storedDelivery(id);
      expect(row).toMatchObject({ duplicate_receipts: 2, warning_outcome: "posted", outcome: "stored pull request" });
      expect(row.processed_at).toEqual(processed.processed_at);
      expect(posted).toHaveLength(1);
    } finally {
      commentApi = undefined;
      await app.close();
    }
  });

  it("records an unconfirmed post and reconciles a lost response without posting again", async () => {
    let visible = false;
    const posted: string[] = [];
    commentApi = () => ({
      hasComment: async (_repositoryId, _number, marker) => visible && posted.some((body) => body.includes(marker)),
      async createComment(_repositoryId, _number, body) {
        posted.push(body);
        throw new Error("fake transport diagnostic");
      },
    });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    try {
      const pr = appPullRequest({ prId: 7300014, number: 14 });
      const first = await deliver(app, "pull_request", pr);
      const unresolved = await waitForWarning(first.id, "unresolved");
      expect(unresolved.outcome).toBe("stored pull request");
      expect(unresolved.warning_detail).not.toContain("fake transport diagnostic");
      expect(unresolved.error ?? "").not.toContain("fake transport diagnostic");

      const repeated = await deliver(app, "pull_request", pr);
      await waitForWarning(repeated.id, "unresolved");
      expect(posted).toHaveLength(1);

      // GitHub eventually exposes the accepted comment. A scheduled retry can now confirm it.
      const merged = await deliver(app, "pull_request", appPullRequest({
        prId: 7300014, number: 14, action: "closed", merged: true, updatedAt: "2026-04-02T00:00:00Z",
      }));
      await storedDelivery(merged.id);
      visible = true;
      const reconciled = await Promise.all([first, repeated].map(delivery => waitForWarning(delivery.id, "posted", "skipped")));
      expect(reconciled.map(row => row.warning_outcome)).toContain("posted");
      expect(posted).toHaveLength(1);
    } finally {
      commentApi = undefined;
      await app.close();
    }
  }, 15_000);

  it("defers a rejected post and other deliveries for that warning until GitHub's retry time", async () => {
    const calls: Array<{ method: string | undefined; time: number }> = [];
    let retryAt = 0;
    const octokit = new Octokit({ request: { fetch: async (_input, init) => {
      calls.push({ method: init?.method, time: Date.now() });
      if (init?.method !== "POST") return Response.json([]);
      if (!retryAt) {
        retryAt = Date.now() + 3_000;
        return Response.json({ message: "Secondary rate limit" }, { status: 429, headers: { "retry-after": "3" } });
      }
      return Response.json({ id: 1 }, { status: 201 });
    } } });
    commentApi = () => createPrCommentApi(octokit, 100, async () => "spoon[bot]");
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    try {
      const pr = appPullRequest({ prId: 7300015, number: 15 });
      const first = await deliver(app, "pull_request", pr);
      expect((await waitForWarning(first.id, "deferred")).outcome).toBe("stored pull request");
      const repeated = await deliver(app, "pull_request", pr);
      await waitForWarning(repeated.id, "deferred");
      expect(calls.map(({ method }) => method)).toEqual(["GET", "POST"]);
      await waitForWarning(first.id, "posted", "skipped");
      await waitForWarning(repeated.id, "posted", "skipped");
      expect(calls.map(({ method }) => method)).toEqual(["GET", "POST", "GET", "POST"]);
      expect(calls[2].time).toBeGreaterThanOrEqual(retryAt);
    } finally {
      commentApi = undefined;
      await app.close();
    }
  }, 15_000);

  it("records a permanent GitHub permission failure without retrying or losing stats", async () => {
    const calls: string[] = [];
    const octokit = new Octokit({ request: { fetch: async (_input, init) => {
      calls.push(init?.method ?? "GET");
      return init?.method === "POST"
        ? Response.json({ message: "fake permission diagnostic" }, { status: 403 })
        : Response.json([]);
    } } });
    commentApi = () => createPrCommentApi(octokit, 100, async () => "spoon[bot]");
    const failures = new Map<string, number>();
    const onFailed = (job: { id?: string; attemptsMade: number } | undefined) => {
      if (job?.id) failures.set(job.id, job.attemptsMade);
    };
    worker.on("failed", onFailed);
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    try {
      const pr = appPullRequest({ prId: 7300016, number: 16 });
      const first = await deliver(app, "pull_request", pr);
      const row = await waitForWarning(first.id, "failed", "unresolved");
      expect(row).toMatchObject({ outcome: "stored pull request", warning_outcome: "failed", error: null });
      expect(row.warning_detail).not.toContain("fake permission diagnostic");
      expect(await waitFor(async () => failures.get(first.id))).toBe(1);

      const repeated = await deliver(app, "pull_request", pr);
      await waitForWarning(repeated.id, "failed");
      expect(calls).toEqual(["GET", "POST"]);
    } finally {
      commentApi = undefined;
      worker.off("failed", onFailed);
      await app.close();
    }
  });

  it("retries a temporary marker lookup failure without replaying stored stats", async () => {
    let lookups = 0;
    let posts = 0;
    commentApi = () => ({
      async hasComment() {
        if (++lookups === 1) throw new Error("fake temporary GitHub diagnostic");
        return false;
      },
      async createComment() { posts++; },
    });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    try {
      const { id } = await deliver(app, "pull_request", appPullRequest({ prId: 7300017, number: 17 }));
      const initial = await waitForWarning(id);
      expect(initial).toMatchObject({ warning_outcome: "deferred", outcome: "stored pull request", error: null });
      expect(initial.warning_detail).not.toContain("fake temporary GitHub diagnostic");

      const final = await waitForWarning(id, "posted");
      expect(final.processed_at).toEqual(initial.processed_at);
      expect([lookups, posts]).toEqual([2, 1]);
    } finally {
      commentApi = undefined;
      await app.close();
    }
  }, 15_000);

  it("retains a sanitized checker exception after five attempts on committed ingestion", async () => {
    const connection = createRedisConnection(env.REDIS_URL);
    const jobs = new Queue<WebhookJob>(queueName, { connection });
    commentApi = () => { throw new Error("private exception diagnostic"); };
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: async job => {
      await jobs.add(job.event, job, { jobId: job.deliveryId, attempts: 5 });
    } });
    try {
      const { id } = await deliver(app, "pull_request", appPullRequest({ prId: 7300035, number: 35 }));
      await waitFor(async () => (await (await jobs.getJob(id))?.getState()) === "failed" || undefined);
      expect(await storedDelivery(id)).toMatchObject({
        outcome: "stored pull request", warning_outcome: "failed", warning_detail: "Advisory processing failed", error: null,
      });
      expect((await jobs.getJob(id))?.attemptsMade).toBe(5);
    } finally {
      commentApi = undefined;
      await app.close();
      await jobs.close();
      connection.disconnect();
    }
  });

  it("records when a temporary warning failure exhausts the queue's retry budget", async () => {
    const connection = createRedisConnection(env.REDIS_URL);
    const limited = new Queue<WebhookJob>(queueName, { connection });
    let lookups = 0;
    commentApi = () => ({
      async hasComment() { lookups++; throw new Error("fake temporary failure"); },
      async createComment() { throw new Error("should never post without a successful lookup"); },
    });
    // Set a one-attempt budget to exercise exhaustion without waiting through every production backoff.
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: async (job) => {
      await limited.add(job.event, job, { jobId: job.deliveryId, attempts: 1 });
    } });
    try {
      const { id } = await deliver(app, "pull_request", appPullRequest({ prId: 7300024, number: 24 }));
      const row = await waitForWarning(id);
      expect(row).toMatchObject({ outcome: "stored pull request", warning_outcome: "failed", error: null });
      expect(row.warning_detail).toContain("retry budget exhausted");
      expect(lookups).toBe(1);
    } finally {
      commentApi = undefined;
      await app.close();
      await limited.close();
      connection.disconnect();
    }
  });

  it("warns separately when an open PR loses access to its source repository", async () => {
    const posted: Array<{ number: number; body: string }> = [];
    const lookups: number[] = [];
    commentApi = () => ({
      async hasComment(_repositoryId, number, marker) {
        lookups.push(number);
        return posted.some((entry) => entry.number === number && entry.body.includes(marker));
      },
      async createComment(_repositoryId, number, body) { posted.push({ number, body }); },
    });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    const check = async (opts: Parameters<typeof pullRequestEvent>[0]) => {
      const { id, response } = await deliver(app, "pull_request", appPullRequest(opts));
      expect(response.statusCode).toBe(202);
      return waitForWarning(id);
    };
    try {
      const pr = { prId: 7300018, number: 18 };
      expect((await check(pr)).warning_outcome).toBe("posted");
      const later = { ...pr, action: "labeled", deletedFork: true };
      expect((await check(later)).warning_outcome).toBe("posted");
      expect((await check(later)).warning_outcome).toBe("skipped");
      expect((await check({ prId: 7300019, number: 19, deletedFork: true })).warning_outcome).toBe("posted");

      await check({ prId: 7300020, number: 20, action: "labeled" });
      await check({ prId: 7300021, number: 21, action: "closed", closed: true, deletedFork: true });
      const merged = { prId: 7300022, number: 22, deletedFork: true };
      await check({ ...merged, action: "closed", merged: true, updatedAt: "2026-04-02T00:00:00Z" });
      await check({ ...merged, action: "labeled" }); // an older event still describes the PR as open
      await check({ ...merged, updatedAt: "2026-04-02T00:00:00Z" }); // equal-second opening
      const deletedAuthor = { prId: 7300024, number: 24, deletedFork: true };
      await check({ ...deletedAuthor, action: "closed", closed: true, deletedAuthor: true });
      await check(deletedAuthor); // a closure with no GitHub user still suppresses the stale opening

      const restored = { prId: 7300026, number: 26 };
      await check({ ...restored, action: "labeled", updatedAt: "2026-05-01T00:00:00Z" });
      expect((await check({ ...restored, action: "edited", deletedFork: true })).warning_outcome).toBe("skipped");

      expect(lookups).toEqual([18, 18, 19]);
      expect(posted.map(({ number }) => number)).toEqual([18, 18, 19]);
      expect(posted[0].body).toContain(MAIN_BRANCH_MARKER);
      expect(posted[1].body).toContain("<!-- spoon:pr-source-unavailable -->");
      expect(posted[1].body).toContain("Spoon cannot access the source repository");
      expect(posted[1].body).not.toMatch(/delet/i);
    } finally {
      commentApi = undefined;
      await app.close();
    }
  });

  // Every advisory type owns a row per delivery, so one outcome cannot overwrite another.
  const typedWarnings = async (id: string) => (await pool.query(
    "SELECT warning, outcome FROM webhook_delivery_warnings WHERE delivery_id = $1", [id])).rows;

  it.each([
    ["permanently failed", 37, new CommentRejectedError(403), "failed"],
    ["deferred", 38, new CommentUnsentError(), "deferred"],
    ["unconfirmed", 39, new Error("lost response"), "unresolved"],
  ])("posts the source warning while the default-branch warning is %s", async (_name, number, failure, outcome) => {
    const posted: string[] = [];
    commentApi = () => ({
      hasComment: async (_repositoryId, _number, marker) => posted.some((body) => body.includes(marker)),
      async createComment(_repositoryId, _number, body) {
        if (body.includes(MAIN_BRANCH_MARKER)) throw failure;
        posted.push(body);
      },
    });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    try {
      const pr = { prId: 7300000 + number, number };
      const first = await deliver(app, "pull_request", appPullRequest(pr));
      expect((await waitForWarning(first.id)).warning_outcome).toBe(outcome);
      const second = await deliver(app, "pull_request", appPullRequest({ ...pr, action: "labeled", deletedFork: true }));
      expect((await waitForWarning(second.id)).warning_outcome).toBe("posted");
      expect(await typedWarnings(first.id)).toEqual([{ warning: "default-branch", outcome }]);
      expect(await typedWarnings(second.id)).toEqual([{ warning: "source-unavailable", outcome: "posted" }]);
      expect(posted).toHaveLength(1);
    } finally {
      commentApi = undefined;
      await app.close();
    }
  });

  it("types an unexpected checker failure and records nothing when no rule applied", async () => {
    commentApi = () => { throw new Error("private exception diagnostic"); };
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    try {
      const failed = await deliver(app, "pull_request", appPullRequest({ prId: 7300040, number: 40 }));
      await waitForWarning(failed.id);
      expect(await typedWarnings(failed.id)).toEqual([{ warning: "default-branch", outcome: "deferred" }]);
      const quiet = await deliver(app, "pull_request", appPullRequest({ prId: 7300041, number: 41, headRef: "topic" }));
      expect((await waitForWarning(quiet.id)).warning_outcome).toBe("skipped");
      expect(await typedWarnings(quiet.id)).toEqual([]);
    } finally {
      commentApi = undefined;
      await app.close();
    }
  });

  it("waits for a concurrent PR-state write before starting a claimed POST", async () => {
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    const pr = { prId: 7300036, number: 36 };
    let posts = 0;
    const writer = await pool.connect();
    try {
      await storedDelivery((await deliver(app, "pull_request", appPullRequest({ ...pr, headRef: "topic" }))).id);
      // Simulate a state writer committing after the marker lookup and before dispatch.
      commentApi = () => ({
        async hasComment() {
          await writer.query("BEGIN");
          await writer.query("UPDATE pull_requests SET state = 'merged' WHERE github_id = $1", [pr.prId]);
          return false;
        },
        async createComment() { posts++; },
      });
      const opening = await deliver(app, "pull_request", appPullRequest(pr));
      await waitFor(async () => {
        const { rows } = await writer.query(`SELECT EXISTS (SELECT FROM pg_stat_activity
          WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`);
        return posts > 0 || rows[0].waiting || undefined;
      }, 2500);
      await writer.query("COMMIT");
      expect((await waitForWarning(opening.id)).warning_outcome).toBe("skipped");
      expect(posts).toBe(0);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      commentApi = undefined;
      await app.close();
    }
  });

  it("stays quiet when the PR is merged during the source warning's GitHub lookup", async () => {
    const otherPool = new pg.Pool({ connectionString: env.DATABASE_URL });
    const other = createWebhookWorker(otherPool, env.REDIS_URL, { queueName, checker: checkerFor(otherPool), concurrency: 1 });
    const app = await buildApp({ webhookSecret: secret, enqueueWebHook: queue.add });
    let lookupStarted = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let posts = 0;
    // Hold one worker in the lookup while the other stores the newer merge delivery.
    commentApi = () => ({
      async hasComment() { lookupStarted = true; await held; return false; },
      async createComment() { posts++; },
    });
    try {
      const pr = { prId: 7300023, number: 23, deletedFork: true };
      const opening = await deliver(app, "pull_request", appPullRequest(pr));
      expect(opening.response.statusCode).toBe(202);
      await waitFor(async () => lookupStarted || undefined, 2_000);
      const merged = await deliver(app, "pull_request", appPullRequest({
        ...pr, action: "closed", merged: true, updatedAt: "2026-04-02T00:00:00Z",
      }));
      await storedDelivery(merged.id);
      release();
      expect((await waitForWarning(opening.id)).warning_outcome).toBe("skipped");
      expect(posts).toBe(0);
    } finally {
      release();
      await other.close();
      await otherPool.end();
      await app.close();
      commentApi = undefined;
    }
  });
});
