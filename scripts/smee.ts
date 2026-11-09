import SmeeClient from "smee-client";
import { env } from "../src/config/env.js";

const source = process.env.SMEE_URL;
if (!source) {
    console.error("Set SMEE_URL in .env (get one at https://smee.io/new).");
    process.exit(1);
}

const smee = new SmeeClient({
    source,
    target: `http://localhost:${env.PORT}/webhooks/github`,
    logger: console
});

await smee.start();
console.log(`Forwarding ${source} -> http://localhost:${env.PORT}/webhooks/github`)