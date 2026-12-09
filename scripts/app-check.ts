import { env } from "../src/config/env.js";
import { createAppOctokit, readPrivateKey } from "../src/services/github-app.js";

if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY_PATH) {
    console.error("Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH in .env first.");
    process.exit(1);
}

const octokit = createAppOctokit(
    Number(env.GITHUB_APP_ID),
    readPrivateKey(env.GITHUB_APP_PRIVATE_KEY_PATH)
);

// who am I
const { data: app } = await octokit.rest.apps.getAuthenticated();
console.log(`Logged in as the App "${app.name}" (slug: ${app.slug})`);

// where am I installed and with which permissions
const { data: installations } = await octokit.rest.apps.listInstallations();
for (const installation of installations) {
    console.log(`\nInstallation ${installation.id} on ${installation.account && "login" in installation.account ? installation.account.login : "unknown"}`);
    console.log(`  pull_requests: ${installation.permissions.pull_requests}`);
    console.log(`  contents:      ${installation.permissions.contents}`);
    console.log(`  metadata:      ${installation.permissions.metadata}`);
}