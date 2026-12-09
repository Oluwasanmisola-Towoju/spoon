import { UnrecoverableError, Worker } from "bullmq"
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

export function createWebhookWorker(db: pg.Pool, redisUrl: string, options: WorkerOptions = {}) {
    const connection = createRedisConnection(redisUrl);

    const worker = new Worker<WebhookJob>(
        options.queueName ?? WEBHOOK_QUEUE_NAME,
        async (job) => {
            try {
                // Step 1: store the event, exactly as before. If this throws,
                // nothing below runs and the job is retried as usual.
                const outcome = await processWebhook(db, job.data);

                // Step 2: the data is now safely in Postgres, so run the rules.
                // Only pull request events are judged, and only when the App is configured.
                if (options.checker && job.data.event === "pull_request") {
                    let checkOutcome: string;
                    try {
                        checkOutcome = await options.checker(job.data.payload);
                    } catch (error) {
                        // Rethrown with a clear prefix so the "error" column in
                        // webhook_deliveries says exactly which step failed. The
                        // job is retried; that is safe because storing is an upsert
                        // and the GitHub comment carries a marker, so repeating
                        // either step can never duplicate anything.
                        const message = error instanceof Error ? error.message : String(error);
                        throw new Error(`pull request checks failed: ${message}`);
                    }

                    // Append what the checks did to the delivery's recorded outcome,
                    // e.g. "stored pull request | checks done: posted default-branch warning".
                    await db.query(
                        `UPDATE webhook_deliveries SET outcome = outcome || ' | ' || $2 WHERE delivery_id = $1`,
                        [job.data.deliveryId, checkOutcome]
                    );
                    return `${outcome} | ${checkOutcome}`;
                }

                return outcome;
            }
            catch (error) {
                if (error instanceof PermanentWebhookError) throw new UnrecoverableError(error.message);
                throw error;
            }
        },
        { connection, concurrency: options.concurrency ?? 5 }
    );

    worker.on("failed", (job, error) => {
        console.error(`[worker] job ${job?.id} failed: ${error.message}`);
        if (job?.data.deliveryId) {
            db.query("UPDATE webhook_deliveries SET error = $2 WHERE delivery_id = $1", [
                job.data.deliveryId,
                error.message.slice(0, 1000)
            ]).catch((e: Error) => console.error("[worker] could not record failure:", e.message));
        }
    });
    worker.on("error", (error) => console.error("[worker] error:", error.message));

    return {
        worker,
        async close() {
            await worker.close(); // waits for in flight jobs to finish
            connection.disconnect();
        }
    };
}