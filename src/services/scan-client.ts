import { Octokit } from "@octokit/rest";
import { createAppAuth } from "@octokit/auth-app";
import type { InstallationAccess, PullRequestReader } from "../types/github.js";
import { createAppOctokit, createBotLoginLookup, createPrCommentApi } from "./github-app.js";
import { createPullRequestReader, readInstallationAccess } from "./github.js";
import type { AdvisoryCommentApi } from "./pr-checks.js";

// Everything one scan needs from GitHub. Tests replace only the HTTP layer underneath.
export interface ScanClient extends PullRequestReader, AdvisoryCommentApi {
    getAccess(): Promise<InstallationAccess>;
}

// How Spoon recognises its own comments.
interface AppIdentity {
    appId: number;
    getBotLogin: () => Promise<string>;
}

// The App reads its own grants, and the installation reads the repository.
export function createScanClient(installation: Octokit, app: Octokit, installationId: number, identity: AppIdentity): ScanClient {
    return {
        ...createPullRequestReader(installation),
        ...createPrCommentApi(installation, identity.appId, identity.getBotLogin),
        getAccess: () => readInstallationAccess(app, installationId),
    };
}

// Reuse one client per installation because each client caches its access token.
export function createScanClients(appId: number, privateKey: string): (installationId: number) => ScanClient {
    const app = createAppOctokit(appId, privateKey);
    const identity = { appId, getBotLogin: createBotLoginLookup(app) };
    const clients = new Map<number, ScanClient>();
    return (installationId) => {
        let client = clients.get(installationId);
        if (!client) {
            const installation = new Octokit({ authStrategy: createAppAuth, auth: { appId, privateKey, installationId } });
            client = createScanClient(installation, app, installationId, identity);
            clients.set(installationId, client);
        }
        return client;
    };
}
