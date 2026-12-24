import { Backoffs, DelayedError, UnrecoverableError, Worker } from "bullmq"
import type pg from "pg";
import { createRedisConnection } from "../queue/connections.js";
import { WEBHOOK_QUEUE_NAME } from "../queue/webhook-queue.js";
import { PermanentWebhookError, processWebhook } from "../services/webhook-handlers.js";
import { WarningProcessingError, type WarningResult } from "../services/pr-checks.js";
import { ScanBusyError, type ScanDispatcher } from "../services/secret-scan-store.js";
import { recordDeliveryWarning, withTransaction } from "../services/store.js";
import type { WebhookJob } from "../types/webhook.js";
import type { PullRequestChecker } from "../services/pr-checker.js";

interface WorkerOptions {
    queueName?: string;
    concurrency?: number;
    checker?: PullRequestChecker | null;
    scans?: { enabled(): boolean; dispatcher: ScanDispatcher };
}

// A terminal advisory failure already has a dedicated outcome, separate from stats errors.
class PermanentWarningError extends UnrecoverableError {}

export function createWebhookWorker(db: pg.Pool, redisUrl: string, options: WorkerOptions = {}) {
    const connection = createRedisConnection(redisUrl);

    // Keep the legacy summary columns and add a separate row for the advisory type that ran.
    const recordOutcome = async (deliveryId: string, warning: string | undefined, status: string, detail: string) => withTransaction(db, async (client) => {
        await client.query(
            `UPDATE webhook_deliveries SET warning_outcome = $2, warning_detail = $3
             WHERE delivery_id = $1 AND warning_outcome IS DISTINCT FROM 'posted'`, [deliveryId, status, detail]
        );
        if (warning) await recordDeliveryWarning(client, deliveryId, warning, status, detail);
    });

    const worker = new Worker<WebhookJob>(
        options.queueName ?? WEBHOOK_QUEUE_NAME,
        async (job, token) => {
            let ingested = false;
            // Waiting for a busy scan is not a failure, so those starts do not use up the retry budget.
            const starts = job.attemptsStarted - (job.data.scanWaits ?? 0);
            try {
                // Ingestion commits once per delivery, even when the advisory is retried.
                const outcome = await processWebhook(db, job.data, { scanSecrets: options.scans?.enabled() });

                ingested = true;

                // A queue failure here must not hold back advisories. Recovery finds the stored request.
                if (options.scans?.enabled()) {
                    await options.scans.dispatcher.dispatch(job.data.deliveryId)
                        .catch(() => console.error("[worker] secret scan left for recovery"));
                }

                // The data is safely in Postgres. Record the advisory result separately.
                if (job.data.event === "pull_request") {
                    const result: WarningResult = await options.checker?.(job.data.payload, job.data.deliveryId)
                        ?? { status: "skipped", detail: "GitHub App not configured" };
                    // Count starts because moving a job to delayed does not increment attemptsMade.
                    const exhausted = result.retry && starts >= (job.opts.attempts ?? 1);
                    const status = exhausted && result.status === "deferred" ? "failed" : result.status;
                    const detail = exhausted ? `${result.detail} (retry budget exhausted)` : result.detail;
                    await recordOutcome(job.data.deliveryId, result.warning, status, detail);
                    if (status === "failed" || exhausted) throw new PermanentWarningError(detail);
                    if (result.retry) {
                        // Reuse the queue's configured policy while honoring GitHub's absolute deadline.
                        const policy = Backoffs.normalize(job.opts.backoff ?? 0);
                        const backoff = policy ? await Backoffs.calculate(policy, starts, new Error(detail), job) : 0;
                        await job.moveToDelayed(Math.max(Date.now() + (backoff ?? 0), result.retryAt ?? 0), token);
                        throw new DelayedError();
                    }
                }

                return outcome;
            }
            catch (error) {
                // Keep backend diagnostics and payload values out of BullMQ, PostgreSQL, and logs.
                if (error instanceof ScanBusyError) {
                    await job.updateData({ ...job.data, scanWaits: (job.data.scanWaits ?? 0) + 1 });
                    await job.moveToDelayed(Date.now() + 1_000, token);
                    throw new DelayedError();
                }
                if (error instanceof DelayedError || error instanceof PermanentWarningError) throw error;
                const permanent = error instanceof PermanentWebhookError;
                const detail = ingested ? "Advisory processing failed" : permanent ? error.message : "Webhook processing failed";
                try {
                    // Await failure recording before BullMQ can start a retry that clears the error.
                    if (ingested) {
                        const exhausted = starts >= (job.opts.attempts ?? 1);
                        const warning = error instanceof WarningProcessingError ? error.warning : undefined;
                        await recordOutcome(job.data.deliveryId, warning, exhausted ? "failed" : "deferred", detail);
                    } else await db.query(
                        "UPDATE webhook_deliveries SET error = $2 WHERE delivery_id = $1 AND processed_at IS NULL",
                        [job.data.deliveryId, detail],
                    );
                } catch {
                    console.error("[worker] could not record webhook processing failure");
                }
                throw permanent ? new UnrecoverableError(detail) : new Error(detail);
            }
        },
        { connection, concurrency: options.concurrency ?? 5 }
    );

    worker.on("failed", (job, error) => {
        if (error instanceof PermanentWarningError) return;
        console.error("[worker] webhook job failed");
    });
    worker.on("error", () => console.error("[worker] queue error"));

    return {
        worker,
        async close() {
            try {
                await worker.close(); // waits for in flight jobs to finish
            } finally {
                connection.disconnect();
            }
        }
    };
}
