// src/services/pr-checks.ts
//
// Rules that read a pull request event and post an advisory comment when eligible.

import type pg from "pg";
import { z } from "zod";
import { observePullRequests, type Queryable } from "./store.js";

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
  hasComment(repositoryId: number, number: number, marker: string): Promise<boolean>;
  createComment(repositoryId: number, number: number, body: string): Promise<unknown>;
}

// A comment this App wrote. Comments by anyone else are never returned in this shape.
export interface AdvisoryComment {
  id: number;
  body: string;
}

// An advisory that changes over time also needs its comment's ID and a way to edit it.
export interface AdvisoryCommentApi {
  findComment(repositoryId: number, number: number, marker: string): Promise<AdvisoryComment | null>;
  createComment(repositoryId: number, number: number, body: string): Promise<number | undefined>;
  updateComment(repositoryId: number, commentId: number, body: string): Promise<void>;
}

export interface WarningResult {
  status: "posted" | "skipped" | "unresolved" | "deferred" | "failed";
  detail: string;
  retry?: true;
  retryAt?: number;
  warning?: string; // which advisory this describes, absent when no rule applied
}

// Names the advisory behind an unexpected failure without carrying the original message.
export class WarningProcessingError extends Error {
  constructor(readonly warning: string) {
    super("Advisory processing failed");
  }
}

// The GitHub adapter reports a definite rejection and when another request is allowed.
export class CommentRateLimitError extends Error {
  constructor(public readonly retryAt: number) {
    super("GitHub comment API rate limited");
  }
}

// An adapter can establish that DNS or connection setup failed before dispatch.
export class CommentUnsentError extends Error {}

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
  db: pg.Pool,
  apiFor: (installationId: number) => PrCommentApi,
  payload: unknown,
  deliveryId?: string,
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

  try {
    const result = await sendWarning(db, () => apiFor(installationId), facts, warning, prId, updatedAt, installationId, deliveryId);
    return { ...result, warning: warning.name };
  } catch {
    throw new WarningProcessingError(warning.name);
  }
}

// Check GitHub for pre-existing comments, then commit a database claim before any write.
async function sendWarning(
  db: pg.Pool,
  apiFor: () => PrCommentApi,
  facts: PullRequestFacts,
  warning: { name: string; marker: string; body: string },
  prId: number,
  updatedAt: string,
  installationId: number,
  deliveryId?: string,
): Promise<WarningResult> {
  const { marker, body } = warning;
  const key = [facts.baseRepoId, facts.number, marker];
  const existing = await db.query<{ state: string; retry_at: Date | null; sending_delivery_id: string | null }>(
    `SELECT state, retry_at, sending_delivery_id FROM pull_request_warnings
     WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3`, key,
  );
  const previous = existing.rows[0];
  const sending = previous?.state === "sending";
  const closed = { status: "skipped", detail: "superseded pull request snapshot" } as const;
  const unresolved = { status: "unresolved", detail: "warning post unconfirmed", retry: true } as const;
  if (deliveryId && previous?.state === "posted" && previous.sending_delivery_id === deliveryId) {
    return { status: "posted", detail: "confirmed warning on GitHub" };
  }
  // A closed PR can still have an in-flight claim that requires read-only reconciliation.
  if (!sending && await hasSupersedingSnapshot(db, prId, updatedAt, marker)) return closed;
  if (previous?.state === "posted") return { status: "skipped", detail: "warning already posted" };
  if (previous?.state === "failed") return { status: "failed", detail: "GitHub previously rejected the warning" };
  const retryAt = Math.max(previous?.retry_at?.getTime() ?? 0, await installationDeadline(db, installationId));
  if (retryAt && retryAt > Date.now()) {
    return sending ? { ...unresolved, retryAt } : rateLimitedWarning(retryAt);
  }

  const api = apiFor();
  let found: boolean;
  try {
    found = await api.hasComment(facts.baseRepoId, facts.number, marker);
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
    await recordDeadline(db, installationId, error.retryAt);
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
    `INSERT INTO pull_request_warnings (repository_github_id, pull_request_number, marker, sending_delivery_id)
     SELECT $1::bigint, $2::integer, $3::text, $7 WHERE NOT EXISTS (
       SELECT 1 FROM pull_requests WHERE github_id = $4
       AND (state = 'merged' OR (state = 'closed' AND source_updated_at >= $5) OR ($3 = $6 AND source_updated_at > $5))
     )
     AND NOT EXISTS (SELECT 1 FROM pr_advisory_observations WHERE github_id = $4 AND $3 = $6 AND source_updated_at > $5)
     ON CONFLICT (repository_github_id, pull_request_number, marker) DO UPDATE SET state = 'sending', sending_delivery_id = EXCLUDED.sending_delivery_id, retry_at = NULL
     WHERE pull_request_warnings.state = 'ready' AND pull_request_warnings.retry_at <= now()`, [...key, prId, updatedAt, SOURCE_UNAVAILABLE_MARKER, deliveryId],
  );
  if (claim.rowCount === 0) return await hasSupersedingSnapshot(db, prId, updatedAt, marker) ? closed : unresolved;

  // Keep the committed claim across crashes. Serialize dispatch with concurrent state writes.
  const client = await db.connect();
  let rejection: unknown;
  try {
    await client.query("BEGIN");
    // The upsert locks even on conflict with a newer observation, including before the first stats row.
    await observePullRequests(client, [prId], [updatedAt]);
    await client.query("SELECT github_id FROM pull_requests WHERE github_id = $1 FOR UPDATE", [prId]);
    if (await hasSupersedingSnapshot(client, prId, updatedAt, marker)) {
      await client.query(`DELETE FROM pull_request_warnings WHERE repository_github_id = $1
        AND pull_request_number = $2 AND marker = $3 AND state = 'sending'`, key);
      await client.query("COMMIT");
      return closed;
    }
    const deadline = await installationDeadline(client, installationId);
    if (deadline > Date.now()) rejection = new CommentRateLimitError(deadline);
    else {
      try {
        await api.createComment(facts.baseRepoId, facts.number, body);
      } catch (error) {
        rejection = error instanceof Error ? error : new Error("unconfirmed comment");
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  // A lost response leaves the claim intact. A retry can only look for the marker.
  if (rejection) {
    const error = rejection;
    if (error instanceof CommentRateLimitError) {
      await recordDeadline(db, installationId, error.retryAt);
      await db.query(
        `UPDATE pull_request_warnings SET state = 'ready', retry_at = GREATEST(retry_at, $4::timestamptz)
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3 AND state = 'sending'`,
        [...key, new Date(error.retryAt)],
      );
      return rateLimitedWarning(error.retryAt);
    }
    if (error instanceof CommentUnsentError) {
      await db.query(`UPDATE pull_request_warnings SET state = 'ready', retry_at = now()
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3 AND state = 'sending'`, key);
      return { status: "deferred", detail: "comment request did not connect", retry: true };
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
async function hasSupersedingSnapshot(db: Queryable, prId: number, updatedAt: string, marker: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM pull_requests WHERE github_id = $1
     AND (state = 'merged' OR (state = 'closed' AND source_updated_at >= $2) OR ($3 AND source_updated_at > $2))
     UNION SELECT 1 FROM pr_advisory_observations WHERE github_id = $1 AND $3 AND source_updated_at > $2`, [prId, updatedAt, marker === SOURCE_UNAVAILABLE_MARKER],
  );
  return result.rowCount === 1;
}

// The worker uses this deadline to defer the job without occupying a worker slot.
function rateLimitedWarning(retryAt: number): WarningResult {
  return { status: "deferred", detail: "GitHub comment API rate limited", retry: true, retryAt };
}

// Respect quota rejections observed by any worker on the same installation.
export async function installationDeadline(db: Queryable, installationId: number): Promise<number> {
  const { rows } = await db.query<{ retry_at: Date }>(
    "SELECT retry_at FROM installation_comment_cooldowns WHERE installation_id = $1 AND retry_at > now()", [installationId],
  );
  return rows[0]?.retry_at.getTime() ?? 0;
}

export async function recordDeadline(db: Queryable, installationId: number, retryAt: number) {
  await db.query(`INSERT INTO installation_comment_cooldowns VALUES ($1, $2)
    ON CONFLICT (installation_id) DO UPDATE SET retry_at = GREATEST(installation_comment_cooldowns.retry_at, EXCLUDED.retry_at)`,
    [installationId, new Date(retryAt)]);
}
