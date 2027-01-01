import assert from "node:assert/strict";
import { test } from "node:test";
import { baseline, firstDraft, selection } from "../support/delivery.ts";
import type { DocumentDetail } from "../../shared/documents.ts";
import {
    reviewPage,
    reviewResults,
    type ReviewAction,
} from "../../shared/reviews.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import type {
    ArchiveProjects,
    Milestones,
    QueuePage,
} from "../../shared/planning.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";

const operation = () => ({ operationId: crypto.randomUUID() });

test("planning: server paging is stable across time ties and filters before limiting", async (t) => {
    const db = await database(t);
    const { a, b, c, workspaceId, projectId, actorId, executorId } =
        await threePeople(t, db);
    await db.pool.query(
        `insert into items(workspace_id,project_id,owner_id,assignee_id,title,private,kind,priority,due_at,tags)
 select $1,$2,$3,$4,'任务 '||n,n>51,'standard',n%4,'2030-02-01'::date+n,array['灰度'] from generate_series(1,60) n`,
        [workspaceId, projectId, actorId, executorId],
    );
    const queue = "/workspaces/" + workspaceId + "/queue";
    const first = await b.read<QueuePage>(queue);
    const second = await b.read<QueuePage>(queue + "?page=2");
    assert.equal(first.hasMore, true);
    assert.equal(first.items.length, 50);
    assert.equal(second.hasMore, false);
    assert.equal(second.items.length, 1);
    const ids = [...first.items, ...second.items].map((i) => i.id);
    assert.deepEqual(ids, Array.from(new Set(ids)).sort().reverse());
    assert.deepEqual(await c.read(queue), { items: [], hasMore: false });
    const query = new URLSearchParams({
        projectId,
        ownerId: actorId,
        assigneeId: executorId,
        sort: "due",
        status: "pending",
        tag: "灰度",
        priority: "2",
        dueFrom: "2030-02-04",
        dueTo: "2030-02-12",
        blocked: "no",
    });
    assert.deepEqual(
        (await a.read<QueuePage>(queue + "?" + query)).items.map(
            (i) => i.title,
        ),
        ["任务 6", "任务 10"],
    );
    for (const invalid of [
        "?page=-1",
        "?sort=updated%3B",
        "?dueFrom=2030-02-31",
        "?status=unknown",
        "?ownerId=abc",
    ])
        await rejected(await a.send(queue + invalid), 400, "INVALID_INPUT");
});

test("planning: required descendants must stay visible, signed and on the same delivery", async (t) => {
    const db = await database(t);
    const { a, c, workspaceId, projectId } = await threePeople(t, db);
    const create = (title: string, projectId: string | null = null) =>
        a.write<Receipt>("/items", {
            workspaceId,
            projectId,
            title,
            ...operation(),
        });
    const root = await create("发布");
    const mid = await create("核定");
    const leaf = await create("终稿", projectId);
    for (const [parent, child] of [
        [root, mid],
        [mid, leaf],
    ] as const) {
        await a.write(`/items/${parent.id}/edges`, {
            ...operation(),
            revision: 1,
            targetId: child.id,
            relation: "requires",
            required: true,
        });
    }
    const queue = `/workspaces/${workspaceId}/queue?itemId=${root.id}`;
    async function check(actor: typeof a, blocked: boolean) {
        assert.equal(
            (await actor.read<QueuePage>(queue)).items[0].blocked,
            blocked,
        );
        for (const filter of ["yes", "no"]) {
            const page = await actor.read<QueuePage>(
                queue + "&blocked=" + filter,
            );
            assert.deepEqual(
                page.items.map((i) => i.id),
                blocked === (filter === "yes") ? [root.id] : [],
            );
        }
    }
    async function deliver(id: string, body: string) {
        const path = "/items/" + id;
        const { revision } = await a.read<ItemDetail>(path);
        await a.write(path + "/commands", {
            ...operation(),
            revision,
            type: "submit",
            body,
        });
        const review = await a.read<ItemDetail>(path);
        return a.write<Receipt>(path + "/commands", {
            ...operation(),
            revision: review.revision,
            type: "accept",
            baseline: baseline(review),
        });
    }
    const signed = await deliver(leaf.id, "初版");
    await deliver(mid.id, "确认初版");
    await check(a, false);
    await check(c, true);
    await a.write(`/items/${leaf.id}/commands`, {
        ...operation(),
        revision: signed.revision,
        type: "reopen",
    });
    await check(a, true);
    await deliver(leaf.id, "修订版");
    await check(a, true);
});

test("planning: disputes on optional questions block only after a formal decision", async (t) => {
    const { a, scope, workspaceId, actorId } = await threePeople(
        t,
        await database(t),
    );
    const item = await a.write("/items", {
        ...operation(),
        ...scope,
        title: "自查",
        question: {
            body: "有无补充？",
            respondentId: actorId,
            blocking: false,
        },
    });
    const base = `/workspaces/${workspaceId}`;
    async function review(action: ReviewAction) {
        const { rows } = reviewPage.parse(
            await a.read(base + "/reviews?filter=all"),
        );
        const entry = {
            ...operation(),
            basis: rows[0].basis,
            action,
            body: "补充核对",
        };
        const { results } = reviewResults.parse(
            await a.write("/reviews/batch", { entries: [entry] }),
        );
        assert.ok(results[0].ok);
    }
    const queue = base + "/queue?blocked=yes";
    await review("answer");
    await review("conflict");
    assert.deepEqual((await a.read<QueuePage>(queue)).items, []);
    await review("answer");
    await review("decide");
    await review("conflict");
    assert.deepEqual(
        (await a.read<QueuePage>(queue)).items.map((i) => i.id),
        [item.id],
    );
});

test("planning: an accepted dependency tolerates clause formatting but not a changed rule", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, scope, workspaceId } = people;
    const parent = await a.write("/items", {
        ...scope,
        ...operation(),
        title: "发布说明",
    });
    const flow = await selection(people, "送审稿");
    const blockId = crypto.randomUUID();
    const body = (text: string, bold = false) => ({
        type: "doc",
        content: [
            {
                type: "paragraph",
                attrs: { blockId },
                content: [
                    {
                        type: "text",
                        text,
                        ...(bold ? { marks: [{ type: "strong" }] } : {}),
                    },
                ],
            },
        ],
    });
    const title = "规范";
    const doc = await a.write("/documents", {
        ...scope,
        ...operation(),
        title,
        body: body("至少两份"),
    });
    const clause = await a.write(flow.path + "/clauses", {
        ...operation(),
        documentId: doc.id,
        revision: 1,
        blockId,
        itemRevision: 1,
    });
    await flow.send(b, {
        type: "answer",
        questionId: flow.questionId,
        body: "核对两份",
    });
    await flow.send(a, flow.decision());
    const proposal = flow.proposal();
    const proposed = await flow.send(a, {
        ...proposal,
        conditions: proposal.conditions.map((condition) => ({
            ...condition,
            clauseIds: [clause.id],
        })),
    });
    const agreementId = proposed.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    await flow.send(a, { type: "assign", assigneeId: people.executorId });
    await flow.send(b, flow.candidate(firstDraft));
    const round = await flow.checkAndSend();
    const signed = await flow.send(a, {
        type: "accept",
        baseline: baseline(round),
    });
    const edge = await a.write<Receipt>(`/items/${parent.id}/edges`, {
        ...operation(),
        revision: 1,
        targetId: flow.id,
        relation: "requires",
        required: true,
    });
    const parentPath = `/items/${parent.id}`;
    await a.write(parentPath + "/commands", {
        ...operation(),
        revision: edge.revision,
        type: "submit",
        body: "依据送审稿发布",
    });
    const reviewing = await a.read<ItemDetail>(parentPath);
    await a.write(parentPath + "/commands", {
        ...operation(),
        revision: reviewing.revision,
        type: "accept",
        baseline: baseline(reviewing),
    });
    const root = await a.write("/items", {
        ...scope,
        ...operation(),
        title: "上线",
    });
    await a.write(`/items/${root.id}/edges`, {
        ...operation(),
        revision: 1,
        targetId: parent.id,
        relation: "requires",
        required: true,
    });
    await a.write(flow.path + "/transfer-owner", {
        ...operation(),
        revision: signed.revision,
        toId: people.executorId,
        progress: "送审稿已通过",
        blockers: "",
        next: "管理后续修订",
    });
    assert.equal((await flow.read()).agreementId, null);
    const queue = `/workspaces/${workspaceId}/queue`;
    for (const [text, blocked] of [
        ["至少两份", false],
        ["至少三份", true],
    ] as const) {
        const path = "/documents/" + doc.id;
        const { revision, digest } = await a.read<DocumentDetail>(path);
        await a.write(path, {
            ...operation(),
            base: { revision, digest },
            body: body(text, true),
            title,
        });
        const page = await a.read<QueuePage>(queue);
        for (const id of [parent.id, root.id]) {
            assert.equal(
                page.items.find((row) => row.id === id)?.blocked,
                blocked,
            );
        }
        const filtered = await a.read<QueuePage>(queue + "?blocked=yes");
        assert.deepEqual(
            filtered.items.map((row) => row.id).sort(),
            blocked ? [root.id, parent.id].sort() : [],
        );
    }
});

test("planning: private progress, partial success, archived rows and replay after grant revocation", async (t) => {
    const db = await database(t);
    const { a, b, c, scope, projectId, workspaceId, executorId } =
        await threePeople(t, db);
    const base = "/workspaces/" + workspaceId;
    const queue = base + "/queue";
    const milestones = base + "/milestones";
    const create = {
        ...operation(),
        name: "首批",
        dueAt: "2030-01-01",
        projectId,
    };
    const milestone = await b.write(milestones, create);
    const item = await b.write("/items", {
        ...scope,
        ...operation(),
        title: "补充案例",
        question: {
            body: "需要几份？",
            blocking: true,
            respondentId: executorId,
        },
    });
    const other = await b.write("/items", {
        ...scope,
        ...operation(),
        title: "个人记录",
        private: true,
    });
    const path = "/items/" + item.id;
    const change = {
        priority: 3,
        tags: ["说明"],
        plannedRelease: "1.2",
        milestoneId: milestone.id,
        dueAt: "2030-01-01",
    };
    const plan = { ...operation(), revision: 1, change };
    const receipt = await b.write<Receipt>(path + "/planning", plan);
    assert.equal(receipt.revision, 2);
    assert.deepEqual(await b.write(path + "/planning", plan), receipt);
    await rejected(
        await b.post("/items/" + other.id + "/planning", plan),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await rejected(
        await a.post(path + "/planning", { ...plan, revision: 2 }),
        403,
        "FORBIDDEN",
    );
    await rejected(await c.post(path + "/planning", plan), 404, "NOT_FOUND");
    await rejected(
        await b.post(path + "/planning", {
            ...plan,
            ...operation(),
            revision: 2,
            change: { status: "done" },
        }),
        400,
        "INVALID_INPUT",
    );
    const batch = await Promise.all(
        [item, other].map(({ id }) =>
            b.post("/items/" + id + "/planning", { ...plan, ...operation() }),
        ),
    );
    await rejected(batch[0], 409, "ITEM_STALE");
    assert.equal(batch[1].status, 200);
    assert.equal((await a.read<Milestones>(milestones))[0].total, 1);
    assert.equal((await b.read<Milestones>(milestones))[0].total, 2);
    assert.deepEqual(await c.read(milestones), []);
    const follow = { ...operation(), following: true };
    await b.write(path + "/follow", follow);
    const followed =
        queue +
        "?following=yes&blocked=yes&plannedRelease=1.2&milestoneId=" +
        milestone.id;
    assert.deepEqual(
        (await b.read<QueuePage>(followed)).items.map((i) => i.id),
        [item.id],
    );
    assert.deepEqual((await a.read<QueuePage>(followed)).items, []);
    const archive = { ...operation(), revision: 2, change: { archived: true } };
    await b.write(path + "/planning", archive);
    assert.deepEqual((await b.read<QueuePage>(followed)).items, []);
    assert.deepEqual(
        (await a.read<QueuePage>(queue + "?archived=yes")).items,
        [],
    );
    const archived = (await b.read<QueuePage>(queue + "?archived=yes"))
        .items[0];
    assert.equal(archived.id, item.id);
    assert.equal(archived.status, "pending");
    await b.write(path + "/planning", {
        ...operation(),
        revision: archived.revision,
        change: { archived: false },
    });
    assert.equal((await b.read<QueuePage>(followed)).items[0].revision, 4);
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: false,
    });
    for (const [url, data] of [
        [path + "/planning", plan],
        [path + "/follow", follow],
        [milestones, create],
    ] as const)
        await rejected(await b.post(url, data), 404, "NOT_FOUND");
    assert.deepEqual(await b.read(milestones), []);
    assert.deepEqual((await b.read<QueuePage>(followed)).items, []);
});

test("planning: project archive requires current ownership and detects archive cycles and operation reuse", async (t) => {
    const db = await database(t);
    const { a, b, c, scope, projectId, workspaceId } = await threePeople(t, db);
    const base = "/workspaces/" + workspaceId;
    const second = await a.write(base + "/projects", {
        name: "另一个项目",
        private: false,
    });
    const item = await b.write("/items", {
        ...scope,
        ...operation(),
        title: "旧链接",
    });
    const path = "/projects/" + projectId + "/archive";
    const list = base + "/project-archive";
    const archive = { ...operation(), revision: 1, archived: true };
    await rejected(await b.post(path, archive), 403, "FORBIDDEN");
    await rejected(await c.post(path, archive), 404, "NOT_FOUND");
    const result = await a.write<Receipt>(path, archive);
    assert.deepEqual(await a.write(path, archive), result);
    await rejected(
        await a.post("/projects/" + second.id + "/archive", archive),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await rejected(await b.send("/items/" + item.id), 404, "NOT_FOUND");
    assert.deepEqual((await a.read<QueuePage>(base + "/queue")).items, []);
    const hidden = (await a.read<ArchiveProjects>(list)).find(
        (row) => row.id === projectId,
    )!;
    assert.equal(hidden.archived, true);
    await a.write(path, {
        ...operation(),
        revision: hidden.revision,
        archived: false,
    });
    await rejected(
        await a.post(path, { ...archive, ...operation() }),
        409,
        "PROJECT_STALE",
    );
    assert.equal(
        (await b.read<QueuePage>(base + "/queue")).items[0].id,
        item.id,
    );
});
