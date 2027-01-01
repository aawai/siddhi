import { z } from "zod";
import { id } from "./identity.ts";
import { revision } from "./documents.ts";
import { micros } from "./execution.ts";
import { orderState, resolution, budgetChange } from "./metering.ts";

export type BudgetChange = z.infer<typeof budgetChange>;
export type Resolution = z.infer<typeof resolution>;
export const orderView = z.strictObject({
    id,
    operationId: id,
    revision,
    runId: id,
    projectId: id.nullable(),
    kind: z.enum(["model", "tool"]),
    state: orderState,
    reservedMicros: micros,
    actualMicros: micros.nullable(),
    usage: z
        .strictObject({
            inputTokens: z.int().nonnegative(),
            outputTokens: z.int().nonnegative(),
        })
        .nullable(),
    recovered: z.boolean(),
    updatedAt: z.string(),
});
export const accountView = z.strictObject({
    projectId: id.nullable(),
    revision: z.int32().nonnegative(),
    limitMicros: micros,
    reservedMicros: z.int().nonnegative(),
    settledMicros: z.int().nonnegative(),
    frozenMicros: z.int().nonnegative(),
    remainingMicros: micros,
    needsConfirmation: z.boolean(),
    blocked: z.boolean(),
    orders: z.array(orderView),
});
export const accountQuery = z.strictObject({
    projectId: id.optional(),
    operationId: id.optional(),
});
export type AccountView = z.infer<typeof accountView>;
export type OrderView = z.infer<typeof orderView>;
