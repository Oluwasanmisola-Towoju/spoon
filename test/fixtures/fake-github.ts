import { Octokit } from "@octokit/rest";

export const SCAN_APP_ID = 100;

interface FakeComment { id: number; body: string; appId: number }

// A small in-memory GitHub behind real Octokit clients, so tests cover real routes and error mapping.
export function fakeGitHub() {
  const github = {
    head: "a".repeat(40),
    base: "d".repeat(40),
    open: true,
    private: false,
    suspended: false,
    permission: "write",
    files: [] as Array<{ filename: string; status: string; additions: number; patch?: string }>,
    filesHead: undefined as string | undefined, // lets the file list lag behind the PR's head
    comments: [] as FakeComment[],
    requests: [] as string[],
    // Runs before each request and may return a response or throw to simulate a failure.
    intercept: undefined as ((request: string) => Promise<Response | void> | Response | void) | undefined,
    // Runs after a write was applied, which simulates a response lost on the way back.
    afterWrite: undefined as ((request: string) => Promise<void> | void) | undefined,
    count: (fragment: string) => github.requests.filter((request) => request.includes(fragment)).length,
    addFile(filename: string, ...lines: string[]) {
      github.files.push({
        filename, status: "modified", additions: lines.length,
        patch: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n"),
      });
    },
  };

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const request = `${method} ${path}`;
    github.requests.push(request);
    const intercepted = await github.intercept?.(request);
    if (intercepted) return intercepted;

    if (path.startsWith("/app/installations/")) return Response.json({
      suspended_at: github.suspended ? "2026-01-01T00:00:00Z" : null, permissions: { pull_requests: github.permission },
    });
    // The compare route fixes both commits even if the PR moves during the request.
    if (path.includes("/compare/")) {
      const [base, head] = path.split("/compare/")[1].split("...");
      return Response.json({ base_commit: { sha: base }, files: github.files.map((file) => ({
        changes: file.additions, contents_url: `https://api.github.com/repos/o/r/contents/f?ref=${github.filesHead ?? head}`, ...file,
      })) });
    }
    if (/\/pulls\/\d+$/.test(path)) return Response.json({
      state: github.open ? "open" : "closed", head: { sha: github.head }, changed_files: github.files.length, base: { sha: github.base, repo: { private: github.private } },
    });
    const toJson = (comment: FakeComment) => ({ id: comment.id, body: comment.body, performed_via_github_app: { id: comment.appId } });
    if (method === "GET") return Response.json(github.comments.map(toJson));

    const { body } = JSON.parse(String(init?.body)) as { body: string };
    let comment: FakeComment;
    if (method === "PATCH") {
      const found = github.comments.find(({ id }) => path.endsWith(`/comments/${id}`));
      if (!found) return Response.json({ message: "Not Found" }, { status: 404 });
      comment = Object.assign(found, { body });
    } else {
      comment = { id: 9000 + github.comments.length, body, appId: SCAN_APP_ID };
      github.comments.push(comment);
    }
    await github.afterWrite?.(request);
    return Response.json(toJson(comment), { status: method === "POST" ? 201 : 200 });
  };
  return Object.assign(github, { octokit: () => new Octokit({ request: { fetch } }) });
}
