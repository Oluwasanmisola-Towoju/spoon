import { headShaSchema } from "../types/secret-scan.js";
import { Octokit }  from "@octokit/rest";
import { z } from "zod";
import type {
    Fetched,
    InstallationAccess,
    GitHubClient,
    GitHubFork,
    GitHubPullRequest,
    GitHubUser,
    PullRequestPatches,
    PullRequestReader,
} from "../types/github.js";
import { throwCommentError } from "./github-app.js";

const PER_PAGE = 100; // max allowed by GitHub
const MAX_PATCH_PAGES = 5; // 5 pages of 100 caps one scan at 500 files
const MAX_PATCH_BYTES = 5 * 1024 * 1024; // all patches of one scan together
const DEFAULT_MAX_PAGES = 10; // cap how many pages we fetch to protect rate limit

// using custom errrors instead of parsing message strings makes it easier to handle specific errors in the sync service
export class RepoNotFoundError extends Error {
    constructor(owner: string, repo: string) {
        super(`GitHub repository ${owner}/${repo} was not found (or is private)`);
        this.name = "RepoNotFoundError";
    }
}

export class RateLimitError extends Error {
    constructor(public resetAt: Date | null) {
        super(
            `GitHub API rate limit reached${resetAt ? `, resets at ${resetAt.toISOString()}` : ""}. ` +
                "Set GITHUB_TOKEN in .env to raise the limit, or wait until the reset time to continue."
            );
        this.name = "RateLimitError";
    }
}

export class BadCredentialsError extends Error {
    constructor() {
        super("GitHub rejected the token (401). Check that GITHUB_TOKEN in .env is valid and has the correct scopes.");
        this.name = "BadCredentialsError";
    }     
}

//octokit throws errors that carry the HTTP status while I translate the ones we care about into our own error types
function translateError(error: unknown, owner: string, repo: string): never {
    const e = error as { status?: number; response?: { headers?: Record<string, string | undefined > } };

    const headers = e.response?.headers ?? {};

    if (e.status === 401) throw new BadCredentialsError();
    if (e.status === 404) throw new RepoNotFoundError(owner, repo);

    // GH signals rate limiting with 429
    if (e.status === 429 || e.status === 403 && headers["x-ratelimit-remaining"] === "0") {
        const reset = Number(headers["x-ratelimit-reset"]);
        throw new RateLimitError(Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : null);
    }
    throw error;
}

function toUser(user: { id: number; login: string; avatar_url: string } | null | undefined ): GitHubUser | null {
    if (!user) return null;
    return { id: user.id, login: user.login, avatarUrl: user.avatar_url ?? null };
}

export function createOctokit(token?: string): Octokit {
    return new Octokit({ auth: token, userAgent: "spoon-widget" });
}

// used dependency injection since 'octokit' is a parameter (not imported) so we can mock it in tests
export function createGitHubClient(octokit: Octokit, maxPages = DEFAULT_MAX_PAGES): GitHubClient {
    return {
        async getRepo(owner, repo) {
            try {
                const { data } = await octokit.rest.repos.get({ owner, repo });
                return {
                    id: data.id,
                    owner: data.owner.login,
                    name: data.name,
                    forksCount: data.forks_count,
                    private: data.private,
                };
            }
            catch (error) {
                translateError(error, owner, repo);
            }
        },

        async listForks(owner, repo) {
            const items: GitHubFork[] = [];
            let complete = true;
            try {
                // using paginate.iterator to hand one page at a time
                // instead of octokit.paginate that would download everything, however many pages
                const pages = octokit.paginate.iterator(octokit.rest.repos.listForks, {
                    owner,
                    repo,
                    per_page: PER_PAGE,
                    sort: "newest"
                });

                let pageCount = 0;
                for await (const page of pages) {
                    pageCount++;
                    for (const fork of page.data) {
                        const forkOwner = toUser(fork.owner);
                        if (forkOwner) items.push({ id: fork.id, createdAt: fork.created_at ?? "", owner: forkOwner });
                    }

                    // GH tells whether another page exists in the link header
                    // so we can know we stopped early without one more request
                    const hasNext = /rel="next"/.test(page.headers.link ?? "");
                    if (pageCount >= maxPages) {
                        complete = !hasNext;
                        break;
                    }
                }
            }
            catch (error) {
                translateError(error, owner, repo);
            }
            return { items, complete } satisfies Fetched<GitHubFork>;
        },

        async listForkPullRequests(owner, repo, baseRepoId) {
            const items: GitHubPullRequest[] = [];
            let complete = true;
            try {
                const pages = octokit.paginate.iterator(octokit.rest.pulls.list, {
                    owner,
                    repo,
                    state: "all",
                    sort: "created",
                    direction: "desc",
                    per_page: PER_PAGE
                });

                let pageCount = 0;
                for await (const page of pages) {
                    pageCount++;
                    for (const pr of page.data) {
                        // only include PRs that came from forks (including deleted forks)
                        const fromFork = pr.head.repo === null || pr.head.repo.id !== baseRepoId;
                        const author = toUser(pr.user);

                        // no author means a deleted user, which we don't want to include in the sync
                        if (!fromFork || !author) continue;

                        items.push({
                            id: pr.id,
                            number: pr.number,
                            title: pr.title,

                            // GH only says "open" or "closed", but we can tell if it was merged by the merged_at field
                            state: pr.merged_at ? "merged" : pr.state === "open" ? "open" : "closed",
                            mergedAt: pr.merged_at,
                            createdAt: pr.created_at,
                            updatedAt: pr.updated_at,
                            author
                        });
                    }

                    const hasNext = /rel="next"/.test(page.headers.link ?? "");
                    if (pageCount >= maxPages) {
                        complete = !hasNext;
                        break;
                    }
                }
            }
            catch (error) {
                translateError(error, owner, repo);
            }
            return { items, complete } satisfies Fetched<GitHubPullRequest>;
        }
    };
}

// Octokit returns malformed JSON as plain text, so check the shape before using it.
const filesSchema = z.array(z.object({
    filename: z.string(),
    status: z.string(),
    additions: z.number().int(),
    changes: z.number().int(),
    contents_url: z.url(), // ends in "?ref=<commit>", naming the head this listing describes
    patch: z.string().optional(),
}));

const livePullRequestSchema = z.object({
    state: z.string(),
    head: z.object({ sha: headShaSchema }),
    changed_files: z.number().int().nonnegative(),
    base: z.object({ sha: headShaSchema, repo: z.object({ private: z.boolean() }) }),
});

// Validation details can quote the response, so replace them with a fixed message.
export function parseResponse<T>(schema: z.ZodType<T>, data: unknown): T {
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new Error("GitHub returned an unexpected response");
    return parsed.data;
}

// Reads one PR by repository ID, so a renamed or recreated repository cannot redirect the request.
export function createPullRequestReader(octokit: Octokit): PullRequestReader {
    // The error translator drops GitHub's response text, which could quote source code.
    const get = (route: string, parameters: Record<string, unknown>) => octokit.request(`GET ${route}`, {
        ...parameters, request: { redirect: "error", signal: AbortSignal.timeout(10_000) },
    }).catch(throwCommentError);

    return {
        async getPullRequest(repositoryId, number) {
            const { data } = await get("/repositories/{repositoryId}/pulls/{number}", { repositoryId, number });
            const pr = parseResponse(livePullRequestSchema, data);
            return { open: pr.state === "open", headSha: pr.head.sha, baseSha: pr.base.sha, changedFiles: pr.changed_files, private: pr.base.repo.private };
        },

        async listPatches(repositoryId, number, live) {
            const result: PullRequestPatches = { files: [], skippedFiles: 0, moreFiles: false };
            const wrongHead = () => new Error("GitHub listed files for a different head");
            let bytesLeft = MAX_PATCH_BYTES;
            let listed = 0;
            let headConfirmed = false;

            for (let page = 1; page <= MAX_PATCH_PAGES; page++) {
                const { data, headers } = await get("/repositories/{repositoryId}/pulls/{number}/files", {
                    repositoryId, number, per_page: PER_PAGE, page,
                });
                // Enforce our own limits even if the server ignores per_page.
                const oversized = Array.isArray(data) && data.length > PER_PAGE;
                for (const file of parseResponse(filesSchema, oversized ? data.slice(0, PER_PAGE) : data)) {
                    listed += 1;
                    // Deletions can name the base commit. File counts alone never verify a head.
                    const matches = new URL(file.contents_url).searchParams.get("ref") === live.headSha;
                    const noPatchNeeded = file.status === "removed" || file.status === "unchanged";
                    if (!matches && !noPatchNeeded) throw wrongHead();
                    if (matches) headConfirmed = true;
                    if (noPatchNeeded) {
                        if (!matches) result.skippedFiles += 1;
                        continue;
                    }
                    if (file.status === "renamed" && file.patch === undefined && file.changes === 0) continue;

                    // GitHub omits patches for binary and oversized files without saying which applies.
                    const size = Buffer.byteLength(file.patch ?? "");
                    if (file.patch === undefined || size > bytesLeft) {
                        result.skippedFiles += 1;
                        continue;
                    }
                    bytesLeft -= size;
                    result.files.push({ path: file.filename, additions: file.additions, patch: file.patch });
                }
                // GitHub announces a further page in the Link header.
                result.moreFiles = /rel="next"/.test(headers.link ?? "");
                if (oversized) result.moreFiles = true;
                if (oversized || !result.moreFiles || bytesLeft === 0) break;
            }
            // A size mismatch without any verified head is evidence of a stale listing.
            if (!headConfirmed && !result.moreFiles && listed !== live.changedFiles) throw wrongHead();
            // An empty page provides no commit evidence, even when GitHub reports zero changes.
            if (!listed || listed < live.changedFiles) result.moreFiles = true;
            return result;
        },
    };
}

const installationSchema = z.object({
    suspended_at: z.string().nullish(),
    permissions: z.object({ pull_requests: z.string().optional() }),
});

// Keep GitHub permission names and response diagnostics inside the adapter.
export async function readInstallationAccess(app: Octokit, installationId: number): Promise<InstallationAccess> {
    const { data } = await app.request("GET /app/installations/{installation_id}", {
        installation_id: installationId, request: { redirect: "error", signal: AbortSignal.timeout(10_000) },
    }).catch(throwCommentError);
    const { suspended_at, permissions } = parseResponse(installationSchema, data);
    return { suspended: Boolean(suspended_at), canWritePullRequests: permissions.pull_requests === "write" };
}
