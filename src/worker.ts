import pg from "pg";
import { env } from "./config/env.js";
import { createWebhookWorker } from "./workers/webhook-worker.js";
import { createPullRequestChecker } from "./services/pr-checker.js";
import { createSecretScanQueue } from "./queue/secret-scan-queue.js";
import { readPrivateKey } from "./services/github-app.js";
import { createScanClients } from "./services/scan-client.js";
import { createScanDispatcher } from "./services/secret-scan-store.js";
import { createSecretScanWorker } from "./workers/secret-scan-worker.js";

const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });
// An idle client can disconnect outside a job's promise.
db.on("error", () => console.error("[worker] idle database connection failed"));

// Built first, because the worker needs it when it starts. It is null when
// GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY_PATH are blank, and then Spoon just
// stores webhooks without touching GitHub. Never log the path or the key.
const checker = createPullRequestChecker(db, {
  appId: env.GITHUB_APP_ID,
  privateKeyPath: env.GITHUB_APP_PRIVATE_KEY_PATH,
});

// Scanning needs both the switch and a configured GitHub App to log in with.
const scanning = env.SECRET_SCANNING_ENABLED && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY_PATH
  ? startSecretScanning(Number(env.GITHUB_APP_ID), env.GITHUB_APP_PRIVATE_KEY_PATH)
  : null;

// Build the scan queue and its worker together, since neither is useful alone.
function startSecretScanning(appId: number, privateKeyPath: string) {
  const enabled = () => env.SECRET_SCANNING_ENABLED;
  const queue = createSecretScanQueue(env.REDIS_URL);
  const dispatcher = createScanDispatcher(db, queue);
  const apiFor = createScanClients(appId, readPrivateKey(privateKeyPath));
  const scans = createSecretScanWorker(db, env.REDIS_URL, { apiFor, dispatcher, enabled });
  return { enabled, dispatcher, worker: scans.worker, close: () => scans.close().finally(() => queue.close()) };
}

// The webhook worker stores events, posts advisories and hands scans to the other queue.
const { worker, close } = createWebhookWorker(db, env.REDIS_URL, { checker, scans: scanning ?? undefined });

let shuttingDown = false;
function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] ${signal} received, finishing current jobs`);
    // Stop webhooks, then scans, then the pool, even if an earlier step fails.
    void close().finally(() => scanning?.close()).finally(() => db.end()).then(
        () => process.exit(0),
        () => {
            console.error("[worker] shutdown failed");
            process.exit(1);
        },
    );
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// Report readiness only once BullMQ has connected to Redis.
try {
    await worker.waitUntilReady();
    await scanning?.worker.waitUntilReady();
    console.log("[worker] started, waiting for webhook jobs");
    console.log(`[worker] pull request checks ${checker ? "enabled" : "disabled (GitHub App not configured)"}`);
    const scanStatus = scanning ? "enabled" : env.SECRET_SCANNING_ENABLED ? "disabled (GitHub App not configured)" : "disabled";
    console.log(`[worker] secret scanning ${scanStatus}`);
} catch {
    if (!shuttingDown) {
        console.error("[worker] startup failed");
        process.exit(1);
    }
}
