import type pg from "pg";
import { CommentRateLimitError, CommentRejectedError, CommentUnsentError, installationDeadline, type AdvisoryCommentApi, type AdvisoryComment } from "./pr-checks.js";
import { renderSecretAdvisory, SECRET_ADVISORY_MARKER, type ScannedComparison } from "./secret-advisory.js";
import type { PendingScan } from "./secret-scan-store.js";
import type { PullRequestScan } from "./secret-scanner.js";

// GitHub may or may not have accepted the post, so only looking for it is safe.
export class UnconfirmedPostError extends Error {}

// What publishing this result would do. Deciding first lets the caller recheck GitHub right before a write.
export type AdvisoryPlan =
    | { action: "none"; outcome: "skipped" | "failed"; detail: string }
    | { action: "create"; body: string }
    | { action: "keep" | "update"; comment: AdvisoryComment; body: string };

export interface AdvisoryResult {
    outcome: "posted" | "skipped" | "failed";
    detail: string;
    wrote: boolean;
}

const claimKey = (scan: PendingScan) => [scan.repositoryId, scan.number, SECRET_ADVISORY_MARKER];

export async function planAdvisory(db: pg.Pool, api: AdvisoryCommentApi, scan: PendingScan, result: PullRequestScan, compared: ScannedComparison): Promise<AdvisoryPlan> {
    const { rows } = await db.query<{ state: string; updating: boolean }>(
        `SELECT state, updating FROM pull_request_warnings
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3`, claimKey(scan),
    );
    const state = rows[0]?.state;

    // A clean scan stays silent unless it must correct a write that raced a push or retarget.
    if (!result.findings.length && result.complete && !rows[0]?.updating) {
        return { action: "none", outcome: "skipped", detail: "no potential credentials found" };
    }
    if (state === "failed") return { action: "none", outcome: "failed", detail: "GitHub previously rejected the secret advisory" };

    const body = renderSecretAdvisory(result, compared);
    const comment = await api.findComment(scan.repositoryId, scan.number, SECRET_ADVISORY_MARKER);
    // Only a verified numeric ID may enter storage or an edit URL.
    if (comment && (!Number.isSafeInteger(comment.id) || comment.id <= 0)) throw new Error("Invalid advisory ID");
    if (comment) return { action: comment.body === body ? "keep" : "update", comment, body };
    if (state === "sending") throw new UnconfirmedPostError();
    // Reposting after a deletion needs limits that do not exist yet, so respect the deletion.
    if (state === "posted") return { action: "none", outcome: "skipped", detail: "advisory comment is missing and was not recreated" };
    // An untracked App comment may have existed, but a gap alone never warrants a POST.
    if (!result.findings.length) return { action: "none", outcome: "skipped", detail: "incomplete scan found nothing to report" };
    return { action: "create", body };
}

// Carry out a plan while the caller holds this PR's lock.
export async function applyAdvisory(db: pg.Pool, api: AdvisoryCommentApi, scan: PendingScan, plan: AdvisoryPlan, verifyLock: () => Promise<void>): Promise<AdvisoryResult> {
    if (plan.action === "none") return { outcome: plan.outcome, detail: plan.detail, wrote: false };

    const deadline = await installationDeadline(db, scan.installationId);
    if (plan.action !== "keep" && deadline) throw new CommentRateLimitError(deadline);

    if (plan.action !== "create") {
        await savePosted(db, scan, plan.comment.id);
        if (plan.action === "update") {
            // Commit this note first, so an interrupted edit is never mistaken for a finished one.
            await db.query(`UPDATE pull_request_warnings SET updating = TRUE
                WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3`, claimKey(scan));
            await verifyLock();
            await api.updateComment(scan.repositoryId, plan.comment.id, plan.body);
        }
        const wrote = plan.action === "update";
        return { outcome: "posted", detail: wrote ? "updated the secret advisory" : "secret advisory is already current", wrote };
    }

    // Commit the claim on its own connection first, so a crash cannot lead to a second post.
    const claimed = await db.query(
        `INSERT INTO pull_request_warnings (repository_github_id, pull_request_number, marker, state, sending_delivery_id, updating)
         VALUES ($1, $2, $3, 'sending', $4, TRUE)
         ON CONFLICT (repository_github_id, pull_request_number, marker) DO UPDATE SET
           state = 'sending', updating = TRUE, retry_at = NULL, sending_delivery_id = EXCLUDED.sending_delivery_id
         WHERE pull_request_warnings.state = 'ready'`, [...claimKey(scan), scan.deliveryId],
    );
    if (!claimed.rowCount) throw new UnconfirmedPostError();

    // Losing the lock before dispatch is a confirmed non-send, so release the claim.
    try {
        await verifyLock();
    } catch {
        await setState(db, scan, "ready");
        throw new CommentUnsentError();
    }
    try {
        const commentId = await api.createComment(scan.repositoryId, scan.number, plan.body);
        await savePosted(db, scan, commentId);
        return { outcome: "posted", detail: "posted the secret advisory", wrote: true };
    } catch (error) {
        // Release the claim only when the post certainly never happened.
        if (error instanceof CommentRateLimitError || error instanceof CommentUnsentError) {
            await setState(db, scan, "ready");
            throw error;
        }
        if (error instanceof CommentRejectedError) {
            await setState(db, scan, "failed");
            return { outcome: "failed", detail: error.message, wrote: false };
        }
        throw new UnconfirmedPostError();
    }
}

async function setState(db: pg.Pool, scan: PendingScan, state: "ready" | "failed"): Promise<void> {
    await db.query(
        `UPDATE pull_request_warnings SET state = $4, retry_at = now()
         WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3 AND state = 'sending'`, [...claimKey(scan), state],
    );
}

// Also adopts a comment found on GitHub that this database did not know about.
async function savePosted(db: pg.Pool, scan: PendingScan, commentId: number | undefined): Promise<void> {
    await db.query(
        `INSERT INTO pull_request_warnings (repository_github_id, pull_request_number, marker, state, comment_id)
         VALUES ($1, $2, $3, 'posted', $4)
         ON CONFLICT (repository_github_id, pull_request_number, marker) DO UPDATE SET
           state = 'posted', retry_at = NULL, comment_id = COALESCE(EXCLUDED.comment_id, pull_request_warnings.comment_id)`,
        [...claimKey(scan), commentId ?? null],
    );
}
