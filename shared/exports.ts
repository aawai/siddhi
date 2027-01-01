import { z } from "zod";
import { digest } from "./documents.ts";

const entity = z.uuidv7().lowercase();
export const exportQuery = z.strictObject({
    projectId: entity.optional(),
    userId: entity,
    epoch: z.string().min(1).max(64),
    check: z.literal("1").optional(),
});
export const exportManifest = z.strictObject({
    format: z.literal("siddhi/1"),
    workspaceId: entity,
    projectId: entity.nullable(),
    createdAt: z.string(),
    files: z.array(
        z.strictObject({
            path: z.string(),
            bytes: z.int().nonnegative(),
            sha256: digest,
        }),
    ),
});
export type ExportManifest = z.infer<typeof exportManifest>;
export function exportPath(
    workspaceId: string,
    query: z.infer<typeof exportQuery>,
) {
    return `/workspaces/${entity.parse(workspaceId)}/export?${new URLSearchParams(exportQuery.parse(query))}`;
}
