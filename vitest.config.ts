import { readFileSync } from 'node:fs';
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";

// read the .env file and hand the values to the tests
function loadDotEnv(): Record<string, string> {
    try {
        return parseEnv(readFileSync(".env", "utf-8")) as Record<string, string>;
    }
    catch (error) {
        console.error("Error parsing .env file:", error);
        return {};
    }
}

export default defineConfig({
    test: {
        include: ["test/**/*.test.ts"],
        // Explicit test service settings take precedence over the developer's .env.
        env: {
            ...Object.fromEntries(Object.entries(loadDotEnv()).map(([key, value]) => [key, process.env[key] ?? value])),
            LOG_LEVEL: "silent",
        },
        fileParallelism: false // disable parallelism to avoid DB conflicts
    }
});
