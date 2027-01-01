import { Hono } from "hono";
import type { PoolClient } from "pg";
import type { Block, Body } from "../../shared/documents.ts";
import { maxRequestBytes, tooLarge } from "../../shared/http.ts";
import {
    adjudicate,
    suggest,
    suggestionPage,
    suggestionQuery,
    type SuggestionPage,
} from "../../shared/suggestions.ts";
import type { Environment } from "../app.ts";
import { authorized, input, pathId } from "../api.ts";
import { openDocument, staleDocument } from "../documents/head.ts";
import { save } from "../documents/store.ts";
import {
    applyOnce,
    forbidden,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";
import { applyRange, validateRange } from "./range.ts";

export const suggestionRoutes = new Hono<Environment>();
const prefix = "/documents/:id/suggestions";
type Row = SuggestionPage["rows"][number];
const fields = `s.id,json_build_object('documentId',s.document_id,'revision',s.revision,'blockId',s.block_id,
 'start',s.start_offset,'end',s.end_offset,'quote',s.quote) as source,r.digest,s.replacement,s.author_id as "authorId",
 to_json(s.created_at) as "createdAt",s.decision,s.decided_by as "decidedBy",s.decided_revision as "decidedRevision"
 from document_suggestions s join document_revisions r using(document_id,revision)`;

suggestionRoutes.get(prefix, async (c) => {
    const query = suggestionQuery.safeParse(c.req.query());
    if (!query.success) invalid("请选择有效的建议列表");
    const { view, before } = query.data;
    return c.json(
        await authorized(c, async (client, actor) => {
            const id = pathId(c);
            const head = await openDocument(client, actor.id, id);
            const { rows } = await client.query<Row>(
                `select ${fields} where s.document_id=$1 and (s.decision is null)=$2 and ($3::uuid is null or s.id<$3) order by s.id desc limit 31`,
                [id, view === "pending", before],
            );
            const more = rows.length > 30;
            if (more) rows.pop();
            return suggestionPage.parse({
                canDecide: actor.id === head.authorId,
                revision: head.revision,
                rows,
                next: more ? rows.at(-1)!.id : null,
            });
        }),
    );
});

async function authorizeReplay(
    client: PoolClient,
    actorId: string,
    id: string,
    owner: boolean,
) {
    const { rows } = await client.query<{ document_id: string }>(
        "select document_id from document_suggestions where id=$1",
        [id],
    );
    const head = await openDocument(
        client,
        actorId,
        (rows[0] ?? notFound()).document_id,
        true,
    );
    if (owner && head.authorId !== actorId) forbidden();
}

suggestionRoutes.post(prefix, async (c) => {
    const data = await input(c, suggest);
    const { operationId, source, digest, replacement } = data;
    const { documentId, revision, blockId, start, end, quote } = source;
    if (documentId !== pathId(c)) notFound();
    return c.json(
        await authorized(c, async (client, { id: actorId }) => {
            const head = await openDocument(client, actorId, documentId, true);
            const { workspaceId } = head;
            return applyOnce(
                client,
                {
                    actorId,
                    workspaceId,
                    operationId,
                    command: "suggestion.create",
                },
                data,
                (id) => authorizeReplay(client, actorId, id, false),
                async () => {
                    if (head.revision !== revision)
                        return staleDocument(client, documentId);
                    const { rows } = await client.query<{
                        block: Block;
                        digest: string;
                    }>(
                        `select r.digest,r.body->'content'->b.ordinal as block from document_revisions r join document_blocks b using(document_id,revision) where document_id=$1 and revision=$2 and block_id=$3`,
                        [documentId, revision, blockId],
                    );
                    const row = rows[0] ?? notFound();
                    if (digest !== row.digest)
                        return staleDocument(client, documentId);
                    validateRange(row.block, source);
                    const inserted = await client.query<{ id: string }>(
                        `insert into document_suggestions(workspace_id,document_id,revision,block_id,start_offset,end_offset,quote,replacement,author_id) values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
                        [
                            workspaceId,
                            documentId,
                            revision,
                            blockId,
                            start,
                            end,
                            quote,
                            replacement,
                            actorId,
                        ],
                    );
                    return {
                        id: inserted.rows[0].id,
                        revision,
                        details: { documentId, blockId },
                    };
                },
            );
        }),
    );
});

suggestionRoutes.post(prefix + "/decisions", async (c) => {
    const data = await input(c, adjudicate);
    const { operationId, suggestionId, decision } = data;
    const documentId = pathId(c);
    return c.json(
        await authorized(c, async (client, { id: actorId }) => {
            const head = await openDocument(
                client,
                actorId,
                documentId,
                "access",
            );
            if (head.authorId !== actorId) forbidden();
            return applyOnce(
                client,
                {
                    actorId,
                    workspaceId: head.workspaceId,
                    operationId,
                    command: "suggestion.decide",
                },
                { documentId, ...data },
                (id) => authorizeReplay(client, actorId, id, true),
                async () => {
                    // Serialize against both regular saves and other decisions before reading
                    // any version data. Never upgrade a shared document lock.
                    const locked = await client.query<{ revision: number }>(
                        "select revision from documents where id=$1 and author_id=$2 for no key update",
                        [documentId, actorId],
                    );
                    let { revision } = locked.rows[0] ?? notFound();
                    const { rows } = await client.query<Row>(
                        `select ${fields} where s.document_id=$1 and s.id=$2`,
                        [documentId, suggestionId],
                    );
                    const row = rows[0] ?? notFound();
                    if (
                        row.decision ||
                        row.source.revision !== data.revision ||
                        row.digest !== data.digest
                    )
                        throw new Rejection(
                            409,
                            "SUGGESTION_STALE",
                            "建议已处理或依据不符，请刷新建议列表。",
                        );
                    let applied: number | null = null;
                    if (decision === "accept") {
                        const { block, start } = await applyRange(
                            client,
                            row.source,
                            revision,
                            row.replacement,
                        );
                        const current = await client.query<{
                            title: string;
                            body: Body;
                            digest: string;
                            ordinal: number;
                        }>(
                            `select title,body,digest,ordinal from document_revisions join document_blocks using(document_id,revision) where document_id=$1 and revision=$2 and block_id=$3`,
                            [documentId, revision, row.source.blockId],
                        );
                        const { body, title, digest, ordinal } =
                            current.rows[0];
                        body.content[ordinal] = block;
                        const change = {
                            operationId: crypto.randomUUID(),
                            title,
                            body,
                            base: { revision, digest },
                        };
                        if (
                            Buffer.byteLength(JSON.stringify(change)) >
                            maxRequestBytes
                        )
                            throw new Rejection(413, "TOO_LARGE", tooLarge);
                        revision = (
                            await save(client, actorId, documentId, change)
                        ).revision;
                        applied = start;
                    }
                    await client.query(
                        `update document_suggestions set decision=$2,decided_by=$3,decided_revision=$4,applied_offset=$5,decided_at=clock_timestamp() where id=$1`,
                        [suggestionId, decision, actorId, revision, applied],
                    );
                    return {
                        id: suggestionId,
                        revision,
                        details: { documentId, decision },
                    };
                },
            );
        }),
    );
});
