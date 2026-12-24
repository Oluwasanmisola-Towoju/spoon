import type pg from "pg";
import { z } from "zod";
import type { SecretScanQueue } from "../queue/secret-scan-queue.js";
import { headShaSchema, type SecretScanJob } from "../types/secret-scan.js";
import { SECRET_ADVISORY_MARKER } from "./secret-advisory.js";
import type { PullRequestScan } from "./secret-scanner.js";
import type { Queryable } from "./store.js";

// A pending scan as the worker reads it back from PostgreSQL.
export interface PendingScan extends SecretScanJob {
    installationId: number;
    deliveryId: string | null;
    requests: number;
    requestedBaseSha: string | null; // the comparison the owning event asked for, when it said
    confirmedBaseSha: string | null; // the requested base, once GitHub has shown it live
    owner: string | null; // the run that has claimed the current attempt
}

// Only these fields decide whether an event asks for a scan. Live state is checked later.
const scanEventSchema = z.object({
    action: z.enum(["opened", "reopened", "synchronize", "edited"]),
    changes: z.object({ base: z.object({ sha: z.object({ from: headShaSchema }) }) }).optional(),
    installation: z.object({ id: z.number().int().positive() }),
    pull_request: z.object({
        number: z.number().int().positive(),
        state: z.literal("open"),
        updated_at: z.string(),
        head: z.object({ sha: headShaSchema }),
        base: z.object({ sha: headShaSchema.optional(), repo: z.object({ id: z.number().int().positive() }) }),
    }),
});

// Runs inside the webhook's transaction, so a stored event can never lose its scan request.
export async function requestScanForEvent(client: pg.PoolClient, payload: unknown, deliveryId: string, advanced: boolean): Promise<void> {
    const event = scanEventSchema.safeParse(payload);
    if (!event.success) return; // any other event leaves the added lines unchanged
    const { installation, pull_request: pr } = event.data;
    // Metadata-only edits do not supersede a delayed push.
    if (event.data.action === "edited" && !event.data.changes?.base) return;
    // Serialize changes with the worker's final eligibility check and GitHub write.
    const scan = { repositoryId: pr.base.repo.id, number: pr.number, headSha: pr.head.sha };
    await lockForEvent(client, scan);
    // Before the first scan observation on upgrade, retain the legacy guard for existing requests.
    const { rows: [order] } = await client.query<{ older: boolean; newer: boolean | null }>(
        `SELECT comparison_updated_at > $3 AS older, comparison_updated_at < $3 AS newer
         FROM secret_scan_pull_requests WHERE repository_github_id = $1 AND pull_request_number = $2`,
        [scan.repositoryId, scan.number, pr.updated_at]);
    if (order.older) return;
    // An older delivery must not seed a misleading baseline for a pre-upgrade
    // pending comparison. Its exact event time cannot be recovered from stats.
    if (order.newer === null && !advanced) {
        const existing = await client.query(`SELECT 1 FROM secret_scans
            WHERE repository_github_id = $1 AND pull_request_number = $2 AND status = 'pending' LIMIT 1`,
            [scan.repositoryId, scan.number]);
        if (existing.rowCount) return;
    }
    const fresher = order.newer ?? advanced;
    if (order.newer !== false) await client.query(
        `UPDATE secret_scan_pull_requests SET comparison_updated_at = $3
         WHERE repository_github_id = $1 AND pull_request_number = $2`, [scan.repositoryId, scan.number, pr.updated_at]);
    // A worker may still resume a scan that was closed as failed, but not once a newer event has
    // replaced its comparison. Raising the request count withdraws that permission.
    if (fresher) await client.query(`UPDATE secret_scans SET requests = requests + 1
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND status = 'failed'
          AND (head_sha <> $3 OR requested_base_sha IS DISTINCT FROM $4)`, [...keyOf(scan), pr.base.sha ?? null]);
    // Edits never enqueue work. A retarget only affects the exact old comparison, so a delayed
    // edit cannot touch a different base. It invalidates a result, and moves a scan that has none yet.
    if (event.data.action === "edited") {
        const previous = event.data.changes?.base.sha.from;
        if (previous && previous !== pr.base.sha) {
            // GitHub's reads can show the new base before this event, which closes the scan unscanned.
            // Reopen it then, but never one that holds a result. This runs first to tell them apart.
            if (fresher) await client.query(`UPDATE secret_scans SET requested_base_sha = $5, confirmed_base_sha = NULL, requests = requests + 1,
                  attempts = 0, repair_attempt = NULL, status = 'pending', detail = NULL, finished_at = NULL,
                  attempt_owner = CASE WHEN status = 'pending' THEN attempt_owner END,
                  attempt_expires_at = CASE WHEN status = 'pending' THEN attempt_expires_at END
                WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3 AND requested_base_sha = $4
                  AND (status = 'pending' OR (status = 'superseded' AND detail = 'pull request base changed'
                    AND base_sha IS DISTINCT FROM requested_base_sha))`, [...keyOf(scan), previous, pr.base.sha ?? null]);
            await client.query(`UPDATE secret_scans SET status = 'superseded', detail = 'pull request base changed'
                WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3
                  AND base_sha = $4 AND status = 'completed'`, [...keyOf(scan), previous]);
        }
        return;
    }
    // A confirmed newer push revokes any older head even while REST still shows it.
    if (fresher) {
        await client.query(`UPDATE secret_scans SET status = 'superseded', detail = 'newer push received', finished_at = now()
            WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha <> $3 AND status = 'pending'`,
            keyOf(scan));
    }
    await requestScan(client, scan, installation.id, deliveryId, pr.base.sha, fresher);
}

// Create a scan, or ask again when its result is missing, outdated, or may be overtaken by this event.
// A new comparison starts with a full retry budget. Reopening a finished scan drops any leftover
// claim, but a pending scan keeps its running worker.
export async function requestScan(db: Queryable, scan: SecretScanJob, installationId: number, deliveryId?: string, baseSha?: string, fresher = false): Promise<void> {
    await db.query(
        `INSERT INTO secret_scans (repository_github_id, pull_request_number, head_sha, installation_id, delivery_id, requested_base_sha)
         VALUES ($1, $2, $3, $4, $5, $7)
         ON CONFLICT (repository_github_id, pull_request_number, head_sha) DO UPDATE SET
           status = 'pending', attempts = CASE WHEN secret_scans.status = 'pending' AND secret_scans.requested_base_sha IS NOT DISTINCT FROM EXCLUDED.requested_base_sha THEN secret_scans.attempts ELSE 0 END,
           repair_attempt = CASE WHEN secret_scans.status = 'pending' AND secret_scans.requested_base_sha IS NOT DISTINCT FROM EXCLUDED.requested_base_sha THEN secret_scans.repair_attempt END,
           attempt_owner = CASE WHEN secret_scans.status = 'pending' THEN secret_scans.attempt_owner END,
           attempt_expires_at = CASE WHEN secret_scans.status = 'pending' THEN secret_scans.attempt_expires_at END,
           requests = secret_scans.requests + 1, installation_id = EXCLUDED.installation_id,
           delivery_id = COALESCE(EXCLUDED.delivery_id, secret_scans.delivery_id), requested_base_sha = EXCLUDED.requested_base_sha,
           confirmed_base_sha = NULL, base_sha = NULL, -- a new request has no result yet
           detail = NULL, requested_at = now(), finished_at = NULL
         WHERE secret_scans.status IN ('blocked', 'failed')
            OR (secret_scans.status = 'superseded' AND (EXCLUDED.delivery_id IS NOT NULL
                OR secret_scans.detail IS DISTINCT FROM 'newer push received'))
            OR (secret_scans.status = 'pending' AND EXCLUDED.delivery_id IS NOT NULL AND (
                ($8 AND secret_scans.requested_base_sha IS DISTINCT FROM EXCLUDED.requested_base_sha)
                OR (secret_scans.attempts > 0 AND secret_scans.requested_base_sha IS NOT DISTINCT FROM EXCLUDED.requested_base_sha)))
            OR (secret_scans.status = 'completed' AND (
                $7::text IS NULL OR secret_scans.base_sha IS DISTINCT FROM $7
                OR NOT EXISTS (SELECT FROM secret_scan_pull_requests latest WHERE latest.repository_github_id = $1
                    AND latest.pull_request_number = $2 AND latest.scanned_head_sha = $3)
                OR EXISTS (SELECT FROM pull_request_warnings advisory WHERE advisory.repository_github_id = $1
                    AND advisory.pull_request_number = $2 AND advisory.marker = $6 AND advisory.updating)))`,
        [scan.repositoryId, scan.number, scan.headSha, installationId, deliveryId ?? null, SECRET_ADVISORY_MARKER, baseSha ?? null, fresher],
    );
}

const keyOf = (scan: SecretScanJob) => [scan.repositoryId, scan.number, scan.headSha];

// Inside the publication transaction, keep a deferred retarget from changing the
// comparison until commit. The initial standalone read releases its lock immediately.
export async function loadPendingScan(db: Queryable, job: SecretScanJob): Promise<PendingScan | null> {
    const { rows } = await db.query<{ installation_id: string; delivery_id: string | null; requests: number; requested_base_sha: string | null; confirmed_base_sha: string | null; attempt_owner: string | null }>(
        `SELECT installation_id, delivery_id, requests, requested_base_sha, confirmed_base_sha, attempt_owner FROM secret_scans
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3 AND status = 'pending' FOR UPDATE`, keyOf(job),
    );
    const row = rows[0];
    return row ? { ...job, installationId: Number(row.installation_id), deliveryId: row.delivery_id, requests: row.requests, requestedBaseSha: row.requested_base_sha, confirmedBaseSha: row.confirmed_base_sha, owner: row.attempt_owner } : null;
}

// Count the attempt before doing any work, so a crash still uses up part of the budget.
// Claim it for one worker. Two minutes outlast the reads made before publication, which each time
// out after ten seconds. An expired claim lets another worker start,
// but if that one runs out of budget, the first can still publish its result (see resumeFailed).
export async function startAttempt(db: Queryable, scan: PendingScan, owner: string) {
    const { rows } = await db.query<{ attempts: number; recovered: boolean }>(
        `UPDATE secret_scans SET attempts = attempts + 1, attempt_owner = $5, attempt_expires_at = now() + interval '2 minutes'
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3
           AND status = 'pending' AND requests = $4 AND (attempt_expires_at IS NULL OR attempt_expires_at <= now())
         RETURNING attempts, COALESCE(attempts <= repair_attempt, FALSE) AS recovered`, [...keyOf(scan), scan.requests, owner],
    );
    return rows[0] ?? null;
}

// A duplicate that ran out of budget closed this scan while its first worker was still running.
// "failed" does not mean the comparison is wrong, so that worker may take the scan back. Commit this
// before it publishes, so a crash after the write leaves pending work instead of a closed scan.
export async function resumeFailed(client: pg.PoolClient, scan: PendingScan): Promise<boolean> {
    const resumed = await client.query(`UPDATE secret_scans SET status = 'pending', detail = NULL, finished_at = NULL,
          attempt_owner = $5, attempt_expires_at = now() + interval '2 minutes'
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3 AND status = 'failed' AND requests = $4`,
        [...keyOf(scan), scan.requests, scan.owner]);
    return resumed.rowCount === 1;
}

// Let the next attempt start without waiting for the claim to expire.
export async function releaseAttempt(db: Queryable, scan: PendingScan): Promise<void> {
    await db.query(`UPDATE secret_scans SET attempt_owner = NULL, attempt_expires_at = NULL
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3 AND attempt_owner = $4`,
        [...keyOf(scan), scan.owner]);
}

// Remember that GitHub has shown the requested base, for whichever worker continues this scan.
export async function confirmBase(db: Queryable, scan: PendingScan): Promise<void> {
    await db.query(`UPDATE secret_scans SET confirmed_base_sha = requested_base_sha
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3
          AND status = 'pending' AND requests = $4 AND attempt_owner = $5`, [...keyOf(scan), scan.requests, scan.owner]);
}

// Record a retarget that GitHub reported after confirming the requested base. Runs outside the
// worker's transaction, so the rollback that follows cannot erase it. A worker that lost its claim
// must not redirect the one that replaced it. With newBudget, the current start becomes the
// first one for the new base.
export async function moveRequestedBase(db: Queryable, scan: PendingScan, baseSha: string, newBudget = false): Promise<boolean> {
    const moved = await db.query(`UPDATE secret_scans SET requested_base_sha = $5, confirmed_base_sha = $5,
          attempts = CASE WHEN $8::boolean THEN 1 ELSE attempts END, repair_attempt = CASE WHEN $8::boolean THEN NULL ELSE repair_attempt END
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3
          AND status = 'pending' AND requested_base_sha IS NOT DISTINCT FROM $4 AND requests = $6
          AND attempt_owner IS NOT DISTINCT FROM $7`,
        [...keyOf(scan), scan.requestedBaseSha, baseSha, scan.requests, scan.owner, newBudget]);
    return moved.rowCount === 1;
}

// Close a scan without a result. Returns false when a newer event asked for the same head meanwhile,
// or when another worker has taken over, because its attempt may still succeed.
export async function closeScan(db: Queryable, scan: PendingScan, status: "superseded" | "blocked" | "failed", detail: string): Promise<boolean> {
    const closed = await db.query(
        `UPDATE secret_scans SET status = $4, detail = $5, finished_at = now()
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3 AND status = 'pending' AND requests = $6
           AND requested_base_sha IS NOT DISTINCT FROM $7 AND attempt_owner IS NOT DISTINCT FROM $8`,
        [...keyOf(scan), status, detail, scan.requests, scan.requestedBaseSha, scan.owner],
    );
    return closed.rowCount === 1;
}

// Wait for this PR's lock, so scans of different heads finish strictly one after another.
export async function lockPullRequest(client: pg.PoolClient, scan: SecretScanJob): Promise<void> {
    await client.query(`INSERT INTO secret_scan_pull_requests (repository_github_id, pull_request_number)
        VALUES ($1, $2) ON CONFLICT DO NOTHING`, [scan.repositoryId, scan.number]);
    await client.query(`SELECT 1 FROM secret_scan_pull_requests
        WHERE repository_github_id = $1 AND pull_request_number = $2 FOR NO KEY UPDATE`, [scan.repositoryId, scan.number]);
}

// Another worker's slow GitHub calls hold the PR lock. Waiting here would occupy a webhook slot that
// other repositories need, so give up quickly and let the queue try this delivery again.
export class ScanBusyError extends Error {}

async function lockForEvent(client: pg.PoolClient, scan: SecretScanJob): Promise<void> {
    await client.query("SET LOCAL lock_timeout = '500ms'");
    await lockPullRequest(client, scan).catch((error: { code?: string }) => {
        throw error.code === "55P03" ? new ScanBusyError() : error; // lock_not_available
    });
    await client.query("SET LOCAL lock_timeout TO DEFAULT");
}

// Store counts only. The caller has confirmed that this head is still live.
export async function completeScan(client: pg.PoolClient, scan: PendingScan, result: PullRequestScan, detail: string, baseSha: string): Promise<string | null> {
    // RETURNING identifies the delivery that owns the row at the instant of completion.
    // A newer event may have asked for another comparison meanwhile, so require the one scanned.
    const { rows } = await client.query<{ delivery_id: string | null }>(
        `UPDATE secret_scans SET status = 'completed', finding_count = $4, skipped_files = $5, more_files = $6,
         complete = $7, detail = $8, base_sha = $9, finished_at = now()
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3 AND status = 'pending'
           AND (requested_base_sha IS NULL OR requested_base_sha = $9) RETURNING delivery_id`,
        [...keyOf(scan), result.findings.length, result.skippedFiles, result.moreFiles, result.complete, detail, baseSha],
    );

    if (!rows.length) throw new Error("Scan no longer pending");

    // Remember this head as the latest result, and that the comment now matches it.
    await client.query(`UPDATE secret_scan_pull_requests SET scanned_head_sha = $3
        WHERE repository_github_id = $1 AND pull_request_number = $2`, keyOf(scan));
    await client.query(`UPDATE pull_request_warnings SET updating = FALSE
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3`, [scan.repositoryId, scan.number, SECRET_ADVISORY_MARKER]);
    return rows[0].delivery_id;
}

// A PATCH can outlive its transaction. Record each one independently so a newer
// worker cannot acknowledge it. The timeout also covers a crash before cleanup.
export async function trackEdit(db: Queryable, scan: SecretScanJob): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
        `INSERT INTO secret_advisory_edits (repository_github_id, pull_request_number)
         VALUES ($1, $2) RETURNING id`, [scan.repositoryId, scan.number]);
    return rows[0].id;
}

// How often a repair may start beyond the normal budget. A failure there is final, so only
// a retarget or a worker that died leaves another start.
export const MAX_REPAIR_STARTS = 3;

// Consume abandoned edits atomically under the same PR lock as publication.
// A pending comparison already has a worker. Otherwise revisit the latest result.
async function recoverEdits(db: Queryable): Promise<void> {
    await db.query(`WITH expired AS (
        SELECT e.id FROM secret_advisory_edits e JOIN secret_scan_pull_requests p
          USING (repository_github_id, pull_request_number)
        WHERE e.recover_at <= now() ORDER BY e.id LIMIT 500 FOR UPDATE OF e, p SKIP LOCKED
    ), repair AS (
        DELETE FROM secret_advisory_edits WHERE id IN (SELECT id FROM expired)
        RETURNING repository_github_id, pull_request_number
    ), dirty AS (
        UPDATE pull_request_warnings w SET updating = TRUE FROM repair r
        WHERE w.repository_github_id = r.repository_github_id AND w.pull_request_number = r.pull_request_number
          AND w.marker = $1 RETURNING w.repository_github_id, w.pull_request_number
    )
    UPDATE secret_scans s SET status = 'pending', repair_attempt = attempts + $2::integer, attempt_owner = NULL, attempt_expires_at = NULL, finished_at = NULL, requested_at = now(), requests = requests + 1
    FROM dirty JOIN secret_scan_pull_requests p USING (repository_github_id, pull_request_number)
    WHERE s.repository_github_id = p.repository_github_id AND s.pull_request_number = p.pull_request_number
      AND s.head_sha = p.scanned_head_sha AND s.status = 'completed'
      AND NOT EXISTS (SELECT FROM secret_scans other WHERE other.repository_github_id = s.repository_github_id
          AND other.pull_request_number = s.pull_request_number AND other.status = 'pending')`, [SECRET_ADVISORY_MARKER, MAX_REPAIR_STARTS]);
}

// Reserve attempts beyond the budget only for an advisory that was, or may have been, posted and awaits reconciliation.
export async function needsRepair(db: Queryable, scan: SecretScanJob): Promise<boolean> {
    const result = await db.query(`SELECT 1 FROM pull_request_warnings
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3 AND updating AND state IN ('posted', 'sending')`,
        [scan.repositoryId, scan.number, SECRET_ADVISORY_MARKER]);
    return result.rowCount === 1;
}

export interface ScanDispatcher {
    dispatch(deliveryId: string): Promise<void>;
    recover(): Promise<void>;
}

// Moves pending rows from PostgreSQL to the queue. Queueing the same scan twice is harmless.
export function createScanDispatcher(db: Queryable, queue: SecretScanQueue): ScanDispatcher {
    // A restart can safely revisit the first page. Preserve PostgreSQL microseconds
    // and use the primary key to break ties between requests in the same transaction.
    type Cursor = { requested_at: string; repository_github_id: string; pull_request_number: number; head_sha: string };
    let cursor: Cursor | undefined;
    const enqueue = async (deliveryId: string | null) => {
        // Oldest first, in batches, so a long outage cannot flood one recovery pass.
        const after = deliveryId === null ? cursor : undefined;
        const { rows } = await db.query<Cursor>(
            `SELECT requested_at::text, repository_github_id, pull_request_number, head_sha FROM secret_scans s
             WHERE status = 'pending' AND ($1::text IS NULL OR delivery_id = $1)
               AND ($2::timestamptz IS NULL OR (s.requested_at, repository_github_id, pull_request_number, head_sha)
                    > ($2, $3, $4, $5))
             ORDER BY s.requested_at, repository_github_id, pull_request_number, head_sha LIMIT 500`,
            [deliveryId, after?.requested_at, after?.repository_github_id, after?.pull_request_number, after?.head_sha],
        );
        for (const row of rows) {
            await queue.add({ repositoryId: Number(row.repository_github_id), number: row.pull_request_number, headSha: row.head_sha });
        }
        // Only advance after successful enqueueing. A short page completes the rotation.
        if (deliveryId === null) cursor = rows.length === 500 ? rows.at(-1) : undefined;
    };
    return {
        dispatch: (deliveryId) => enqueue(deliveryId),
        async recover() {
            await recoverEdits(db);
            await enqueue(null);
        },
    };
}
