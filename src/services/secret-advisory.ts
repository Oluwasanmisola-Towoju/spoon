import { resemblesCredential, type PullRequestScan, type SecretFinding } from "./secret-scanner.js";

// Hidden in the comment so Spoon can find and update its one secret advisory per PR.
export const SECRET_ADVISORY_MARKER = "<!-- spoon:potential-secrets -->";

const MAX_FINDINGS = 20;
const MAX_PATH_LENGTH = 100;

// The two commits whose difference was scanned.
export interface ScannedComparison {
    headSha: string;
    baseSha: string;
}

const count = (amount: number, singular: string, plural: string) => `${amount} ${amount === 1 ? singular : plural}`;

// File names come from strangers, so turn each one into a single harmless code span.
function safePath(path: string): string {
    // Remove newlines, control characters, and invisible characters that could disguise a name.
    const visible = path.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, "");
    // Check before truncating, because half a credential must not appear either.
    if (resemblesCredential(visible)) return "`(file name hidden: it resembles a credential)`";

    // Keep the end of a long path, where the file name is, and cut between whole characters.
    const characters = [...visible];
    const shortened = characters.length > MAX_PATH_LENGTH ? `…${characters.slice(-MAX_PATH_LENGTH).join("")}` : visible;
    const text = (shortened.trim() || "(unnamed file)")
        .replace(/<!--/g, "‹!--").replace(/-->/g, "--›") // stops a name from forging a hidden marker
        .replace(/\|/g, "\\|"); // keeps the name inside its table cell

    // A fence longer than any run of backticks in the name cannot be closed by the name.
    const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(longestRun + 1);
    const padding = text.startsWith("`") || text.endsWith("`") ? " " : "";
    return `${fence}${padding}${text}${padding}${fence}`;
}

// List locations and kinds only. The matched value never reaches this function.
function findingsTable(findings: SecretFinding[]): string {
    const rows = findings.slice(0, MAX_FINDINGS).map(({ kind, path, line }) => `| ${kind} | ${safePath(path)} | ${line} |`);
    const hidden = findings.length - rows.length;
    const note = hidden > 0 ? `\n\n${count(hidden, "more potential credential is", "more potential credentials are")} not shown.` : "";
    return `| Potential credential | File | Line |\n| --- | --- | --- |\n${rows.join("\n")}${note}`;
}

// Describe what was not read, and admit when that amount is unknown.
function coverageNote({ skippedFiles, moreFiles }: PullRequestScan): string | null {
    const gaps: string[] = [];
    if (skippedFiles > 0) gaps.push(`${count(skippedFiles, "changed file", "changed files")} could not be fully examined.`);
    if (moreFiles) gaps.push("There may be more files than Spoon could read. The number of unexamined files is unknown.");
    return gaps.length ? `**Incomplete scan:** ${gaps.join(" ")}` : null;
}

export function renderSecretAdvisory(scan: PullRequestScan, { headSha, baseSha }: ScannedComparison): string {
    const intro = scan.findings.length
        ? `Spoon found potential credentials on lines added by this pull request. It matches known formats only and never tests whether a credential works.\n\n${findingsTable(scan.findings)}`
        : "The latest scan found no potential credentials on the added lines it could examine. This does not mean earlier findings are resolved.";

    const guidance = `If a credential is real:

1. Revoke it with its provider first. Treat it as exposed, even if this pull request is closed.
2. Create a replacement and keep it out of the repository, for example in an environment variable.
3. Remove it from your branch. Deleting the line is not enough, because Git history keeps earlier commits.`;

    // A later push or retarget can outdate this comment, so let readers see what it describes.
    const compared = `This result covers commit \`${headSha.slice(0, 12)}\` against base \`${baseSha.slice(0, 12)}\`. Later changes to the pull request may not be reflected.`;

    return [SECRET_ADVISORY_MARKER, "### Potential credentials in this pull request", intro, coverageNote(scan), compared, guidance,
        "This is advisory only. If a finding is a harmless placeholder, no action is needed."].filter(Boolean).join("\n\n");
}
