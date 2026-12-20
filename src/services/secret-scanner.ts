// finds credentials that a pr adds. reads the GH diff and never reports the secret itself
export interface SecretFinding {
    path: string;
    line: number;
    kind: string;
}

// rules are well-known credential format format
const RULES: { kind: string; pattern: RegExp }[] = [
    { kind: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255})\b/ },
    { kind: "AWS access key ID", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
    { kind: "private key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/ },
    { kind: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
    { kind: "Stripe live key", pattern: /\b[sr]k_live_[A-Za-z0-9]{24,}\b/ },
    { kind: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

// The result says whether every line the patch promised was actually examined.
export interface PatchScan {
    findings: SecretFinding[];
    addedLines: number;
    complete: boolean;
}

// Captures the old count, new start and new count, capped at nine digits to stay exact.
const HUNK_HEADER = /^@@ -\d{1,9}(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/;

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
            oldLeft = hunk ? Number(hunk[1] ?? 1) : 0;
            newLine = hunk ? Number(hunk[2]) : 0;
            newLeft = hunk ? Number(hunk[3] ?? 1) : 0;
            // New-file lines start at one, so line zero is only valid for a pure deletion.
            trusted = hunk !== null && (newLine > 0 || newLeft === 0);
            if (!trusted) complete = false;
            continue;
        }

        // "\ No newline at end of file" is a note about the previous line, not a line.
        if (text.startsWith("\\")) continue;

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
            const content = text.slice(1);
            for (const rule of RULES) {
                if (rule.pattern.test(content)) findings.push({ path, line: newLine, kind: rule.kind });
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
