// test/pr-checks.test.ts
import { describe, expect, it } from "vitest";
import {
  MAIN_BRANCH_MARKER,
  runPullRequestChecks,
  type PrCommentApi,
} from "../src/services/pr-checks.js";

// A fork PR from the contributor's "main" by default. Overrides change one thing.
function payload(overrides: { action?: string; headRef?: string; headRepoId?: number | null } = {}) {
  const headRepoId = overrides.headRepoId === undefined ? 222 : overrides.headRepoId;
  return {
    action: overrides.action ?? "opened",
    installation: { id: 99 },
    pull_request: {
      number: 5,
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
    const outcome = await runPullRequestChecks(apiFor, payload());

    expect(outcome).toBe("checks done: posted default-branch warning");
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain(MAIN_BRANCH_MARKER);
    expect(posted[0]).toContain("@contributor");
  });

  it("stays quiet when the fork PR comes from a feature branch", async () => {
    const { apiFor, posted } = fakeApi();
    await runPullRequestChecks(apiFor, payload({ headRef: "fix-typo" }));
    expect(posted).toHaveLength(0);
  });

  it("ignores branches inside the same repository (not a fork)", async () => {
    const { apiFor, posted } = fakeApi();
    await runPullRequestChecks(apiFor, payload({ headRepoId: 111 }));
    expect(posted).toHaveLength(0);
  });

  it("does not post twice when the warning is already there", async () => {
    const { apiFor, posted } = fakeApi(true);
    const outcome = await runPullRequestChecks(apiFor, payload());
    expect(outcome).toBe("checks done: warning already posted");
    expect(posted).toHaveLength(0);
  });

  it("only acts on 'opened', and survives deleted forks and junk payloads", async () => {
    const { apiFor, posted } = fakeApi();
    await runPullRequestChecks(apiFor, payload({ action: "closed" }));
    await runPullRequestChecks(apiFor, payload({ headRepoId: null })); // fork deleted
    expect(await runPullRequestChecks(apiFor, { nonsense: true })).toBe(
      "checks skipped: payload not usable",
    );
    expect(posted).toHaveLength(0);
  });
});