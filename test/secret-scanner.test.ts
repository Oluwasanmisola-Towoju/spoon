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

    const findings = scanPatch("src/config.ts", patch);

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

    expect(scanPatch("a.ts", patch)).toEqual([]);
  });

  it("keeps line numbers right across several hunks", () => {
    const patch = [
      "@@ -1,1 +1,1 @@",
      "+const x = 1;",
      "@@ -50,1 +60,2 @@",
      " const context = true;",
      `+const key = "${AWS_KEY}";`,
    ].join("\n");

    expect(scanPatch("b.ts", patch)).toEqual([{ path: "b.ts", line: 61, kind: "AWS access key ID" }]);
  });

  it("recognises a private key header", () => {
    const patch = ["@@ -0,0 +1,2 @@", `+${PRIVATE_KEY_HEADER}`, "+MIIEvQIBADANBg"].join("\n");

    expect(scanPatch("deploy.pem", patch)).toEqual([{ path: "deploy.pem", line: 1, kind: "private key" }]);
  });

  it("leaves ordinary code alone", () => {
    const patch = ["@@ -1,1 +1,2 @@", " const a = 1;", "+const name = process.env.API_KEY;"].join("\n");

    expect(scanPatch("c.ts", patch)).toEqual([]);
  });
});