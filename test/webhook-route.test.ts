import pg from "pg";
import { beforeAll, afterAll, beforeEach, describe, it, expect } from "vitest";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { migrate } from "../src/db/migrate.js";
import type { WebhookJob } from "../src/types/webhook.js";
import { forkEvent, pullRequestEvent, sign } from "./fixtures/webhook.js";

const SECRET = "test-webhook-secret-123456";
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });

beforeAll(async () => {
  await migrate(pool);
});
beforeEach(async () => {
  await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id LIKE 'route-test-%'");
});
afterAll(async () => {
  await pool.end();
});

// A fake queue: just remembers what was put on it. No Redis needed.
function setup(overrides: { enqueue?: (job: WebhookJob) => Promise<void>; secret?: string | undefined } = {}) {
  const queued: WebhookJob[] = [];
  const enqueue = overrides.enqueue ?? (async (job: WebhookJob) => void queued.push(job));
  const secret = "secret" in overrides ? overrides.secret : SECRET;
  return { queued, appPromise: buildApp({ enqueueWebHook: enqueue, webhookSecret: secret }) };
}

// Build a signed request the way GitHub would send it.
function request(opts: { id: string; event?: string; body?: object; signWith?: string; headers?: Record<string, string> }) {
  const body = JSON.stringify(opts.body ?? forkEvent());
  return {
    method: "POST" as const,
    url: "/webhooks/github",
    payload: body,
    headers: {
      "content-type": "application/json",
      "x-github-event": opts.event ?? "fork",
      "x-github-delivery": opts.id,
      "x-hub-signature-256": sign(opts.signWith ?? SECRET, body),
      ...opts.headers,
    },
  };
}

describe("POST /webhooks/github", () => {
  it("repairs revocation on signed redelivery after a legacy worker ignored privacy", async () => {
    const app = await setup().appPromise;
    const id = "route-test-legacy";
    const repo = 7400202;
    try {
      await pool.query("INSERT INTO repositories (github_id, owner, name, widget_enabled) VALUES ($1, 'legacy', 'privacy', TRUE)", [repo]);
      await pool.query("INSERT INTO webhook_deliveries (delivery_id, event, processed_at, outcome) VALUES ($1, 'repository', now(), 'ignored')", [id]);
      const res = await app.inject(request({ id, event: "repository", body: { repository: { id: repo, private: true } } }));
      expect(res.statusCode).toBeLessThan(300);
      // A second redelivery must preserve the repaired outcome without processing stats again.
      await app.inject(request({ id, event: "repository", body: { repository: { id: repo, private: true } } }));
      const repaired = await pool.query("SELECT outcome FROM webhook_deliveries WHERE delivery_id = $1", [id]);
      expect(repaired.rows[0].outcome).toBe("disabled private widget");
      expect((await app.inject("/widget/legacy/privacy.svg")).statusCode).toBe(404);
    } finally {
      await app.close();
      await pool.query("DELETE FROM repositories WHERE github_id = $1", [repo]);
      await pool.query("DELETE FROM repository_widget_visibility WHERE repository_github_id = $1", [repo]);
    }
  });

  it("keeps PR source and sensitive titles out of the webhook queue", async () => {
    const { queued, appPromise } = setup();
    const app = await appPromise;
    try {
      const title = "gh" + "p_" + "a".repeat(36);
      const event = pullRequestEvent({ title, headRef: title, defaultBranch: title });
      const body = { ...event, pull_request: { ...event.pull_request, body: "private excerpt" } };
      await app.inject(request({ id: "route-test-source", event: "pull_request", body }));
      expect(queued[0].payload).toMatchObject({ pull_request: { id: event.pull_request.id, title: "[redacted]" } });
      expect(JSON.stringify(queued).includes(title)).toBe(false);
      expect(JSON.stringify(queued)).not.toContain("private excerpt");
      const ordinary = pullRequestEvent({ headRef: "private-topic", defaultBranch: "private-default" });
      await app.inject(request({ id: "route-test-refs", event: "pull_request", body: ordinary }));
      expect(JSON.stringify(queued[1])).not.toContain("private-");
    } finally {
      await app.close();
    }
  });

  it("queues a correctly signed webhook and answers 202", async () => {
    const { queued, appPromise } = setup();
    const app = await appPromise;
    const res = await app.inject(request({ id: "route-test-1" }));
    expect(res.statusCode).toBe(202);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ deliveryId: "route-test-1", event: "fork" });

    const { rows } = await pool.query("SELECT event, action, processed_at FROM webhook_deliveries WHERE delivery_id = 'route-test-1'");
    expect(rows[0]).toMatchObject({ event: "fork", action: "created", processed_at: null });
    await app.close();
  });

  it("rejects a wrong signature with 401 and queues nothing", async () => {
    const { queued, appPromise } = setup();
    const app = await appPromise;
    const res = await app.inject(request({ id: "route-test-2", signWith: "someone-elses-secret" }));
    expect(res.statusCode).toBe(401);
    expect(queued).toHaveLength(0);
    const { rows } = await pool.query("SELECT 1 FROM webhook_deliveries WHERE delivery_id = 'route-test-2'");
    expect(rows).toHaveLength(0); // unverified requests leave no trace
    await app.close();
  });

  it("rejects a request with no signature at all", async () => {
    const { appPromise } = setup();
    const app = await appPromise;
    const req = request({ id: "route-test-3" });
    delete (req.headers as Record<string, string>)["x-hub-signature-256"];
    expect((await app.inject(req)).statusCode).toBe(401);
    await app.close();
  });

  it("rejects a non-JSON webhook before signature processing", async () => {
    const { queued, appPromise } = setup();
    const app = await appPromise;
    try {
      const response = await app.inject(request({
        id: "route-test-text",
        headers: { "content-type": "text/plain" },
      }));
      expect(response.statusCode).toBe(415);
      expect(queued).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("fails closed with 503 when no secret is configured", async () => {
    const { queued, appPromise } = setup({ secret: undefined });
    const app = await appPromise;
    const res = await app.inject(request({ id: "route-test-4" }));
    expect(res.statusCode).toBe(503);
    expect(queued).toHaveLength(0);
    await app.close();
  });

  it("answers ping with pong and does not queue it", async () => {
    const { queued, appPromise } = setup();
    const app = await appPromise;
    const res = await app.inject(request({ id: "route-test-5", event: "ping", body: { zen: "Keep it logically awesome." } }));
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("pong");
    expect(queued).toHaveLength(0);
    await app.close();
  });

  it("ignores a repeated delivery id (deduplication)", async () => {
    const { queued, appPromise } = setup();
    const app = await appPromise;
    expect((await app.inject(request({ id: "route-test-6" }))).statusCode).toBe(202);
    const second = await app.inject(request({ id: "route-test-6" }));
    expect(second.statusCode).toBe(200);
    expect(second.json().status).toBe("duplicate");
    expect(queued).toHaveLength(1);
    await app.close();
  });

  it("keeps an unacknowledged delivery eligible for redelivery when queueing fails", async () => {
    let failNext = true;
    const queued: WebhookJob[] = [];
    const { appPromise } = setup({
      enqueue: async (job) => {
        if (failNext) throw new Error("redis is down");
        queued.push(job);
      },
    });
    const app = await appPromise;
    expect((await app.inject(request({ id: "route-test-7" }))).statusCode).toBe(500);

    failNext = false; // Redeliver the same GitHub delivery ID.
    expect((await app.inject(request({ id: "route-test-7" }))).statusCode).toBe(202);
    expect(queued).toHaveLength(1);
    await app.close();
  });

  // Read the receipt counters an operator would see for one delivery.
  const receipts = async (id: string) => (await pool.query(
    "SELECT accepted_receipts, duplicate_receipts FROM webhook_deliveries WHERE delivery_id = $1", [id])).rows[0];

  it("counts every accepted receipt, including simultaneous ones", async () => {
    // Hold the queue until all three requests have passed the duplicate check.
    let waiting = 0;
    let release!: () => void;
    const allWaiting = new Promise<void>((resolve) => { release = resolve; });
    const { appPromise } = setup({ enqueue: async () => { if (++waiting === 3) release(); await allWaiting; } });
    const app = await appPromise;
    const responses = await Promise.all([1, 2, 3].map(() => app.inject(request({ id: "route-test-count" }))));
    expect(responses.map((r) => r.statusCode)).toEqual([202, 202, 202]);
    expect(await receipts("route-test-count")).toEqual({ accepted_receipts: 3, duplicate_receipts: 2 });
    expect((await app.inject(request({ id: "route-test-count" }))).json()).toEqual({ status: "duplicate" });
    expect(await receipts("route-test-count")).toEqual({ accepted_receipts: 4, duplicate_receipts: 3 });
    await app.close();
  });

  it("does not count a receipt that Redis never acknowledged", async () => {
    let redisUp = false;
    const { appPromise } = setup({ enqueue: async () => { if (!redisUp) throw new Error("redis is down"); } });
    const app = await appPromise;
    expect((await app.inject(request({ id: "route-test-unacked" }))).statusCode).toBe(500);
    expect(await receipts("route-test-unacked")).toEqual({ accepted_receipts: 0, duplicate_receipts: 0 });
    redisUp = true;
    expect((await app.inject(request({ id: "route-test-unacked" }))).statusCode).toBe(202);
    expect((await app.inject(request({ id: "route-test-unacked" }))).statusCode).toBe(200);
    expect(await receipts("route-test-unacked")).toEqual({ accepted_receipts: 2, duplicate_receipts: 1 });
    await app.close();
  });

  it("counts repeat private-repository receipts without queueing them", async () => {
    const { appPromise, queued } = setup();
    const app = await appPromise;
    const body = { repository: { id: 7400203, private: true } };
    try {
      for (let i = 0; i < 3; i++) await app.inject(request({ id: "route-test-private", event: "repository", body }));
      expect(await receipts("route-test-private")).toEqual({ accepted_receipts: 3, duplicate_receipts: 2 });
      expect(queued).toHaveLength(0);
    } finally {
      await app.close();
      await pool.query("DELETE FROM repository_widget_visibility WHERE repository_github_id = 7400203");
    }
  });

  it("rejects bad JSON and missing headers with 400", async () => {
    const { appPromise } = setup();
    const app = await appPromise;

    const badBody = "{not json";
    const badSignature = await app.inject({
      ...request({ id: "route-test-8" }),
      payload: badBody,
    });
    expect(badSignature.statusCode).toBe(401);
    const res = await app.inject({
      ...request({ id: "route-test-8" }),
      payload: badBody,
      headers: { ...request({ id: "route-test-8" }).headers, "x-hub-signature-256": sign(SECRET, badBody) },
    });
    expect(res.statusCode).toBe(400);

    const noDelivery = request({ id: "x" });
    delete (noDelivery.headers as Record<string, string>)["x-github-delivery"];
    expect((await app.inject(noDelivery)).statusCode).toBe(400);
    await app.close();
  });

  it("does NOT leak the raw-body parser to other routes (encapsulation)", async () => {
    const { appPromise } = setup();
    const app = await appPromise;
    // A route added at the top level should still get normally parsed JSON.
    app.post("/echo", async (req) => ({ type: typeof req.body, value: req.body }));
    const res = await app.inject({
      method: "POST",
      url: "/echo",
      payload: { a: 1 },
    });
    expect(res.json()).toEqual({ type: "object", value: { a: 1 } });
    await app.close();
  });
});
