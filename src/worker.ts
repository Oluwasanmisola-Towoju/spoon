import pg from "pg";
import { env } from "./config/env.js";
import { createWebhookWorker } from "./workers/webhook-worker.js";
import { createPullRequestChecker } from "./services/pr-checker.js";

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

// The one and only worker, now given the checker.
const { worker, close } = createWebhookWorker(db, env.REDIS_URL, { checker });

let shuttingDown = false;
function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] ${signal} received, finishing current jobs`);
    // Close the pool even if BullMQ cannot shut down cleanly.
    void close().finally(() => db.end()).then(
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
    console.log("[worker] started, waiting for webhook jobs");
    console.log(`[worker] pull request checks ${checker ? "enabled" : "disabled (GitHub App not configured)"}`);
} catch {
    if (!shuttingDown) {
        console.error("[worker] startup failed");
        process.exit(1);
    }
}
