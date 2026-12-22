import { createHmac } from "node:crypto";

// Realistic-but-minimal GitHub webhook payloads, shared by the tests and by
// `pnpm webhook:test` so both exercise exactly the same shapes.

export interface RepoFixture {
  id: number;
  owner: string;
  name: string;
  forksCount?: number;
}

export const DEMO_REPO: RepoFixture = { id: 7_000_001, owner: "spoon-demo", name: "webhook-demo", forksCount: 12 };

const user = (id: number, login: string) => ({ id, login, avatar_url: `https://avatars.example/${id}` });
const repository = (repo: RepoFixture) => ({
  id: repo.id,
  name: repo.name,
  owner: { login: repo.owner },
  forks_count: repo.forksCount,
});

export function forkEvent(opts: { repo?: RepoFixture; forkId?: number; forkerId?: number; forkerLogin?: string; createdAt?: string } = {}) {
  const repo = opts.repo ?? DEMO_REPO;
  const forkerId = opts.forkerId ?? 7_100_001;
  return {
    action: "created",
    forkee: { id: opts.forkId ?? 7_200_001, owner: user(forkerId, opts.forkerLogin ?? "new-forker"), created_at: opts.createdAt },
    repository: repository(repo),
  };
}

export function pullRequestEvent(opts: {
  repo?: RepoFixture;
  action?: string;
  prId?: number;
  number?: number;
  title?: string;
  merged?: boolean;
  closed?: boolean;
  updatedAt?: string;
  fromFork?: boolean; // false = branch inside the same repo
  installationId?: number;
  headRef?: string;
  defaultBranch?: string;
  deletedFork?: boolean;
  authorId?: number;
  authorLogin?: string;
  deletedAuthor?: boolean;
  headSha?: string;
  baseSha?: string;
  previousBase?: string;
  draft?: boolean;
} = {}) {
  const repo = opts.repo ?? DEMO_REPO;
  const closed = opts.closed ?? opts.merged ?? false;
  return {
    changes: opts.previousBase ? { base: { sha: { from: opts.previousBase } } } : undefined,
    action: opts.action ?? "opened",
    installation: opts.installationId === undefined ? undefined : { id: opts.installationId },
    pull_request: {
      id: opts.prId ?? 7_300_001,
      number: opts.number ?? 1,
      title: opts.title ?? "Add a feature",
      state: closed ? "closed" : "open",
      draft: opts.draft ?? false,
      merged_at: opts.merged ? "2026-04-02T00:00:00Z" : null,
      created_at: "2026-04-01T00:00:00Z",
      updated_at: opts.updatedAt ?? "2026-04-01T00:00:00Z",
      user: opts.deletedAuthor ? null : user(opts.authorId ?? 7_100_001, opts.authorLogin ?? "new-forker"),
      head: {
        ref: opts.headRef ?? "main",
        sha: opts.headSha ?? "a".repeat(40),
        repo: opts.deletedFork ? null : { id: opts.fromFork === false ? repo.id : 7_999_999, default_branch: opts.defaultBranch ?? "main" },
      },
      base: { sha: opts.baseSha ?? "d".repeat(40), repo: repository(repo) },
    },
    repository: repository(repo),
  };
}

// Sign a body exactly the way GitHub does, so tests can send "real" webhooks.
export function sign(secret: string, body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}
