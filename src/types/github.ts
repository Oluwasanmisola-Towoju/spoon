export interface GitHubUser {
    id: number;
    login: string;
    avatarUrl: string | null;
}

export interface GitHubRepo {
    id: number;
    owner: string;
    name: string;
    forksCount: number;
    private: boolean;
}

export interface GitHubFork {
    id: number;
    createdAt: string;
    owner: GitHubUser;
}

export interface GitHubPullRequest {
    id: number;
    number: number;
    title: string;
    state: "open" | "closed" | "merged";
    mergedAt: string | null;
    createdAt: string;
    updatedAt: string;
    author: GitHubUser;
}

// cap how many pages we fetch to protect rate limit
export interface Fetched<T> {
    items: T[];
    complete: boolean;
}

// the contract the sync service depends on 
export interface GitHubClient {
    getRepo(owner: string, repo: string): Promise<GitHubRepo>;
    listForks(owner: string, repo: string): Promise<Fetched<GitHubFork>>;
    // only prs that came from forks (including deleted forks)
    listForkPullRequests(owner: string, repo: string, baseRepoId: number): Promise<Fetched<GitHubPullRequest>>;
}


// One changed file whose patch fits Spoon's limits. Patches live in memory only.
export interface PullRequestFile {
    path: string;
    additions: number; // GitHub's own total, used to notice truncated patches
    patch: string;
}

// Coverage gaps are reported beside the files so nobody mistakes a partial read for a full one.
export interface PullRequestPatches {
    files: PullRequestFile[];
    skippedFiles: number; // listed by GitHub but not examinable
    moreFiles: boolean; // true when GitHub has more files and their number is unknown
}

// The live facts that decide whether a scan result may still be used.
export interface LivePullRequest {
    open: boolean;
    headSha: string;
    baseSha: string;
    changedFiles: number;
    private: boolean; // visibility of the repository receiving the PR
}

// What the owner currently allows this App installation to do.
export interface InstallationAccess {
    suspended: boolean;
    canWritePullRequests: boolean;
}

// The reads that secret scanning needs from GitHub.
export interface PullRequestReader {
    getPullRequest(repositoryId: number, number: number): Promise<LivePullRequest>;
    listPatches(repositoryId: number, number: number, live: LivePullRequest): Promise<PullRequestPatches>;
}
