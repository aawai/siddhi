import type { PoolClient } from "pg";
import {
    itemDetail,
    itemSummary,
    type ItemDetail,
    type CreateItem,
} from "../../shared/items.ts";
import { resourceAccess, workspaceAccess } from "../identity/access.ts";
import { createAnchor, readAnchor } from "../documents/anchors.ts";
import { applyOnce, notFound } from "../write.ts";
import { indexItem } from "../search/index.ts";
import story from "./story.sql";

export type Item = Omit<
    ItemDetail,
    | "questions"
    | "agreements"
    | "candidates"
    | "revisionScopes"
    | "evidence"
    | "rounds"
    | "exceptions"
    | "publications"
    | "canPublish"
    | "history"
    | "source"
    | "sourceHistory"
    | "locatedSource"
    | "sourceStatus"
> & { anchorId: string | null };
const summary = `i.id, i.title, i.workspace_id as "workspaceId", i.project_id as "projectId", i.private,
    i.owner_id as "ownerId", i.assignee_id as "assigneeId", i.kind, i.status, i.revision,
    to_json(i.updated_at) as "updatedAt"`;
export async function listItems(
    client: PoolClient,
    userId: string,
    workspaceId: string,
) {
    await workspaceAccess(client, workspaceId, userId);
    const { rows } = await client.query(
        `select ${summary} from items i
        where i.workspace_id = $1 and i.archived_at is null and (not i.private or i.owner_id = $2)
          and (i.project_id is null or exists (
            select from projects p where p.id = i.project_id and p.archived_at is null
            and (not p.private or exists (select from project_members pm where pm.project_id=p.id and pm.user_id=$2))
          )) order by i.updated_at desc,i.id desc`,
        [workspaceId, userId],
    );
    return itemSummary.array().parse(rows);
}
export function itemScope(item: Item) {
    return {
        workspaceId: item.workspaceId,
        projectId: item.projectId,
        private: item.private,
        authorId: item.ownerId,
    };
}
export async function getItem(
    client: PoolClient,
    userId: string,
    id: string,
    lock = false,
) {
    const { rows } = await client.query<Item>(
        `select ${summary}, i.description, i.anchor_id as "anchorId",
            i.agreement_id as "agreementId", i.candidate_id as "candidateId", i.round_id as "roundId",
            i.accepted_id as "acceptedId", i.delivered_id as "deliveredId", i.published_id as "publishedId"
        from items i where i.id=$1 and i.archived_at is null ${lock ? "for update" : ""}`,
        [id],
    );
    const item = rows[0] ?? notFound();
    await resourceAccess(client, itemScope(item), userId, lock);
    return item;
}
export async function authorizeItem(
    client: PoolClient,
    userId: string,
    id: string,
    lock = false,
) {
    const { rows } = await client.query<{
        workspaceId: string;
        projectId: string | null;
        private: boolean;
        authorId: string;
    }>(
        `select workspace_id as "workspaceId",project_id as "projectId", private,owner_id as "authorId" from items where id=$1 and archived_at is null ${lock ? "for share" : ""}`,
        [id],
    );
    await resourceAccess(client, rows[0] ?? notFound(), userId, lock);
}
export async function detail(client: PoolClient, userId: string, id: string) {
    const { anchorId, ...item } = await getItem(client, userId, id);
    const anchor = anchorId
        ? await readAnchor(client, userId, anchorId)
        : { source: null, locatedSource: null, sourceStatus: "none" };
    const delivery = await story.run(client, { itemId: id, userId });
    return itemDetail.parse({
        ...item,
        ...anchor,
        ...delivery,
        sourceHistory:
            anchor.sourceStatus === "hidden" ? [] : delivery?.sourceHistory,
    });
}
export async function addQuestion(
    client: PoolClient,
    item: Pick<Item, "id" | "workspaceId" | "anchorId">,
    authorId: string,
    question: NonNullable<CreateItem["question"]>,
    revision: number,
) {
    const { rows } = await client.query<{ id: string }>(
        `insert into questions(workspace_id,item_id,author_id,respondent_id,body,blocking,anchor_id,item_revision) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [
            item.workspaceId,
            item.id,
            authorId,
            question.respondentId,
            question.body,
            question.blocking,
            item.anchorId,
            revision,
        ],
    );
    return rows[0].id;
}
export async function create(
    client: PoolClient,
    actorId: string,
    input: CreateItem,
) {
    const {
        workspaceId,
        projectId,
        private: personal,
        title,
        description,
        question,
        source,
        operationId,
    } = input;
    const scope = {
        workspaceId,
        projectId,
        private: personal,
        authorId: actorId,
    };
    await resourceAccess(client, scope, actorId, true);
    return applyOnce(
        client,
        { workspaceId, actorId, operationId, command: "item.create" },
        input,
        (id) => authorizeItem(client, actorId, id, true),
        async () => {
            if (question)
                await resourceAccess(
                    client,
                    scope,
                    question.respondentId,
                    true,
                );
            const anchor = source
                ? await createAnchor(client, actorId, scope, source)
                : null;
            const { rows } = await client.query<{
                id: string;
                revision: number;
            }>(
                `insert into items(workspace_id,project_id,owner_id,title,description,private,kind,anchor_id)
                values($1,$2,$3,$4,$5,$6,$7,$8) returning id,revision`,
                [
                    workspaceId,
                    projectId,
                    actorId,
                    title,
                    description,
                    personal,
                    question || source ? "standard" : "quick",
                    anchor,
                ],
            );
            const item = rows[0]!;
            const questionId = question
                ? await addQuestion(
                      client,
                      { workspaceId, id: item.id, anchorId: anchor },
                      actorId,
                      question,
                      item.revision,
                  )
                : undefined;
            await indexItem(client, item.id);
            return { ...item, details: { questionId } };
        },
    );
}
