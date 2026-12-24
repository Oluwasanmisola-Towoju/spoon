// better to read process.env once, validateit and export a typed object instead of reading process.env all over the codebase
import { z } from "zod";

export const envSchema = z.object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default("0.0.0.0"),
    LOG_LEVEL: z
        .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
        .default("info"),
    DATABASE_URL: z.string().url().default("postgres://spoon:spoon@localhost:5432/spoon"),
    GITHUB_TOKEN: z
        .string()
        .optional()
        .transform((value) => value || undefined),
    REDIS_URL: z.string().url().default("redis://localhost:6379"),
    GITHUB_WEBHOOK_SECRET: z
        .string()
        .optional()
        .transform((value) => value || undefined)
        .refine((value) => value === undefined || value.length >= 16, {
            message: "must be at least 16 characters (use a long random string)",
        }),
    GITHUB_APP_ID: z.string().regex(/^\d*$/).optional(),
    GITHUB_APP_PRIVATE_KEY_PATH: z.string().optional(),
    // Off unless someone writes exactly "true". A typo stops startup instead of being guessed.
    SECRET_SCANNING_ENABLED: z.preprocess(
        (value) => value === "" ? undefined : value,
        z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
    ),
    SMEE_URL: z.preprocess((value) => value === "" ? undefined : value, z.httpUrl().optional()),
});

// used safeParse to return a result object instead of throwing, which lets us print a friendly error before exiting
const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
    console.error("Invalid environment configuration");
    console.error(parsed.error.flatten().fieldErrors);
    process.exit(1);
}
export const env = parsed.data;
