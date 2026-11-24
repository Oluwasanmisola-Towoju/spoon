import { randomUUID } from "bullmq";
import process from "node:process";
import { env } from "../src/config/env.js";
import { forkEvent, pullRequestEvent, sign } from "../test/fixtures/webhook.js";

const scenarios = {
  fork: { event: "fork", payload: forkEvent() },
  "pr-open": { event: "pull_request", payload: pullRequestEvent({ action: "opened" }) },
  "pr-merged": {
    event: "pull_request",
    payload: pullRequestEvent({ action: "closed", merged: true, updatedAt: "2026-04-02T00:00:00Z" }),
  },
} as const;

const name = process.argv[2] as keyof typeof scenarios;
const scenario = scenarios[name];
if (!scenario) {
  console.error("Usage: pnpm webhook:test <fork|pr-open|pr-merged> [delivery-id]");
  process.exit(1);
}
if (!env.GITHUB_WEBHOOK_SECRET) {
  console.error("Set GITHUB_WEBHOOK_SECRET in .env first.");
  process.exit(1);
}

const body = JSON.stringify(scenario.payload);
const deliveryId = process.argv[3] ?? randomUUID();

const response = await fetch(`http://localhost:${env.PORT}/webhooks/github`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-github-event": scenario.event,
    "x-github-delivery": deliveryId,
    // Computed over the exact bytes we send, just like GitHub does it.
    "x-hub-signature-256": sign(env.GITHUB_WEBHOOK_SECRET, body),
  },
  body,
});

console.log(`${response.status} ${await response.text()}  (delivery ${deliveryId})`);