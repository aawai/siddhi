import assert from "node:assert/strict";
import { test } from "node:test";
import { gcm } from "@noble/ciphers/aes.js";
import { openDraft, sealDraft } from "../../web/src/documents/draft-crypto.ts";
import { database } from "../support/database.ts";
import {
    rejected,
    threePeople,
    type browserClient,
} from "../support/identity.ts";
import { selection } from "../support/delivery.ts";

test("跨重开草稿密钥按身份、空间、真实文档和恢复代次隔离，撤权后不再签发", async (t) => {
    const db = await database(t);
    const p = await threePeople(t, db);
    const { a, b, c, workspaceId, projectId, actorId, executorId } = p;
    const { source } = await selection(p, "草稿");
    const endpoint = `/workspaces/${workspaceId}/draft-key?project=${projectId}&document=`;
    const doc = endpoint + source.documentId;
    const fetchKey = (
        client: ReturnType<typeof browserClient>,
        actor: string,
        path = doc,
        epoch = `${db.id}:${db.generation}`,
    ) =>
        client.send(path, {
            headers: { "X-Expected-User-Id": actor, "X-Expected-Epoch": epoch },
        });
    const key = async (...args: Parameters<typeof fetchKey>) =>
        (await a.json<{ key: string }>(await fetchKey(...args))).key;
    await rejected(await a.send(doc), 400, "EXPECTED_SESSION_REQUIRED");
    await rejected(await fetchKey(a, executorId), 401, "ACCOUNT_CHANGED");
    await rejected(
        await fetchKey(a, actorId, doc, `${db.id}:99`),
        401,
        "EPOCH_CHANGED",
    );
    await rejected(await fetchKey(c, p.outsiderId), 404, "NOT_FOUND");
    await rejected(
        await fetchKey(a, actorId, doc.replace(projectId, "workspace")),
        404,
        "NOT_FOUND",
    );
    const [first, again, editor, creating] = await Promise.all([
        key(a, actorId),
        key(a, actorId),
        key(b, executorId),
        key(a, actorId, endpoint + "new"),
    ]);
    assert.equal(first, again);
    assert.notEqual(first, creating);
    const plain = "重复段落。\n".repeat(6000);
    const encoded = await sealDraft(first, plain);
    assert.equal(await openDraft(first, encoded), plain);
    await assert.rejects(openDraft(editor, encoded));
    const value = Buffer.from(encoded, "base64");
    // The library used on a plaintext LAN can reopen a secure-origin draft.
    const decrypted = gcm(
        Buffer.from(first, "hex"),
        value.subarray(0, 12),
    ).decrypt(value.subarray(12));
    assert.equal(new TextDecoder().decode(decrypted), plain);
    value[32] ^= 1;
    await assert.rejects(openDraft(first, value.toString("base64")));
    await a.write(`/projects/${projectId}/access`, {
        userId: executorId,
        grant: false,
    });
    await rejected(await fetchKey(b, executorId), 404, "NOT_FOUND");
    await rejected(
        await fetchKey(b, executorId, endpoint + "new"),
        404,
        "NOT_FOUND",
    );
});
