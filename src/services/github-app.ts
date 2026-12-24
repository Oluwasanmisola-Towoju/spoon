import { readFileSync } from "node:fs";
import { Octokit } from "@octokit/rest";
import { createAppAuth } from "@octokit/auth-app";
import { CommentUnsentError, CommentRateLimitError, CommentRejectedError, type AdvisoryCommentApi, type PrCommentApi } from "./pr-checks.js";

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

// Installation-token comments can identify the App by its bot account alone.
export function createBotLoginLookup(app: Octokit): () => Promise<string> {
    let botLogin: string | undefined;
    return async () => {
        if (botLogin) return botLogin;
        const { data } = await app.rest.apps.getAuthenticated({ request: { signal: AbortSignal.timeout(10_000) } });
        if (!data?.slug) throw new Error("GitHub App slug unavailable");
        botLogin = `${data.slug}[bot]`;
        return botLogin;
    };
}

export function createInstallationCommentApis(
    appId: number,
    privateKey: string
): (installationId: number) => PrCommentApi {
    // Reuse installation authentication while keeping Octokit behind the comment API.
    const clients = new Map<number, PrCommentApi>();
    const app = createAppOctokit(appId, privateKey);
    const getBotLogin = createBotLoginLookup(app);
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

export function createPrCommentApi(octokit: Octokit, appId: number, getBotLogin: () => Promise<string>): PrCommentApi & AdvisoryCommentApi {
    const api: AdvisoryCommentApi = {
        async findComment(repositoryId, number, marker) {
            // A marker only confirms an earlier post when GitHub attributes it to this App.
            const route = "/repositories/{repositoryId}/issues/{number}/comments";
            try {
                // Keep every page on the original repository ID even if the slug is reused.
                for (let page = 1; ; page++) {
                    const { data, headers } = await octokit.request(`GET ${route}`, {
                        repositoryId, number, per_page: 100, ...(page > 1 && { page }),
                        request: { redirect: "error", signal: AbortSignal.timeout(10_000) },
                    });
                    // A malformed response cannot establish that posting is safe.
                    if (!Array.isArray(data)) throw new Error("Invalid comment listing");
                    for (const comment of data) {
                        if (!comment.body?.includes(marker)) continue;
                        const authorApp = comment.performed_via_github_app;
                        const own = { id: comment.id, body: comment.body };
                        if (authorApp?.id === appId) return own;
                        if (!authorApp && comment.user?.type === "Bot"
                            && comment.user.login.toLowerCase() === (await getBotLogin()).toLowerCase()) return own;
                    }
                    if (!headers.link?.includes('rel="next"')) return null;
                }
            } catch (error) {
                throwCommentError(error);
            }
        },
        async createComment(repositoryId, number, body) {
            try {
                const { data } = await octokit.request("POST /repositories/{repositoryId}/issues/{number}/comments", {
                    repositoryId, number, body, request: { redirect: "error", signal: AbortSignal.timeout(10_000) },
                });
                return Number.isSafeInteger(data?.id) && data.id > 0 ? data.id : undefined;
            } catch (error) {
                throwCommentError(error);
            }
        },
        async updateComment(repositoryId, commentId, body) {
            try {
                await octokit.request("PATCH /repositories/{repositoryId}/issues/comments/{commentId}", {
                    repositoryId, commentId, body, request: { redirect: "error", signal: AbortSignal.timeout(10_000) },
                });
            } catch (error) {
                throwCommentError(error);
            }
        },
    };
    // The older advisories only ask whether their comment exists.
    return { ...api, hasComment: async (...args) => await api.findComment(...args) !== null };
}

// GitHub uses Retry-After for secondary limits and an epoch reset time for exhausted quotas.
export function throwCommentError(error: unknown): never {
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
    // Only pre-connection errors establish that no HTTP bytes reached the target.
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
        if ("code" in cause && ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"].includes(String(cause.code))) {
            throw new CommentUnsentError();
        }
    }
    // Transport failures and server errors cannot establish whether a write reached GitHub.
    throw new Error("GitHub comment API request failed");
}
