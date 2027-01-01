import type { PoolClient } from "pg";
import { comments, type Comment, type GraphWrite } from "../../shared/graph.ts";
import type { Source } from "../../shared/documents.ts";
import { readAnchor } from "../documents/anchors.ts";
import { resourceAccess } from "../identity/access.ts";
import { itemScope, type Item } from "../items/store.ts";
import { invalid, notFound } from "../write.ts";

export async function addComment(
    client: PoolClient,
    item: Item,
    actorId: string,
    data: GraphWrite["comment"],
    questionId?: string,
) {
    const { body, parentId, annotation, mentions } = data;
    if (parentId) {
        const parent = await client.query(
            "select from item_comments where item_id=$1 and id=$2",
            [item.id, parentId],
        );
        if (!parent.rowCount) notFound();
    }
    const scope = itemScope(item);
    for (const user of mentions)
        await resourceAccess(client, scope, user, true);
    let anchorId: string | null = null,
        candidateId: string | null = null,
        location = "";
    if (annotation) {
        const { start, end, quote } = annotation;
        let original: string;
        if (annotation.kind === "source") {
            anchorId = item.anchorId;
            if (!anchorId) notFound();
            const { source } = await readAnchor(
                client,
                actorId,
                anchorId,
                true,
            );
            if (!source) notFound();
            if (annotation.revision !== source.revision)
                invalid("原文依据已变化，请重新选取");
            original = source.quote;
        } else {
            candidateId = annotation.candidateId;
            const candidate = await client.query<{ body: string }>(
                "select body from candidates where item_id=$1 and id=$2",
                [item.id, candidateId],
            );
            original = candidate.rows[0]?.body ?? notFound();
        }
        if (original.slice(start, end) !== quote)
            invalid("选区与原文不符，请重新选取");
        // UTF-16 offsets relative to the immutable item selection or candidate.
        location = JSON.stringify({ start, end, quote });
    }
    const { rows } = await client.query<{ id: string }>(
        `insert into item_comments(workspace_id,item_id,parent_id,anchor_id,candidate_id,location,mentions,author_id,body,question_id)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
        [
            item.workspaceId,
            item.id,
            parentId,
            anchorId,
            candidateId,
            location,
            mentions,
            actorId,
            body,
            questionId,
        ],
    );
    return { commentId: rows[0].id };
}

export async function listComments(
    client: PoolClient,
    item: Item,
    actorId: string,
) {
    const { rows } = await client.query<
        Omit<Comment, "annotation"> & {
            anchorId: string | null;
            candidateId: string | null;
            version: number;
            location: { start: number; end: number; quote: string };
        }
    >(
        `select c.id,c.author_id as "authorId",c.body,c.parent_id as "parentId",c.mentions,to_json(c.created_at) as "createdAt",
        c.question_id as "questionId",c.anchor_id as "anchorId",c.candidate_id as "candidateId",v.version,nullif(c.location,'')::jsonb as location
        from item_comments c left join candidates v on v.id=c.candidate_id and v.item_id=c.item_id
        where c.item_id=$1 order by c.id`,
        [item.id],
    );
    const sources = new Map<string, Source | null>();
    const result: Comment[] = [];
    for (const { anchorId, candidateId, version, location, ...entry } of rows) {
        let annotation: Comment["annotation"] = null;
        if (anchorId) {
            if (!sources.has(anchorId))
                sources.set(
                    anchorId,
                    (await readAnchor(client, actorId, anchorId)).source,
                );
            const original = sources.get(anchorId);
            annotation = original
                ? {
                      kind: "source",
                      source: {
                          ...original,
                          quote: location.quote,
                          start: original.start + location.start,
                          end: original.start + location.end,
                      },
                  }
                : { kind: "hidden" };
        } else if (candidateId)
            annotation = {
                kind: "candidate",
                candidateId,
                version,
                ...location,
            };
        result.push({ ...entry, annotation });
    }
    return comments.parse(result);
}
