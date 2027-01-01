import { z } from "zod";
import { operation, revision } from "./documents.ts";
import { refName } from "./git.ts";
import { commitSha } from "./git-reference.ts";
import { id } from "./identity.ts";
import { pathRule } from "./path.ts";

export const sourcePath = pathRule.refine(
    (path) =>
        !path.endsWith("/") && !/(?:^|\/)\.git(?:\/|$)|\p{Cf}/iu.test(path),
);
export const sourceTree = z.strictObject({
    baseline: commitSha,
    files: sourcePath.array().max(2048),
});
export const sourceFile = z.strictObject({
    baseline: commitSha,
    path: sourcePath,
    text: z.string().max(524288),
});

// A short branch name only. The hosted runner owns the siddhi/ namespace.
export const branchIntent = operation.extend({
    revision,
    baseline: commitSha,
    branch: refName
        .max(229)
        .refine(
            (name) =>
                !/^(?:refs\/|siddhi\/|HEAD$)/i.test(name) &&
                !commitSha.safeParse(name).success,
        ),
});
export const branchApproval = branchIntent.omit({ operationId: true }).extend({
    id,
    itemId: id,
    checkoutId: id,
    title: z.string(),
    repository: z
        .string()
        .max(2048)
        .regex(/^https:\/\/[a-z0-9.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+$/),
    ref: refName,
    generation: revision,
    expiresAt: z.iso.datetime({ offset: true }),
});
export const branchConfirmation = operation.extend({
    approval: branchApproval,
});
export const branchRecord = z.strictObject({
    approval: branchApproval,
    status: z.enum(["created", "unknown", "blocked"]),
});
export const branchEntry = branchRecord.extend({
    actorId: id,
    approval: branchApproval.pick({
        id: true,
        revision: true,
        branch: true,
        baseline: true,
    }),
});
export type BranchEntry = z.infer<typeof branchEntry>;
export const recoveredBranches = branchEntry
    .extend({
        repository: branchApproval.shape.repository,
        ref: branchApproval.shape.ref,
    })
    .array();
export const branchHistory = z.strictObject({
    canCreate: z.boolean(),
    frozen: z.boolean(),
    records: branchEntry.array(),
});
export const branchObservation = branchEntry.extend({
    head: commitSha.nullable(),
});
export type BranchApproval = z.infer<typeof branchApproval>;
export type BranchRecord = z.infer<typeof branchRecord>;
