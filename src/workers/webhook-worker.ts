import { UnrecoverableError, Worker } from "bullmq";
import type pg from "pg";
import { createRedisConnection } from "../queue/connections.js";
import { WEBHOOK_QUEUE_NAME } from "../queue/webhook-queue.js";
import { PermanentWebhookError, processWebhook } from "../services/webhook-handlers.js";
import type { WebhookJob } from "../types/webhook.js";

interface WorkerOptions {
    queueName?: string;
    concurrency?: number;
}

export function createWebhookWorker(db: pg.Pool, redisUrl: string, options: WorkerOptions = {}) {
    const connection = createRedisConnection(redisUrl);

    const worker = new Worker<WebhookJob>(
        options.queueName ?? WEBHOOK_QUEUE_NAME,
        async (job) => {
            try {
                return await processWebhook(db, job.data);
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