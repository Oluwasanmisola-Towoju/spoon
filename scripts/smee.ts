import SmeeClient from "smee-client";
import { env } from "../src/config/env.js";

const source = env.SMEE_URL;
if (!source) {
    console.error("Set SMEE_URL in .env (get one at https://smee.io/new).");
    process.exit(1);
}

// The default logger includes the channel URL and may include forwarded query strings.
const smee = new SmeeClient({
    source,
    target: `http://localhost:${env.PORT}/webhooks/github`,
    queryForwarding: false,
    logger: { info: () => {}, error: () => console.error("Webhook relay error") },
});

try {
    await smee.start();
    console.log("Webhook relay connected");
} catch {
    await smee.stop();
    console.error("Could not connect the webhook relay");
    process.exitCode = 1;
}
