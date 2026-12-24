import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { LivePullRequest } from "../types/github.js";
import type { SecretScanJob } from "../types/secret-scan.js";
import { CommentRateLimitError, CommentRejectedError, CommentUnsentError, installationDeadline } from "./pr-checks.js";
import type { ScanClient } from "./scan-client.js";
import { applyAdvisory, planAdvisory, UnconfirmedPostError, type AdvisoryResult } from "./secret-advisory-delivery.js";
import { closeScan, completeScan, confirmBase, loadPendingScan, lockPullRequest, MAX_REPAIR_STARTS, moveRequestedBase, needsRepair, releaseAttempt, requestScan, resumeFailed, trackEdit, startAttempt, type PendingScan } from "./secret-scan-store.js";
import { SECRET_ADVISORY_MARKER } from "./secret-advisory.js";
import { scanPullRequest } from "./secret-scanner.js";
import { recordDeliveryWarning, withTransaction, type Queryable } from "./store.js";

const MAX_ATTEMPTS = 5;

export interface SecretScanDependencies {
    db: pg.Pool;
    apiFor: (installationId: number) => ScanClient;
    enabled: () => boolean;
}

// Tells the worker to repeat this job, to queue a newer head, or to do nothing more.
export type ScanOutcome = { retry: false; followUp?: boolean; terminal?: boolean } | { retry: true; attempt: number; retryAt?: number };

// Whether a scan of this head may go ahead, judged from GitHub's current state.
type Eligibility =
    | { kind: "eligible"; live: LivePullRequest }
    | { kind: "disabled" }
    | { kind: "blocked"; detail: string }
    | { kind: "outdated"; detail: string; live?: LivePullRequest };

async function checkEligibility(api: ScanClient, scan: PendingScan, enabled: () => boolean): Promise<Eligibility> {
    const access = await api.getAccess();
    if (access.suspended) return { kind: "blocked", detail: "GitHub App installation is suspended" };
    if (!access.canWritePullRequests) return { kind: "blocked", detail: "pull request write permission is not granted" };

    const live = await api.getPullRequest(scan.repositoryId, scan.number);
    if (live.private) return { kind: "blocked", detail: "repository is private" };
    if (!live.open) return { kind: "outdated", detail: "pull request is not open" };
    if (live.headSha !== scan.headSha) return { kind: "outdated", detail: "pull request head changed", live };
    // Recheck the switch last, so disabling the feature always prevents the write that follows.
    return enabled() ? { kind: "eligible", live } : { kind: "disabled" };
}

// Run one scan from its stored request. Every step can safely run again.
export async function runSecretScan(dependencies: SecretScanDependencies, job: SecretScanJob): Promise<ScanOutcome> {
    const { db, enabled } = dependencies;
    if (!enabled()) return { retry: false }; // the row stays pending until the feature returns
    const pending = await loadPendingScan(db, job);
    if (!pending) return { retry: false };

    // Waiting out a known cooldown costs no attempt because no request was made.
    const cooldown = await installationDeadline(db, pending.installationId);
    if (cooldown) return { retry: true, attempt: 1, retryAt: cooldown };

    const scan = { ...pending, owner: randomUUID() };
    const started = await startAttempt(db, scan, scan.owner);
    // Another worker is running it, or it just changed. Look again shortly, at no cost to the budget.
    if (!started) return { retry: true, attempt: 1 };
    try {
        return await runAttempt(dependencies, job, scan, started);
    } finally {
        // A lost release only delays the next attempt until the claim expires.
        await releaseAttempt(db, scan).catch(() => console.error("[worker] secret scan claim was not released"));
    }
}

// Carry out one claimed attempt.
async function runAttempt({ db, apiFor, enabled }: SecretScanDependencies, job: SecretScanJob, scan: PendingScan,
    { attempts: attempt, recovered }: { attempts: number; recovered: boolean }): Promise<ScanOutcome> {
    const retry = { retry: true, attempt } as const;
    // Report under this advisory's own name on the webhook delivery that asked for the scan.
    const report = async (outcome: string, detail: string, target: Queryable = db) => {
        if (scan.deliveryId) await recordDeliveryWarning(target, scan.deliveryId, "secret-scan", outcome, detail);
    };

    // Finish a scan that cannot produce a result, unless a newer event asked for it again.
    const close = async (status: "superseded" | "blocked" | "failed", detail: string, outcome = status === "superseded" ? "skipped" : "failed", live?: LivePullRequest): Promise<ScanOutcome> => {
        return withTransaction(db, async (client) => {
            // A worker already waiting to publish goes first, even if its claim expired in that queue.
            await lockPullRequest(client, scan);
            if (!await closeScan(client, scan, status, detail)) return retry;
            await report(outcome, detail, client);
            // Only the current owner may ask for the live head. A newer push may already have replaced this scan.
            if (live) await requestScan(client, { ...job, headSha: live.headSha }, scan.installationId, undefined, live.baseSha);
            return { retry: false, terminal: status !== "superseded" };
        });
    };
    // Beyond the normal budget a failure closes the scan below, so only a retarget or a dead worker leaves a start here.
    if (!recovered && attempt > MAX_ATTEMPTS && (attempt > MAX_ATTEMPTS + MAX_REPAIR_STARTS || !await needsRepair(db, scan))) return close("failed", "retry budget exhausted");

    const stop = async (state: Exclude<Eligibility, { kind: "eligible" }>): Promise<ScanOutcome> => {
        if (state.kind === "disabled") return { retry: false };
        if (state.kind === "blocked") return close("blocked", state.detail);
        // GitHub's API can briefly trail its webhooks, so look twice before dropping a head.
        if (attempt < 2) return retry;
        // Closing holds the PR lock, so a scan of the live head that is completing right now is seen as done.
        const outcome = await close("superseded", state.detail, "skipped", state.live);
        return outcome.retry ? outcome : { retry: false, followUp: state.live !== undefined };
    };

    let retargetedTo: string | undefined;
    try {
        const api = apiFor(scan.installationId);
        const before = await checkEligibility(api, scan, enabled);
        if (before.kind !== "eligible") return await stop(before);
        // GitHub's reads can trail the event that asked for this comparison. Never complete an older one.
        if (scan.requestedBaseSha && before.live.baseSha !== scan.requestedBaseSha) {
            // Once a worker saw the requested base live, another one is a retarget that it could not record.
            const follow = scan.confirmedBaseSha === scan.requestedBaseSha && await moveRequestedBase(db, scan, before.live.baseSha, true);
            if (!follow) return await stop({ kind: "outdated", detail: "pull request base changed" });
            scan = { ...scan, requestedBaseSha: before.live.baseSha };
            attempt = 1; // the new base gets its own retry budget
        } else if (scan.requestedBaseSha && !scan.confirmedBaseSha) await confirmBase(db, scan);
        // Once GitHub has confirmed the requested base, a different one is a later retarget.
        // Follow it on retry, once the rollback has released this transaction's row locks.
        const retargeted = (baseSha: string): never => {
            retargetedTo = baseSha;
            throw new Error("PR comparison changed");
        };

        // Patches and findings exist only inside this function call.
        const result = scanPullRequest(await api.listPatches(scan.repositoryId, scan.number, before.live));

        const client = await db.connect();
        // Without a listener, a connection lost during a GitHub call would crash the whole worker.
        const onLost = () => console.error("[worker] secret scan lost its database connection");
        client.on("error", onLost);
        let editId: string | undefined;
        let editUnknown = false; // GitHub may still apply an edit whose answer never arrived
        try {
            // Hold the PR lock across the GitHub calls. Claims use "db" so a rollback cannot erase them.
            await client.query("BEGIN");
            await lockPullRequest(client, scan);
            // A duplicate may have finished while this worker waited for the row lock.
            let current = await loadPendingScan(client, job);
            if (!current && await resumeFailed(client, scan)) {
                await client.query("COMMIT");
                await client.query("BEGIN");
                await lockPullRequest(client, scan);
                current = await loadPendingScan(client, job); // a newer event may have come in between
            }
            if (!current) {
                await client.query("COMMIT");
                return { retry: false };
            }
            // Coalesce identical comparisons, but never publish for a replaced base or installation.
            if (current.requestedBaseSha !== scan.requestedBaseSha || current.installationId !== scan.installationId) {
                await client.query("COMMIT");
                return retry;
            }
            const plan = await planAdvisory(db, api, scan, result, before.live);
            // Confirm the pinned comparison is still live just before any write.
            const after = await checkEligibility(api, scan, enabled);
            let advisory: AdvisoryResult | undefined;
            let movedTo: LivePullRequest | undefined;
            if (after.kind === "eligible") {
                // A retarget can change the diff without changing the contributor's commit.
                if (after.live.baseSha !== before.live.baseSha) retargeted(after.live.baseSha);
                // Probe the same transaction after network waits. A lost connection released its lock.
                const verifyLock = async () => { await client.query("SELECT 1 /* secret advisory lock */"); };
                await verifyLock();
                // The PR lock permits the foreign-key check on this independent connection.
                if (plan.action === "update") editId = await trackEdit(db, scan);
                advisory = await applyAdvisory(db, api, scan, plan, verifyLock).catch((error: unknown) => {
                    editUnknown = !(error instanceof CommentRateLimitError || error instanceof CommentRejectedError || error instanceof CommentUnsentError);
                    throw error;
                });
                if (editId) await client.query("DELETE FROM secret_advisory_edits WHERE id = $1", [editId]);
                if (advisory.outcome !== "failed") {
                    const owner = await completeScan(client, scan, result, advisory.detail, before.live.baseSha);
                    if (owner) await recordDeliveryWarning(client, owner, "secret-scan", advisory.outcome, advisory.detail);
                }
                // A push during the write may have left an outdated comment, so scan that head next.
                if (advisory.wrote) {
                    const live = await api.getPullRequest(scan.repositoryId, scan.number);
                    if (live.open && live.headSha !== scan.headSha) movedTo = live;
                    // Roll back completion and reconcile the durable comment claim on retry.
                    else if (live.open && live.baseSha !== before.live.baseSha) retargeted(live.baseSha);
                }
                if (movedTo) {
                    // The old result completed, but even a clean follow-up must correct its comment.
                    await client.query(`UPDATE pull_request_warnings SET updating = TRUE
                        WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3`,
                        [scan.repositoryId, scan.number, SECRET_ADVISORY_MARKER]);
                    await requestScan(client, { ...job, headSha: movedTo.headSha }, scan.installationId, undefined, movedTo.baseSha);
                }
            }
            await client.query("COMMIT");
            if (after.kind !== "eligible") return await stop(after);
            if (advisory?.outcome === "failed") return await close("blocked", advisory.detail);
            return movedTo ? { retry: false, followUp: true } : { retry: false };
        } catch (error) {
            // With an intact lock the pending row owns the retry. After lock loss,
            // another worker may have finished already, so wake durable recovery.
            const rolledBack = await client.query("ROLLBACK").catch(onLost);
            if (editId) {
                // Check the comment again once a late edit must have landed, even if a retry succeeds first.
                if (editUnknown) await db.query("UPDATE secret_advisory_edits SET recover_at = now() + interval '30 seconds' WHERE id = $1", [editId]);
                else if (rolledBack) await db.query("DELETE FROM secret_advisory_edits WHERE id = $1", [editId]);
                else await db.query("UPDATE secret_advisory_edits SET recover_at = now() WHERE id = $1", [editId]);
            }
            throw error;
        } finally {
            client.off("error", onLost);
            client.release();
        }
    } catch (error) {
        // Access problems need a person, so stop. Everything else is retried within the budget.
        if (error instanceof CommentRejectedError) return close("blocked", error.message);
        // A newer event may have set another requirement meanwhile. That one wins.
        if (retargetedTo) await moveRequestedBase(db, scan, retargetedTo);
        const retryAt = error instanceof CommentRateLimitError ? error.retryAt : undefined;
        // Scan limits delay only this job, including limits on POST and PATCH.
        // Library diagnostics, including custom class names, may contain response data.
        console.error(`[worker] secret scan attempt ${attempt} failed`);
        const unconfirmed = error instanceof UnconfirmedPostError;
        const detail = unconfirmed ? "advisory post unconfirmed" : retryAt ? "GitHub rate limited the scan" : "GitHub or storage is unavailable";
        // A retarget during a repair is not a failure. The next start follows it, within the same limit.
        if ((attempt > MAX_ATTEMPTS && !retargetedTo) || (attempt === MAX_ATTEMPTS && !await needsRepair(db, scan))) return close("failed", `${detail} (retry budget exhausted)`, unconfirmed ? "unresolved" : "failed");
        // Leave the recorded outcome alone when another worker has already closed the scan.
        if (await loadPendingScan(db, job)) await report(unconfirmed ? "unresolved" : "deferred", detail);
        return { ...retry, attempt, retryAt };
    }
}
