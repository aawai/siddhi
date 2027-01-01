import { z } from "zod";
import { digest, operation } from "./documents.ts";
import { mode } from "./execution.ts";

export const delegationView = z.strictObject({
    workspaceCeiling: mode,
    projectCeiling: mode.nullable(),
    projectDefault: mode.nullable(),
    itemCeiling: mode.nullable(),
    aiEnabled: z.boolean(),
    effectiveCeiling: mode,
    effectiveDefault: mode,
    token: digest,
});
export const delegationSettings = delegationView.extend({
    editable: z.boolean(),
});
export const delegationChange = operation.extend({
    token: digest,
    ceiling: mode.nullable(),
    defaultMode: mode.optional(),
});
export type DelegationScope = "workspace" | "project" | "item";
export type DelegationView = z.infer<typeof delegationView>;
export type DelegationSettings = z.infer<typeof delegationSettings>;
export type DelegationChange = z.infer<typeof delegationChange>;
