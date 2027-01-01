import { Hono } from "hono";
import type { PoolClient } from "pg";
import { operation } from "../../shared/documents.ts";
import {
    documentLinks,
    itemLinks,
    linkKnowledge,
    publishTemplate,
    publicationStopped,
    templateVersion,
} from "../../shared/knowledge.ts";
import type { Environment } from "../app.ts";
import { authorized, input, pathId } from "../api.ts";
import { openDocument } from "../documents/head.ts";
import { requireIndependent } from "./excerpts.ts";
import { authorizeItem, getItem } from "../items/store.ts";
import {
    applyOnce,
    lockOperation,
    type Action,
    replay,
    forbidden,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";

export const knowledgeRoutes = new Hono<Environment>();
const visibleDocument = `(not d.private or d.author_id=$2) and (d.project_id is null or exists (
 select from projects p where p.id=d.project_id and p.archived_at is null and (not p.private or exists (
 select from project_members pm where pm.project_id=p.id and pm.user_id=$2))))`;

knowledgeRoutes.get("/items/:id/knowledge", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const itemId = pathId(c);
            await authorizeItem(client, actor.id, itemId);
            const { rows } = await client.query(
                `select l.document_id as "documentId",l.revision,l.item_revision as "itemRevision",r.title
 from knowledge_links l join documents d on d.id=l.document_id join document_revisions r on r.document_id=l.document_id and r.revision=l.revision
 where l.item_id=$1 and ${visibleDocument} order by l.created_at desc,l.id`,
                [itemId, actor.id],
            );
            return itemLinks.parse(rows);
        }),
    ),
);
knowledgeRoutes.get("/documents/:id/knowledge", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const documentId = pathId(c);
            await openDocument(client, actor.id, documentId);
            const { rows } = await client.query(
                `select l.item_id as "itemId",l.revision,l.item_revision as "itemRevision",i.title
 from knowledge_links l join items i on i.id=l.item_id where l.document_id=$1 and i.archived_at is null
 and (not i.private or i.owner_id=$2) and (i.project_id is null or exists (
 select from projects p where p.id=i.project_id and p.archived_at is null and (not p.private or exists (
 select from project_members pm where pm.project_id=p.id and pm.user_id=$2)))) order by l.created_at desc,l.id`,
                [documentId, actor.id],
            );
            return documentLinks.parse(rows);
        }),
    ),
);
knowledgeRoutes.post("/items/:id/knowledge", async (c) => {
    const data = await input(c, linkKnowledge);
    return c.json(
        await authorized(c, async (client, { id: actorId }) => {
            const item = await getItem(client, actorId, pathId(c), true);
            const head = await openDocument(
                client,
                actorId,
                data.documentId,
                true,
            );
            if (head.workspaceId !== item.workspaceId) notFound();
            if (item.ownerId !== actorId) forbidden();
            return applyOnce(
                client,
                {
                    workspaceId: item.workspaceId,
                    actorId,
                    command: "knowledge.link",
                    operationId: data.operationId,
                },
                { ...data, itemId: item.id },
                async (id) => {
                    const { rows } = await client.query<{
                        document_id: string;
                        item_id: string;
                    }>(
                        "select document_id,item_id from knowledge_links where id=$1",
                        [id],
                    );
                    const prior = rows[0] ?? notFound();
                    await authorizeItem(client, actorId, prior.item_id, true);
                    await openDocument(
                        client,
                        actorId,
                        prior.document_id,
                        true,
                    );
                },
                async () => {
                    if (
                        item.revision !== data.itemRevision ||
                        head.revision !== data.revision
                    )
                        throw new Rejection(
                            409,
                            "KNOWLEDGE_STALE",
                            "事项或文档已更新，请刷新后重新核对",
                        );
                    const { rows } = await client.query<{ id: string }>(
                        `insert into knowledge_links(workspace_id,item_id,item_revision,document_id,revision,author_id)
 values($1,$2,$3,$4,$5,$6) on conflict (item_id,document_id,revision) do nothing returning id`,
                        [
                            item.workspaceId,
                            item.id,
                            item.revision,
                            data.documentId,
                            data.revision,
                            actorId,
                        ],
                    );
                    if (!rows[0]) invalid("该修订已关联，请刷新查看");
                    return { id: rows[0].id, revision: data.revision };
                },
            );
        }),
    );
});

const versions = `select t.id as "templateId",v.version,v.document_id as "documentId",v.revision,r.title,d.project_id as "projectId",
 t.maintainer_id as "maintainerId",a.handle as maintainer,v.rules
 from knowledge_templates t join knowledge_versions v on v.template_id=t.id
 join accounts a on a.id=t.maintainer_id join documents d on d.id=t.document_id
 join document_revisions r on r.document_id=v.document_id and r.revision=v.revision`;
knowledgeRoutes.get("/documents/:id/templates", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const documentId = pathId(c);
            await openDocument(client, actor.id, documentId);
            const { rows } = await client.query(
                `${versions} where t.document_id=$1 order by t.id desc,v.version desc`,
                [documentId],
            );
            return templateVersion.array().parse(rows);
        }),
    ),
);
knowledgeRoutes.get("/items/:id/templates", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const item = await getItem(client, actor.id, pathId(c));
            const { rows } = await client.query(
                `${versions} where t.workspace_id=$1 and ${visibleDocument} order by t.id desc,v.version desc`,
                [item.workspaceId, actor.id],
            );
            return templateVersion.array().parse(rows);
        }),
    ),
);
knowledgeRoutes.get("/items/:id/agreements/:agreementId/template", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const itemId = pathId(c);
            await authorizeItem(client, actor.id, itemId);
            const { rows } = await client.query(
                `${versions} join knowledge_instances k on k.template_id=t.id and k.version=v.version join agreements g on g.id=k.agreement_id
 where g.item_id=$1 and ${visibleDocument} and g.id=$3`,
                [itemId, actor.id, pathId(c, "agreementId")],
            );
            return rows.length ? templateVersion.parse(rows[0]) : null;
        }),
    ),
);

function publicationReceipt(
    client: PoolClient,
    action: Action,
    documentId: string,
) {
    return replay(client, action, async (id) => {
        const match = await client.query(
            "select from knowledge_templates where id=$1 and document_id=$2 and maintainer_id=$3",
            [id, documentId, action.actorId],
        );
        if (!match.rowCount) notFound();
    });
}
// Missing here can still mean in flight. Only the frozen payload may retry.
knowledgeRoutes.get(
    "/documents/:id/templates/receipts/:operationId",
    async (c) =>
        c.json(
            await authorized(c, async (client, { id: actorId }) => {
                const documentId = pathId(c);
                const head = await openDocument(client, actorId, documentId);
                if (head.authorId !== actorId) forbidden();
                const action = {
                    actorId,
                    workspaceId: head.workspaceId,
                    operationId: pathId(c, "operationId"),
                    command: "knowledge.publish",
                };
                const committed = await publicationReceipt(
                    client,
                    action,
                    documentId,
                );
                if (committed) return committed;
                const stopped = await replay(
                    client,
                    { ...action, command: "knowledge.stopPublish" },
                    async (target) => {
                        if (target !== documentId) notFound();
                    },
                );
                return stopped
                    ? publicationStopped.parse({ state: "stopped" })
                    : null;
            }),
        ),
);

// After a reload only the operation number survives. Serialize against the
// original publication; if it has not committed, record a durable stop before
// allowing the author to start over. Late arrivals check this same receipt.
knowledgeRoutes.post("/documents/:id/templates/stop", async (c) => {
    const { operationId } = await input(c, operation);
    return c.json(
        await authorized(c, async (client, { id: actorId }) => {
            const documentId = pathId(c);
            const head = await openDocument(client, actorId, documentId, true);
            if (head.authorId !== actorId) forbidden();
            const action = {
                actorId,
                workspaceId: head.workspaceId,
                operationId,
                command: "knowledge.publish",
            };
            await lockOperation(client, action);
            const committed = await publicationReceipt(
                client,
                action,
                documentId,
            );
            if (committed) return committed;
            await applyOnce(
                client,
                { ...action, command: "knowledge.stopPublish" },
                { documentId, operationId },
                async (id) => {
                    if (id !== documentId) notFound();
                },
                async () => ({ id: documentId, revision: head.revision }),
            );
            return null;
        }),
    );
});

knowledgeRoutes.post("/documents/:id/templates", async (c) => {
    const data = await input(c, publishTemplate);
    return c.json(
        await authorized(c, async (client, { id: actorId }) => {
            const documentId = pathId(c);
            const head = await openDocument(client, actorId, documentId, true);
            if (head.authorId !== actorId) forbidden();
            const { previous, rules, revision } = data;
            return applyOnce(
                client,
                {
                    actorId,
                    workspaceId: head.workspaceId,
                    command: "knowledge.publish",
                    operationId: data.operationId,
                },
                { ...data, documentId },
                async (id) => {
                    const { rows } = await client.query<{
                        document_id: string;
                    }>(
                        "select document_id from knowledge_templates where id=$1 and maintainer_id=$2",
                        [id, actorId],
                    );
                    await openDocument(
                        client,
                        actorId,
                        (rows[0] ?? notFound()).document_id,
                        true,
                    );
                },
                async () => {
                    const stopped = await client.query(
                        `select from receipts where workspace_id=$1 and actor_id=$2 and command='knowledge.stopPublish' and operation_id=$3`,
                        [head.workspaceId, actorId, data.operationId],
                    );
                    if (stopped.rowCount)
                        throw new Rejection(
                            409,
                            "PUBLICATION_STOPPED",
                            "原发布已停止，请核对后重新起草",
                        );
                    if (revision !== head.revision)
                        throw new Rejection(
                            409,
                            "KNOWLEDGE_STALE",
                            "文档已有更新，请对照最新修订发布",
                        );
                    await requireIndependent(client, documentId, revision, [
                        rules.scope,
                        rules.exclusions,
                        rules.preserve,
                        ...rules.checks,
                    ]);
                    let id: string;
                    if (previous) {
                        const { rows } = await client.query<{ id: string }>(
                            "select id from knowledge_templates where id=$1 and document_id=$2 and maintainer_id=$3 for update",
                            [previous.templateId, documentId, actorId],
                        );
                        id = (rows[0] ?? notFound()).id;
                        const latest = await client.query<{ version: number }>(
                            "select version from knowledge_versions where template_id=$1 order by version desc limit 1",
                            [id],
                        );
                        if (latest.rows[0].version !== previous.version)
                            throw new Rejection(
                                409,
                                "TEMPLATE_STALE",
                                "已有新版本，请重新选择模板后核对",
                            );
                    } else {
                        const { rows } = await client.query<{ id: string }>(
                            "insert into knowledge_templates(workspace_id,document_id,maintainer_id) values($1,$2,$3) returning id",
                            [head.workspaceId, documentId, actorId],
                        );
                        id = rows[0].id;
                    }
                    const version = (previous?.version ?? 0) + 1;
                    await client.query(
                        "insert into knowledge_versions(template_id,version,document_id,revision,rules) values($1,$2,$3,$4,$5)",
                        [id, version, documentId, revision, rules],
                    );
                    return { id, revision: version };
                },
            );
        }),
    );
});
