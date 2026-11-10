import type { FastifyPluginAsync } from "fastify";
import { verifySignature } from "../services/webhook-signature.js";

interface WebhookRouteOptions {
  secret: string | undefined;
}

// GitHub can send large payloads; Fastify's default limit is only 1 MB.
const BODY_LIMIT = 5 * 1024 * 1024;

const webhookRoutes: FastifyPluginAsync<WebhookRouteOptions> = async (app, { secret }) => {
  // ENCAPSULATION AT WORK: this parser is registered inside this plugin, so it
  // only affects routes in this file. Everywhere else in the app, JSON is still
  // parsed normally. Here we keep the body as raw bytes (a Buffer) instead,
  // because the signature has to be checked against the exact bytes GitHub sent.
  // We also remove the default parser first, as Fastify won't allow two parsers
  // for the same content type.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  app.post("/webhooks/github", { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    // FAIL CLOSED: with no secret configured we cannot verify anything, so we
    // refuse everything rather than accept unverified requests.
    if (!secret) {
      request.log.error("GITHUB_WEBHOOK_SECRET is not set; refusing webhook");
      return reply.status(503).send({ error: "Webhook receiver is not configured" });
    }

    const rawBody = request.body as Buffer;
    const signature = request.headers["x-hub-signature-256"];
    if (!verifySignature(secret, rawBody, typeof signature === "string" ? signature : undefined)) {
      return reply.status(401).send({ error: "Invalid signature" });
    }

    // Only AFTER the signature checks out do we trust the headers and parse the body.
    const event = request.headers["x-github-event"];
    const deliveryId = request.headers["x-github-delivery"];
    if (typeof event !== "string" || typeof deliveryId !== "string") {
      return reply.status(400).send({ error: "Missing X-GitHub-Event or X-GitHub-Delivery header" });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return reply.status(400).send({ error: "Body is not valid JSON" });
    }

    // GitHub sends a "ping" when you create or edit a webhook. Answer it, but
    // don't bother the queue.
    if (event === "ping") return reply.status(200).send({ status: "pong" });

    const action = typeof (payload as { action?: unknown })?.action === "string"
      ? (payload as { action: string }).action
      : null;

    // DEDUPLICATION: the primary key on delivery_id makes a repeat insert do
    // nothing, and RETURNING gives us zero rows when that happens.
    const inserted = await app.db.query(
      `INSERT INTO webhook_deliveries (delivery_id, event, action) VALUES ($1, $2, $3)
       ON CONFLICT (delivery_id) DO NOTHING RETURNING delivery_id`,
      [deliveryId, event, action]
    );
    if (inserted.rowCount === 0) return reply.status(200).send({ status: "duplicate" });

    try {
      await app.enqueueWebhook({ deliveryId, event, payload });
    } catch (error) {
      // If we recorded the delivery but couldn't queue it, forget the record.
      // Otherwise GitHub's retry would be treated as a duplicate and the
      // event would be lost forever. Then answer 500 so GitHub retries.
      await app.db.query("DELETE FROM webhook_deliveries WHERE delivery_id = $1", [deliveryId]);
      throw error;
    }

    // 202 Accepted: "received, will be processed later". GitHub only waits
    // 10 seconds for an answer, which is exactly why work happens in a queue.
    return reply.status(202).send({ status: "queued" });
  });
};

export default webhookRoutes;