import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { SecretScanJob } from "../types/secret-scan.js";

export const SECRET_SCAN_QUEUE_NAME = "pr-secret-scans";

export interface SecretScanQueue {
    add(job: SecretScanJob): Promise<void>;
    close(): Promise<void>;
}

export function createSecretScanQueue(redisUrl: string, queueName = SECRET_SCAN_QUEUE_NAME): SecretScanQueue {
    // Fail fast when Redis is down, because PostgreSQL keeps the request for recovery.
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: 1, commandTimeout: 5_000 });
    // Finished jobs are removed so the same PR head can be queued again later.
    const queue = new Queue<SecretScanJob>(queueName, {
        connection, defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
    });

    // Redis error objects can carry command arguments.
    queue.on("error", () => console.error("[secret-scan-queue] Redis error"));

    return {
        // The job ID makes Redis ignore a second request for a head that is already queued.
        async add(job) {
            await queue.add("scan", job, { jobId: `${job.repositoryId}-${job.number}-${job.headSha}` });
        },
        async close() {
            try {
                await queue.close();
            } finally {
                connection.disconnect();
            }
        },
    };
}
