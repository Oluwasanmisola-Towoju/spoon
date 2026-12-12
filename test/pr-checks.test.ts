// test/pr-checks.test.ts
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { migrate } from "../src/db/migrate.js";
import {
  MAIN_BRANCH_MARKER,
  runPullRequestChecks,
  type PrCommentApi,
} from "../src/services/pr-checks.js";

// Use the same durable warning store as the worker and reset only this fixture's PRs.
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
beforeAll(async () => { await migrate(pool); });
beforeEach(async () => { await pool.query("DELETE FROM pull_request_warnings WHERE repository_github_id = $1", [111]); });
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
    createComment: async (_owner, _repo, _number, body) => {
      posted.push(body);
    },
  };
  return { api, posted, apiFor: () => api };
}

describe("runPullRequestChecks", () => {
  it("comments once on a fork PR opened from the fork's default branch", async () => {
    const { apiFor, posted } = fakeApi();
    const outcome = await runPullRequestChecks(pool, apiFor, payload());

    expect(outcome).toEqual({ status: "posted", detail: "posted default-branch warning" });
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
    expect(outcome).toEqual({ status: "skipped", detail: "warning already posted" });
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
