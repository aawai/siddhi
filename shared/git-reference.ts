import { z } from "zod";
import { id } from "./identity.ts";
import { digest } from "./documents.ts";
export const commitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const gitReference = z.strictObject({
    id,
    baseline: commitSha,
    commit: commitSha.nullable(),
    digest,
});
export const gitReferences = z.array(gitReference);
export type GitReference = z.infer<typeof gitReference>;
