import { z } from "zod";
import { id } from "./identity.ts";
import { receipt } from "./items.ts";

export const documentCommand = z.enum(["document.create", "document.save"]);
export type DocumentCommand = z.infer<typeof documentCommand>;
export const reconciliation = z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("committed"), receipt }),
    z.strictObject({ state: z.literal("processing") }),
    z.strictObject({ state: z.literal("unknown") }),
    z.strictObject({ state: z.literal("absent"), retryToken: id.nullable() }),
]);
export type Reconciliation = z.infer<typeof reconciliation>;
