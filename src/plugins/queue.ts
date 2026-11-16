import fp from "fastify-plugin";
import { env } from "../config/env.js";
import { createWebhookQueue, type WebhookQueue } from "../queue/webhook-queue.js";
import type { WebhookJob } from "../types/webhook.js";

declare module "fastify" {
    interface FastifyInstance {
        enqueueWebhook: (job: WebhookJob) => Promise<void>;
    }
}

interface QueuePluginOptions {
    enqueue?: (job: WebhookJob) => Promise<void>;
}

export default fp<QueuePluginOptions>(async (app, options) => {
    if (options.enqueue) {
        app.decorate("enqueueWebhook", options.enqueue);
        return;
    }

    let queue: WebhookQueue | undefined;
    app.decorate("enqueueWebhook", async (job: WebhookJob) => {
        queue ??= createWebhookQueue(env.REDIS_URL);
        await queue.add(job);
    });

    app.addHook("onClose", async () => {
        await queue?.close();
    });
});