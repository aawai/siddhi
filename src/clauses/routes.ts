import { Hono } from "hono";
import type { PoolClient } from "pg";
import {
    nominate,
    impactReport,
    clauseOptions,
    type ClauseOption,
    type Scope,
} from "../../shared/clauses.ts";
import { confirmAssessment, requestAssessment } from "../../shared/team.ts";
import { authorized, input, pathId, type RequestContext } from "../api.ts";
import type { Environment } from "../app.ts";
import { openDocument } from "../documents/head.ts";
import { getItem, authorizeItem } from "../items/store.ts";
import { applyOnce, forbidden, invalid, notFound } from "../write.ts";
import { readBasis, stale } from "./basis.ts";
import { report } from "./report.ts";

export const clauseRoutes = new Hono<Environment>();
const prefix = "/items/:id/clauses";

clauseRoutes.get(prefix, async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const item = await getItem(client, actor.id, pathId(c));
            const { rows } = await client.query<ClauseOption>(
                `select c.id,c.document_id as "documentId", c.revision,c.block_id as "blockId",c.decider_id as "deciderId",r.title,b.plain_text as body
        from clauses c join documents d on d.id=c.document_id and d.revision=c.revision
        join document_revisions r on r.document_id=c.document_id and r.revision=c.revision
        join document_blocks b on b.document_id=c.document_id and b.revision=c.revision and b.block_id=c.block_id
        where c.workspace_id=$1 and (not d.private or d.author_id=$2) and (d.project_id is null or exists (
            select from projects p where p.id=d.project_id and p.archived_at is null and (not p.private or exists (
                select from project_members m where m.project_id=p.id and m.user_id=$2)))) order by c.created_at desc,c.id`,
                [item.workspaceId, actor.id],
            );
            return clauseOptions.parse(rows);
        }),
    ),
);
clauseRoutes.get(prefix + "/impact", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const item = await getItem(client, actor.id, pathId(c));
            return impactReport.parse(await report(client, item, actor.id));
        }),
    ),
);

clauseRoutes.post(prefix, async (c) => {
    const data = await input(c, nominate);
    return c.json(
        await authorized(c, async (client, { id: actorId }) => {
            const item = await getItem(client, actorId, pathId(c), true);
            if (actorId !== item.ownerId) forbidden();
            const { documentId, blockId, revision, operationId } = data;
            const head = await openDocument(client, actorId, documentId, true);
            if (head.workspaceId !== item.workspaceId) notFound();
            return applyOnce(
                client,
                {
                    workspaceId: item.workspaceId,
                    actorId,
                    command: "clause.nominate",
                    operationId,
                },
                { itemId: item.id, ...data },
                async (id) => {
                    const { rows } = await client.query<{
                        document_id: string;
                    }>("select document_id from clauses where id=$1", [id]);
                    await openDocument(
                        client,
                        actorId,
                        (rows[0] ?? notFound()).document_id,
                        true,
                    );
                },
                async () => {
                    if (
                        item.revision !== data.itemRevision ||
                        head.revision !== revision
                    )
                        stale();
                    const { rows } = await client.query<{ id: string }>(
                        `insert into clauses(workspace_id,document_id,revision,block_id,decider_id,author_id)
                    select r.workspace_id,r.document_id,r.revision,b.block_id,$4,r.author_id from document_revisions r join document_blocks b using(document_id,revision)
                    where r.document_id=$1 and r.revision=$2 and b.block_id=$3 and b.plain_text ~ '[^[:space:]]' returning id`,
                        [documentId, revision, blockId, item.ownerId],
                    );
                    return { id: (rows[0] ?? notFound()).id, revision };
                },
            );
        }),
    );
});

async function requestScope(client: PoolClient, itemId: string, id: string) {
    const { rows } = await client.query<
        Scope & { applicantId: string; newRevision: number }
    >(
        `select item_id as "itemId",agreement_id as "agreementId",condition_id as "conditionId",clause_id as "clauseId",applicant_id as "applicantId",new_revision as "newRevision"
        from clause_assessments where item_id=$1 and id=$2`,
        [itemId, id],
    );
    return rows[0] ?? notFound();
}
async function review(c: RequestContext, confirm: boolean) {
    const data = confirm
        ? await input(c, confirmAssessment)
        : await input(c, requestAssessment);
    return authorized(c, async (client, { id: actorId }) => {
        const itemId = pathId(c);
        const item = await getItem(client, actorId, itemId, true);
        const scope =
            "requestId" in data
                ? await requestScope(client, itemId, data.requestId)
                : data;
        if (scope.itemId !== itemId) notFound();
        const { links } = await readBasis(client, actorId, scope, true);
        const link = links[0] ?? notFound();
        const {
            documentId,
            agreementId,
            conditionId,
            clauseId,
            deciderId,
            authorId,
            newRevision,
        } = link;
        const command = confirm ? "item.clause.confirm" : "item.clause.apply";
        return applyOnce(
            client,
            {
                actorId,
                workspaceId: item.workspaceId,
                command,
                operationId: data.operationId,
            },
            { ...data, itemId },
            (id) => authorizeItem(client, actorId, id, true),
            async () => {
                if ("requestId" in data) {
                    if (
                        actorId !== deciderId ||
                        actorId === authorId ||
                        ("applicantId" in scope &&
                            actorId === scope.applicantId)
                    )
                        forbidden();
                    if (
                        link.pending !== data.requestId ||
                        link.state !== "review"
                    )
                        stale();
                    const result = await client.query(
                        `update clause_assessments set approved=$2,decision_reason=$3,decided_at=clock_timestamp()
                        where id=$1 and approved is null and decider_id=$4 and new_revision=$5 and applicant_id<>$4`,
                        [
                            data.requestId,
                            data.approved,
                            data.reason,
                            actorId,
                            newRevision,
                        ],
                    );
                    if (!result.rowCount) stale();
                } else {
                    if (actorId !== authorId || actorId === deciderId)
                        forbidden();
                    if (
                        data.oldRevision !== link.revision ||
                        data.newRevision !== newRevision ||
                        link.pending
                    )
                        stale();
                    if (link.state !== "review")
                        invalid(
                            "数值、范围、验证规则或其他实质变更须重新拟定约定",
                        );
                    await authorizeItem(client, deciderId, itemId, true);
                    await openDocument(client, deciderId, documentId, true);
                    await client.query(
                        `insert into clause_assessments(workspace_id,item_id,agreement_id,condition_id,clause_id,document_id,old_revision,new_revision,applicant_id,decider_id,difference,reason)
                        values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                        [
                            item.workspaceId,
                            itemId,
                            agreementId,
                            conditionId,
                            clauseId,
                            documentId,
                            link.revision,
                            newRevision,
                            actorId,
                            deciderId,
                            { before: link.body, after: link.after },
                            data.reason,
                        ],
                    );
                }
                const { rows } = await client.query<{ revision: number }>(
                    `update items set revision=revision+1,updated_at=clock_timestamp() where id=$1 returning revision`,
                    [itemId],
                );
                return { id: itemId, revision: rows[0].revision };
            },
        );
    });
}
clauseRoutes.post(prefix + "/requests", async (c) =>
    c.json(await review(c, false)),
);
clauseRoutes.post(prefix + "/decisions", async (c) =>
    c.json(await review(c, true)),
);
