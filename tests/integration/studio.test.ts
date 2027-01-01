import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Receipt } from "../../shared/items.ts";
import {
    studioCapability,
    studioFiles,
    studioMime,
    studioTask,
    storyboard,
    type StudioBoard,
} from "../../shared/studio.ts";
import { rejected } from "../support/identity.ts";
import { approve, studioFixture } from "../support/studio.ts";

// Real PNGs exercise attachment validation; the lab supplies 960×540 plates.
const pageBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);
const baseBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=",
    "base64",
);
async function setup(t: TestContext, independent = true) {
    const f = await studioFixture(t, independent);
    const page = await f.upload("page.png", "image/png", pageBytes);
    const base = await f.upload("base.png", "image/png", baseBytes);
    const board: StudioBoard = {
        title: "海边",
        license: "测试原创",
        direction: "单镜校对",
        kind: "comic",
        sourceId: page,
        shots: [
            {
                id: "C01",
                source: "第一格",
                scene: "潮线",
                speaker: "旁白",
                line: "退潮了。",
                durationMs: 1000,
                offsetMs: 0,
                voice: null,
                expression: null,
                layers: [{ file: base }],
            },
        ],
    };
    const request = await f.request(board);
    return { ...f, board, request };
}

test("S10/S14 拒绝非独立审片，不产生可领取的行动", async (t) => {
    const f = await setup(t, false);
    await rejected(
        await f.a.post(f.quotePath, f.request),
        422,
        "INVALID_TRANSITION",
    );
    assert.deepEqual((await f.poll()).actions, []);
});

test("S10/S14 核价不派发；禁止授权漂移、跨事项原件与换人后沿用审批", async (t) => {
    const f = await setup(t);
    const { a, b, board, registry, request, plans, quotePath } = f;
    await rejected(
        await a.post(registry + "/capabilities", {
            operationId: randomUUID(),
            capability: {
                ...studioCapability,
                version: 2,
                executors: ["external"],
            },
        }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(await b.post(quotePath, request), 403, "FORBIDDEN");
    const other = await f.upload(
        "page.png",
        "image/png",
        pageBytes,
        (await f.create()).id,
    );
    await rejected(
        await a.post(quotePath, {
            ...request,
            board: { ...board, sourceId: other },
        }),
        404,
        "NOT_FOUND",
    );
    const offer = await f.quote(request);
    const second = await f.quote({ ...request, operationId: randomUUID() });
    assert.notEqual(offer.task.shots[0].digest, second.task.shots[0].digest);
    assert.deepEqual((await f.overview()).actions, []);
    const check = f.execution + "/studio/check";
    const unused = { operationId: second.plan.operationId };
    await rejected(await b.post(check, unused), 403, "FORBIDDEN");
    const writer = await f.db.pool.connect();
    try {
        await writer.query("begin");
        await writer.query("select from items where id=$1 for update", [
            (await f.read()).id,
        ]);
        await rejected(await b.post(check, unused), 403, "FORBIDDEN");
        assert.deepEqual(
            await a.write(check, { operationId: offer.plan.operationId }),
            { state: "processing" },
        );
    } finally {
        await writer.query("rollback");
        writer.release();
    }
    for (let i = 0; i < 2; i++)
        assert.deepEqual(await a.write(check, unused), {
            state: "absent",
            retryToken: null,
        });
    await rejected(await a.post(plans, approve(second)), 409, "WRITE_FENCED");
    assert.deepEqual((await f.overview()).actions, []);
    const valid = approve(offer);
    const parsed = studioTask.parse(JSON.parse(valid.task));
    const alter = (patch: object) => ({
        ...valid,
        task: JSON.stringify({ ...parsed, ...patch }),
    });
    for (const plan of [
        offer.plan,
        alter({ exportApproved: false }),
        alter({ shots: offer.task.shots }),
        alter({ board: { ...board, title: "新画稿" } }),
        { ...valid, nodeId: (await f.issue()).id },
        { ...valid, operationId: randomUUID() },
        { ...valid, limits: { ...valid.limits, budgetMicros: 1 } },
        { ...valid, materials: valid.materials.slice(1) },
    ]) {
        await rejected(await a.post(plans, plan), 422, "INVALID_TRANSITION");
    }
    const [first, again] = await Promise.all([
        a.write<Receipt>(plans, valid),
        a.write<Receipt>(plans, valid),
    ]);
    assert.deepEqual(again, first);
    assert.deepEqual(await a.write(check, { operationId: valid.operationId }), {
        state: "committed",
        receipt: first,
    });
    assert.deepEqual(
        (await f.poll()).actions.map((act) => act.actionId),
        [first.id],
    );
    await rejected(
        await a.post(plans, alter({ exportApproved: false })),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await f.access(false);
    await f.access(true);
    assert.deepEqual((await f.poll()).actions, []);
    assert.equal((await f.read()).candidateId, null);
});

test("S14 运行文件先验清单：多余文件、漏传、冒名脚本及重复占用均失败；原键回放只产生一份", async (t) => {
    const f = await setup(t);
    await f.plan(f.request);
    const { node, root, board } = f;
    const { lease } = await f.claim();
    const script = join(root, studioFiles.script);
    const submit = (operationId = randomUUID()) =>
        node.upload(lease, script, operationId, { mime: studioMime.script });
    await writeFile(script, storyboard({ ...board, title: "临时改稿" }));
    await assert.rejects(submit(), /HTTP 422/);
    const other = join(root, "extra.webm");
    await writeFile(other, "extra");
    await assert.rejects(
        node.upload(lease, other, randomUUID(), { mime: studioMime.movie }),
        /HTTP 422/,
    );
    await writeFile(script, storyboard(board));
    const op = randomUUID();
    const result = await submit(op);
    assert.equal((await submit(op)).id, result.id);
    await assert.rejects(submit(), /HTTP 422/);
    const state = await node.renew(lease);
    await assert.rejects(
        node.event({
            ...lease,
            eventId: randomUUID(),
            sequence: state.sequence + 1,
            type: "submit",
            attachmentIds: [result.id],
            implementations: [],
            body: storyboard(board),
        }),
        /HTTP 422/,
    );
    assert.equal((await f.read()).candidateId, null);
    assert.equal((await f.overview()).actions[0].usedMicros, 0);
});
