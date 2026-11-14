import pg from "pg";
import { env } from "./config/env.js";
import { createWebhookWorker } from "./workers/webhook-worker.js";

const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });
const { close } = createWebhookWorker(db, env.REDIS_URL);

console.log("[worker] started, waiting for webhook jobs");

async function shutdown(signal: string) {
    console.log(`[worker] ${signal} received, finishing current jobs`);
    await close();
    await db.end();
    process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));