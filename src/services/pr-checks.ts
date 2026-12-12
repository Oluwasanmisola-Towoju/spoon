// src/services/pr-checks.ts
//
// Rules that read a pull request event and post an advisory comment when eligible.

import { z } from "zod";
import type { Queryable } from "./store.js";

// The narrow slice of GitHub's pull_request payload these checks need.
// Separate from the schema in webhook-handlers.ts on purpose: that one is about
// storing data; this one is about judging a PR. A null head.repo means the source is unavailable.
const payloadSchema = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }).optional(),
  pull_request: z.object({
    id: z.number().int(),
    number: z.number(),
    state: z.enum(["open", "closed"]),
    updated_at: z.iso.datetime({ offset: true }),
    merged_at: z.string().nullish(),
    merged: z.boolean().optional(),
    user: z.object({ login: z.string() }).nullable(),
    head: z.object({
      ref: z.string(),
      repo: z.object({ id: z.number(), default_branch: z.string() }).nullable(),
    }),
    base: z.object({
      repo: z.object({ id: z.number(), name: z.string(), owner: z.object({ login: z.string() }) }),
    }),
  }),
});

// Plain facts, no GitHub shapes. This is what the rules look at.
export interface PullRequestFacts {
  number: number;
  author: string | null;
  owner: string; // the repository being contributed *to*
  repo: string;
  headRef: string; // the contributor's source branch
  headRepoId: number | null;
  headRepoDefaultBranch: string | null;
  baseRepoId: number;
}

// What Spoon needs from GitHub. A fake of this is all a test requires.
export interface PrCommentApi {
  hasComment(owner: string, repo: string, number: number, marker: string): Promise<boolean>;
  createComment(owner: string, repo: string, number: number, body: string): Promise<void>;
}

export interface WarningResult {
  status: "posted" | "skipped" | "unresolved" | "deferred" | "failed";
  detail: string;
  retry?: true;
  retryAt?: number;
}

// The GitHub adapter reports a definite rejection and when another request is allowed.
export class CommentRateLimitError extends Error {
  constructor(public readonly retryAt: number) {
    super("GitHub comment API rate limited");
  }
}

// Only the HTTP status is carried forward, since response diagnostics can contain credentials.
export class CommentRejectedError extends Error {
  constructor(status: number) {
    super(`GitHub rejected the comment request (HTTP ${status})`);
  }
}

// Hidden in the comment (invisible when rendered) so we can recognise our own work.
export const MAIN_BRANCH_MARKER = "<!-- spoon:pr-from-default-branch -->";
export const SOURCE_UNAVAILABLE_MARKER = "<!-- spoon:pr-source-unavailable -->";

// RULE: a fork PR whose source branch is the fork's default branch.
export function isFromDefaultBranch(facts: PullRequestFacts): boolean {
  return (
    facts.headRepoId !== null &&
    facts.headRepoId !== facts.baseRepoId && // really a fork, not a branch in the same repo
    facts.headRepoDefaultBranch !== null &&
    facts.headRef === facts.headRepoDefaultBranch
  );
}

// The comment text. Friendly, with a concrete way out that keeps their work.
export function mainBranchComment(facts: PullRequestFacts): string {
  const mention = facts.author ? ` @${facts.author}` : "";
  // A branch can contain backticks. Use a delimiter longer than any run in its name.
  const delimiter = "`".repeat(1 + Math.max(0, ...(facts.headRef.match(/`+/g) ?? []).map((run) => run.length)));
  const padding = facts.headRef.startsWith("`") || facts.headRef.endsWith("`") ? " " : "";
  const branch = `${delimiter}${padding}${facts.headRef}${padding}${delimiter}`;
  return `${MAIN_BRANCH_MARKER}
Hi${mention}, thanks for the contribution! One small heads-up from Spoon.

This pull request comes from your fork's ${branch} branch. That works, but it tends to cause trouble later: anything you push to ${branch} joins this pull request, and your fork gets harder to keep in sync with this repository.

If you'd like to avoid that, you can move the work to its own branch:

1. In your fork, create a new branch from ${branch} (for example \`my-change\`).
2. Open a new pull request from that branch.
3. Close this one.

Totally optional, and the maintainers can still review this pull request as it is.`;
}

// Pull the facts out of a raw webhook payload. null = not a usable payload,
// or one we can't act on (no installation means we have no way to log in).
export function extractFacts(payload: unknown) {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success || !parsed.data.installation) return null;

  const { action, installation, pull_request: pr } = parsed.data;
  return {
    action,
    installationId: installation.id,
    prId: pr.id,
    updatedAt: pr.updated_at,
    open: pr.state === "open" && !pr.merged && !pr.merged_at && action !== "closed",
    facts: {
      number: pr.number,
      author: pr.user?.login ?? null,
      owner: pr.base.repo.owner.login,
      repo: pr.base.repo.name,
      headRef: pr.head.ref,
      headRepoId: pr.head.repo?.id ?? null,
      headRepoDefaultBranch: pr.head.repo?.default_branch ?? null,
      baseRepoId: pr.base.repo.id,
    },
  };
}

// The runner. `apiFor` hands back a GitHub client for one installation.
// Decide eligibility before accessing the installation or its comment API.
export async function runPullRequestChecks(
  db: Queryable,
  apiFor: (installationId: number) => PrCommentApi,
  payload: unknown,
): Promise<WarningResult> {
  const extracted = extractFacts(payload);
  if (!extracted) return { status: "skipped", detail: "payload not usable" };
  if (!extracted.open) return { status: "skipped", detail: "pull request is not open" };

  const { facts, installationId, action, prId, updatedAt } = extracted;
  // The source warning is independent of the opening rule and applies to later events too.
  let warning: { name: string; marker: string; body: string };
  if (facts.headRepoId === null) {
    warning = {
      name: "source-unavailable",
      marker: SOURCE_UNAVAILABLE_MARKER,
      body: `${SOURCE_UNAVAILABLE_MARKER}
Thanks for the contribution! Spoon cannot access the source repository for this pull request.

If you plan to update the pull request, check that the source repository and branch are available. The maintainers can still review the changes shown here.`,
    };
  } else if (action === "opened" && isFromDefaultBranch(facts)) {
    warning = { name: "default-branch", marker: MAIN_BRANCH_MARKER, body: mainBranchComment(facts) };
  } else {
    return { status: "skipped", detail: "nothing to flag" };
  }

  return sendWarning(db, () => apiFor(installationId), facts, warning, prId, updatedAt);
}

// Check GitHub for pre-existing comments, then commit a database claim before any write.
async function sendWarning(
  db: Queryable,
  apiFor: () => PrCommentApi,
  facts: PullRequestFacts,
  warning: { name: string; marker: string; body: string },
  prId: number,
  updatedAt: string,
): Promise<WarningResult> {
  const { marker, body } = warning;
  const key = [facts.baseRepoId, facts.number, marker];
  const existing = await db.query<{ state: string; retry_at: Date | null }>(
    `SELECT state, retry_at FROM pull_request_warnings
     WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3`, key,
  );
  const previous = existing.rows[0];
  const sending = previous?.state === "sending";
  const closed = { status: "skipped", detail: "newer closed pull request state" } as const;
  const unresolved = { status: "unresolved", detail: "warning post unconfirmed", retry: true } as const;
  // A closed PR can still have an in-flight claim that requires read-only reconciliation.
  if (!sending && await hasClosedSnapshot(db, prId, updatedAt)) return closed;
  if (previous?.state === "posted") return { status: "skipped", detail: "warning already posted" };
  if (previous?.state === "failed") return { status: "failed", detail: "GitHub previously rejected the warning" };
  const retryAt = previous?.retry_at?.getTime();
  if (retryAt && retryAt > Date.now()) {
    return sending ? { ...unresolved, retryAt } : rateLimitedWarning(retryAt);
  }

  const api = apiFor();
  let found: boolean;
  try {
    found = await api.hasComment(facts.owner, facts.repo, facts.number, marker);
  } catch (error) {
    if (error instanceof CommentRejectedError) {
      // A permission failure during verification leaves earlier acceptance unknown.
      return sending
        ? { status: "unresolved", detail: "GitHub rejected warning verification" }
        : { status: "failed", detail: error.message };
    }
    if (!(error instanceof CommentRateLimitError)) {
      return sending ? unresolved
        : { status: "deferred", detail: "GitHub comment lookup temporarily unavailable", retry: true };
    }
    // Cooling down a lookup must preserve any earlier, still unconfirmed claim.
    const cooldown = await db.query<{ state: string }>(
      `INSERT INTO pull_request_warnings (repository_github_id, pull_request_number, marker, state, retry_at)
       VALUES ($1, $2, $3, 'ready', $4)
       ON CONFLICT (repository_github_id, pull_request_number, marker) DO UPDATE SET
         retry_at = GREATEST(pull_request_warnings.retry_at, EXCLUDED.retry_at)
       WHERE pull_request_warnings.state IN ('ready', 'sending') RETURNING state`, [...key, new Date(error.retryAt)],
    );
    return sending || cooldown.rows[0]?.state === "sending"
      ? { ...unresolved, retryAt: error.retryAt }
      : rateLimitedWarning(error.retryAt);
  }
  if (found) {
    await db.query(
      `INSERT INTO pull_request_warnings (repository_github_id, pull_request_number, marker, state)
       VALUES ($1, $2, $3, 'posted')
       ON CONFLICT (repository_github_id, pull_request_number, marker) DO UPDATE SET state = 'posted', retry_at = NULL`, key,
    );
    return sending
      ? { status: "posted", detail: "confirmed warning on GitHub" }
      : { status: "skipped", detail: "warning already posted" };
  }

  if (sending) return unresolved;

  // Only a fresh claim or a definitively rejected, cooled-down request can proceed.
  const claim = await db.query(
    `INSERT INTO pull_request_warnings (repository_github_id, pull_request_number, marker)
     SELECT $1::bigint, $2::integer, $3::text WHERE NOT EXISTS (
       SELECT 1 FROM pull_requests WHERE github_id = $4
       AND (state = 'merged' OR (state = 'closed' AND source_updated_at >= $5))
     )
     ON CONFLICT (repository_github_id, pull_request_number, marker) DO UPDATE SET state = 'sending', retry_at = NULL
     WHERE pull_request_warnings.state = 'ready' AND pull_request_warnings.retry_at <= now()`, [...key, prId, updatedAt],
  );
  if (claim.rowCount === 0) return await hasClosedSnapshot(db, prId, updatedAt) ? closed : unresolved;

  // A lost response leaves the claim intact. A retry can only look for the marker.
  try {
    await api.createComment(facts.owner, facts.repo, facts.number, body);
  } catch (error) {
    if (error instanceof CommentRateLimitError) {
      await db.query(
        `UPDATE pull_request_warnings SET state = 'ready', retry_at = GREATEST(retry_at, $4::timestamptz)
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3 AND state = 'sending'`,
        [...key, new Date(error.retryAt)],
      );
      return rateLimitedWarning(error.retryAt);
    }
    if (error instanceof CommentRejectedError) {
      await db.query(
        `UPDATE pull_request_warnings SET state = 'failed', retry_at = NULL
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3 AND state = 'sending'`, key,
      );
      return { status: "failed", detail: error.message };
    }
    return unresolved;
  }
  await db.query(
    `UPDATE pull_request_warnings SET state = 'posted', retry_at = NULL
     WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3`, key,
  );
  return { status: "posted", detail: `posted ${warning.name} warning` };
}

// A merge is final. A closure only supersedes open snapshots at or before its timestamp.
async function hasClosedSnapshot(db: Queryable, prId: number, updatedAt: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM pull_requests WHERE github_id = $1
     AND (state = 'merged' OR (state = 'closed' AND source_updated_at >= $2))`, [prId, updatedAt],
  );
  return result.rowCount === 1;
}

// The worker uses this deadline to defer the job without occupying a worker slot.
function rateLimitedWarning(retryAt: number): WarningResult {
  return { status: "deferred", detail: "GitHub comment API rate limited", retry: true, retryAt };
}
