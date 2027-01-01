import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { DocumentDetail } from "../../shared/documents.ts";
import { exportManifest, exportPath } from "../../shared/exports.ts";
import type { Receipt } from "../../shared/items.ts";
import type { Session } from "../../shared/identity.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";
import {
    baseline,
    selection,
    signedDelivery,
    rule,
} from "../support/delivery.ts";

function path(workspaceId: string, session: Session, projectId?: string) {
    assert.ok(session.user);
    return exportPath(workspaceId, {
        userId: session.user.id,
        epoch: session.epoch,
        ...(projectId && { projectId }),
    });
}
// Small fixtures only. Read the consumer-facing TAR framing independently,
// and compare every payload with the final manifest, including binary data.
async function unpack(response: Response) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("content-type"), "application/x-tar");
    const raw = Buffer.from(await response.arrayBuffer());
    const files = new Map<string, Buffer>();
    let offset = 0;
    while (raw[offset]) {
        const name = raw.toString("ascii", offset, offset + 100).split("\0")[0];
        assert.match(
            name,
            /^(?:manifest\.json|(?:data|documents|attachments)\/[\w./-]+)$/,
        );
        assert.ok(!files.has(name) && !name.includes(".."));
        const bytes = parseInt(
            raw.toString("ascii", offset + 124, offset + 135),
            8,
        );
        offset += 512;
        files.set(name, raw.subarray(offset, offset + bytes));
        offset += Math.ceil(bytes / 512) * 512;
    }
    assert.deepEqual(raw.subarray(offset), Buffer.alloc(1024));
    const manifest = exportManifest.parse(
        JSON.parse(files.get("manifest.json")!.toString()),
    );
    files.delete("manifest.json");
    assert.deepEqual(
        manifest.files.map((f) => f.path),
        [...files.keys()],
    );
    for (const { path, bytes, sha256 } of manifest.files) {
        const data = files.get(path)!;
        assert.equal(data.length, bytes);
        assert.equal(createHash("sha256").update(data).digest("hex"), sha256);
    }
    function rows(name: string): Record<string, unknown>[] {
        return [...files]
            .filter(([key]) => key.startsWith(`data/${name}/`))
            .flatMap(([, data]) => JSON.parse(data.toString()));
    }
    return { raw, manifest, files, rows };
}

test("S06 · 历史 Markdown、落地回执、签署、附件与旧记录均可离线核对，不导出未发布文件或个人凭据", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, api, scope, workspaceId, projectId, owner, editor } = people;
    const signed = await signedDelivery(people);
    const documentId = signed.source!.documentId;
    const docPath = "/documents/" + documentId;
    const doc = await a.read<DocumentDetail>(docPath);
    const { id: personal } = await b.write("/items", {
        ...scope,
        title: "个人未公开事项",
        private: true,
        operationId: crypto.randomUUID(),
    });
    const png = Buffer.from(
        "89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082",
        "hex",
    );
    const start = {
        documentId,
        name: "说明.png",
        bytes: png.length,
        mime: "image/png",
    };
    const { id } = await a.write("/attachments", {
        ...start,
        operationId: crypto.randomUUID(),
    });
    const pending = await a.write("/attachments", {
        ...start,
        name: "上传中的文件.png",
        operationId: crypto.randomUUID(),
    });
    await a.json(
        await a.send(`/attachments/${id}/chunks?offset=0`, {
            method: "POST",
            headers: {
                Origin: api.origin,
                "Content-Type": "application/octet-stream",
            },
            body: png,
        }),
    );
    await a.write(`/attachments/${id}/complete`);
    const operationId = crypto.randomUUID();
    await a.write(docPath, {
        operationId,
        base: { revision: doc.revision, digest: doc.digest },
        title: doc.title,
        body: {
            type: "doc",
            content: [
                ...doc.body.content,
                {
                    type: "heading",
                    attrs: { blockId: crypto.randomUUID(), level: 2 },
                    content: [{ type: "text", text: "版本 #" }],
                },
                {
                    type: "paragraph",
                    attrs: { blockId: crypto.randomUUID() },
                    content: [{ type: "text", text: "保留 ~~原文~~" }],
                },
                {
                    type: "code_block",
                    attrs: { blockId: crypto.randomUUID(), language: "ts" },
                    content: [{ type: "text", text: 'const s = "```";' }],
                },
                {
                    type: "paragraph",
                    attrs: { blockId: crypto.randomUUID() },
                    content: [
                        {
                            type: "text",
                            text: "前",
                        },
                        {
                            type: "text",
                            text: "着重",
                            marks: [{ type: "emphasis" }],
                        },
                        { type: "text", text: "后 英" },
                        {
                            type: "text",
                            text: "word",
                            marks: [{ type: "emphasis" }],
                        },
                        { type: "text", text: "ing 前" },
                        {
                            type: "text",
                            text: "（重点）",
                            marks: [{ type: "emphasis" }],
                        },
                        { type: "text", text: "后" },
                        {
                            type: "image",
                            attrs: {
                                src: `/api/v1/attachments/${id}/content`,
                                alt: "示意图",
                                title: "",
                            },
                        },
                    ],
                },
            ],
        },
    });
    await db.pool.query(
        `with source as (insert into import_sources(workspace_id,document_id,revision,source,external_id,source_revision,author_id)
        values($1,$2,1,'spec-clarify','来源甲','旧版七',$3) returning id)
        insert into import_entries(workspace_id,source_id,external_id,snapshot,digest,state,evidence)
        select $1,id,'历史条目','保留撤回前原文',repeat('1',64),'withdrawn','["旧版记录"]' from source`,
        [workspaceId, documentId, people.actorId],
    );
    const result = await unpack(
        await a.send(path(workspaceId, owner, projectId)),
    );
    assert.equal(result.manifest.projectId, projectId);
    assert.equal(
        result.files.get(`documents/${documentId}/1.md`)?.toString().trim(),
        rule,
    );
    const md = result.files.get(`documents/${documentId}/2.md`)!.toString();
    assert.ok(md.includes('````ts\nconst s = "```";\n````'));
    assert.ok(md.includes(`![示意图](../../attachments/${id})`));
    const { children } = fromMarkdown(md, {
        extensions: [gfm()],
        mdastExtensions: [gfmFromMarkdown()],
    });
    for (const [i, type, text] of [
        [-4, "heading", "版本 #"],
        [-3, "paragraph", "保留 ~~原文~~"],
    ] as const) {
        const block = children.at(i);
        assert.ok(block?.type === type);
        assert.deepEqual(
            block.children.map((n) => (n.type === "text" ? n.value : n.type)),
            [text],
        );
    }
    const para = children.at(-1);
    assert.ok(para?.type === "paragraph");
    assert.deepEqual(
        para.children.map((n) => {
            if (n.type === "emphasis")
                return n.children.map((c) =>
                    c.type === "text" ? c.value : c.type,
                );
            if (n.type === "image") return n.url;
            return n.type === "text" ? n.value : n.type;
        }),
        [
            "前",
            ["着重"],
            "后 英",
            ["word"],
            "ing 前",
            ["（重点）"],
            "后",
            "../../attachments/" + id,
        ],
    );
    assert.deepEqual(result.files.get(`attachments/${id}`), png);
    assert.equal(result.rows("document_attachments")[0].attachment_id, id);
    assert.equal(result.rows("import_entries")[0].verified, false);
    assert.equal(result.rows("import_entries")[0].snapshot, "保留撤回前原文");
    assert.equal(result.rows("import_sources")[0].source_revision, "旧版七");
    assert.deepEqual(
        result.rows("signatures").map((r) => r.verdict),
        ["returned", "accepted"],
    );
    assert.deepEqual(
        result.rows("candidates")[1].implementations,
        signed.candidates[1].implementations,
    );
    assert.equal(
        result.rows("decisions")[0].id,
        signed.questions[0].decisions[0].id,
    );
    assert.ok(
        result
            .rows("receipts")
            .some((r) => r.operation_id === operationId && r.revision === 2),
    );
    assert.equal(result.rows("round_evidence").length, 6);
    for (const secret of [
        personal,
        "个人未公开事项",
        pending.id,
        "上传中的文件.png",
        "password_hash",
        "token_hash",
        "retry_token",
        owner.epoch!,
    ])
        assert.ok(!result.raw.includes(secret));
    const self = await unpack(await b.send(path(workspaceId, editor)));
    assert.ok(self.raw.includes(personal));
});

test("S05 · 当前权限裁剪历史关联、跨项目条款与交接；撤权、换号及旧代次不能复用链接", async (t) => {
    const db = await database(t);
    const p = await threePeople(t, db);
    const {
        a,
        b,
        c,
        workspaceId,
        projectId,
        scope,
        editor,
        owner,
        outsider,
        actorId,
        executorId,
    } = p;
    const signed = await signedDelivery(p);
    const parent = await a.write<Receipt>("/items", {
        workspaceId,
        projectId: null,
        title: "公共发布包",
        operationId: crypto.randomUUID(),
    });
    const parentPath = "/items/" + parent.id;
    const linked = await a.write<Receipt>(parentPath + "/edges", {
        operationId: crypto.randomUUID(),
        revision: parent.revision,
        relation: "requires",
        required: true,
        targetId: signed.id,
    });
    await a.write(parentPath + "/commands", {
        operationId: crypto.randomUUID(),
        revision: linked.revision,
        type: "submit",
        body: "已核对发布内容",
    });
    const basis = [
        {
            id: signed.id,
            candidateId: signed.acceptedId,
            roundId: signed.roundId,
            agreementId: signed.agreementId,
        },
    ];
    const { id: itemId } = await a.write("/items", {
        workspaceId,
        projectId: null,
        title: "公共交接",
        operationId: crypto.randomUUID(),
    });
    await a.write(`/items/${itemId}/handoffs`, {
        operationId: crypto.randomUUID(),
        revision: 1,
        toId: executorId,
        progress: "限交接人可见",
        blockers: "",
        next: "核对",
    });
    const { id: project } = await a.write(
        `/workspaces/${workspaceId}/projects`,
        { name: "受限关联项目", private: true },
    );
    const blockId = crypto.randomUUID();
    const { id: source } = await a.write("/documents", {
        ...scope,
        projectId: project,
        title: "受限条款",
        operationId: crypto.randomUUID(),
        body: {
            type: "doc",
            content: [
                {
                    type: "paragraph",
                    attrs: { blockId },
                    content: [{ type: "text", text: "隐藏的条款和评估" }],
                },
            ],
        },
    });
    const clause = await db.pool.query<{ id: string }>(
        `insert into clauses(workspace_id,document_id,revision,block_id,decider_id,author_id) values($1,$2,1,$3,$4,$4) returning id`,
        [workspaceId, source, blockId, actorId],
    );
    const clauseId = clause.rows[0].id;
    await db.pool.query(
        "insert into condition_clauses values($1,$2,$3,$4,$5)",
        [
            workspaceId,
            signed.id,
            signed.agreementId,
            signed.agreements[0].conditions[0].id,
            clauseId,
        ],
    );
    await db.pool.query(
        "insert into candidate_sources(workspace_id,item_id,candidate_id,ordinal,document_id,revision) values($1,$2,$3,0,$4,1)",
        [workspaceId, signed.id, signed.acceptedId, source],
    );
    await db.pool.query(
        `insert into item_edges(workspace_id,item_id,target_id,relation,required,author_id) values($1,$2,$3,'requires',false,$4)`,
        [workspaceId, itemId, signed.id, actorId],
    );
    const current = await a.read<DocumentDetail>("/documents/" + source);
    const difference = {
        before: "隐藏的条款和评估",
        after: "隐藏的条款和评估。",
    };
    await a.write("/documents/" + source, {
        operationId: crypto.randomUUID(),
        title: current.title,
        base: { revision: current.revision, digest: current.digest },
        body: {
            type: "doc",
            content: [
                {
                    type: "paragraph",
                    attrs: { blockId },
                    content: [{ type: "text", text: difference.after }],
                },
            ],
        },
    });
    await db.pool.query(
        `insert into clause_assessments(workspace_id,item_id,agreement_id,condition_id,clause_id,document_id,old_revision,new_revision,applicant_id,decider_id,difference,reason)
        values($1,$2,$3,$4,$5,$6,1,2,$7,$7,$8,'标点变化')`,
        [
            workspaceId,
            signed.id,
            signed.agreementId,
            signed.agreements[0].conditions[0].id,
            clauseId,
            source,
            actorId,
            difference,
        ],
    );
    const all = await unpack(await a.send(path(workspaceId, owner)));
    assert.deepEqual(all.rows("clause_assessments")[0].difference, difference);
    assert.equal(all.rows("condition_clauses")[0].clause_id, clauseId);
    assert.equal(all.rows("candidate_sources")[0].document_id, source);
    assert.equal(all.rows("item_edges")[0].target_id, signed.id);
    const link = path(workspaceId, editor, projectId);
    const member = await unpack(await b.send(path(workspaceId, editor)));
    assert.equal(member.rows("handoffs")[0].progress, "限交接人可见");
    assert.ok(member.raw.includes(signed.id));
    for (const id of [source, project, clauseId, blockId, "隐藏的条款和评估"])
        assert.ok(!member.raw.includes(id));
    const limited = await unpack(
        await a.send(path(workspaceId, owner, projectId)),
    );
    assert.ok(!limited.raw.includes(clauseId));
    assert.ok(!limited.raw.includes(itemId));
    const other = await unpack(await c.send(path(workspaceId, outsider)));
    assert.ok(other.raw.includes(itemId));
    for (const table of ["evidence", "review_rounds"]) {
        const snapshot = (archive: typeof all) =>
            archive.rows(table).find((row) => row.item_id === parent.id)
                ?.dependency_snapshot;
        assert.deepEqual(snapshot(all), basis);
        assert.deepEqual(snapshot(other), []);
    }
    for (const id of [
        signed.id,
        "限交接人可见",
        signed.source!.documentId,
        projectId,
    ])
        assert.ok(!other.raw.includes(id));
    await rejected(
        await c.send(path(workspaceId, outsider, projectId)),
        404,
        "NOT_FOUND",
    );
    await rejected(await a.send(link), 401, "ACCOUNT_CHANGED");
    await rejected(
        await b.send(
            exportPath(workspaceId, { userId: executorId, epoch: "old" }),
        ),
        401,
        "EPOCH_CHANGED",
    );
    await a.write(`/projects/${projectId}/access`, {
        userId: executorId,
        grant: false,
    });
    await rejected(await b.send(link), 404, "NOT_FOUND");
    const revoked = await unpack(await b.send(path(workspaceId, editor)));
    assert.ok(!revoked.raw.includes(signed.id));
});

test("S12 · 导出的局部修订绑定授权来源而非上一个草稿", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, owner, workspaceId, projectId, actorId } = people;
    const flow = await selection(people, "限制校对范围");
    await flow.agree();
    await flow.send(b, flow.candidate("禁止重发\n说明待补"));
    const review = await flow.checkAndSend();
    const returned = await flow.send(a, {
        type: "return",
        baseline: baseline(review),
        reason: "只补充第二行",
        range: { first: 2, last: 2 },
    });
    const revisionScopeId = returned.revisionScopes[0].id;
    for (const line of ["按编号查单", "按原编号查回执"]) {
        await flow.send(b, {
            ...flow.candidate("禁止重发\n" + line),
            revisionScopeId,
        });
    }
    const archive = await unpack(
        await a.send(path(workspaceId, owner, projectId)),
    );
    const [grant] = archive.rows("revision_scopes");
    const edited = archive.rows("candidates").find((r) => r.version === 3)!;
    assert.equal(edited.revision_scope_id, grant.id);
    assert.equal(grant.id, revisionScopeId);
    assert.notEqual(grant.source_id, edited.parent_id);
    assert.deepEqual(
        [
            grant.source_id,
            grant.first_line,
            grant.last_line,
            grant.author_id,
            grant.reason,
        ],
        [review.candidateId, 2, 2, actorId, "只补充第二行"],
    );
});
