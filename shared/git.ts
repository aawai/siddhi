import { z } from "zod";
import { operation, revision } from "./documents.ts";
import { id } from "./identity.ts";
import { pathScope } from "./execution.ts";

export const commitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const refName = z
    .string()
    .min(1)
    .max(240)
    .regex(/^(?![-.])(?!.*\.\.)(?!.*\/\.)(?!.*\/\/)[a-zA-Z0-9._/-]+$/);
const remote = z
    .url({ protocol: /^https$/ })
    .max(2048)
    .refine((v) => {
        const u = URL.parse(v);
        if (!u || u.hostname.includes("*")) return false;
        return (
            !u.username &&
            !u.password &&
            !v.includes("?") &&
            !v.includes("#") &&
            !v.includes("\\")
        );
    });
export const checkout = operation.extend({
    revision,
    repository: z.string().min(1).max(2048),
    ref: refName,
    paths: pathScope,
});
const submission = operation.extend({
    revision,
    checkoutId: id,
    baseline: commitSha,
});
export const sourceRevision = z.union([
    submission.extend({ commit: commitSha }),
    submission.extend({ patch: z.string().min(1).max(524288) }),
]);
export const ciEvent = operation.extend({
    revisionId: id,
    commit: commitSha,
    name: z.string().trim().min(1).max(200),
    externalId: z.string().trim().min(1).max(300),
    status: z.enum(["pending", "running", "passed", "failed", "cancelled"]),
    url: remote,
});
export const mergeRequest = operation.extend({
    revisionId: id,
    commit: commitSha,
    url: remote,
    kind: z.enum(["github", "external"]),
});
export type Checkout = z.infer<typeof checkout>;
export type SourceRevision = z.infer<typeof sourceRevision>;
