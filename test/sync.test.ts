import pg from "pg";
import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect } from "vitest";
import { env } from "../src/config/env.js";
import { buildApp } from "../src/app.js";
import { RepoNotFoundError } from "../src/services/github.js";
import { migrate } from "../src/db/migrate.js";
import { SyncConflictError, syncRepository } from "../src/services/sync.js";
import { processWebhook, webhookJobPayload } from "../src/services/webhook-handlers.js";
import { getWidgetData } from "../src/services/widget-data.js";
import { forkEvent, pullRequestEvent } from "./fixtures/webhook.js";
import type { Fetched, GitHubClient, GitHubFork, GitHubPullRequest, GitHubRepo } from "../src/types/github.js";

const pool = new pg.Pool({ connectionString: env.DATABASE_URL });

// test data uses its own owner and high ids so it can never touch the seed data.
const OWNER = "sync-test";
const REPO_ID = 9_000_001;

beforeAll(async () => {
  await migrate(pool);
});

// Wipe whatever a test created. Deleting the repo cascades to forks and PRs.
afterEach(async () => {
  await pool.query("DELETE FROM pr_advisory_observations WHERE github_id BETWEEN 9300001 AND 9300003");
  await pool.query("DELETE FROM repositories WHERE lower(owner) = lower($1)", [OWNER]);
  await pool.query("DELETE FROM repository_widget_visibility WHERE repository_github_id = ANY($1)", [[REPO_ID, REPO_ID + 1]]);
});

afterAll(async () => {
  await pool.end();
});

// ---- helpers: build a fake GitHubClient from plain data ----
const person = (id: number, login: string) => ({ id: 9_100_000 + id, login, avatarUrl: null });
const fork = (n: number): GitHubFork => ({
  id: 9_200_000 + n,
  createdAt: "2026-01-01T00:00:00Z",
  owner: person(n, `forker${n}`),
});
const pullRequest = (n: number, by: number, state: GitHubPullRequest["state"]): GitHubPullRequest => ({
  id: 9_300_000 + n,
  number: n,
  title: `PR ${n}`,
  state,
  mergedAt: state === "merged" ? "2026-03-01T00:00:00Z" : null,
  createdAt: "2026-02-01T00:00:00Z",
  updatedAt: state === "merged" ? "2026-03-01T00:00:00Z" : "2026-02-01T00:00:00Z",
  author: person(by, `forker${by}`),
});

function fakeClient(opts: {
  repo?: Partial<GitHubRepo>;
  forks: GitHubFork[];
  prs: GitHubPullRequest[];
  forksComplete?: boolean;
}): GitHubClient {
  const repo: GitHubRepo = { id: REPO_ID, owner: OWNER, name: "demo", forksCount: opts.forks.length, private: false, ...opts.repo };
  return {
    getRepo: async () => repo,
    listForks: async (): Promise<Fetched<GitHubFork>> => ({
      items: opts.forks,
      complete: opts.forksComplete ?? true,
    }),
    listForkPullRequests: async (): Promise<Fetched<GitHubPullRequest>> => ({ items: opts.prs, complete: true }),
  };
}

const count = async (table: string) =>
  Number(
    (
      await pool.query(
        `SELECT count(*) AS n FROM ${table} t JOIN repositories r ON r.id = t.repository_id WHERE r.github_id = $1`,
        [REPO_ID]
      )
    ).rows[0].n
  );

describe("syncRepository", () => {
  it("credits a merged PR when sync finds its previously deleted author", async () => {
    const pr = pullRequest(1, 1, "open");
    const deliveryId = "sync-test-deleted-author";
    try {
      await processWebhook(pool, { deliveryId, event: "pull_request", payload: pullRequestEvent({
        repo: { id: REPO_ID, owner: OWNER, name: "demo" }, prId: pr.id, action: "closed", merged: true, deletedAuthor: true,
      }) });
      await syncRepository(pool, fakeClient({ forks: [fork(1)], prs: [pr] }), OWNER, "demo");
      expect((await getWidgetData(pool, OWNER, "demo"))?.topForkers[0]?.mergedPrCount).toBe(1);
    } finally {
      await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id = $1", [deliveryId]);
    }
  });

  it("keeps a verified public widget online after a delayed older private event", async () => {
    const deliveryId = "sync-test-old-private";
    const app = await buildApp();
    try {
      await syncRepository(pool, fakeClient({ forks: [], prs: [] }), OWNER, "demo");
      const outcome = await processWebhook(pool, { deliveryId, event: "repository", payload: {
        action: "privatized", repository: { id: REPO_ID, private: true, updated_at: "2020-01-01T00:00:00Z" },
      } });
      expect(outcome).toBe("ignored: superseded private observation");
      expect((await app.inject(`/widget/${OWNER}/demo.svg`)).statusCode).toBe(200);
    } finally {
      await app.close();
      await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id = $1", [deliveryId]);
    }
  });

  it("hides a previously public widget if GitHub can no longer find the repository", async () => {
    const client = fakeClient({ forks: [fork(1)], prs: [] });
    const app = await buildApp();
    try {
      await syncRepository(pool, client, OWNER, "demo");
      client.getRepo = async () => { throw new RepoNotFoundError(OWNER, "demo"); };
      await expect(syncRepository(pool, client, OWNER, "demo")).rejects.toBeInstanceOf(RepoNotFoundError);
      expect((await app.inject(`/widget/${OWNER}/demo.svg`)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
  it("serves a public backfill at the embed URL and hides it if GitHub reports the repo is private", async () => {
    // A private result must stop the backfill before any fork or PR requests.
    const publicRepo = fakeClient({ forks: [fork(1)], prs: [pullRequest(1, 1, "merged")] });
    const privateRepo: GitHubClient = {
      getRepo: async () => ({ ...await publicRepo.getRepo(OWNER, "demo"), id: REPO_ID + 1, private: true }),
      listForks: async () => { throw new Error("private fork list requested"); },
      listForkPullRequests: async () => { throw new Error("private PR list requested"); },
    };
    const app = await buildApp();
    const url = `/widget/${OWNER}/demo.svg`;
    try {
      await syncRepository(pool, publicRepo, OWNER, "demo");
      const card = await app.inject(url);
      expect(card.statusCode).toBe(200);
      expect(card.body).toContain("forker1");
      await expect(syncRepository(pool, privateRepo, OWNER, "demo")).rejects.toBeInstanceOf(RepoNotFoundError);
      expect((await app.inject(url)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("keeps the old slug disabled when a private successor interrupts an older public sync", async () => {
    const publicRepo = fakeClient({ forks: [], prs: [] });
    const privateRepo = fakeClient({ repo: { id: REPO_ID + 1, private: true }, forks: [], prs: [] });
    await syncRepository(pool, publicRepo, OWNER, "demo");
    publicRepo.listForks = async () => {
      await expect(syncRepository(pool, privateRepo, OWNER, "demo")).rejects.toBeInstanceOf(RepoNotFoundError);
      return { items: [], complete: true };
    };
    await expect(syncRepository(pool, publicRepo, OWNER, "demo")).rejects.toBeInstanceOf(RepoNotFoundError);
  });

  it("stores forks, people and PRs, and the widget reads them", async () => {
    const client = fakeClient({
      repo: { forksCount: 250 }, // GitHub says 250 even though we only hold 3
      forks: [fork(1), fork(2), fork(3)],
      prs: [pullRequest(1, 1, "merged"), pullRequest(2, 1, "merged"), pullRequest(3, 2, "open")],
    });

    const summary = await syncRepository(pool, client, OWNER, "demo");
    expect(summary).toMatchObject({ forks: 3, forkers: 3, pullRequests: 3, mergedPullRequests: 2, complete: true });

    const widget = await getWidgetData(pool, OWNER, "demo");
    expect(widget?.forkCount).toBe(250); // GitHub's total beats our row count
    expect(widget?.mergedPrTotal).toBe(2);
    expect(widget?.topForkers[0]).toEqual({ login: "forker1", mergedPrCount: 2 });
  });

  it("is idempotent: syncing twice creates no duplicates", async () => {
    const client = fakeClient({ forks: [fork(1), fork(2)], prs: [pullRequest(1, 1, "merged")] });
    await syncRepository(pool, client, OWNER, "demo");
    await syncRepository(pool, client, OWNER, "demo");
    expect(await count("forks")).toBe(2);
    expect(await count("pull_requests")).toBe(1);
  });

  it("updates a PR when its state changes between syncs", async () => {
    await syncRepository(pool, fakeClient({ forks: [fork(1)], prs: [pullRequest(1, 1, "open")] }), OWNER, "demo");
    await syncRepository(pool, fakeClient({ forks: [fork(1)], prs: [pullRequest(1, 1, "merged")] }), OWNER, "demo");
    const { rows } = await pool.query("SELECT state, merged_at FROM pull_requests WHERE github_id = $1", [9_300_001]);
    expect(rows[0].state).toBe("merged");
    expect(rows[0].merged_at).not.toBeNull();
  });

  it("removes forks deleted on GitHub, but only when the fork list was complete", async () => {
    await syncRepository(pool, fakeClient({ forks: [fork(1), fork(2)], prs: [] }), OWNER, "demo");

    // Capped list that happens to lack fork 2: we must NOT delete it.
    await syncRepository(pool, fakeClient({ forks: [fork(1)], prs: [], forksComplete: false }), OWNER, "demo");
    expect(await count("forks")).toBe(2);

    // Complete list without fork 2: now it really is gone.
    await syncRepository(pool, fakeClient({ forks: [fork(1)], prs: [] }), OWNER, "demo");
    expect(await count("forks")).toBe(1);
  });

  it("preserves a fork delivered during a complete listing that does not contain it", async () => {
    const client = fakeClient({ forks: [fork(1)], prs: [] });
    const listForks = client.listForks;
    const deliveryId = "sync-test-live-fork";
    client.listForks = async (...args) => {
      await processWebhook(pool, { deliveryId, event: "fork", payload: forkEvent({
        repo: { id: REPO_ID, owner: OWNER, name: "demo", forksCount: 2 },
        forkId: 9_200_002, forkerId: 9_100_002, forkerLogin: "live-forker",
      }) });
      return listForks(...args);
    };
    try {
      await syncRepository(pool, client, OWNER, "demo");
      expect((await getWidgetData(pool, OWNER, "demo"))?.topForkers.map(({ login }) => login))
        .toEqual(["forker1", "live-forker"]);
    } finally {
      await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id = $1", [deliveryId]);
    }
  });

  it("replaces a stale row that holds the same owner/name under a different GitHub id", async () => {
    await pool.query("INSERT INTO repositories (github_id, owner, name) VALUES (9000999, $1, 'demo')", [OWNER]);
    await syncRepository(pool, fakeClient({ forks: [fork(1)], prs: [] }), OWNER, "demo");
    const { rows } = await pool.query("SELECT github_id FROM repositories WHERE lower(owner) = lower($1)", [OWNER]);
    expect(rows.map((r) => Number(r.github_id))).toEqual([REPO_ID]);
  });

  describe("when a filtered webhook lands during the sync", () => {
    // This name looks like a credential, so the webhook can only store a placeholder for it.
    const name = "gh" + "p_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const deliveryId = "sync-test-filtered";
    const renamed = () => processWebhook(pool, { deliveryId, event: "fork", payload: webhookJobPayload("fork", forkEvent({
      repo: { id: REPO_ID, owner: OWNER, name, forksCount: 1 }, forkId: 9_200_001, forkerId: 9_100_001, forkerLogin: "forker1",
    })) });
    const stored = async () => (await pool.query("SELECT name, widget_enabled FROM repositories WHERE github_id = $1", [REPO_ID])).rows[0];
    beforeEach(async () => { await syncRepository(pool, fakeClient({ forks: [], prs: [] }), OWNER, "demo"); });
    afterEach(async () => { await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id = $1", [deliveryId]); });

    it("restores the address that GitHub confirmed afterwards", async () => {
      const client = fakeClient({ repo: { name }, forks: [fork(1)], prs: [] });
      client.listForks = async () => { await renamed(); return { items: [fork(1)], complete: true }; };
      expect((await syncRepository(pool, client, OWNER, name)).repository).toBe(`${OWNER}/${name}`);
      expect(await stored()).toEqual({ name, widget_enabled: true });
    });

    it("asks for another run instead of reporting an address it did not publish", async () => {
      const client = fakeClient({ repo: { name }, forks: [fork(1)], prs: [] });
      const { getRepo } = client;
      let reads = 0;
      client.getRepo = async (...args) => { if (++reads === 2) await renamed(); return getRepo(...args); };
      await expect(syncRepository(pool, client, OWNER, name)).rejects.toBeInstanceOf(SyncConflictError);
      expect((await stored()).name).toBe(`[redacted-${REPO_ID}]`);
      await syncRepository(pool, client, OWNER, name); // the advice in the error works
      expect(await stored()).toEqual({ name, widget_enabled: true });
    });
  });

  it("rolls everything back if any write fails", async () => {
    // 'bogus' violates the CHECK constraint on pull_requests.state
    const bad = { ...pullRequest(1, 1, "open"), state: "bogus" as GitHubPullRequest["state"] };
    await expect(syncRepository(pool, fakeClient({ forks: [fork(1)], prs: [bad] }), OWNER, "demo")).rejects.toThrow();
    const { rows } = await pool.query("SELECT 1 FROM repositories WHERE github_id = $1", [REPO_ID]);
    expect(rows).toHaveLength(0); // the repository insert was undone too
  });
});
