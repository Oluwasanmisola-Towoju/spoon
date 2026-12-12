import pg from "pg";
import { env } from "./config/env.js";
import { createWebhookWorker } from "./workers/webhook-worker.js";
import { createPullRequestChecker } from "./services/pr-checker.js";

const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });

// Built first, because the worker needs it when it starts. It is null when
// GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY_PATH are blank, and then Spoon just
// stores webhooks without touching GitHub. Never log the path or the key.
const checker = createPullRequestChecker(db, {
  appId: env.GITHUB_APP_ID,
  privateKeyPath: env.GITHUB_APP_PRIVATE_KEY_PATH,
});

// The one and only worker, now given the checker.
const { worker, close } = createWebhookWorker(db, env.REDIS_URL, { checker });

async function shutdown(signal: string) {
    console.log(`[worker] ${signal} received, finishing current jobs`);
    await close();
    await db.end();
    process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// Report readiness only once BullMQ has connected to Redis.
await worker.waitUntilReady();
console.log("[worker] started, waiting for webhook jobs");
console.log(`[worker] pull request checks ${checker ? "enabled" : "disabled (GitHub App not configured)"}`);
