import { Backoffs, DelayedError, UnrecoverableError, Worker } from "bullmq";
import type pg from "pg";
import { createRedisConnection } from "../queue/connections.js";
import { SECRET_SCAN_QUEUE_NAME } from "../queue/secret-scan-queue.js";
import type { ScanClient } from "../services/scan-client.js";
import { runSecretScan } from "../services/secret-scan.js";
import type { ScanDispatcher } from "../services/secret-scan-store.js";
import { scanJobSchema, type SecretScanJob } from "../types/secret-scan.js";

interface SecretScanWorkerOptions {
    apiFor: (installationId: number) => ScanClient;
    dispatcher: ScanDispatcher;
    enabled: () => boolean;
    queueName?: string;
    concurrency?: number;
    recoveryMs?: number;
    retryDelayMs?: number;
}

// Scans run on their own queue and slots, so a slow diff never delays webhooks.
export function createSecretScanWorker(db: pg.Pool, redisUrl: string, options: SecretScanWorkerOptions) {
    const connection = createRedisConnection(redisUrl);

    // Queue every stored scan that is still pending, in case Redis lost or never got its job.
    const recover = () => {
        if (!options.enabled()) return;
        options.dispatcher.recover().catch(() => console.error("[worker] secret scan recovery failed"));
    };

    const worker = new Worker<SecretScanJob>(options.queueName ?? SECRET_SCAN_QUEUE_NAME, async (job, token) => {
        // Never attach validation details or the original payload to a durable failure.
        const parsed = scanJobSchema.safeParse(job.data);
        if (!parsed.success) throw new UnrecoverableError("Invalid secret scan job");
        const outcome = await runSecretScan({ db, ...options }, parsed.data).catch(() => {
            // Replace the original error, because BullMQ stores failure messages in Redis.
            throw new Error("Secret scan could not reach its storage");
        });
        if (!outcome.retry) {
            // PostgreSQL has closed this request. BullMQ must also see a terminal failure.
            if (outcome.terminal) throw new UnrecoverableError("Secret scan blocked or exhausted");
            if (outcome.followUp) recover(); // start on the newer head right away
            return;
        }

        // Wait longer after each attempt, add jitter, and never return before GitHub's deadline.
        const policy = { type: "exponential", delay: options.retryDelayMs ?? 2_000, jitter: 0.5 };
        const backoff = await Backoffs.calculate(policy, outcome.attempt, new Error("retry"), job) ?? 0;
        await job.moveToDelayed(Math.max(Date.now() + backoff, outcome.retryAt ?? 0), token);
        throw new DelayedError();
    }, { connection, concurrency: options.concurrency ?? 2 });

    worker.on("failed", () => console.error("[worker] secret scan job failed"));
    worker.on("error", () => console.error("[worker] secret scan queue error"));

    recover(); // pick up scans that were interrupted before this process started
    const timer = setInterval(recover, options.recoveryMs ?? 60_000);

    return {
        worker,
        async close() {
            clearInterval(timer);
            try {
                await worker.close(); // waits for in-flight scans to finish
            } finally {
                connection.disconnect();
            }
        },
    };
}
