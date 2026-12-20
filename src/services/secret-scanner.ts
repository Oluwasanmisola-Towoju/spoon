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

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function scanPatch(path: string, patch: string): SecretFinding[] {
    const findings: SecretFinding[] = [];
    let newLine = 0

    for (const text of patch.split("\n")) {
        const hunk = HUNK_HEADER.exec(text);
        if (hunk) {
            // a new hunk resets our position in the new file
            newLine =Number(hunk[1]);
            continue;
        }

        if (text.startsWith("+")) {
            const content = text.slice(1);
            for (const rule of RULES) {
                if (rule.pattern.test(content)) { 
                    findings.push({ path, line: newLine, kind: rule.kind });
                }
            }
            newLine += 1;
        }
        else if (text.startsWith("-") || text.startsWith("\\")) {
            // a removed line or the no newline at end of file... counter stays the same
        }
        else {
            newLine += 1;
        }
    }

    return findings;
}