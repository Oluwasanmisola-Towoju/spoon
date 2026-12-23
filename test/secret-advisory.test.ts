import { describe, expect, it } from "vitest";
import { MAIN_BRANCH_MARKER } from "../src/services/pr-checks.js";
import { renderSecretAdvisory, SECRET_ADVISORY_MARKER } from "../src/services/secret-advisory.js";
import type { SecretFinding } from "../src/services/secret-scanner.js";

const finding = (path = "src/config.ts", line = 12): SecretFinding => ({ path, line, kind: "GitHub token" });
const render = (findings: SecretFinding[], over = {}) =>
  renderSecretAdvisory({ findings, skippedFiles: 0, moreFiles: false, complete: true, ...over }, { headSha: "a".repeat(40), baseSha: "b".repeat(40) });
const rows = (body: string) => body.split("\n").filter((line) => line.startsWith("| GitHub token"));

describe("renderSecretAdvisory", () => {
  it("names the kind, file and line and explains revocation, rotation and Git history", () => {
    const body = render([finding()]);
    expect(body.startsWith(SECRET_ADVISORY_MARKER)).toBe(true);
    expect(rows(body)).toEqual(["| GitHub token | `src/config.ts` | 12 |"]);
    expect(body).toMatch(/potential/i);
    expect(body).toMatch(/revoke/i);
    expect(body).toMatch(/rotate|replacement/i);
    expect(body).toMatch(/git history/i);
    expect(body).not.toMatch(/https?:|\]\(/);
    expect(body).not.toMatch(/could not be (fully )?examined|not shown/i);
  });

  it("shows 20 findings and keeps hidden results separate from skipped files", () => {
    const many = Array.from({ length: 23 }, (_, i) => finding("a.ts", i + 1));
    expect(rows(render(many.slice(0, 20)))).toHaveLength(20);
    expect(render(many.slice(0, 20))).not.toContain("not shown");
    const body = render(many, { skippedFiles: 1, complete: false });
    expect(rows(body)).toHaveLength(20);
    expect(body).toContain("3 more potential credentials are not shown");
    expect(body).toContain("1 changed file could not be fully examined");
  });

  it("says when the number of unread files is unknown", () => {
    const body = render([finding()], { skippedFiles: 2, moreFiles: true, complete: false });
    expect(body).toContain("2 changed files could not be fully examined");
    expect(body).toMatch(/more files than Spoon could read/i);
  });

  it("never calls an incomplete scan without findings clean", () => {
    const body = render([], { skippedFiles: 2, complete: false });
    expect(body).toContain(SECRET_ADVISORY_MARKER);
    expect(body).toContain("2 changed files could not be fully examined");
    expect(body).toMatch(/does not mean earlier findings are resolved/i);
    expect(body).toMatch(/revoke/i);
    expect(body).not.toContain("| File |");
  });

  it.each([
    ["pipes", "a|b\\|c.ts", "`a\\|b\\\\|c.ts`"],
    ["backticks", "a``b`.ts", "```a``b`.ts```"],
    ["an edge backtick", "`x.ts", "`` `x.ts ``"],
    ["newlines and control characters", "a\r\nb\u0000\u001b\u2028c.ts", "`abc.ts`"],
    ["text direction and zero-width characters", "a\u202e\u200b\u2066b.ts", "`ab.ts`"],
    ["mentions and links", "@octocat [x](https://evil.example).ts", "`@octocat [x](https://evil.example).ts`"],
    ["an empty result", "\n", "`(unnamed file)`"],
  ])("renders %s inside one safe code span", (_name, path, expected) => {
    expect(rows(render([finding(path)]))).toEqual([`| GitHub token | ${expected} | 12 |`]);
  });

  it("prevents a filename from forging a Spoon marker", () => {
    const body = render([finding(`${MAIN_BRANCH_MARKER}.ts`), finding("x-->y.ts")]);
    expect(body).not.toContain(MAIN_BRANCH_MARKER);
    expect(body.match(/<!--/g)).toHaveLength(1);
    expect(body.match(/-->/g)).toHaveLength(1);
  });

  it("hides credential-like filenames even when they are split or would be truncated", () => {
    const token = "gh" + "p_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    for (const path of [`${token}.txt`, `${token.slice(0, 20)}\n${token.slice(20)}`, `dir/${token}/${"n".repeat(300)}`, `x_${token}`, `${token}_x`]) {
      const body = render([finding(path)]);
      expect(rows(body)).toEqual(["| GitHub token | `(file name hidden: it resembles a credential)` | 12 |"]);
      expect(body).not.toContain(token.slice(4, 16));
    }
  });

  it("truncates long paths but keeps the file name and whole characters", () => {
    const [row] = rows(render([finding(`${"😀/".repeat(200)}end.ts`)]));
    expect(row).toContain("end.ts`");
    expect(row).toContain("`…");
    expect([...row].length).toBeLessThan(160);
    expect(row).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
});
