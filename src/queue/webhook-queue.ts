import { Queue } from "bullmq";
import { createRedisConnection } from "./connections.js";
import type { WebhookJob } from "../types/webhook.js";

export const WEBHOOK_QUEUE_NAME = "github-webhooks";

export interface WebhookQueue {
    add(job: WebhookJob): Promise<void>;
    close(): Promise<void>                                                                                                                     
}

export function createWebhookQueue(redisUrl: string, queueName = WEBHOOK_QUEUE_NAME): WebhookQueue {
    const connection = createRedisConnection(redisUrl);
    const queue = new Queue<WebhookJob>(queueName, {
        connection,
        defaultJobOptions: {
            attempts: 5,
            backoff: { type: "exponential", delay: 2000 },
            removeOnComplete: { count: 1000 },
            removeOnFail: { count: 5000 }
        }
    });

    queue.on("error", (error) => console.error("[webhook-queue]", error.message));

    return {
        async add(job) {
            await queue.add(job.event, job, { jobId: job.deliveryId });
        },
        async close() {
            await queue.close();
            connection.disconnect();
        }
    }
};

