import { readFileSync } from "node:fs";
import { Octokit } from "@octokit/rest";
import { createAppAuth } from "@octokit/auth-app";
import { CommentRateLimitError, CommentRejectedError, type PrCommentApi } from "./pr-checks.js";

export function readPrivateKey(path: string): string {
    try {
        return readFileSync(path, "utf-8");
    }
    catch {
        throw new Error(
            "Could not read the GitHub App private key. Check GITHUB_APP_PRIVATE_KEY_PATH."
        );
    }
}

export function createAppOctokit(appId: number, privateKey: string): Octokit {
    return new Octokit({
        authStrategy: createAppAuth,
        auth: { appId, privateKey }
    });
}

export function createInstallationCommentApis(
    appId: number,
    privateKey: string
): (installationId: number) => PrCommentApi {
    // Reuse installation authentication while keeping Octokit behind the comment API.
    const clients = new Map<number, PrCommentApi>();
    const app = createAppOctokit(appId, privateKey);
    let botLogin: string | undefined;
    // Installation-token comments can identify the App by its bot account alone.
    const getBotLogin = async () => {
        if (botLogin) return botLogin;
        const { data } = await app.rest.apps.getAuthenticated();
        if (!data?.slug) throw new Error("GitHub App slug unavailable");
        botLogin = `${data.slug}[bot]`;
        return botLogin;
    };
    return (installationId) => {
        let client = clients.get(installationId);
        if (!client) {
            client = createPrCommentApi(new Octokit({
                authStrategy: createAppAuth,
                auth: { appId, privateKey, installationId }
            }), appId, getBotLogin);
            clients.set(installationId, client);
        }
        return client;
    };
}

export function createPrCommentApi(octokit: Octokit, appId: number, getBotLogin: () => Promise<string>): PrCommentApi {
    return {
        async hasComment(owner, repo, number, marker) {
            // A marker only confirms an earlier post when GitHub attributes it to this App.
            const pages = octokit.paginate.iterator(octokit.rest.issues.listComments, {
                owner,
                repo,
                issue_number: number,
                per_page: 100
            });
            try {
                for await (const { data } of pages) {
                    for (const comment of data) {
                        if (!comment.body?.includes(marker)) continue;
                        const authorApp = comment.performed_via_github_app;
                        if (authorApp?.id === appId) return true;
                        if (!authorApp && comment.user?.type === "Bot"
                            && comment.user.login.toLowerCase() === (await getBotLogin()).toLowerCase()) return true;
                    }
                }
                return false;
            } catch (error) {
                throwCommentError(error);
            }
        },
        async createComment(owner, repo, number, body) {
            try {
                await octokit.rest.issues.createComment({ owner, repo, issue_number: number, body });
            } catch (error) {
                throwCommentError(error);
            }
        }
    };
}

// GitHub uses Retry-After for secondary limits and an epoch reset time for exhausted quotas.
function throwCommentError(error: unknown): never {
    const failure = error as { status?: number; message?: string; response?: { headers?: Record<string, string> } } | null;
    const headers = failure?.response?.headers ?? {};
    const retryAfter = headers["retry-after"];
    const exhausted = headers["x-ratelimit-remaining"] === "0";
    if (failure?.status === 429 || (failure?.status === 403 && (retryAfter || exhausted || /secondary rate limit/i.test(failure.message ?? "")))) {
        const now = Date.now();
        const seconds = Number(retryAfter);
        const resetAt = exhausted ? Number(headers["x-ratelimit-reset"]) * 1000 : NaN;
        const retryAt = Math.max(
            now,
            Number.isFinite(seconds) && seconds >= 0 ? now + seconds * 1000 : 0,
            Number.isFinite(resetAt) ? resetAt : 0,
        );
        throw new CommentRateLimitError(retryAt > now ? retryAt : now + 60_000);
    }
    const status = failure?.status;
    // Timeouts and retryable conflicts are ambiguous. Other client failures rejected the write.
    if (status && status >= 400 && status < 500 && ![408, 409, 425].includes(status)) {
        throw new CommentRejectedError(status);
    }
    // Transport failures and server errors cannot establish whether a write reached GitHub.
    throw new Error("GitHub comment API request failed");
}
