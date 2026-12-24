// test/secret-scanner.test.ts
import { describe, expect, it } from "vitest";
import { scanPatch, scanPullRequest } from "../src/services/secret-scanner.js";

// Assembled from pieces at runtime, because whole fakes would trip GitHub's push protection.
const GITHUB_TOKEN = "gh" + "p_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const AWS_KEY = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
const PRIVATE_KEY_HEADER = "-----BEGIN " + "RSA PRIVATE KEY-----";

describe("scanPatch", () => {
  it("flags an added GitHub token on the right line, without echoing the value", () => {
    const patch = [
      "@@ -1,2 +1,4 @@",
      " const a = 1;",
      `+const token = "${GITHUB_TOKEN}";`,
      "+const b = 2;",
      " const c = 3;",
    ].join("\n");

    const { findings } = scanPatch("src/config.ts", patch);

    expect(findings).toEqual([{ path: "src/config.ts", line: 2, kind: "GitHub token" }]);
    // The whole point: the report must never contain the secret itself.
    expect(JSON.stringify(findings)).not.toContain(GITHUB_TOKEN);
  });

  it("ignores removed lines and unchanged context lines", () => {
    const patch = [
      "@@ -1,3 +1,2 @@",
      ` const old = "${GITHUB_TOKEN}";`, // already in the repo before this PR
      `-const removed = "${GITHUB_TOKEN}";`, // being deleted by this PR
      " const keep = 1;",
    ].join("\n");

    expect(scanPatch("a.ts", patch).findings).toEqual([]);
  });

  it("keeps line numbers right across several hunks", () => {
    const patch = [
      "@@ -1,1 +1,1 @@",
      "+const x = 1;",
      "@@ -50,1 +60,2 @@",
      " const context = true;",
      `+const key = "${AWS_KEY}";`,
    ].join("\n");

    expect(scanPatch("b.ts", patch).findings).toEqual([{ path: "b.ts", line: 61, kind: "AWS access key ID" }]);
  });

  it("recognises a private key header", () => {
    const patch = ["@@ -0,0 +1,2 @@", `+${PRIVATE_KEY_HEADER}`, "+MIIEvQIBADANBg"].join("\n");

    expect(scanPatch("deploy.pem", patch).findings).toEqual([{ path: "deploy.pem", line: 1, kind: "private key" }]);
  });

  it("leaves ordinary code alone", () => {
    const patch = ["@@ -1,1 +1,2 @@", " const a = 1;", "+const name = process.env.API_KEY;"].join("\n");

    expect(scanPatch("c.ts", patch).findings).toEqual([]);
  });

  it("numbers lines correctly around blanks, removals, plus signs and a missing final newline", () => {
    const patch = [
      "@@ -10,4 +10,6 @@ function demo() {",
      " before",
      "+", // an added blank line
      "-removed",
      "\\ No newline at end of file",
      "", // some tools strip the space from a blank context line
      "++++ counter", // the added content itself starts with plus signs
      `+${AWS_KEY}`,
      " after",
      "\\ No newline at end of file",
    ].join("\n");

    expect(scanPatch("d.ts", patch)).toEqual({
      findings: [{ path: "d.ts", line: 14, kind: "AWS access key ID" }], addedLines: 3, complete: true,
    });
  });

  it("accepts a trailing newline and a hunk that only deletes", () => {
    expect(scanPatch("e.ts", "@@ -1 +0,0 @@\n-gone\n")).toEqual({ findings: [], addedLines: 0, complete: true });
  });

  it.each([
    ["a bogus annotation", "@@ -0,0 +1 @@\n\\ unknown\n+ok"],
    ["an impossible old-file start", "@@ -0 +1 @@\n text"],
    ["a malformed closing delimiter", "@@ -0,0 +1 @@@\n+ok"],
    ["an oversized added line", "@@ -0,0 +1 @@\n+" + "x".repeat(1024 * 1024)],
    ["an empty patch", ""],
    ["text with no hunk header", `+${AWS_KEY}`],
    ["a hunk cut off before its last line", "@@ -1,1 +1,3 @@\n context\n+one"],
    ["a hunk cut off by the next header", "@@ -1,1 +1,3 @@\n context\n@@ -9,1 +11,1 @@\n ok"],
    ["more added lines than the header declares", `@@ -0,0 +1,1 @@\n+one\n+${AWS_KEY}`],
    ["an unknown line prefix", `@@ -1,1 +1,3 @@\n context\n?broken\n+${AWS_KEY}\n+two`],
    ["a damaged hunk header", `@@ -1,1 +x,2 @@\n context\n+${AWS_KEY}`],
    ["an impossible new-file line zero", `@@ -0,0 +0,1 @@\n+${AWS_KEY}`],
  ])("reports %s as incomplete without inventing a location", (_name, patch) => {
    const result = scanPatch("f.ts", patch);
    expect(result.complete).toBe(false);
    expect(result.findings).toEqual([]);
  });

  it("resumes at the next valid header after a malformed hunk", () => {
    const patch = ["@@ -1,1 +1,2 @@", "?broken", `+${AWS_KEY}`, "@@ -20,0 +30,1 @@", `+${GITHUB_TOKEN}`].join("\n");
    expect(scanPatch("g.ts", patch)).toEqual({
      findings: [{ path: "g.ts", line: 30, kind: "GitHub token" }], addedLines: 1, complete: false,
    });
  });
});

// Build fake token bodies at runtime so no complete credential appears in this file.
const body = (length: number, alphabet = "a1B2c3D4e5F6g7H8") => alphabet.repeat(Math.ceil(length / alphabet.length)).slice(0, length);
const scanLine = (content: string) => scanPatch("x.ts", `@@ -0,0 +1 @@\n+${content}`).findings.map(({ kind }) => kind);
const JWT = `${"ey" + "J"}${body(40)}.${"ey" + "J"}${body(400)}.${body(80)}`;
const OPENAI_MARK = "T3Blbk" + "FJ";
const PEM = (label: string) => "-----BEGIN " + `${label}PRIVATE KEY` + "-----";

describe("credential rules", () => {
  it.each([
    ["GitHub token", "gh" + "o_" + body(36)],
    ["GitHub token", "gh" + "s_" + body(36)],
    ["GitHub token", "gh" + `s_12345_${JWT}`], // the long installation token format GitHub uses now
    ["GitHub token", "github" + "_pat_" + body(22) + "_" + body(59)],
    ["AWS access key ID", "AK" + "IA" + body(16, "ABCD2345")],
    ["AWS access key ID", "AS" + "IA" + body(16, "WXYZ6723")],
    ["Google API key", "AI" + "za" + body(34) + "-"], // a key may end in a dash
    ["Stripe live key", "sk" + "_live_" + body(24)],
    ["Stripe live key", "rk" + "_live_" + body(99)],
    ["Slack token", "xox" + "b-" + `${body(12, "1234")}-${body(12, "5678")}-${body(24)}`],
    ["Slack token", "xox" + "p-" + `${body(11, "1234")}-${body(11, "5678")}-${body(12, "9012")}-${body(32)}`],
    ["Slack token", "xapp" + "-1-" + `A${body(10, "B2C3")}-${body(13, "1234")}-${body(64)}`],
    ["private key", PEM("")],
    ["private key", PEM("OPENSSH ")],
    ["private key", PEM("ENCRYPTED ")],
    ["private key", "-----BEGIN PGP " + "PRIVATE KEY BLOCK-----"],
    ["GitLab token", "gl" + "pat-" + body(20)],
    ["GitLab token", "gl" + "pat-" + `${body(27)}.01.${body(9, "0a1b2c")}`], // the routable format
    ["GitLab token", "gl" + "dt-" + body(20)],
    ["npm token", "np" + "m_" + body(36)],
    ["OpenAI API key", "sk" + "-" + body(20) + OPENAI_MARK + body(20)],
    ["OpenAI API key", "sk" + "-proj-" + body(74) + OPENAI_MARK + body(74)],
    ["OpenAI API key", "sk" + "-svcacct-" + body(74) + OPENAI_MARK + body(74)],
  ])("detects a %s exactly once and never returns its value", (kind, secret) => {
    expect(scanLine(`const value = "${secret}";`)).toEqual([kind]);
    const result = JSON.stringify(scanPatch("x.ts", `@@ -0,0 +1 @@\n+${secret}`));
    expect(result).not.toContain(secret.slice(0, 12));
  });

  it.each([
    ["an escaped newline", "\\n"],
    ["an escaped tab", "\\t"],
    ["a percent-encoded character", "token%3D"],
  ])("detects a token right after %s", (_name, before) => {
    expect(scanLine(`"${before}${GITHUB_TOKEN}"`)).toEqual(["GitHub token"]);
  });

  it.each([
    ["GitHub token one character short", "gh" + "p_" + body(35)],
    ["GitHub fine-grained prefix alone", "github" + "_pat_" + body(20)],
    ["AWS key one character short", "AK" + "IA" + body(15, "ABCD2345")],
    ["AWS key with impossible digits", "AK" + "IA" + body(16, "ABCD0189")],
    ["Google key one character long", "AI" + "za" + body(36)],
    ["Stripe test key", "sk" + "_test_" + body(24)],
    ["Stripe key one character short", "sk" + "_live_" + body(23)],
    ["Slack placeholder", "xox" + "b-your-slack-token-goes-here"],
    ["Slack app prefix alone", "xapp" + "-1-example"],
    ["public key", "-----BEGIN " + "PUBLIC KEY-----"],
    ["GitLab token one character short", "gl" + "pat-" + body(19)],
    ["npm token one character short", "np" + "m_" + body(35)],
    ["npm environment name", "npm_config_registry_authentication_token_value"],
    ["OpenAI key without its marker", "sk" + "-proj-" + body(120)],
    ["token inside a longer identifier", "my" + "gh" + "p_" + body(36)],
    ["generic password", `password = "${body(28)}"`],
  ])("ignores a %s", (_name, text) => {
    expect(scanLine(`const value = "${text}";`)).toEqual([]);
  });

  it("stays fast on long hostile lines", () => {
    // Each line repeats a token prefix to provoke regular-expression backtracking.
    const hostile = ["xox" + "b-" + "1-".repeat(200_000) + "_", "sk" + "-" + "a".repeat(400_000), ("sk" + "-").repeat(150_000),
      "ghs_".repeat(100_000), ("gl" + "pat-").repeat(80_000), "AIza".repeat(100_000)];
    const started = Date.now();
    for (const line of hostile) scanLine(line);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("scanPullRequest", () => {
  const ok = { path: "ok.ts", additions: 1, patch: `@@ -0,0 +1 @@\n+${AWS_KEY}` };

  it("combines findings and reports full coverage", () => {
    const result = scanPullRequest({ files: [ok, { ...ok, path: "two.ts" }], skippedFiles: 0, moreFiles: false });
    expect(result.findings.map(({ path }) => path)).toEqual(["ok.ts", "two.ts"]);
    expect(result).toMatchObject({ skippedFiles: 0, moreFiles: false, complete: true });
  });

  it("counts malformed patches and patches with fewer additions than GitHub reported", () => {
    // The second patch is cut at a hunk boundary, so only GitHub's own total reveals the gap.
    const files = [{ path: "bad.ts", additions: 1, patch: "garbage" }, { ...ok, additions: 900 }, ok];
    const result = scanPullRequest({ files, skippedFiles: 3, moreFiles: false });
    expect(result.findings).toHaveLength(2);
    expect(result).toMatchObject({ skippedFiles: 5, complete: false });
  });

  it("is incomplete when GitHub listed more files than Spoon reads", () => {
    expect(scanPullRequest({ files: [], skippedFiles: 0, moreFiles: true }).complete).toBe(false);
  });
});
