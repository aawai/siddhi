import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from "@zip.js/zip.js";
import { exportManifest, exportPath } from "../../shared/exports.ts";
import { handoffHistory } from "../../shared/handoffs.ts";
import { inboxSnapshot, type InboxSnapshot } from "../../shared/inbox.ts";
import { receipt } from "../../shared/items.ts";
import {
    reviewPage,
    reviewResults,
    type ReviewEntry,
} from "../../shared/reviews.ts";
import { startInbox } from "../../src/inbox/dispatch.ts";
import review from "../fixtures/imports/clarifications.json" with { type: "json" };
import expected from "../fixtures/imports/clarifications.expected.json" with { type: "json" };
import searcher from "../fixtures/imports/searcher.json" with { type: "json" };
import reference from "../fixtures/imports/searcher.expected.json" with { type: "json" };
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";

const operation = () => ({ operationId: crypto.randomUUID() });

// Read the small archive as a downstream consumer, without extracting paths to disk.
async function archive(response: Response, projectId: string) {
    assert.equal(response.status, 200);
    const input = Buffer.from(await response.arrayBuffer());
    const tar = (...args: string[]) => execFileSync("tar", args, { input });
    const manifest = exportManifest.parse(
        JSON.parse(tar("-xOf", "-", "manifest.json").toString()),
    );
    assert.equal(manifest.projectId, projectId);
    assert.deepEqual(tar("-tf", "-").toString().trim().split("\n"), [
        ...manifest.files.map((f) => f.path),
        "manifest.json",
    ]);
    const contents = tar("-xOf", "-");
    let start = 0;
    const files = new Map<string, Buffer>();
    for (const file of manifest.files) {
        const data = contents.subarray(start, start + file.bytes);
        assert.equal(
            createHash("sha256").update(data).digest("hex"),
            file.sha256,
            file.path,
        );
        files.set(file.path, data);
        start += file.bytes;
    }
    function rows(table: string): Record<string, unknown>[] {
        return [...files]
            .filter(([path]) => path.startsWith(`data/${table}/`))
            .flatMap(([, data]) => JSON.parse(data.toString()));
    }
    return { files, rows, input };
}

test("M2-05 · 两份导入材料部分决定冲突，交接后从断点复核，离线核对同一组来源、决定和回执", async (t) => {
    const db = await database(t);
    const {
        api,
        a,
        b,
        c,
        workspaceId,
        projectId,
        scope,
        actorId,
        executorId,
        outsiderId,
        editor,
        outsider,
    } = await threePeople(t, db);
    const destination = { ...scope, respondentId: actorId };
    const note = await b.write("/imports", {
        ...destination,
        ...operation(),
        material: searcher,
    });
    const spec = await b.write("/imports", {
        ...destination,
        ...operation(),
        material: { source: "spec-clarify", review },
    });
    const asset = searcher.document.assets[0];
    const zip = new ZipReader(
        new Uint8ArrayReader(
            await readFile(
                new URL("../fixtures/imports/searcher.zip", import.meta.url),
            ),
        ),
    );
    const payload = await (async () => {
        try {
            const file = (await zip.getEntries()).find(
                (e) => e.filename === asset.path,
            );
            assert.ok(file && !file.directory);
            return Buffer.from(await file.getData(new Uint8ArrayWriter()));
        } finally {
            await zip.close();
        }
    })();
    const attachment = await b.write("/attachments", {
        ...operation(),
        documentId: note.id,
        name: asset.name,
        mime: asset.mimeType,
        bytes: asset.size,
        expectedDigest: asset.sha256,
    });
    const filePath = "/attachments/" + attachment.id;
    await b.json(
        await b.send(filePath + "/chunks?offset=0", {
            method: "POST",
            headers: {
                Origin: api.origin,
                "Content-Type": "application/octet-stream",
            },
            body: payload,
        }),
    );
    await b.write(filePath + "/complete");
    const privateTitle = "个人归档校对笔记";
    const personal = await b.write("/items", {
        ...scope,
        ...operation(),
        private: true,
        title: privateTitle,
    });
    const workspace = `/workspaces/${workspaceId}`;
    const queue = `${workspace}/reviews?filter=all&projectId=${projectId}`;
    const read = async (client: typeof a) =>
        reviewPage.parse(await client.read(queue)).rows;
    const batch = async (client: typeof a, entries: ReviewEntry[]) =>
        reviewResults.parse(await client.write("/reviews/batch", { entries }))
            .results;
    const rows = await read(b);
    assert.equal(rows.length, 5);
    const materials = [reference, expected.entries[1], expected.entries[3]];
    const targets = materials.map((m) =>
        rows.find((r) => r.externalId === m.externalId)!,
    );
    const [original, changed, applied] = targets;
    assert.deepEqual(
        targets.map((r) => r.documentId),
        [note.id, spec.id, spec.id],
    );
    assert.deepEqual(
        targets.map((r) => r.question),
        materials.map((m) => m.snapshot.trim()),
    );
    assert.equal(applied.importedState, "applied");
    await b.write(`/items/${original.basis.itemId}/follow`, {
        ...operation(),
        following: true,
    });
    const answer = async (index: number, revision: number, body: string) => {
        const { itemId, questionId } = targets[index].basis;
        await a.write(`/items/${itemId}/commands`, {
            ...operation(),
            revision,
            type: "answer",
            questionId,
            body,
        });
    };
    await answer(0, 1, "原包仅有一份可读回执");
    await answer(1, 1, "按两份目录归档");
    await answer(2, 1, "旧回执缺少校验记录");
    const prepared = await read(b);
    const entries: ReviewEntry[] = targets.map(({ externalId }, i) => ({
        ...operation(),
        basis: prepared.find((r) => r.externalId === externalId)!.basis,
        action: "decide",
        body: [
            "只纳入已核验的附件",
            "两份目录都已就绪",
            "旧标记不能代替当前核验",
        ][i],
    }));
    await answer(1, 2, "更正：第二份目录仍需补齐");
    const results = await batch(b, entries);
    assert.deepEqual(
        results.map((r) => r.operationId),
        entries.map((e) => e.operationId),
    );
    assert.deepEqual(
        results.map((r) => (r.ok ? r.receipt.revision : r.code)),
        [3, "ITEM_STALE", 3],
    );
    const receiptPath = (entry: ReviewEntry) =>
        `${workspace}/receipts/item.review/${entry.operationId}`;
    for (const i of [0, 2]) {
        const r = results[i];
        assert.ok(r.ok);
        assert.equal(r.receipt.id, entries[i].basis.itemId);
        assert.deepEqual(await b.read(receiptPath(entries[i])), r.receipt);
    }
    await rejected(await b.send(receiptPath(entries[1])), 404, "NOT_FOUND");
    const access = `/projects/${projectId}/access`;
    await rejected(await c.send(queue), 404, "NOT_FOUND");
    await a.write(access, { userId: outsiderId, grant: true });
    const inbox = workspace + "/inbox";
    const snapshot = async (client: typeof a) =>
        inboxSnapshot.parse(await client.read(inbox + "?view=notifications"));
    const reconnect = async (
        client: typeof a,
        { epoch, cursor, stamp }: InboxSnapshot,
        next: string,
    ) => {
        const response = await client.send(
            inbox + "/events?" + new URLSearchParams({ epoch, cursor, stamp }),
            { signal: AbortSignal.timeout(5000) },
        );
        assert.match(
            response.headers.get("content-type")!,
            /^text\/event-stream/,
        );
        assert.equal(
            await response.text(),
            `: ready\n\nevent: invalidate\ndata: ${JSON.stringify({ epoch, cursor: next })}\n\n`,
        );
    };
    const stop = startInbox(db.pool);
    try {
        async function drain() {
            const deadline = performance.now() + 6000;
            while ((await snapshot(a)).delivery?.pending !== 0) {
                assert.ok(
                    performance.now() < deadline,
                    "收件箱投递未赶上已提交业务",
                );
                await sleep(30);
            }
        }
        await drain();
        const before = await snapshot(c);
        const current = await read(b);
        const packets = [];
        for (const row of current) {
            const { itemId, revision } = row.basis;
            const request = {
                ...operation(),
                revision,
                toId: outsiderId,
                progress: row.decision?.body ?? "尚未决定",
                blockers: row.answer?.body ?? "待答复",
                next: "按最新答复核对 " + row.externalId,
            };
            const sent = receipt.parse(
                await b.write(`/items/${itemId}/transfer-owner`, request),
            );
            const history = handoffHistory.parse(
                await c.read(`/items/${itemId}/handoffs`),
            );
            assert.equal(history.length, 1);
            const [packet] = history;
            assert.deepEqual(
                [
                    packet.itemId,
                    packet.itemRevision,
                    packet.fromId,
                    packet.toId,
                    packet.issuerId,
                    packet.progress,
                    packet.blockers,
                    packet.next,
                ],
                [
                    itemId,
                    sent.revision,
                    executorId,
                    outsiderId,
                    executorId,
                    request.progress,
                    request.blockers,
                    request.next,
                ],
            );
            packets.push(packet);
        }
        await drain();
        const previous = await snapshot(b);
        const notification = previous.entries.find(
            (e) => e.id === original.basis.itemId,
        );
        assert.ok(notification?.seq);
        assert.ok(editor.epoch && outsider.epoch);
        const oldExport = exportPath(workspaceId, {
            projectId,
            userId: executorId,
            epoch: editor.epoch,
        });
        const old = await archive(await b.send(oldExport), projectId);
        assert.ok(old.input.includes(personal.id));
        assert.deepEqual(
            old
                .rows("receipts")
                .filter((r) => r.command === "item.review")
                .map((r) => r.operation_id)
                .sort(),
            [entries[0].operationId, entries[2].operationId].sort(),
        );
        await a.write(access, { userId: executorId, grant: false });
        for (const url of [
            receiptPath(entries[0]),
            queue,
            oldExport,
            filePath + "/content",
            `/items/${changed.basis.itemId}/handoffs`,
            `/documents/${spec.id}/provenance`,
        ])
            await rejected(await b.send(url), 404, "NOT_FOUND");
        const [replay] = await batch(b, [entries[0]]);
        assert.ok(!replay.ok);
        assert.equal(replay.code, "NOT_FOUND");
        await rejected(
            await b.post(inbox + "/read", { seq: notification.seq }),
            404,
            "NOT_FOUND",
        );
        const denied = await snapshot(b);
        assert.deepEqual(
            [denied.unread, denied.entries, denied.cursor],
            [0, [], "0"],
        );
        await reconnect(b, previous, denied.cursor);
        await drain();
        const resumed = await snapshot(c);
        assert.ok(BigInt(resumed.cursor) > BigInt(before.cursor));
        await reconnect(c, before, resumed.cursor);
        await reconnect(c, before, resumed.cursor);
        const delivered = (await snapshot(c)).entries.filter(
            (e) => e.label === "交接",
        );
        assert.deepEqual(
            delivered.map((e) => e.id).sort(),
            packets.map((p) => p.itemId).sort(),
        );
        const inherited = await read(c);
        const revisit = targets.map((r) =>
            inherited.find((i) => i.basis.questionId === r.basis.questionId)!,
        );
        assert.deepEqual(
            revisit.map((r) => r.decision?.body ?? null),
            [entries[0].body, null, entries[2].body],
        );
        assert.equal(revisit[1].answer?.body, "更正：第二份目录仍需补齐");
        const retry: ReviewEntry = {
            ...operation(),
            basis: revisit[1].basis,
            action: "decide",
            body: "第二份目录补齐后再交付",
        };
        const [saved] = await batch(c, [retry]);
        assert.ok(saved.ok);
        assert.deepEqual(await c.read(receiptPath(retry)), saved.receipt);
        const final = await read(c);
        const result = await archive(
            await c.send(
                exportPath(workspaceId, {
                    projectId,
                    userId: outsiderId,
                    epoch: outsider.epoch,
                }),
            ),
            projectId,
        );
        for (const privateValue of [
            personal.id,
            privateTitle,
            entries[1].body,
            ...entries.map((e) => e.operationId),
        ])
            assert.ok(!result.input.includes(privateValue));
        assert.deepEqual(
            result
                .rows("receipts")
                .map((r) => [r.operation_id, r.resource_id, r.revision]),
            [[retry.operationId, changed.basis.itemId, saved.receipt.revision]],
        );
        assert.equal(result.rows("decisions").length, 3);
        for (const [i, scenario] of materials.entries()) {
            const row = final.find(
                (r) => r.externalId === scenario.externalId,
            )!;
            const { itemId, questionId } = row.basis;
            const source = result
                .rows("import_sources")
                .find((s) => s.document_id === row.documentId)!;
            assert.equal(
                source.source_revision,
                i === 0 ? reference.sourceRevision : expected.sourceRevision,
            );
            const entry = result
                .rows("import_entries")
                .find((e) => e.item_id === itemId)!;
            assert.deepEqual(
                [
                    entry.source_id,
                    entry.external_id,
                    entry.digest,
                    entry.snapshot,
                    entry.verified,
                ],
                [
                    source.id,
                    scenario.externalId,
                    scenario.digest,
                    scenario.snapshot,
                    false,
                ],
            );
            const question = result
                .rows("questions")
                .find((q) => q.id === questionId)!;
            assert.equal(question.item_id, itemId);
            const anchor = result
                .rows("anchors")
                .find((r) => r.id === question.anchor_id)!;
            assert.deepEqual(
                [anchor.document_id, anchor.revision, anchor.quote],
                [row.documentId, 1, row.quote],
            );
            const decision = result
                .rows("decisions")
                .find((d) => d.question_id === questionId)!;
            assert.deepEqual(
                [
                    decision.id,
                    decision.anchor_id,
                    decision.body,
                    decision.author_id,
                ],
                [
                    row.decision!.id,
                    anchor.id,
                    i === 1 ? retry.body : entries[i].body,
                    i === 1 ? outsiderId : executorId,
                ],
            );
        }
        for (const packet of packets) {
            const row = result
                .rows("handoffs")
                .find((r) => r.id === packet.id)!;
            assert.deepEqual(
                [
                    row.item_id,
                    row.item_revision,
                    row.from_id,
                    row.to_id,
                    row.progress,
                    row.blockers,
                    row.next_step,
                ],
                [
                    packet.itemId,
                    packet.itemRevision,
                    executorId,
                    outsiderId,
                    packet.progress,
                    packet.blockers,
                    packet.next,
                ],
            );
        }
        const [file] = result.rows("attachments");
        assert.deepEqual(
            [file.id, file.document_id, file.digest],
            [attachment.id, note.id, reference.attachmentDigest],
        );
        assert.equal(
            result.files.get("attachments/" + attachment.id)?.toString(),
            reference.attachmentText,
        );
    } finally {
        await stop();
    }
});
