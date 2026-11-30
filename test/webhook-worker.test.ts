import { randomUUID } from "node:crypto";
import pg from "pg";
import { Redis } from "ioredis";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { env } from "../src/config/env.js";
import { migrate } from "../src/db/migrate.js";
import { createWebhookQueue } from "../src/queue/webhook-queue.js";
import { createWebhookWorker } from "../src/workers/webhook-worker.js";
import { DEMO_REPO, forkEvent } from "./fixtures/webhook.js";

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

describe.skipIf(!up)("queue -> worker -> database", () => {
  // A unique queue name per run, so leftover jobs from other runs can't interfere.
  const queueName = `test-${randomUUID()}`;
  const queue = createWebhookQueue(env.REDIS_URL, queueName);
  const { close } = createWebhookWorker(pool, env.REDIS_URL, { queueName });

  beforeAll(async () => {
    await migrate(pool);
  });
  afterAll(async () => {
    await close();
    await queue.close();
    await pool.query("DELETE FROM repositories WHERE github_id = $1", [DEMO_REPO.id]);
    await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id LIKE 'worker-test-%'");
    await pool.end();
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
});