// test/pr-checks.test.ts
import pg from "pg";
import { Octokit } from "@octokit/rest";
import { createPrCommentApi } from "../src/services/github-app.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { migrate } from "../src/db/migrate.js";
import {
  CommentRateLimitError, CommentRejectedError,
  MAIN_BRANCH_MARKER,
  runPullRequestChecks,
  type PrCommentApi,
} from "../src/services/pr-checks.js";

// Use the same durable warning store as the worker and reset only this fixture's PRs.
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
beforeAll(async () => { await migrate(pool); });
beforeEach(async () => {
  await pool.query("DELETE FROM installation_comment_cooldowns WHERE installation_id = 5099");
  await pool.query("DELETE FROM pull_request_warnings WHERE repository_github_id = $1", [111]);
  await pool.query("DELETE FROM pr_advisory_observations WHERE github_id = 50111");
});
afterAll(() => pool.end());

// A fork PR from the contributor's "main" by default. Overrides change one thing.
function payload(overrides: { action?: string; headRef?: string; headRepoId?: number | null } = {}) {
  const headRepoId = overrides.headRepoId === undefined ? 222 : overrides.headRepoId;
  return {
    action: overrides.action ?? "opened",
    installation: { id: 99 },
    pull_request: {
      id: 50111,
      number: 5,
      state: "open",
      updated_at: "2026-04-01T00:00:00Z",
      user: { login: "contributor" },
      head: {
        ref: overrides.headRef ?? "main",
        repo: headRepoId === null ? null : { id: headRepoId, default_branch: "main" },
      },
      base: { repo: { id: 111, name: "spoon-demo", owner: { login: "maintainer" } } },
    },
  };
}

// A fake GitHub that records what happened, and can pretend we already commented.
function fakeApi(alreadyCommented = false) {
  const posted: string[] = [];
  const api: PrCommentApi = {
    hasComment: async () => alreadyCommented,
    createComment: async (_repositoryId, _number, body) => {
      posted.push(body);
    },
  };
  return { api, posted, apiFor: () => api };
}

describe("runPullRequestChecks", () => {
  it("honors one installation quota across distinct PRs", async () => {
    const first = payload();
    first.installation.id = 5099;
    const retryAt = Date.now() + 30_000;
    const { api, apiFor, posted } = fakeApi();
    api.hasComment = async () => { throw new CommentRateLimitError(retryAt); };
    await runPullRequestChecks(pool, apiFor, first);
    api.hasComment = async () => false;
    first.pull_request.number++;
    expect(await runPullRequestChecks(pool, apiFor, first)).toMatchObject({ status: "deferred", retryAt });
    expect(posted).toHaveLength(0);
  });

  it("rechecks the marker and retries a POST that could not connect", async () => {
    const methods: string[] = [];
    const octokit = new Octokit({ request: { fetch: async (_url, init) => {
      methods.push(init?.method ?? "GET");
      if (methods.length === 2) throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" }),
      });
      return Response.json([]);
    } } });
    const apiFor = () => createPrCommentApi(octokit, 100, async () => "spoon[bot]");
    expect((await runPullRequestChecks(pool, apiFor, payload())).status).toBe("deferred");
    expect((await runPullRequestChecks(pool, apiFor, payload())).status).toBe("posted");
    expect(methods).toEqual(["GET", "POST", "GET", "POST"]);
  });

  it("lets an operator release only a verified rejection after repairing permission", async () => {
    const { api, apiFor } = fakeApi();
    api.createComment = async () => { throw new CommentRejectedError(403); };
    expect((await runPullRequestChecks(pool, apiFor, payload())).status).toBe("failed");
    const release = (reason: string) => pool.query("SELECT recover_pr_warning($1,$2,$3,$4) AS released",
      [111, 5, MAIN_BRANCH_MARKER, reason]);
    expect((await release("confirmed-unsent")).rows[0].released).toBe(false);
    expect((await release("permission-repaired")).rows[0].released).toBe(true);
    api.createComment = async () => { throw new Error("response lost"); };
    expect((await runPullRequestChecks(pool, apiFor, payload())).status).toBe("unresolved");
    expect((await release("permission-repaired")).rows[0].released).toBe(false);
    expect((await release("confirmed-unsent")).rows[0].released).toBe(true);
    api.hasComment = async () => true;
    expect((await runPullRequestChecks(pool, apiFor, payload())).detail).toBe("warning already posted");
  });

  it("recovers the posted outcome for the originating delivery after a worker interruption", async () => {
    const { apiFor, posted } = fakeApi();
    const run = (delivery: string) => runPullRequestChecks(pool, apiFor, payload(), delivery);
    expect((await run("origin")).status).toBe("posted");
    expect((await run("origin")).status).toBe("posted");
    expect((await run("other")).status).toBe("skipped");
    expect(posted).toHaveLength(1);
  });

  it("comments once on a fork PR opened from the fork's default branch", async () => {
    const { apiFor, posted } = fakeApi();
    const outcome = await runPullRequestChecks(pool, apiFor, payload());

    expect(outcome).toEqual({ status: "posted", detail: "posted default-branch warning", warning: "default-branch" });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain(MAIN_BRANCH_MARKER);
    expect(posted[0]).toContain("@contributor");
  });

  it("stays quiet when the fork PR comes from a feature branch", async () => {
    const { apiFor, posted } = fakeApi();
    await runPullRequestChecks(pool, apiFor, payload({ headRef: "fix-typo" }));
    expect(posted).toHaveLength(0);
  });

  it("ignores branches inside the same repository (not a fork)", async () => {
    const { apiFor, posted } = fakeApi();
    await runPullRequestChecks(pool, apiFor, payload({ headRepoId: 111 }));
    expect(posted).toHaveLength(0);
  });

  it("does not post twice when the warning is already there", async () => {
    const { apiFor, posted } = fakeApi(true);
    const outcome = await runPullRequestChecks(pool, apiFor, payload());
    expect(outcome).toEqual({ status: "skipped", detail: "warning already posted", warning: "default-branch" });
    expect(posted).toHaveLength(0);
  });

  it("stays quiet on a closed PR and skips unusable payloads", async () => {
    const { apiFor, posted } = fakeApi();
    await runPullRequestChecks(pool, apiFor, payload({ action: "closed" }));
    await runPullRequestChecks(pool, apiFor, payload({ action: "closed", headRepoId: null }));
    expect(await runPullRequestChecks(pool, apiFor, { nonsense: true })).toEqual({
      status: "skipped", detail: "payload not usable",
    });
    expect(posted).toHaveLength(0);
  });
});
