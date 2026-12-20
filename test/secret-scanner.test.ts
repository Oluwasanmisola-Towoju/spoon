// test/secret-scanner.test.ts
import { describe, expect, it } from "vitest";
import { scanPatch } from "../src/services/secret-scanner.js";

// Fake credentials assembled at runtime from pieces. Written out whole in the
// source, they would trip GitHub's own secret scanning when you push.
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
