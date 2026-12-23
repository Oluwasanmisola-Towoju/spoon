import { createHash } from "node:crypto";
import { resemblesCredential } from "./secret-scanner.js";
import type pg from "pg";
import { z } from "zod";
import type { WebhookJob } from "../types/webhook.js";
import { requestScanForEvent } from "./secret-scan-store.js";
import { observePullRequests, recordPrivateRepository, upsertForker, upsertRepository } from "./store.js";

// a payload that can never succeed, however many times we retry (wrong shape,
// missing fields). The worker turns this into "fail permanently, don't retry".
export class PermanentWebhookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentWebhookError";
  }
}

// ---- Schemas: the parts of GitHub's payloads that Spoon relies on ----
// the payload is untrusted input from outside our system, so we validate it
// with zod before using any field. Unknown extra fields are simply ignored.
const userSchema = z.object({
  id: z.number().int(),
  login: z.string(),
  avatar_url: z.string().nullish(),
});

const repositorySchema = z.object({
  slugDigest: z.string().regex(/^[a-f0-9]{64}$/).optional().catch(undefined),
  id: z.number().int(),
  name: z.string(),
  owner: z.object({ login: z.string() }),
  forks_count: z.number().int().nullish(),
});

// Visibility changes arrive as repository events and can also be observed on other deliveries.
export const privateRepositorySchema = z.object({
  repository: z.object({ id: z.number().int(), private: z.literal(true), updated_at: z.iso.datetime({ offset: true }).optional().catch(undefined) }),
});

// GitHub repository timestamps can be ISO strings or whole Unix seconds.
const githubTime = z.union([
  z.iso.datetime({ offset: true }),
  z.number().int().min(0).max(253402300799).transform(seconds => new Date(seconds * 1000).toISOString()),
]);

const forkEventSchema = z.object({
  forkee: z.object({ id: z.number().int(), owner: userSchema, created_at: githubTime.optional() }),
  repository: repositorySchema,
});

const pullRequestEventSchema = z.object({
  action: z.string(),
  pull_request: z.object({
    id: z.number().int(),
    number: z.number().int(),
    title: z.string(),
    state: z.enum(["open", "closed"]),
    merged_at: z.string().nullish(),
    created_at: z.string(),
    updated_at: z.string(),
    user: userSchema.nullable(),
    head: z.object({ repo: z.object({ id: z.number().int() }).nullable() }),
    base: z.object({ repo: z.object({ id: z.number().int() }) }),
  }),
  repository: repositorySchema,
});

// Retain only fields consumed by ingestion, advisory checks and scan dispatch.
// In particular, PR descriptions and edited text can contain entire source patches.
const prJobSchema = pullRequestEventSchema.extend({
  // Only the previous base commit matters. Edited bodies and branch names stay out of Redis.
  changes: z.object({ base: z.object({ sha: z.object({ from: z.string() }) }) }).optional().catch(undefined),
  installation: z.object({ id: z.number().int() }).nullish(),
  pull_request: pullRequestEventSchema.shape.pull_request.extend({
    merged: z.boolean().optional(),
    head: z.object({
      ref: z.string().optional(),
      sha: z.string().optional(),
      repo: z.object({ id: z.number().int(), default_branch: z.string().optional() }).nullable(),
    }).transform(({ ref, repo, sha }) => ({
      // Compare before redaction. Redis only needs the decision, never the branch names.
      sha, repo: repo && { id: repo.id }, fromDefaultBranch: !!ref && ref === repo?.default_branch,
    })),
    base: z.object({ sha: z.string().optional(), repo: repositorySchema.pick({ id: true }).extend({
      name: z.string().optional(), owner: repositorySchema.shape.owner.optional(),
    }) }),
  }),
});

export function webhookJobPayload(event: string, payload: unknown): unknown {
  // A malformed event still reaches the worker for permanent failure accounting.
  if (event !== "pull_request" && event !== "fork") return {};
  const parsed = (event === "pull_request" ? prJobSchema : forkEventSchema).safeParse(payload);
  if (!parsed.success) return {};

  // Only the receiver may supply this identity. A filtered job can match a synced
  // slug without putting the original name in Redis.
  const repo = parsed.data.repository;
  delete repo.slugDigest;
  if (resemblesCredential(repo.owner.login) || resemblesCredential(repo.name)) {
    repo.slugDigest = createHash("sha256").update(`${repo.owner.login}/${repo.name}`.toLowerCase()).digest("hex");
  }

  // Redact credential-shaped metadata before it can reach Redis, stats or branch advisories.
  return JSON.parse(JSON.stringify(parsed.data, (_key, value) =>
    typeof value === "string" && resemblesCredential(value) ? "[redacted]" : value));
}

// only these actions can change what we store about a PR. Others (labeled,
// assigned, review_requested, ...) are ignored so the queue stays cheap.
const TRACKED_PR_ACTIONS = new Set(["opened", "reopened", "closed", "edited"]);

function parse<T>(schema: z.ZodType<T>, payload: unknown, event: string): T {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new PermanentWebhookError(`Malformed ${event} payload`);
  }
  return result.data;
}

// ---- Handlers: one per event type. Each returns a short outcome string ----

async function handleFork(client: pg.PoolClient, payload: unknown): Promise<string> {
  const event = parse(forkEventSchema, payload, "fork");
  const repositoryId = await upsertRepository(client, {
    id: event.repository.id,
    owner: event.repository.owner.login,
    name: event.repository.name,
    slugDigest: event.repository.slugDigest,
    forksCount: event.repository.forks_count,
    forksCountObservedAt: event.forkee.created_at,
  });
  const forkerId = await upsertForker(client, {
    id: event.forkee.owner.id,
    login: event.forkee.owner.login,
    avatarUrl: event.forkee.owner.avatar_url,
  });
  await client.query(
    `INSERT INTO forks (github_id, repository_id, forker_id, created_at) VALUES ($1, $2, $3, clock_timestamp())
     ON CONFLICT (github_id) DO UPDATE SET repository_id = EXCLUDED.repository_id, forker_id = EXCLUDED.forker_id`,
    [event.forkee.id, repositoryId, forkerId]
  );
  return "stored fork";
}

async function handlePullRequest(client: pg.PoolClient, payload: unknown, scanDeliveryId?: string): Promise<string> {
  const event = parse(pullRequestEventSchema, payload, "pull_request");
  const pr = event.pull_request;

  const advanced = await observePullRequests(client, [pr.id], [pr.updated_at]);
  // The observation upsert locks this PR until commit. Equal timestamps can still
  // describe distinct pushes, but cannot prove a conflicting base is newer.
  if (scanDeliveryId) {
    const current = advanced || (await client.query(
      "SELECT 1 FROM pr_advisory_observations WHERE github_id = $1 AND source_updated_at = $2",
      [pr.id, pr.updated_at],
    )).rowCount;
    if (current) await requestScanForEvent(client, payload, scanDeliveryId, advanced === 1);
  }
  if (!TRACKED_PR_ACTIONS.has(event.action)) return `ignored: action "${event.action}" is not tracked`;

  // Same rule as the REST sync: a PR is "from a fork" when its source repo
  // differs from the repo it targets, or the source repo has been deleted.
  const fromFork = pr.head.repo === null || pr.head.repo.id !== pr.base.repo.id;
  if (!fromFork) return "ignored: not from a fork";
  if (!pr.user && pr.state === "open") return "ignored: author account was deleted";

  // A delayed PR snapshot must not replace the total obtained from a fork event or sync.
  const repositoryId = await upsertRepository(client, {
    id: event.repository.id,
    owner: event.repository.owner.login,
    name: event.repository.name,
    slugDigest: event.repository.slugDigest,
  });
  // Keep a closure with a deleted author so a delayed open event cannot trigger a warning.
  const forkerId = pr.user ? await upsertForker(client, {
    id: pr.user.id,
    login: pr.user.login,
    avatarUrl: pr.user.avatar_url,
  }) : null;

  // Preserve merges and resolve equal-second snapshots in favor of closure unless explicitly reopened.
  await client.query(
    `INSERT INTO pull_requests
       (github_id, repository_id, forker_id, number, title, state, merged_at, created_at, source_updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (github_id) DO UPDATE SET
       title = EXCLUDED.title,
       state = EXCLUDED.state,
       merged_at = EXCLUDED.merged_at,
       source_updated_at = EXCLUDED.source_updated_at
     WHERE pull_requests.state <> 'merged' AND (
       pull_requests.source_updated_at IS NULL
       OR EXCLUDED.source_updated_at > pull_requests.source_updated_at
       OR (EXCLUDED.source_updated_at = pull_requests.source_updated_at
           AND (EXCLUDED.state <> 'open' OR pull_requests.state = 'open' OR $10 = 'reopened'))
     )`,
    [
      pr.id,
      repositoryId,
      forkerId,
      pr.number,
      pr.title,
      pr.merged_at ? "merged" : pr.state,
      pr.merged_at ?? null,
      pr.created_at,
      pr.updated_at,
      event.action,
    ]
  );
  // Author identity can be recovered from an older snapshot, even after a merge.
  if (forkerId) await client.query(
    "UPDATE pull_requests SET forker_id = $2 WHERE github_id = $1 AND forker_id IS NULL", [pr.id, forkerId],
  );
  return "stored pull request";
}

// Commit stats and the delivery marker together so a retry can only replay an uncommitted write.
export async function processWebhook(db: pg.Pool, job: WebhookJob, options: { scanSecrets?: boolean } = {}): Promise<string> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // A queued job can outlive the receiver's delivery row during an upgrade or lost acknowledgement.
    await client.query(
      `INSERT INTO webhook_deliveries (delivery_id, event) VALUES ($1, $2)
       ON CONFLICT (delivery_id) DO NOTHING`, [job.deliveryId, job.event]
    );
    const stored = await client.query<{ outcome: string | null; processed_at: Date | null; received_at: string }>(
      `SELECT outcome, processed_at, received_at::text FROM webhook_deliveries WHERE delivery_id = $1 FOR UPDATE`,
      [job.deliveryId],
    );
    const previous = stored.rows[0];
    const visibility = privateRepositorySchema.safeParse(job.payload);
    const needsPrivacyRepair = visibility.success && previous.outcome !== "disabled private widget"
      && previous.outcome !== "ignored: superseded private observation";
    if (previous.processed_at && previous.outcome !== null && !needsPrivacyRepair) {
      await client.query("COMMIT");
      return previous.outcome;
    }

    // A private visibility observation is authoritative even when the stats fields are incomplete.
    let outcome: string;
    if (visibility.success) {
      const repo = visibility.data.repository;
      const applied = await recordPrivateRepository(client, repo.id, repo.updated_at, previous.received_at);
      outcome = applied ? "disabled private widget" : "ignored: superseded private observation";
    } else {
      switch (job.event) {
        case "fork":
          outcome = await handleFork(client, job.payload);
          break;
        case "pull_request":
          outcome = await handlePullRequest(client, job.payload, options.scanSecrets ? job.deliveryId : undefined);
          break;
        default:
          outcome = `ignored: event "${job.event}" is not handled`;
      }
    }

    await client.query(
      `UPDATE webhook_deliveries SET processed_at = now(), queued_at = COALESCE(queued_at, now()),
       outcome = $2, error = NULL WHERE delivery_id = $1`,
      [job.deliveryId, outcome],
    );
    await client.query("COMMIT");
    return outcome;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
