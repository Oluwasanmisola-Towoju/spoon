import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { WebhookJob } from "../types/webhook.js";

// Legacy workers require raw branch names and would silently skip filtered advisories.
export const WEBHOOK_QUEUE_NAME = "github-webhooks-v2";

export interface WebhookQueue {
    add(job: WebhookJob): Promise<void>;
    close(): Promise<void>                                                                                                                     
}

export function createWebhookQueue(redisUrl: string, queueName = WEBHOOK_QUEUE_NAME): WebhookQueue {
    // A producer serves HTTP requests. Bound enqueue time independently of BullMQ's blocking worker connection.
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: 1, commandTimeout: 5_000 });
    const queue = new Queue<WebhookJob>(queueName, {
        connection,
        defaultJobOptions: {
            attempts: 5,
            backoff: { type: "exponential", delay: 2000 },
            removeOnComplete: { count: 1000 },
            removeOnFail: { count: 5000 }
        }
    });

    // Redis error objects can carry command arguments.
    queue.on("error", () => console.error("[webhook-queue] Redis error"));

    return {
        async add(job) {
            await queue.add(job.event, job, { jobId: job.deliveryId });
        },
        async close() {
            try {
                await queue.close();
            } finally {
                connection.disconnect();
            }
        }
    }
};

