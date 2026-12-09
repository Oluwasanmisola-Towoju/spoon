// src/services/pr-checks.ts
//
// Rules that look at an opened pull request and, when something is off,
// leave one helpful comment. Written as: extract facts -> decide -> act.

import { z } from "zod";

// The narrow slice of GitHub's pull_request payload these checks need.
// Separate from the schema in webhook-handlers.ts on purpose: that one is about
// storing data; this one is about judging a PR. head.repo is nullable because
// GitHub sends null when the contributor has since deleted their fork.
const payloadSchema = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }).optional(),
  pull_request: z.object({
    number: z.number(),
    user: z.object({ login: z.string() }),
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
  author: string;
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

// Hidden in the comment (invisible when rendered) so we can recognise our own work.
export const MAIN_BRANCH_MARKER = "<!-- spoon:pr-from-default-branch -->";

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
  return `${MAIN_BRANCH_MARKER}
Hi @${facts.author}, thanks for the contribution! One small heads-up from Spoon.

This pull request comes from your fork's \`${facts.headRef}\` branch. That works, but it tends to cause trouble later: anything you push to \`${facts.headRef}\` joins this pull request, and your fork gets harder to keep in sync with this repository.

If you'd like to avoid that, you can move the work to its own branch:

1. In your fork, create a new branch from \`${facts.headRef}\` (for example \`my-change\`).
2. Open a new pull request from that branch.
3. Close this one.

Totally optional, and the maintainers can still review this pull request as it is.`;
}

// Pull the facts out of a raw webhook payload. null = not a usable payload,
// or one we can't act on (no installation means we have no way to log in).
export function extractFacts(
  payload: unknown,
): { facts: PullRequestFacts; action: string; installationId: number } | null {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success || !parsed.data.installation) return null;

  const { action, installation, pull_request: pr } = parsed.data;
  return {
    action,
    installationId: installation.id,
    facts: {
      number: pr.number,
      author: pr.user.login,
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
// Returns a short outcome string, in the same spirit as webhook_deliveries.outcome.
export async function runPullRequestChecks(
  apiFor: (installationId: number) => PrCommentApi,
  payload: unknown,
): Promise<string> {
  const extracted = extractFacts(payload);
  if (!extracted) return "checks skipped: payload not usable";

  // Only judge a PR when it's first opened. Edits, closes and review
  // requests must not spawn new comments.
  if (extracted.action !== "opened") return `checks skipped: action "${extracted.action}"`;

  const { facts, installationId } = extracted;
  if (!isFromDefaultBranch(facts)) return "checks passed: nothing to flag";

  const api = apiFor(installationId);

  // Idempotency: if we already commented (a retry, a redelivery), stop.
  if (await api.hasComment(facts.owner, facts.repo, facts.number, MAIN_BRANCH_MARKER)) {
    return "checks done: warning already posted";
  }

  await api.createComment(facts.owner, facts.repo, facts.number, mainBranchComment(facts));
  return "checks done: posted default-branch warning";
}