import { inspect } from "node:util";
import { beforeEach, describe, it, expect } from "vitest";
import { Octokit } from "@octokit/rest";
import {
  BadCredentialsError,
  createGitHubClient,
  createPullRequestReader,
  RateLimitError,
  RepoNotFoundError,
} from "../src/services/github.js";
import { CommentRateLimitError } from "../src/services/pr-checks.js";

// these tests run the REAL Octokit SDK (real pagination, real header parsing)
// but replace the network with a fake fetch that returns canned GitHub-shaped
// JSON. So we test our mapping code without needing internet or a token.

type Route = (url: URL) => { status?: number; body: unknown; headers?: Record<string, string> };

function fakeOctokit(route: Route): Octokit {
  const fakeFetch = async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const { status = 200, body, headers = {} } = route(url);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
  };
  return new Octokit({ request: { fetch: fakeFetch } });
}

const user = (id: number, login: string) => ({ id, login, avatar_url: `https://avatars.example/${id}` });
const nextLink = (page: number) => ({
  link: `<https://api.github.com/repositories/1/forks?per_page=100&page=${page}>; rel="next"`,
});

describe("getRepo", () => {
  it("maps GitHub's snake_case payload to our shape", async () => {
    const octokit = fakeOctokit(() => ({
      body: { id: 1296269, name: "Hello-World", owner: user(583231, "octocat"), forks_count: 5000, private: true },
    }));
    const repo = await createGitHubClient(octokit).getRepo("octocat", "Hello-World");
    expect(repo).toEqual({ id: 1296269, owner: "octocat", name: "Hello-World", forksCount: 5000, private: true });
  });

  it("throws RepoNotFoundError on 404", async () => {
    const octokit = fakeOctokit(() => ({ status: 404, body: { message: "Not Found" } }));
    await expect(createGitHubClient(octokit).getRepo("nobody", "nothing")).rejects.toBeInstanceOf(
      RepoNotFoundError
    );
  });

  it("throws BadCredentialsError on 401", async () => {
    const octokit = fakeOctokit(() => ({ status: 401, body: { message: "Bad credentials" } }));
    await expect(createGitHubClient(octokit).getRepo("a", "b")).rejects.toBeInstanceOf(BadCredentialsError);
  });

  it("throws RateLimitError with a reset time when the limit is exhausted", async () => {
    const octokit = fakeOctokit(() => ({
      status: 403,
      body: { message: "API rate limit exceeded" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
    }));
    const error = await createGitHubClient(octokit)
      .getRepo("a", "b")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).resetAt?.toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });
});

describe("listForks", () => {
  const forkItem = (id: number) => ({ id, created_at: "2026-01-01T00:00:00Z", owner: user(id * 10, `user${id}`) });

  it("follows pagination and reports complete when it reaches the end", async () => {
    const octokit = fakeOctokit((url) =>
      url.searchParams.get("page") === "2"
        ? { body: [forkItem(3)] }
        : { body: [forkItem(1), forkItem(2)], headers: nextLink(2) }
    );
    const result = await createGitHubClient(octokit).listForks("o", "r");
    expect(result.items.map((f) => f.id)).toEqual([1, 2, 3]);
    expect(result.items[0].owner).toEqual({ id: 10, login: "user1", avatarUrl: "https://avatars.example/10" });
    expect(result.complete).toBe(true);
  });

  it("stops at the page cap and reports incomplete", async () => {
    // Every page claims there is a next one, as a huge repo would.
    const octokit = fakeOctokit(() => ({ body: [forkItem(1)], headers: nextLink(2) }));
    const result = await createGitHubClient(octokit, 2).listForks("o", "r");
    expect(result.items).toHaveLength(2); // 2 pages x 1 item, then it stopped
    expect(result.complete).toBe(false);
  });
});

describe("listForkPullRequests", () => {
  const BASE_REPO_ID = 100;
  const pr = (over: Record<string, unknown>) => ({
    id: 1,
    number: 1,
    title: "A change",
    state: "open",
    merged_at: null,
    created_at: "2026-02-01T00:00:00Z",
    updated_at: "2026-02-03T00:00:00Z",
    user: user(7, "contributor"),
    head: { repo: { id: 555 } },
    base: { repo: { id: BASE_REPO_ID } },
    ...over,
  });

  it("keeps only fork PRs and classifies state correctly", async () => {
    const octokit = fakeOctokit(() => ({
      body: [
        pr({ id: 1, head: { repo: { id: 555 } }, merged_at: "2026-02-02T00:00:00Z", state: "closed" }), // merged fork PR
        pr({ id: 2, head: { repo: { id: BASE_REPO_ID } } }), // same-repo branch: excluded
        pr({ id: 3, head: { repo: null }, state: "closed" }), // deleted fork, closed unmerged
        pr({ id: 4, user: null }), // deleted account: skipped
        pr({ id: 5, state: "open" }), // open fork PR
      ],
    }));
    const result = await createGitHubClient(octokit).listForkPullRequests("o", "r", BASE_REPO_ID);
    expect(result.items.map((p) => [p.id, p.state])).toEqual([
      [1, "merged"],
      [3, "closed"],
      [5, "open"],
    ]);
    expect(result.items[0].mergedAt).toBe("2026-02-02T00:00:00Z");
    expect(result.complete).toBe(true);
  });
});

describe("listPatches", () => {
  const MIB = 1024 * 1024;
  const HEAD = "a".repeat(40);
  const live = (changedFiles = 1) => ({ open: true, private: false, headSha: HEAD, baseSha: "d".repeat(40), changedFiles });
  const file = (over: Record<string, unknown> = {}) =>
    ({ filename: "a.ts", status: "modified", additions: 1, changes: 1, patch: "@@ -0,0 +1 @@\n+ok",
      contents_url: `https://api.github.com/repos/o/r/contents/a.ts?ref=${HEAD}`, ...over });
  const pages = (count: number, perPage: number, more = false) => fakeOctokit((url) => {
    const page = Number(url.searchParams.get("page") ?? 1);
    expect(url.pathname).toBe("/repositories/42/pulls/7/files");
    expect(url.searchParams.get("per_page")).toBe("100");
    requested.push(page);
    return { body: Array.from({ length: perPage }, () => file()), headers: page < count || more ? nextLink(page + 1) : {} };
  });
  let requested: number[] = [];
  beforeEach(() => { requested = []; });

  it("rejects invalid live identifiers before scheduling a follow-up", async () => {
    const reader = createPullRequestReader(fakeOctokit(() => ({ body: {
      state: "open", head: { sha: "invalid" }, changed_files: 1, base: { sha: HEAD, repo: { private: false } },
    } })));
    await expect(reader.getPullRequest(42, 7)).rejects.toThrow("unexpected response");
  });

  it("bounds oversized pages and stops fetching at the byte limit", async () => {
    const oversized = await createPullRequestReader(pages(1, 101)).listPatches(42, 7, live(101));
    expect(oversized.files).toHaveLength(100);
    expect(oversized.moreFiles).toBe(true);
    let calls = 0;
    const reader = createPullRequestReader(fakeOctokit(() => {
      calls++;
      return { body: [file({ patch: "x".repeat(5 * MIB) })], headers: nextLink(2) };
    }));
    expect((await reader.listPatches(42, 7, live(2))).moreFiles).toBe(true);
    expect(calls).toBe(1);
  });

  it("reads exactly five full pages and reports complete coverage", async () => {
    const result = await createPullRequestReader(pages(5, 100)).listPatches(42, 7, live());
    expect(requested).toEqual([1, 2, 3, 4, 5]);
    expect(result.files).toHaveLength(500);
    expect(result).toMatchObject({ skippedFiles: 0, moreFiles: false });
  });

  it("stops after five pages and reports that an unknown number of files remain", async () => {
    const result = await createPullRequestReader(pages(6, 100)).listPatches(42, 7, live());
    expect(requested).toEqual([1, 2, 3, 4, 5]);
    expect(result.files).toHaveLength(500);
    expect(result).toMatchObject({ skippedFiles: 0, moreFiles: true });
  });

  it("keeps exactly 5 MiB of patches and counts whatever does not fit", async () => {
    // A two-byte character proves the limit counts bytes rather than characters.
    const full = [file({ patch: "é".repeat(MIB) }), file({ patch: "x".repeat(3 * MIB) })];
    const exact = await createPullRequestReader(fakeOctokit(() => ({ body: full }))).listPatches(42, 7, live());
    expect(exact.files).toHaveLength(2);
    expect(exact.skippedFiles).toBe(0);
    const over = await createPullRequestReader(fakeOctokit(() => ({ body: [...full, file({ patch: "y" })] }))).listPatches(42, 7, live());
    expect(over.files).toHaveLength(2);
    expect(over).toMatchObject({ skippedFiles: 1, moreFiles: false });
  });

  it("counts files without a patch as skipped unless they were removed", async () => {
    const octokit = fakeOctokit(() => ({ body: [
      file({ filename: "big.json", patch: undefined, additions: 9000 }),
      file({ filename: "logo.png", patch: undefined, additions: 0, status: "added" }), // binary files report no additions
      file({ filename: "gone.ts", patch: undefined, additions: 0, status: "removed" }),
      file({ filename: "kept.ts", additions: 4 }),
    ] }));
    expect(await createPullRequestReader(octokit).listPatches(42, 7, live())).toEqual({
      files: [{ path: "kept.ts", additions: 4, patch: "@@ -0,0 +1 @@\n+ok" }], skippedFiles: 2, moreFiles: false,
    });
  });

  it("does not count a pure rename as a gap, but does count a renamed file whose changes are hidden", async () => {
    const octokit = fakeOctokit(() => ({ body: [
      file({ status: "renamed", patch: undefined, additions: 0, changes: 0 }),
      file({ status: "renamed", patch: undefined, additions: 5, changes: 9 }),
    ] }));
    expect((await createPullRequestReader(octokit).listPatches(42, 7, live())).skippedFiles).toBe(1);
  });

  it("reports unknown coverage when the listing ends before the PR's own file count", async () => {
    const octokit = fakeOctokit(() => ({ body: [file()] }));
    expect(await createPullRequestReader(octokit).listPatches(42, 7, live(3))).toMatchObject({ moreFiles: true });
  });

  it("rejects a listing that cannot belong to the live head", async () => {
    const removed = file({ status: "removed", contents_url: "https://api.github.com/repos/o/r/contents/a.ts?ref=base" });
    const list = (body: unknown[], changedFiles: number) =>
      createPullRequestReader(fakeOctokit(() => ({ body }))).listPatches(42, 7, live(changedFiles));
    await expect(list([file({ contents_url: "https://api.github.com/repos/o/r/contents/a.ts?ref=other" })], 1)).rejects.toThrow("different head");
    await expect(list([], 2)).rejects.toThrow("different head");
    await expect(list([removed], 2)).rejects.toThrow("different head");
    expect(await list([removed], 1)).toMatchObject({ skippedFiles: 1 });
    expect(await list([{ ...removed, status: "unchanged" }], 1)).toMatchObject({ skippedFiles: 1 });
    expect(await list([file({ status: "removed" })], 1)).toMatchObject({ skippedFiles: 0 });
    expect(await list([], 0)).toMatchObject({ moreFiles: true });
  });

  it("never carries library error text out of the client", async () => {
    const leaked = "gh" + "p_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const logged: unknown[] = [];
    const log = (...args: unknown[]) => void logged.push(args);
    for (const respond of [
      () => { throw new Error(`socket closed near ${leaked}`); },
      () => new Response(`{"broken ${leaked}`, { headers: { "content-type": "application/json" } }),
      () => Response.json({ message: leaked }, { status: 422 }),
      () => Response.json({ message: leaked }, { status: 500 }),
    ]) {
      const octokit = new Octokit({ request: { fetch: async () => respond() }, log: { debug: log, info: log, warn: log, error: log } });
      const error = await createPullRequestReader(octokit).listPatches(42, 7, live()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(leaked);
    }
    expect(inspect(logged, { depth: 10 })).not.toContain(leaked);
  });

  it("reports when a rate-limited read may be retried", async () => {
    const octokit = fakeOctokit(() => ({ status: 429, body: {}, headers: { "retry-after": "30" } }));
    const error = await createPullRequestReader(octokit).listPatches(42, 7, live()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CommentRateLimitError);
    expect((error as CommentRateLimitError).retryAt).toBeGreaterThan(Date.now() + 25_000);
  });
});
