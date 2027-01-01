import { z } from "zod";
import { id } from "./identity.ts";
import { inboxSignal, notificationCursor } from "./team.ts";

export const views = {
    notifications: "全部通知",
    unread: "未读通知",
    mentions: "提到我",
    assigned: "待我处理",
    questions: "待我答复",
    review: "待我审核",
    acceptance: "待我验收",
    delegated: "我的委托",
    followed: "我的关注",
    recent: "最近访问",
};
export const inboxView = z.enum(Object.keys(views) as (keyof typeof views)[]);
export type InboxView = z.infer<typeof inboxView>;
export const visit = z.union([
    z.strictObject({ itemId: id }),
    z.strictObject({ documentId: id }),
]);
export const markRead = z.strictObject({ seq: notificationCursor });
export const subscription = inboxSignal.extend({
    stamp: z.string().regex(/^[a-f0-9]{64}$/),
});
export const inboxEntry = z.strictObject({
    id,
    title: z.string(),
    kind: z.enum(["item", "document"]),
    hash: z.string().nullable(),
    at: z.string(),
    label: z.string(),
    seq: notificationCursor.optional(),
    unread: z.boolean().optional(),
});
export const inboxSnapshot = subscription.extend({
    unread: z.int().nonnegative(),
    entries: z.array(inboxEntry),
    hasMore: z.boolean(),
    delivery: z
        .strictObject({
            pending: z.int().nonnegative(),
            lagMs: z.int().nonnegative(),
            failedAt: z.string().nullable(),
        })
        .optional(),
});
export type InboxEntry = z.infer<typeof inboxEntry>;
export type InboxSnapshot = z.infer<typeof inboxSnapshot>;
