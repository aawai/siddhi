import type { PoolClient } from "pg";
import { createDocument, type Block } from "../../shared/documents.ts";
import { legacySource, type LegacySource } from "../../shared/team.ts";
import { provenance } from "../../shared/imports.ts";
import { authorizeDocument } from "../documents/anchors.ts";
import { create as createDocumentRecord } from "../documents/store.ts";
import { authorizeItem, create as createItem } from "../items/store.ts";
import { invalid } from "../write.ts";

type Destination = {
    workspaceId: string;
    projectId: string | null;
    private: boolean;
    respondentId: string;
};

// Limit only display fields. Do not cut a surrogate pair, or reuse this
// derivative as the archived snapshot or as its integrity check.
function label(text: string, length: number) {
    return text
        .trim()
        .slice(0, length)
        .replace(/\p{Cs}$/u, "")
        .trimEnd();
}
export async function persist(
    client: PoolClient,
    actorId: string,
    destination: Destination,
    title: string,
    source: LegacySource,
) {
    const { respondentId, ...scope } = destination;
    if (!legacySource.safeParse(source).success)
        invalid("来源、条目或历史证据超出导入限制，请分批导出");
    const { rows: ids } = await client.query<{
        block: string;
        operation: string;
    }>(
        "select uuidv7() as block,uuidv7() as operation from generate_series(0,$1::int)",
        [source.entries.length],
    );
    const content: Block[] = source.entries.map((entry, i) => ({
        type: "paragraph",
        attrs: { blockId: ids[i].block },
        content: [
            {
                type: "text",
                text:
                    entry.state === "withdrawn"
                        ? `已撤下 · ${entry.externalId}（历史记录见来源）`
                        : entry.snapshot,
            },
        ],
    }));
    const data = createDocument.parse({
        ...scope,
        title: label(title, 120),
        operationId: ids[source.entries.length].operation,
        body: { type: "doc", content },
    });
    const doc = await createDocumentRecord(client, actorId, data);
    const { rows } = await client.query<{ id: string }>(
        `insert into import_sources(workspace_id,document_id,revision,source,external_id,source_revision,author_id)
        values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [
            scope.workspaceId,
            doc.id,
            doc.revision,
            source.source,
            source.externalId,
            source.sourceRevision,
            actorId,
        ],
    );
    for (const [i, entry] of source.entries.entries()) {
        let itemId: string | null = null;
        if (entry.state !== "withdrawn") {
            const quote = label(entry.snapshot, 4096);
            const start = entry.snapshot.indexOf(quote);
            const item = await createItem(client, actorId, {
                ...scope,
                operationId: ids[i].operation,
                title: label(
                    source.source === "searcher"
                        ? `${title} · 资料复核`
                        : `${entry.externalId} · ${quote.split(/\r?\n/, 1)[0].replace(/^标题：\s*/, "")}`,
                    300,
                ),
                description: "历史记录，未核验。请对照原文重新澄清。",
                question: {
                    body: entry.snapshot.trim(),
                    respondentId,
                    blocking: true,
                },
                source: {
                    documentId: doc.id,
                    revision: doc.revision,
                    blockId: ids[i].block,
                    start,
                    end: start + quote.length,
                    quote,
                },
            });
            itemId = item.id;
        }
        await client.query(
            `insert into import_entries(workspace_id,source_id,item_id,external_id,snapshot,digest,state,evidence)
            values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
            [
                scope.workspaceId,
                rows[0].id,
                itemId,
                entry.externalId,
                entry.snapshot,
                entry.digest,
                entry.state,
                JSON.stringify(entry.evidence),
            ],
        );
    }
    return { id: doc.id, revision: doc.revision };
}

export async function history(
    client: PoolClient,
    actorId: string,
    id: string,
    byItem: boolean,
) {
    if (byItem) await authorizeItem(client, actorId, id);
    else await authorizeDocument(client, actorId, id);
    const { rows } = await client.query<{
        documentId: string;
        source: string;
        externalId: string;
        sourceRevision: string;
        revision: number;
        id: string;
    }>(
        `select s.id,s.document_id as "documentId",s.revision,s.source,s.external_id as "externalId",s.source_revision as "sourceRevision"
        from import_sources s where ${byItem ? "exists (select from import_entries e where e.source_id=s.id and e.item_id=$1)" : "s.document_id=$1"}`,
        [id],
    );
    if (!rows.length) return null;
    const { id: sourceId, ...source } = rows[0];
    if (byItem) await authorizeDocument(client, actorId, source.documentId);
    const { rows: entries } = await client.query(
        `select e.external_id as "externalId",e.snapshot,e.digest,e.state,e.evidence,e.item_id as "itemId"
        from import_entries e left join items i on i.id=e.item_id
        where e.source_id=$1 and ($2::uuid is null or e.item_id=$2) and (e.item_id is null or (
          i.archived_at is null and (not i.private or i.owner_id=$3) and (i.project_id is null or exists (
            select from projects p where p.id=i.project_id and p.archived_at is null and (not p.private or exists (
              select from project_members pm where pm.project_id=p.id and pm.user_id=$3)))))) order by e.id`,
        [sourceId, byItem ? id : null, actorId],
    );
    return provenance.parse({ ...source, entries });
}
