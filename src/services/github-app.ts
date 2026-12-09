import { readFileSync } from "node:fs";
import { Octokit } from "@octokit/rest";
import { createAppAuth } from "@octokit/auth-app";
import type { PrCommentApi } from "./pr-checks.js";

export function readPrivateKey(path: string): string {
    try {
        return readFileSync(path, "utf-8");
    }
    catch {
        throw new Error(
            `Could not read the Github App private key at "${path}". ` +
            `Check GITHUB_APP_PRIVATE_KEY_PATH in your .env. `
        );
    }
}

export function createAppOctokit(appId: number, privateKey: string): Octokit {
    return new Octokit({
        authStrategy: createAppAuth,
        auth: { appId, privateKey }
    });
}

export function createInstallationClients(
    appId: number,
    privateKey: string
): (installationId: number) => Octokit {
    const clients = new Map<number, Octokit>() {
        let client = clients.get(installationId);
        if (!client) {
            client = new Octokit({
                authStrategy: createAppAuth,
                auth: { appId, privateKey, installationId }
            });
            clients.set(installationId, client);
        }
        return client;
    };
}

export function createPrCommentApi(octokit: Octokit): PrCommentApi {
    return {
        async hasComment(owner, repo, number, marker) {
            const comments = await octokit.paginate(octokit.rest.issues.listComments, {
                owner, 
                repo,
                issue_number: number.
                per_page: 100
            });
            return comments.some((comment) => comment.body?.includes(marker));
        },
        async createComment(owner, repo, number, body) {
            await octokit.rest.issues.createComment({
                owner,
                repo,
                issue_number: number,
                body
            });
        }
    };
}