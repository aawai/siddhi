import { z } from "zod";
import { id } from "./identity.ts";
import { receipt } from "./items.ts";

export const risks = z.enum([
    "answer",
    "decision",
    "handoff",
    "interrupted",
    "verification",
    "acceptance",
    "redraft",
    "recheck",
    "overdue",
]);
export const riskNames = {
    answer: "待答复",
    decision: "待决定",
    handoff: "待交接",
    interrupted: "执行中断",
    verification: "待验证",
    acceptance: "待验收",
    redraft: "待重拟约定",
    recheck: "待退回重新验证",
    overdue: "已逾期",
};
export const topics = z.enum(["related", "decision", "handoff", "delivery"]);
export const topicNames = {
    related: "与我相关",
    decision: "提问、答复和决定",
    handoff: "分派和交接",
    delivery: "交稿、核验和签署",
};
export const signalQuery = z.strictObject({
    project: z.union([id, z.literal("none")]).optional(),
    risk: risks.optional(),
    page: z
        .string()
        .regex(/^(0|[1-9]\d{0,6})$/)
        .default("0"),
});
const scope = z.strictObject({
    projectId: id.nullable(),
    topic: topics,
    revision: z.int().nonnegative(),
});
const grantTag = z.string().regex(/^[a-f0-9]{64}$/);
const command = scope.extend({
    operationId: id,
    grantTag,
    channelId: id.nullable(),
});
export const signalCommand = z.discriminatedUnion("action", [
    command.extend({
        action: z.literal("issue"),
        hours: z.union([z.literal(1), z.literal(24)]),
    }),
    command.extend({ action: z.enum(["subscribe", "unsubscribe", "revoke"]) }),
]);
export type SignalCommand = z.infer<typeof signalCommand>;
export const channelResult = z.strictObject({
    receipt,
    token: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{43}$/)
        .nullable(),
});
const entry = z.strictObject({
    id,
    title: z.string(),
    hash: z.string().nullable(),
    at: z.string(),
});
const count = z.int().nonnegative();
export const signalSnapshot = z.strictObject({
    projects: z.array(
        z.strictObject({
            projectId: id.nullable(),
            name: z.string(),
            count,
            grantTag,
        }),
    ),
    counts: z.array(z.strictObject({ risk: risks, count })),
    entries: z.array(entry.extend({ projectId: id.nullable(), risk: risks })),
    hasMore: z.boolean(),
    channels: z.array(
        scope.extend({
            channelId: id,
            subscribed: z.boolean(),
            expiresAt: z.string().nullable(),
        }),
    ),
});
export type SignalSnapshot = z.infer<typeof signalSnapshot>;
export const messageCursor = z
    .string()
    .regex(/^[a-f0-9-]{36}\.[a-f0-9-]{36}$/)
    .refine((value) =>
        value.split(".").every((key) => id.safeParse(key).success),
    );
export const messageFeed = z.strictObject({
    entries: z.array(entry.extend({ label: z.string() })),
    cursor: messageCursor.nullable(),
});
