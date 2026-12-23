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
}

// Only these fields decide whether an event asks for a scan. Live state is checked later.
const scanEventSchema = z.object({
    action: z.enum(["opened", "reopened", "synchronize", "edited"]),
    changes: z.object({ base: z.object({ sha: z.object({ from: headShaSchema }) }) }).optional(),
    installation: z.object({ id: z.number().int().positive() }),
    pull_request: z.object({
        number: z.number().int().positive(),
        state: z.literal("open"),
        head: z.object({ sha: headShaSchema }),
        base: z.object({ sha: headShaSchema.optional(), repo: z.object({ id: z.number().int().positive() }) }),
    }),
});

// Runs inside the webhook's transaction, so a stored event can never lose its scan request.
export async function requestScanForEvent(client: pg.PoolClient, payload: unknown, deliveryId: string, fresher: boolean): Promise<void> {
    const event = scanEventSchema.safeParse(payload);
    if (!event.success) return; // any other event leaves the added lines unchanged
    const { installation, pull_request: pr } = event.data;
    // Serialize changes with the worker's final eligibility check and GitHub write.
    const scan = { repositoryId: pr.base.repo.id, number: pr.number, headSha: pr.head.sha };
    await lockPullRequest(client, scan);
    // Edits never enqueue work. A retarget only invalidates the exact old comparison,
    // so a delayed edit cannot supersede a result for a different base.
    if (event.data.action === "edited") {
        const previous = event.data.changes?.base.sha.from;
        if (previous && previous !== pr.base.sha) {
            await client.query(`UPDATE secret_scans SET status = 'superseded', detail = 'pull request base changed'
                WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3
                  AND ((base_sha = $4 AND status = 'completed')
                    OR (requested_base_sha = $4 AND status = 'pending' AND $5))`, [pr.base.repo.id, pr.number, pr.head.sha, previous, fresher]);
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
export async function requestScan(db: Queryable, scan: SecretScanJob, installationId: number, deliveryId?: string, baseSha?: string, fresher = false): Promise<void> {
    await db.query(
        `INSERT INTO secret_scans (repository_github_id, pull_request_number, head_sha, installation_id, delivery_id, requested_base_sha)
         VALUES ($1, $2, $3, $4, $5, $7)
         ON CONFLICT (repository_github_id, pull_request_number, head_sha) DO UPDATE SET
           status = 'pending', attempts = CASE WHEN secret_scans.status = 'pending' THEN secret_scans.attempts ELSE 0 END,
           requests = secret_scans.requests + 1, installation_id = EXCLUDED.installation_id,
           delivery_id = COALESCE(EXCLUDED.delivery_id, secret_scans.delivery_id), requested_base_sha = EXCLUDED.requested_base_sha,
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
    const { rows } = await db.query<{ installation_id: string; delivery_id: string | null; requests: number; requested_base_sha: string | null }>(
        `SELECT installation_id, delivery_id, requests, requested_base_sha FROM secret_scans
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3 AND status = 'pending' FOR UPDATE`, keyOf(job),
    );
    const row = rows[0];
    return row ? { ...job, installationId: Number(row.installation_id), deliveryId: row.delivery_id, requests: row.requests, requestedBaseSha: row.requested_base_sha } : null;
}

// Count the attempt before doing any work, so a crash still uses up part of the budget.
export async function startAttempt(db: Queryable, scan: PendingScan): Promise<number> {
    const { rows } = await db.query<{ attempts: number }>(
        `UPDATE secret_scans SET attempts = attempts + 1
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3
           AND status = 'pending' AND requests = $4 RETURNING attempts`, [...keyOf(scan), scan.requests],
    );
    return rows[0]?.attempts ?? 0;
}

// Record a retarget that GitHub reported after confirming the requested base. Runs outside the
// worker's transaction, so the rollback that follows cannot erase it.
export async function moveRequestedBase(db: Queryable, scan: PendingScan, baseSha: string): Promise<void> {
    await db.query(`UPDATE secret_scans SET requested_base_sha = $5
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3
          AND status = 'pending' AND requested_base_sha IS NOT DISTINCT FROM $4 AND requests = $6`,
        [...keyOf(scan), scan.requestedBaseSha, baseSha, scan.requests]);
}

// Close a scan without a result. Returns false when a newer event asked for the same head meanwhile.
export async function closeScan(db: Queryable, scan: PendingScan, status: "superseded" | "blocked" | "failed", detail: string): Promise<boolean> {
    const closed = await db.query(
        `UPDATE secret_scans SET status = $4, detail = $5, finished_at = now()
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND head_sha = $3 AND status = 'pending' AND requests = $6`,
        [...keyOf(scan), status, detail, scan.requests],
    );
    return closed.rowCount === 1;
}

// Wait for this PR's lock, so scans of different heads finish strictly one after another.
export async function lockPullRequest(client: pg.PoolClient, scan: SecretScanJob): Promise<void> {
    await client.query(`INSERT INTO secret_scan_pull_requests (repository_github_id, pull_request_number)
        VALUES ($1, $2) ON CONFLICT DO NOTHING`, [scan.repositoryId, scan.number]);
    await client.query(`SELECT 1 FROM secret_scan_pull_requests
        WHERE repository_github_id = $1 AND pull_request_number = $2 FOR UPDATE`, [scan.repositoryId, scan.number]);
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
        recover: () => enqueue(null), // finds scans whose job was lost or never queued
    };
}
