import { z } from "zod";

// Validate the same identifiers at ingress, on follow-up reads and after a queue restart.
export const headShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const scanJobSchema = z.strictObject({
    repositoryId: z.number().int().positive(),
    number: z.number().int().positive(),
    headSha: headShaSchema,
});
export type SecretScanJob = z.infer<typeof scanJobSchema>;
