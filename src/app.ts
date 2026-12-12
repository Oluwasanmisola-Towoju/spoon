import Fastify, { FastifyError, type FastifyInstance } from 'fastify';
import { env } from "./config/env.js";
import dbPlugin from "./plugins/db.js";
import queuePlugin from "./plugins/queue.js";
import webhookRoutes from "./routes/webhook.js";
import widgetServicesPlugin from "./plugins/widget-service.js";
import type { WidgetServices } from './plugins/widget-service.js';
import widgetRoutes from './routes/widget.js';
import healthRoutes from './routes/health.js';
import type { WebhookJob } from "./types/webhook.js";

// tests can now swap out the queue and secret, real runs pass nothing and get the real Redis queue and secret
export interface BuildOptions {
  enqueueWebHook?: (job: WebhookJob) => Promise<void>;
  webhookSecret?: string | undefined;
  widgetServices?: WidgetServices;
}

export async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
    const app = Fastify({
        logger:
            env.NODE_ENV === "development"
                ? { level: env.LOG_LEVEL, transport: { target: "pino-pretty" } }
                : { level: env.LOG_LEVEL }
    });

    // one central error handler so every failure returns the same JSON shape
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode = error.statusCode ?? 500;
    // Dependency errors can contain connection details and query inputs.
    request.log.error({ statusCode, route: request.routeOptions.url }, "request failed");
    reply.status(statusCode).send({
      error: statusCode >= 500 ? "Internal Server Error" : error.message,
    });
  });

    app.setNotFoundHandler((request, reply) => {
        reply.status(404).send({ error: `Route ${request.method} ${request.url} not found` });
    });

    // register routes for attaching plugins
    await app.register(dbPlugin);
    await app.register(queuePlugin, { enqueue: options.enqueueWebHook });
    await app.register(healthRoutes);
    await app.register(widgetServicesPlugin, { services: options.widgetServices });
    await app.register(widgetRoutes);

    // webhookSecret in options allows tests to bypass by simulating a silent replace
    const webhookSecret = "webhookSecret" in options ? options.webhookSecret : env.GITHUB_WEBHOOK_SECRET;
    await app.register(webhookRoutes, { secret: webhookSecret });

    return app;
}
