import assert from "node:assert/strict";
import test from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import { exportPath } from "../../shared/exports.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import {
    documentLinks,
    itemLinks,
    templateVersion,
} from "../../shared/knowledge.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";

const op = () => crypto.randomUUID();
test("S02–06/S12 · 跨项目双向锁版，撤权后隐藏关联、模板、实例和原操作", async (t) => {
    const db = await database(t);
    const {
        a,
        b,
        c,
        workspaceId,
        projectId,
        scope,
        executorId,
        actorId,
        outsiderId,
        editor,
    } = await threePeople(t, db);
    const other = await a.write(`/workspaces/${workspaceId}/projects`, {
        name: "交付",
        private: true,
    });
    const access = (project: string, userId: string, grant: boolean) =>
        a.write(`/projects/${project}/access`, { userId, grant });
    await access(other.id, executorId, true);
    await access(other.id, outsiderId, true);
    const secret = "不应透露给交付团队的原稿";
    const title = "内部原稿";
    const body = {
        type: "doc",
        content: [
            {
                type: "paragraph",
                attrs: { blockId: op() },
                content: [{ type: "text", text: secret }],
            },
            {
                type: "paragraph",
                attrs: { blockId: op() },
                content: [{ type: "text", text: "密件编号甲六" }],
            },
        ],
    };
    const doc = await b.write<Receipt>("/documents", {
        ...scope,
        title,
        body,
        operationId: op(),
    });
    const item = await b.write<Receipt>("/items", {
        workspaceId,
        projectId: other.id,
        title: "核对公开交付",
        operationId: op(),
    });
    const i = `/items/${item.id}`,
        d = `/documents/${doc.id}`,
        cmd = i + "/commands";
    const expanded = await b.write<Receipt>(cmd, {
        type: "expand",
        revision: item.revision,
        operationId: op(),
    });
    const link = {
        documentId: doc.id,
        revision: 1,
        itemRevision: expanded.revision,
        operationId: op(),
    };
    const linked = await b.write(i + "/knowledge", link);
    assert.deepEqual(await b.write(i + "/knowledge", link), linked);
    await rejected(
        await b.post(i + "/knowledge", { ...link, revision: 2 }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    assert.deepEqual(await c.read(i + "/knowledge"), []);
    await rejected(await c.send(d + "/knowledge"), 404, "NOT_FOUND");
    await access(other.id, executorId, false);
    assert.deepEqual(await b.read(d + "/knowledge"), []);
    await access(other.id, executorId, true);
    const rules = {
        kind: "comic",
        name: "画面检查",
        scope: "对照分镜核对交付",
        exclusions: "不改配乐",
        preserve: "保留锁定镜头",
        checks: ["逐镜核对角色表情和对白，附时间码"],
    };
    const publish = {
        rules,
        revision: 1,
        previous: null,
        independentRules: true,
        operationId: op(),
    };
    await rejected(await a.post(d + "/templates", publish), 403, "FORBIDDEN");
    await rejected(
        await b.post(d + "/templates", {
            ...publish,
            rules: { ...rules, checks: [secret] },
        }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await b.post(d + "/templates", {
            ...publish,
            rules: { ...rules, acceptorId: executorId },
        }),
        400,
        "INVALID_INPUT",
    );
    for (const changes of [
        { checks: ["逐页核对内部原稿的对白"] },
        { checks: ["请核对密件编号甲六"] },
        { scope: "请参照透露给交付团队的原文" },
    ]) {
        await rejected(
            await b.post(d + "/templates", {
                ...publish,
                rules: { ...rules, ...changes },
            }),
            422,
            "INVALID_TRANSITION",
        );
    }
    const publication = d + "/templates/receipts/" + publish.operationId;
    assert.equal(await b.read(publication), null);
    const lost = { ...publish, operationId: op() };
    const stop = d + "/templates/stop";
    const cancel = { operationId: lost.operationId };
    const lostReceipt = d + "/templates/receipts/" + lost.operationId;
    assert.equal(await b.read(lostReceipt), null);
    await rejected(await a.post(stop, cancel), 403, "FORBIDDEN");
    assert.equal(await b.write(stop, cancel), null);
    assert.equal(await b.write(stop, cancel), null);
    assert.deepEqual(await b.read(lostReceipt), { state: "stopped" });
    await rejected(
        await b.post(d + "/templates", lost),
        409,
        "PUBLICATION_STOPPED",
    );
    const template = await b.write<Receipt>(d + "/templates", publish);
    assert.deepEqual(await b.write(d + "/templates", publish), template);
    assert.deepEqual(await b.read(publication), template);
    assert.deepEqual(
        await b.write(stop, { operationId: publish.operationId }),
        template,
    );
    const ref = { templateId: template.id, version: 1 };
    const proposal = {
        type: "propose",
        revision: expanded.revision,
        operationId: op(),
        template: ref,
        sourceRevision: null,
        assigneeId: actorId,
        acceptorId: executorId,
        scope: rules.scope,
        exclusions: rules.exclusions,
        preserve: rules.preserve,
        conditions: rules.checks.map((body) => ({ body, required: true })),
    };
    await rejected(
        await b.post(cmd, {
            ...proposal,
            conditions: [{ body: "跳过核验", required: true }],
        }),
        422,
        "INVALID_TRANSITION",
    );
    for (const change of [
        { preserve: "不" + rules.preserve },
        { scope: rules.scope + "除外" },
        { exclusions: "取消" + rules.exclusions },
        {
            conditions: [
                ...proposal.conditions,
                { body: "请复核内部原稿对白", required: true },
            ],
        },
    ]) {
        await rejected(
            await b.post(cmd, { ...proposal, ...change }),
            422,
            "INVALID_TRANSITION",
        );
    }
    const saved = await b.write<Receipt>(cmd, proposal);
    const detail = await b.read<ItemDetail>(i);
    const agreement = detail.agreements[0];
    assert.equal(agreement.status, "draft");
    assert.equal(detail.agreementId, null);
    assert.equal(detail.roundId, null);
    assert.equal(detail.assigneeId, null);
    const source = i + `/agreements/${agreement.id}/template`;
    const original = templateVersion.parse(await b.read(source));
    assert.deepEqual(original.rules, rules);
    assert.equal(original.version, 1);
    const head = await b.read<DocumentDetail>(d);
    await b.write(d, {
        title: "新标题",
        body,
        base: { revision: 1, digest: head.digest },
        operationId: op(),
    });
    const next = {
        ...publish,
        previous: ref,
        revision: 2,
        rules: { ...rules, checks: ["核对全片时间线"] },
        operationId: op(),
    };
    const attempts = await Promise.all([
        b.post(d + "/templates", next),
        b.post(d + "/templates", { ...next, operationId: op() }),
    ]);
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
    assert.deepEqual(await b.read(source), original);
    assert.equal(
        templateVersion.array().parse(await b.read(i + "/templates"))[0]
            .version,
        2,
    );
    const [forward] = itemLinks.parse(await b.read(i + "/knowledge"));
    assert.equal(forward.title, title);
    assert.equal(forward.revision, 1);
    const [reverse] = documentLinks.parse(await b.read(d + "/knowledge"));
    assert.equal(reverse.itemId, item.id);
    assert.equal(reverse.revision, 1);
    assert.equal(reverse.itemRevision, expanded.revision);
    const receipt = `/workspaces/${workspaceId}/receipts/item.propose/${proposal.operationId}`;
    assert.deepEqual(await b.read(receipt), saved);
    async function exported(projectId?: string) {
        const response = await b.send(
            exportPath(workspaceId, {
                userId: executorId,
                epoch: editor.epoch!,
                ...(projectId && { projectId }),
            }),
        );
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "application/x-tar");
        const archive = Buffer.from(await response.arrayBuffer());
        assert.ok(archive.includes(expanded.operationId));
        return archive;
    }
    assert.ok((await exported()).includes(proposal.operationId));
    await access(projectId, executorId, false);
    for (const user of [b, c]) {
        assert.deepEqual(await user.read(i + "/knowledge"), []);
        assert.deepEqual(await user.read(i + "/templates"), []);
        assert.equal(await user.read(source), null);
        const exposed = JSON.stringify(await user.read(i));
        for (const forbidden of [
            title,
            secret,
            doc.id,
            template.id,
            rules.name,
        ])
            assert.ok(!exposed.includes(forbidden));
    }
    await rejected(await b.post(cmd, proposal), 404, "NOT_FOUND");
    await rejected(await b.send(receipt), 404, "NOT_FOUND");
    await rejected(await b.send(publication), 404, "NOT_FOUND");
    await rejected(await b.send(lostReceipt), 404, "NOT_FOUND");
    await rejected(await b.post(stop, cancel), 404, "NOT_FOUND");
    for (const project of [undefined, other.id])
        assert.ok(!(await exported(project)).includes(proposal.operationId));
    await rejected(await b.post(i + "/knowledge", link), 404, "NOT_FOUND");
    await rejected(await b.post(d + "/templates", publish), 404, "NOT_FOUND");
    await access(projectId, executorId, true);
    assert.deepEqual(await b.read(source), original);
    await rejected(
        await b.post(i + "/knowledge", {
            ...link,
            operationId: op(),
            itemRevision: saved.revision,
        }),
        409,
        "KNOWLEDGE_STALE",
    );
    const restricted = await b.write<Receipt>("/documents", {
        ...scope,
        title: "个人核验笔记",
        private: true,
        body,
        operationId: op(),
    });
    const teamPath = "/documents/" + restricted.id + "/templates";
    const teamRules = {
        ...rules,
        kind: "team",
        name: "通用验收",
        checks: ["提交保护项对照"],
    };
    const team = await b.write<Receipt>(teamPath, {
        ...publish,
        rules: teamRules,
        operationId: op(),
    });
    const teamRef = { templateId: team.id, version: 1 };
    const reuse = {
        ...proposal,
        template: teamRef,
        conditions: [{ body: teamRules.checks[0], required: true }],
        revision: saved.revision,
        operationId: op(),
    };
    await b.write(cmd, reuse);
    const second = (await b.read<ItemDetail>(i)).agreements.at(-1)!;
    const teamSource = i + "/agreements/" + second.id + "/template";
    await b.write(teamPath, {
        ...publish,
        previous: teamRef,
        rules: { ...teamRules, checks: ["逐项演示回退"] },
        operationId: op(),
    });
    assert.deepEqual(
        templateVersion.parse(await b.read(teamSource)).rules,
        teamRules,
    );
    assert.deepEqual(await b.read(source), original);
    assert.equal(await a.read(teamSource), null);
    assert.equal(
        JSON.stringify(await a.read(i + "/templates")).includes(team.id),
        false,
    );
    const otherItem = await a.write<Receipt>("/items", {
        workspaceId,
        projectId: other.id,
        title: "单独复用",
        operationId: op(),
    });
    const target = "/items/" + otherItem.id + "/commands";
    const nextRevision = await a.write<Receipt>(target, {
        type: "expand",
        operationId: op(),
        revision: otherItem.revision,
    });
    const denied = {
        ...reuse,
        operationId: proposal.operationId,
        revision: nextRevision.revision,
    };
    await rejected(await a.post(target, denied), 404, "NOT_FOUND");
    const ownReceipt = await a.write<Receipt>(target, {
        ...proposal,
        revision: nextRevision.revision,
    });
    assert.deepEqual(await a.read(receipt), ownReceipt);
    assert.deepEqual(await b.read(receipt), saved);
});
