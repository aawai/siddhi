import { z } from "zod";
import { digest, operation, revision } from "./documents.ts";
import { id } from "./identity.ts";
import { pathScope } from "./execution.ts";

import { commitSha } from "./git-reference.ts";
export const refName = z
    .string()
    .min(1)
    .max(240)
    .regex(
        /^(?![-./])(?!.*\.\.)(?!.*\/\.)(?!.*\/\/)(?!.*\.lock(?:\/|$))(?!.*[/.]$)[a-zA-Z0-9._/-]+$/,
    );
const remote = z
    .url({ protocol: /^https$/ })
    .max(2048)
    .refine((v) => {
        const u = URL.parse(v);
        if (
            !u ||
            !/^https:\/\/[^/@\s]+(?:\/|$)/.test(v) ||
            u.hostname.includes("*") ||
            /\p{Cc}/u.test(v)
        )
            return false;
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

export const gitSync = operation.extend({ revisionId: id });
export const gitReceipt = z.strictObject({ id });
const origin = { id, actorId: id, createdAt: z.string() };
export const gitCheckout = checkout.omit({ operationId: true }).extend({
    ...origin,
    baseline: commitSha,
    digest,
    github: z.boolean(),
});
export const gitFile = z.strictObject({
    path: z.string().min(1).max(1024),
    status: z.enum(["A", "M", "D"]),
});
export const gitRevision = submission.omit({ operationId: true }).extend({
    ...origin,
    commit: commitSha.nullable(),
    digest,
    patch: z.string().min(1),
    files: z.array(gitFile).min(1),
});
const provenance = { ...origin, source: z.enum(["manual", "github"]) };
export const gitCI = ciEvent.omit({ operationId: true }).extend(provenance);
const publication = {
    source: z.literal("hosted"),
    runId: id,
    approvalId: id,
    ref: refName,
    base: refName,
    baseSha: commitSha,
    headSha: commitSha,
};
export const gitPush = z
    .strictObject({
        ...origin,
        ...publication,
        revisionId: id,
        commit: commitSha,
        action: z.literal("push"),
    })
    .refine((row) => row.headSha === row.commit);
// A manual link cannot attest to the remote head.
const linkedRequest = mergeRequest.omit({ operationId: true }).extend(origin);
export const gitRequest = z
    .discriminatedUnion("source", [
        linkedRequest.extend({
            source: z.literal("manual"),
            headSha: z.null(),
        }),
        linkedRequest.extend({
            source: z.literal("github"),
            kind: z.literal("github"),
            headSha: commitSha,
        }),
        linkedRequest.extend({
            ...publication,
            action: z.literal("pull_request"),
            title: z.string().min(1).max(250),
        }),
    ])
    .refine((row) => row.headSha === null || row.headSha === row.commit);
export const gitOverview = z.strictObject({
    repositories: z.array(z.string()),
    canWrite: z.boolean(),
    currentRevisionId: id.nullable(),
    checkouts: z.array(gitCheckout),
    revisions: z.array(gitRevision),
    ci: z.array(gitCI),
    pushes: z.array(gitPush),
    requests: z.array(gitRequest),
});
export type GitCheckout = z.infer<typeof gitCheckout>;
export type GitRevision = z.infer<typeof gitRevision>;
export type GitFile = z.infer<typeof gitFile>;
export type GitCI = z.infer<typeof gitCI>;
export type GitRequest = z.infer<typeof gitRequest>;
export type GitOverview = z.infer<typeof gitOverview>;
export type GitPaths = z.infer<typeof pathScope>;
