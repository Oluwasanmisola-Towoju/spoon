import { Backoffs, DelayedError, UnrecoverableError, Worker } from "bullmq"
import type pg from "pg";
import { createRedisConnection } from "../queue/connections.js";
import { WEBHOOK_QUEUE_NAME } from "../queue/webhook-queue.js";
import { PermanentWebhookError, processWebhook } from "../services/webhook-handlers.js";
import type { WebhookJob } from "../types/webhook.js";
import type { PullRequestChecker } from "../services/pr-checker.js";

interface WorkerOptions {
    queueName?: string;
    concurrency?: number;
    checker?: PullRequestChecker | null;
}

// A terminal advisory failure already has a dedicated outcome, separate from stats errors.
class PermanentWarningError extends UnrecoverableError {}

export function createWebhookWorker(db: pg.Pool, redisUrl: string, options: WorkerOptions = {}) {
    const connection = createRedisConnection(redisUrl);

    const worker = new Worker<WebhookJob>(
        options.queueName ?? WEBHOOK_QUEUE_NAME,
        async (job, token) => {
            let ingested = false;
            try {
                // Ingestion commits once per delivery, even when the advisory is retried.
                const outcome = await processWebhook(db, job.data);

                ingested = true;

                // The data is safely in Postgres. Record the advisory result separately.
                if (job.data.event === "pull_request") {
                    const result = await options.checker?.(job.data.payload, job.data.deliveryId)
                        ?? { status: "skipped", detail: "GitHub App not configured" };
                    // Count starts because moving a job to delayed does not increment attemptsMade.
                    const exhausted = result.retry && job.attemptsStarted >= (job.opts.attempts ?? 1);
                    const status = exhausted && result.status === "deferred" ? "failed" : result.status;
                    const detail = exhausted ? `${result.detail} (retry budget exhausted)` : result.detail;
                    await db.query(
                        `UPDATE webhook_deliveries SET warning_outcome = $2, warning_detail = $3
                         WHERE delivery_id = $1 AND warning_outcome IS DISTINCT FROM 'posted'`,
                        [job.data.deliveryId, status, detail]
                    );
                    if (status === "failed" || exhausted) throw new PermanentWarningError(detail);
                    if (result.retry) {
                        // Reuse the queue's configured policy while honoring GitHub's absolute deadline.
                        const policy = Backoffs.normalize(job.opts.backoff ?? 0);
                        const backoff = policy ? await Backoffs.calculate(policy, job.attemptsStarted, new Error(detail), job) : 0;
                        await job.moveToDelayed(Math.max(Date.now() + (backoff ?? 0), result.retryAt ?? 0), token);
                        throw new DelayedError();
                    }
                }

                return outcome;
            }
            catch (error) {
                // Keep backend diagnostics and payload values out of BullMQ, PostgreSQL, and logs.
                if (error instanceof DelayedError || error instanceof PermanentWarningError) throw error;
                const permanent = error instanceof PermanentWebhookError;
                const detail = ingested ? "Advisory processing failed" : permanent ? error.message : "Webhook processing failed";
                try {
                    // Await failure recording before BullMQ can start a retry that clears the error.
                    if (ingested) {
                        const exhausted = job.attemptsStarted >= (job.opts.attempts ?? 1);
                        await db.query(`UPDATE webhook_deliveries SET warning_outcome = $2, warning_detail = $3
                            WHERE delivery_id = $1 AND warning_outcome IS DISTINCT FROM 'posted'`,
                            [job.data.deliveryId, exhausted ? "failed" : "deferred", detail]);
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
