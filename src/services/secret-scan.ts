import type pg from "pg";
import type { SecretScanJob } from "../types/secret-scan.js";
import { CommentRateLimitError, CommentRejectedError, installationDeadline, recordDeadline } from "./pr-checks.js";
import type { ScanClient } from "./scan-client.js";
import { closeScan, completeScan, loadPendingScan, lockPullRequest, requestScan, startAttempt, type PendingScan } from "./secret-scan-store.js";
import { scanPullRequest } from "./secret-scanner.js";

const MAX_ATTEMPTS = 5;

export interface SecretScanDependencies {
    db: pg.Pool;
    apiFor: (installationId: number) => ScanClient;
    enabled: () => boolean;
}

// Tells the worker to repeat this job, to queue a newer head, or to do nothing more.
export type ScanOutcome = { retry: false; followUp?: boolean } | { retry: true; attempt: number; retryAt?: number };

// Whether a scan of this head may go ahead, judged from GitHub's current state.
type Eligibility =
    | { kind: "eligible" }
    | { kind: "disabled" }
    | { kind: "blocked"; detail: string }
    | { kind: "outdated"; detail: string; liveHead?: string };

async function checkEligibility(api: ScanClient, scan: PendingScan, enabled: () => boolean): Promise<Eligibility> {
    const access = await api.getAccess();
    if (access.suspended) return { kind: "blocked", detail: "GitHub App installation is suspended" };
    if (!access.canWritePullRequests) return { kind: "blocked", detail: "pull request write permission is not granted" };

    const live = await api.getPullRequest(scan.repositoryId, scan.number);
    if (live.private) return { kind: "blocked", detail: "repository is private" };
    if (!live.open) return { kind: "outdated", detail: "pull request is not open" };
    if (live.headSha !== scan.headSha) return { kind: "outdated", detail: "pull request head changed", liveHead: live.headSha };
    // Checked last so a switch flipped during the GitHub reads still counts.
    return enabled() ? { kind: "eligible" } : { kind: "disabled" };
}

// Run one scan from its stored request. Every step can safely run again.
export async function runSecretScan({ db, apiFor, enabled }: SecretScanDependencies, job: SecretScanJob): Promise<ScanOutcome> {
    if (!enabled()) return { retry: false }; // the row stays pending until the feature returns
    const scan = await loadPendingScan(db, job);
    if (!scan) return { retry: false };

    // Waiting out a known cooldown costs no attempt because no request was made.
    const cooldown = await installationDeadline(db, scan.installationId);
    if (cooldown) return { retry: true, attempt: 1, retryAt: cooldown };

    const attempt = await startAttempt(db, scan);
    const retry = { retry: true, attempt } as const;
    if (attempt > MAX_ATTEMPTS) {
        await closeScan(db, scan, "failed", "retry budget exhausted");
        return { retry: false };
    }

    // Finish a scan that cannot produce a result, unless a newer event asked for it again.
    const close = async (status: "superseded" | "blocked" | "failed", detail: string): Promise<ScanOutcome> =>
        await closeScan(db, scan, status, detail) ? { retry: false } : retry;

    const stop = async (state: Exclude<Eligibility, { kind: "eligible" }>): Promise<ScanOutcome> => {
        if (state.kind === "disabled") return { retry: false };
        if (state.kind === "blocked") return close("blocked", state.detail);
        // GitHub's API can briefly trail its webhooks, so look twice before dropping a head.
        if (attempt < 2) return retry;
        if (state.liveHead) await requestScan(db, { ...job, headSha: state.liveHead }, scan.installationId);
        const outcome = await close("superseded", state.detail);
        return outcome.retry ? outcome : { retry: false, followUp: state.liveHead !== undefined };
    };

    try {
        const api = apiFor(scan.installationId);
        const before = await checkEligibility(api, scan, enabled);
        if (before.kind !== "eligible") return await stop(before);

        // Patches and findings exist only inside this function call.
        const result = scanPullRequest(await api.listPatches(scan.repositoryId, scan.number));

        const client = await db.connect();
        try {
            await client.query("BEGIN");
            await lockPullRequest(client, scan);
            // The patches describe whatever head was live, so confirm it is still this one.
            const after = await checkEligibility(api, scan, enabled);
            if (after.kind === "eligible") await completeScan(client, scan, result, "scan recorded");
            await client.query("COMMIT");
            return after.kind === "eligible" ? { retry: false } : await stop(after);
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    } catch (error) {
        if (error instanceof CommentRejectedError) return close("blocked", error.message);
        const retryAt = error instanceof CommentRateLimitError ? error.retryAt : undefined;
        if (retryAt) await recordDeadline(db, scan.installationId, retryAt);
        if (attempt >= MAX_ATTEMPTS) return close("failed", "GitHub or storage stayed unavailable");
        return { ...retry, retryAt };
    }
}
