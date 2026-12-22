import type { PullRequestPatches } from "../types/github.js";

// Where a potential credential is and what it looks like, but never its value.
export interface SecretFinding {
    path: string;
    line: number;
    kind: string;
}

// Refuse matches inside a longer word, but allow one right after an escape such as \n or %3D.
const rule = (kind: string, format: RegExp) => ({
    kind, loose: format, pattern: new RegExp(`(?:(?<![A-Za-z0-9_-])|(?<=\\\\[nrt]|%[0-9A-Fa-f]{2}))(?:${format.source})(?![A-Za-z0-9_-])`),
});

// PEM headers carry their own dashes, so the token boundaries above would reject them.
const pem = (format: RegExp) => ({ kind: "private key", loose: format, pattern: format });

const RULES: { kind: string; loose: RegExp; pattern: RegExp }[] = [
    // Covers classic tokens, fine-grained tokens, and the long JWT form of installation tokens.
    rule("GitHub token", /gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255}|ghs_(?:\d+_)?eyJ[\w-]+\.[\w-]+\.[\w-]+/),
    // AWS key IDs use the base32 alphabet, so the digits 0, 1, 8 and 9 never appear.
    rule("AWS access key ID", /(?:AKIA|ASIA)[A-Z2-7]{16}/),
    // The PEM header alone is enough, because the key body follows on later lines.
    pem(/-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----|-----BEGIN PGP PRIVATE KEY BLOCK-----/),
    // Real Slack tokens carry numeric IDs after the prefix, which placeholders lack.
    rule("Slack token", /xox[abprs]-(?:\d{1,20}-){1,4}[A-Za-z0-9]{16,255}|xapp-\d-[A-Z0-9]{8,20}-\d{8,20}-[A-Za-z0-9]{32,255}/),
    rule("Stripe live key", /[sr]k_live_[A-Za-z0-9]{24,255}/),
    rule("Google API key", /AIza[A-Za-z0-9_-]{35}/),
    // Covers personal, deploy, runner and trigger tokens. Newer ones add a dotted suffix, which may be ignored.
    rule("GitLab token", /gl(?:pat|dt|rt|ptt)-[A-Za-z0-9_-]{20,300}/),
    rule("npm token", /npm_[A-Za-z0-9]{36}/),
    // Every OpenAI key contains this fixed marker, which separates it from other "sk-" strings.
    rule("OpenAI API key", /sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,200}T3BlbkFJ[A-Za-z0-9_-]{20,200}/),
];

// Looser than scanning: hides a file name even when a credential is glued to other characters.
export function resemblesCredential(text: string): boolean {
    return RULES.some(({ loose }) => loose.test(text));
}

// The result says whether every line the patch promised was actually examined.
export interface PatchScan {
    findings: SecretFinding[];
    addedLines: number;
    complete: boolean;
}

// Captures both start positions and counts, capped at nine digits to stay exact.
const HUNK_HEADER = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@(?: |$)/;

export function scanPatch(path: string, patch: string): PatchScan {
    const findings: SecretFinding[] = [];
    let addedLines = 0;
    let newLine = 0;
    let oldLeft = 0; // old-file lines the current hunk still owes us
    let newLeft = 0; // new-file lines the current hunk still owes us
    let trusted = false; // false until a valid header tells us where we are
    let complete = patch.startsWith("@@ ");

    // Drop one trailing newline because it ends the last line and does not start another.
    for (const text of patch.replace(/\n$/, "").split("\n")) {
        if (text.startsWith("@@")) {
            const hunk = HUNK_HEADER.exec(text);
            // Arriving here while lines are still owed means the previous hunk was cut off.
            if (oldLeft > 0 || newLeft > 0) complete = false;
            oldLeft = hunk ? Number(hunk[2] ?? 1) : 0;
            newLine = hunk ? Number(hunk[3]) : 0;
            newLeft = hunk ? Number(hunk[4] ?? 1) : 0;
            // New-file lines start at one, so line zero is only valid for a pure deletion.
            trusted = hunk !== null && (Number(hunk[1]) > 0 || oldLeft === 0) && (newLine > 0 || newLeft === 0);
            if (!trusted) complete = false;
            continue;
        }

        // "\ No newline at end of file" is a note about the previous line, not a line.
        if (text === "\\ No newline at end of file") continue;

        const added = text.startsWith("+");
        const removed = text.startsWith("-");
        const context = text.startsWith(" ") || text === "";
        const expected = added ? newLeft > 0
            : removed ? oldLeft > 0
            : context && oldLeft > 0 && newLeft > 0;

        // An unexpected line makes our position unreliable, so skip ahead to the next header.
        if (!trusted || !expected) {
            trusted = false;
            complete = false;
            oldLeft = newLeft = 0;
            continue;
        }

        if (added) {
            addedLines += 1;
            // Skip oversized lines without shifting subsequent locations or claiming full coverage.
            if (text.length > 512 * 1024) {
                complete = false;
                newLine += 1;
                newLeft -= 1;
                continue;
            }
            const content = text.slice(1);
            for (const { kind, loose, pattern } of RULES) {
                // The loose check is much faster, so it rules out ordinary lines first.
                if (loose.test(content) && pattern.test(content)) findings.push({ path, line: newLine, kind });
            }
        }
        // Removed lines do not exist in the new file, so only other lines advance its position.
        if (!removed) {
            newLine += 1;
            newLeft -= 1;
        }
        if (!added) oldLeft -= 1;
    }

    // Lines still owed at the end mean the patch was truncated.
    if (oldLeft > 0 || newLeft > 0) complete = false;
    return { findings, addedLines, complete };
}

// The result for a whole PR. Only a complete scan may be described as clean.
export interface PullRequestScan {
    findings: SecretFinding[];
    skippedFiles: number;
    moreFiles: boolean;
    complete: boolean;
}

export function scanPullRequest({ files, skippedFiles, moreFiles }: PullRequestPatches): PullRequestScan {
    const findings: SecretFinding[] = [];
    for (const file of files) {
        const scan = scanPatch(file.path, file.patch);
        for (const finding of scan.findings) findings.push(finding);
        // Comparing with GitHub's total catches a patch that was cut exactly between two hunks.
        if (!scan.complete || scan.addedLines !== file.additions) skippedFiles += 1;
    }
    return { findings, skippedFiles, moreFiles, complete: skippedFiles === 0 && !moreFiles };
}
