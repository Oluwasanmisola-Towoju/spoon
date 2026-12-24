import pg from "pg";
import { beforeAll, afterAll, afterEach, describe, it, expect } from "vitest";
import { env } from "../src/config/env.js";
import { migrate } from "../src/db/migrate.js";
import { PermanentWebhookError, processWebhook, webhookJobPayload } from "../src/services/webhook-handlers.js";
import { getWidgetData, getPublicWidgetSvg } from "../src/services/widget-data.js";
import { DEMO_REPO, forkEvent, pullRequestEvent } from "./fixtures/webhook.js";

const pool = new pg.Pool({ connectionString: env.DATABASE_URL });

beforeAll(async () => {
  await migrate(pool);
});
// Deleting the repo cascades to its forks and pull requests.
afterEach(async () => {
  await pool.query("DELETE FROM pr_advisory_observations WHERE github_id = 7300001");
  await pool.query("DELETE FROM repositories WHERE github_id = $1", [DEMO_REPO.id]);
  await pool.query("DELETE FROM repository_widget_visibility WHERE repository_github_id = $1", [DEMO_REPO.id]);
  await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id LIKE 'handler-test-%'");
});
afterAll(async () => {
  await pool.end();
});

let counter = 0;
// Run an event through the same function the worker uses.
async function run(event: string, payload: unknown) {
  const deliveryId = `handler-test-${++counter}`;
  await pool.query("INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, $2)", [deliveryId, event]);
  const outcome = await processWebhook(pool, { deliveryId, event, payload });
  return { outcome, deliveryId };
}

const prState = async () =>
  (await pool.query("SELECT state, merged_at, title, forker_id FROM pull_requests WHERE github_id = 7300001")).rows[0];

describe("fork events", () => {
  it("keeps the newer address when an old unfiltered job finishes last", async () => {
    const deliveryId = "handler-test-rename";
    await pool.query("INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, 'fork')", [deliveryId]);
    await run("fork", forkEvent({ repo: { ...DEMO_REPO, name: "renamed" } }));
    await processWebhook(pool, { deliveryId, event: "fork", payload: forkEvent() });
    const { rows } = await pool.query("SELECT name FROM repositories WHERE github_id = $1", [DEMO_REPO.id]);
    expect(rows[0].name).toBe("renamed");
  });

  it("protects an address that an older release stored after a rollback", async () => {
    const deliveryId = "handler-test-rollback";
    await run("fork", forkEvent());
    await pool.query("INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, 'fork')", [deliveryId]);
    // The older release renames without knowing about slug_observed_at.
    await pool.query("UPDATE repositories SET name = 'renamed' WHERE github_id = $1", [DEMO_REPO.id]);
    await processWebhook(pool, { deliveryId, event: "fork", payload: forkEvent() });
    const { rows } = await pool.query("SELECT name FROM repositories WHERE github_id = $1", [DEMO_REPO.id]);
    expect(rows[0].name).toBe("renamed");
  });

  it.each(["older", "newer", "equal"])("orders a queued real slug against a holder with %s timing", async order => {
    const deliveryId = "handler-test-real";
    const holder = 7499883;
    try {
      // Give the competing repository an observation relative to the original delivery receipt.
      await pool.query("INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, 'fork')", [deliveryId]);
      await pool.query(`INSERT INTO repositories (github_id, owner, name, slug_observed_at)
        SELECT $1, $2, $3, received_at + $4::interval FROM webhook_deliveries WHERE delivery_id = $5`,
        [holder, DEMO_REPO.owner, DEMO_REPO.name, order === "older" ? "-1 second" : order === "newer" ? "1 second" : "0", deliveryId]);
      await processWebhook(pool, { deliveryId, event: "fork", payload: forkEvent() });
      const { rows } = await pool.query("SELECT github_id, name FROM repositories WHERE github_id = ANY($1)", [[holder, DEMO_REPO.id]]);
      expect(rows.find(row => Number(row.github_id) === holder)?.name).toBe(order === "older" ? undefined : DEMO_REPO.name);
      expect(rows.find(row => Number(row.github_id) === DEMO_REPO.id).name)
        .toBe(order === "older" ? DEMO_REPO.name : `[redacted-${DEMO_REPO.id}]`);
    } finally {
      await pool.query("DELETE FROM repositories WHERE github_id = $1", [holder]);
    }
  });

  it("serializes concurrent claims for an initially unoccupied address", async () => {
    const successor = 7499883;
    try {
      // Guarantee receipt order independently of which worker reaches the slug first.
      await pool.query(`INSERT INTO webhook_deliveries (delivery_id, event, received_at)
        VALUES ('handler-test-first', 'fork', now() - interval '1 second'), ('handler-test-next', 'fork', now())`);
      const results = await Promise.allSettled([
        processWebhook(pool, { deliveryId: "handler-test-first", event: "fork", payload: forkEvent() }),
        processWebhook(pool, { deliveryId: "handler-test-next", event: "fork",
          payload: forkEvent({ repo: { ...DEMO_REPO, id: successor }, forkId: 7200002 }) }),
      ]);
      expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
      const { rows } = await pool.query("SELECT github_id FROM repositories WHERE owner = $1 AND name = $2",
        [DEMO_REPO.owner, DEMO_REPO.name]);
      expect(Number(rows[0].github_id)).toBe(successor);
    } finally {
      await pool.query("DELETE FROM repositories WHERE github_id = $1", [successor]);
    }
  });

  it("preserves a synced successor when a filtered delivery waits in the queue", async () => {
    const name = "gh" + "p_" + "a".repeat(36);
    const deliveryId = "handler-test-delayed";
    const successor = 7499883;
    try {
      await pool.query("INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, 'fork')", [deliveryId]);
      await pool.query("INSERT INTO repositories (github_id, owner, name) VALUES ($1,$2,$3)", [successor, DEMO_REPO.owner, name]);
      const payload = webhookJobPayload("fork", forkEvent({ repo: { ...DEMO_REPO, name } }));
      await processWebhook(pool, { deliveryId, event: "fork", payload });
      expect((await pool.query("SELECT 1 FROM repositories WHERE github_id = $1", [successor])).rowCount).toBe(1);
    } finally {
      await pool.query("DELETE FROM repositories WHERE github_id = $1", [successor]);
    }
  });

  it.each(["fork", "pull_request"])("keeps the synced slug and reclaims it on a filtered %s", async event => {
    const name = "gh" + "p_" + "a".repeat(36);
    const successor = 7499883;
    const deliver = async (id: number) => {
      const repo = { ...DEMO_REPO, id, name };
      const job = webhookJobPayload(event, event === "fork" ? forkEvent({ repo }) : pullRequestEvent({ repo }));
      expect(JSON.stringify(job).includes(name)).toBe(false);
      await run(event, job);
    };
    try {
      // A verified public sync has already enabled the card under its canonical name.
      await pool.query("INSERT INTO repositories (github_id, owner, name, widget_enabled) VALUES ($1,$2,$3,TRUE)",
        [DEMO_REPO.id, DEMO_REPO.owner, name]);
      await deliver(DEMO_REPO.id);
      expect(Boolean(await getWidgetData(pool, DEMO_REPO.owner, name))).toBe(true);
      await deliver(successor);
      expect(Boolean(await getWidgetData(pool, DEMO_REPO.owner, name))).toBe(false);
      expect((await pool.query("SELECT 1 FROM repositories WHERE github_id = $1", [DEMO_REPO.id])).rowCount).toBe(0);
    } finally {
      await pool.query("DELETE FROM repositories WHERE github_id = $1", [successor]);
    }
  });

  it("retires the former widget URL when the same repository moves to a filtered slug", async () => {
    await run("fork", forkEvent());
    await pool.query("UPDATE repositories SET widget_enabled = TRUE WHERE github_id = $1", [DEMO_REPO.id]);
    const repo = { ...DEMO_REPO, name: "gh" + "p_" + "b".repeat(36) };
    await run("fork", webhookJobPayload("fork", forkEvent({ repo })));
    expect(await getWidgetData(pool, DEMO_REPO.owner, DEMO_REPO.name)).toBeNull();
  });

  it("preserves separate repositories when both names require redaction", async () => {
    const first = { ...DEMO_REPO, name: "gh" + "p_" + "a".repeat(36) };
    const second = { ...DEMO_REPO, id: 7499882, name: "gh" + "p_" + "b".repeat(36) };
    try {
      await run("fork", webhookJobPayload("fork", forkEvent({ repo: first })));
      await run("pull_request", webhookJobPayload("pull_request", pullRequestEvent({ repo: second })));
      const rows = await pool.query("SELECT name FROM repositories WHERE github_id = ANY($1)", [[first.id, second.id]]);
      expect(rows.rowCount).toBe(2);
      expect(rows.rows.some(row => row.name === first.name || row.name === second.name)).toBe(false);
    } finally {
      await pool.query("DELETE FROM repositories WHERE github_id = $1", [second.id]);
    }
  });

  it("records a queued delivery even if the receiver did not retain its row", async () => {
    const job = { deliveryId: "handler-test-no-row", event: "fork", payload: forkEvent() };
    await processWebhook(pool, job);
    await processWebhook(pool, job);
    const { rows } = await pool.query("SELECT outcome FROM webhook_deliveries WHERE delivery_id = $1", [job.deliveryId]);
    expect(rows).toEqual([{ outcome: "stored fork" }]);
  });

  it("revokes an existing widget even when private fork stats are incomplete", async () => {
    await run("fork", forkEvent());
    await pool.query("UPDATE repositories SET widget_enabled = TRUE WHERE github_id = $1", [DEMO_REPO.id]);
    await run("fork", { repository: { id: DEMO_REPO.id, private: true } });
    await expect(getPublicWidgetSvg(pool, {
      cache: { get: (_key, load) => load() },
      avatars: { getMany: async () => new Map() },
    }, DEMO_REPO.owner, DEMO_REPO.name, "dark")).rejects.toMatchObject({ statusCode: 404 });
  });
  it("stores the repo, the person and the fork, and the widget shows them", async () => {
    const { outcome, deliveryId } = await run("fork", forkEvent());
    expect(outcome).toBe("stored fork");

    const widget = await getWidgetData(pool, DEMO_REPO.owner, DEMO_REPO.name);
    expect(widget?.forkCount).toBe(12); // taken from the payload's forks_count
    expect(widget?.topForkers).toEqual([{ login: "new-forker", mergedPrCount: 0 }]);

    // the delivery log records what happened
    const log = await pool.query("SELECT outcome, processed_at FROM webhook_deliveries WHERE delivery_id = $1", [deliveryId]);
    expect(log.rows[0].outcome).toBe("stored fork");
    expect(log.rows[0].processed_at).not.toBeNull();
  });

  it("is safe to process twice", async () => {
    await run("fork", forkEvent());
    await run("fork", forkEvent());
    const { rows } = await pool.query("SELECT count(*) AS n FROM forks WHERE github_id = 7200001");
    expect(Number(rows[0].n)).toBe(1);
  });

  it("rolls back fork stats when it cannot mark that delivery as processed", async () => {
    const deliveryId = "handler-test-atomic";
    await pool.query("INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, 'fork')", [deliveryId]);
    // Fail only this delivery's completion write, after the handler has attempted its stats updates.
    await pool.query(`ALTER TABLE webhook_deliveries ADD CONSTRAINT test_atomic_delivery
      CHECK (delivery_id <> 'handler-test-atomic' OR processed_at IS NULL)`);
    try {
      await expect(processWebhook(pool, { deliveryId, event: "fork", payload: forkEvent() })).rejects.toThrow("test_atomic_delivery");
      expect(await getWidgetData(pool, DEMO_REPO.owner, DEMO_REPO.name)).toBeNull();
    } finally {
      await pool.query("ALTER TABLE webhook_deliveries DROP CONSTRAINT test_atomic_delivery");
    }
  });

  it("orders integer Unix seconds alongside ISO fork timestamps", async () => {
    const event = forkEvent();
    await run("fork", { ...event, forkee: { ...event.forkee, created_at: 1767225600 } });
    await run("fork", forkEvent({ createdAt: "2025-12-31T23:59:59Z", repo: { ...DEMO_REPO, forksCount: 5 } }));
    expect((await getWidgetData(pool, DEMO_REPO.owner, DEMO_REPO.name))?.forkCount).toBe(12);
  });

  it("keeps the higher fork count within the same GitHub timestamp second", async () => {
    await run("fork", forkEvent({ createdAt: "2026-04-01T00:00:00.832141Z" }));
    await run("fork", forkEvent({ createdAt: "2026-04-01T00:00:00Z", repo: { ...DEMO_REPO, forksCount: 15 } }));
    expect((await getWidgetData(pool, DEMO_REPO.owner, DEMO_REPO.name))?.forkCount).toBe(15);
  });

  it("stores a late fork without restoring its older repository total", async () => {
    // Both forks are real. The older payload includes a snapshot from before the newer fork.
    await run("fork", forkEvent({ repo: { ...DEMO_REPO, forksCount: 14 }, createdAt: "2026-04-02T00:00:00Z" }));
    await run("fork", forkEvent({
      repo: { ...DEMO_REPO, forksCount: 13 }, forkId: 7200002, forkerId: 7100002, forkerLogin: "earlier-forker",
      createdAt: "2026-04-01T00:00:00Z",
    }));
    const widget = await getWidgetData(pool, DEMO_REPO.owner, DEMO_REPO.name);
    expect(widget?.forkCount).toBe(14);
    expect(widget?.topForkers.map((forker) => forker.login)).toEqual(["earlier-forker", "new-forker"]);
  });
});

describe("pull_request events", () => {
  it("credits the known author from a delayed opening after a deleted-author merge", async () => {
    await run("fork", forkEvent());
    await run("pull_request", pullRequestEvent({ action: "closed", merged: true, deletedAuthor: true }));
    expect((await prState()).forker_id).toBeNull();
    const delayed = pullRequestEvent({ title: "older opening", updatedAt: "2026-03-01T00:00:00Z" });
    await run("pull_request", webhookJobPayload("pull_request", delayed));
    expect((await prState()).forker_id).not.toBeNull();
    const widget = await getWidgetData(pool, DEMO_REPO.owner, DEMO_REPO.name);
    expect(widget?.topForkers[0]).toEqual({ login: "new-forker", mergedPrCount: 1 });
    expect(await prState()).toMatchObject({ state: "merged", title: "Add a feature" });
  });

  it("tracks a PR from opened to merged", async () => {
    await run("fork", forkEvent());
    await run("pull_request", pullRequestEvent({ action: "opened" }));
    expect((await prState()).state).toBe("open");

    await run("pull_request", pullRequestEvent({ action: "closed", merged: true, updatedAt: "2026-04-02T00:00:00Z" }));
    expect((await prState()).state).toBe("merged");

    const widget = await getWidgetData(pool, DEMO_REPO.owner, DEMO_REPO.name);
    expect(widget?.mergedPrTotal).toBe(1);
    expect(widget?.topForkers[0]).toEqual({ login: "new-forker", mergedPrCount: 1 });
  });

  it("does not let an OLDER event overwrite a NEWER one (out-of-order delivery)", async () => {
    // The "merged" event is processed first...
    await run("pull_request", pullRequestEvent({ action: "closed", merged: true, updatedAt: "2026-04-02T00:00:00Z" }));
    // ...then the "opened" event from before it arrives late.
    await run("pull_request", pullRequestEvent({ action: "opened", title: "STALE TITLE", updatedAt: "2026-04-01T00:00:00Z" }));
    const pr = await prState();
    expect(pr.state).toBe("merged");
    expect(pr.title).not.toBe("STALE TITLE");
  });

  it("records a PR that was closed without merging as closed", async () => {
    await run("pull_request", pullRequestEvent({ action: "closed", closed: true, updatedAt: "2026-04-02T00:00:00Z" }));
    expect((await prState()).state).toBe("closed");
  });

  it("keeps PRs whose fork was deleted", async () => {
    const { outcome } = await run("pull_request", pullRequestEvent({ deletedFork: true }));
    expect(outcome).toBe("stored pull request");
  });

  it("ignores PRs from branches inside the same repo", async () => {
    const { outcome } = await run("pull_request", pullRequestEvent({ fromFork: false }));
    expect(outcome).toBe("ignored: not from a fork");
    expect(await prState()).toBeUndefined();
  });

  it("ignores PRs whose author account was deleted", async () => {
    const { outcome } = await run("pull_request", pullRequestEvent({ deletedAuthor: true }));
    expect(outcome).toBe("ignored: author account was deleted");
  });

  it("ignores actions that cannot change what we store", async () => {
    const { outcome } = await run("pull_request", pullRequestEvent({ action: "labeled" }));
    expect(outcome).toContain("not tracked");
    expect(await prState()).toBeUndefined();
  });
});

describe("other cases", () => {
  it("ignores events we don't handle instead of failing", async () => {
    const { outcome } = await run("star", { action: "created" });
    expect(outcome).toContain("not handled");
  });

  it("throws a PERMANENT error for a malformed payload, so it won't be retried", async () => {
    await expect(run("fork", { forkee: "nonsense" })).rejects.toBeInstanceOf(PermanentWebhookError);
  });
});
