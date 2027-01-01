import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";
test("S05/S06 当前文档订阅只发修订号，等待期间重新核权且不能跨代次", async (t) => {
    const { a, b, c, editor, outsider, scope, executorId, projectId } =
        await threePeople(t, await database(t));
    const { id } = await a.write("/documents", {
        ...scope,
        title: "只向项目内展示",
        body: {
            type: "doc",
            content: [
                { type: "paragraph", attrs: { blockId: crypto.randomUUID() } },
            ],
        },
        operationId: crypto.randomUUID(),
    });
    const path = "/documents/" + id;
    const live = path + "/live?revision=";
    const headers = {
        "X-Expected-User-Id": executorId,
        "X-Expected-Epoch": editor.epoch!,
    };
    await rejected(await b.send(live + 1), 400, "EXPECTED_SESSION_REQUIRED");
    await rejected(
        await b.send(live + 1, {
            headers: { ...headers, "X-Expected-Epoch": "old" },
        }),
        401,
        "EPOCH_CHANGED",
    );
    const hidden = {
        headers: { ...headers, "X-Expected-User-Id": outsider.user!.id },
    };
    assert.deepEqual(
        await rejected(await c.send(live + 1, hidden), 404, "NOT_FOUND"),
        await rejected(
            await c.send(live.replace(id, crypto.randomUUID()) + 1, hidden),
            404,
            "NOT_FOUND",
        ),
    );
    const pending = b.send(live + 1, { headers });
    const { body, digest } = await a.read<DocumentDetail>(path);
    await a.write(path, {
        body,
        base: { revision: 1, digest },
        operationId: crypto.randomUUID(),
        title: "仅修订号可出现在信号中",
    });
    assert.deepEqual(await b.json(await pending), { revision: 2 });
    const denied = b.send(live + 2, { headers });
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: false,
    });
    await rejected(await denied, 404, "NOT_FOUND");
});
