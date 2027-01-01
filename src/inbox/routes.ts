import { Hono } from "hono";
import { z } from "zod";
import {
    inboxSnapshot,
    inboxView,
    markRead,
    visit,
} from "../../shared/inbox.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { Rejection } from "../write.ts";
import { notifications, readNotification } from "./notifications.ts";
import { events } from "./stream.ts";
import { snapshot } from "./visibility.ts";
import { visitResource, work } from "./work.ts";

const query = z.strictObject({
    view: inboxView.default("notifications"),
    page: z
        .string()
        .regex(/^(0|[1-9]\d{0,6})$/)
        .default("0"),
});
const path = "/workspaces/:id/inbox";
export const inboxRoutes = new Hono<Environment>();
inboxRoutes.get(path, async (c) => {
    const parsed = query.safeParse(c.req.query());
    if (!parsed.success)
        throw new Rejection(400, "INVALID_INPUT", "通知筛选条件无效");
    const { view, page } = parsed.data;
    const offset = Number(page) * 50;
    const result = await snapshot(c, pathId(c), async (client, params) => {
        const feed = await notifications(client, params, view, offset);
        const entries =
            view === "notifications" || view === "unread" || view === "mentions"
                ? feed.entries
                : await work(client, params, view, offset);
        const hasMore = entries.length > 50;
        if (hasMore) entries.pop();
        return { unread: feed.unread, entries, hasMore };
    });
    return c.json(inboxSnapshot.parse(result));
});
inboxRoutes.get(path + "/events", events);
// Private UI metadata is not a business command: it never changes a resource
// revision, generates a team event or creates an audit trail of reading habits.
inboxRoutes.post(path + "/read", async (c) => {
    const { seq } = await input(c, markRead);
    await authorized(c, (client, { id }) =>
        readNotification(client, pathId(c), id, seq),
    );
    return c.json({ ok: true });
});
inboxRoutes.post(path + "/visits", async (c) => {
    const target = await input(c, visit);
    await authorized(c, (client, { id }) =>
        visitResource(
            client,
            pathId(c),
            id,
            "itemId" in target ? target.itemId : undefined,
            "documentId" in target ? target.documentId : undefined,
        ),
    );
    return c.json({ ok: true });
});
