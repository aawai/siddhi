import type { PoolClient } from "pg";
import type { ItemDetail } from "../../shared/items.ts";
import type { Item } from "../items/store.ts";
import { fingerprint, invalid, notFound, sha256 } from "../write.ts";

export type Materials = Pick<
    ItemDetail["candidates"][number],
    "attachmentIds" | "sources"
> & { gitRevisionId?: string };

export async function prepareMaterials(
    client: PoolClient,
    item: Item,
    body: string,
    { attachmentIds = [], sources = [], gitRevisionId }: Materials,
) {
    // The candidate ID freezes the entire manifest. For detecting unchanged
    // returns use content, not upload IDs, display order or unversioned URLs.
    const content = new Set<string>();
    if (gitRevisionId) {
        const { rows } = await client.query<{
            baseline: string;
            digest: string;
        }>(
            "select baseline,digest from git_revisions where item_id=$1 and id=$2 for share",
            [item.id, gitRevisionId],
        );
        const git = rows[0] ?? notFound();
        content.add("git:" + git.baseline + ":" + git.digest);
    }
    if (attachmentIds.length) {
        if (new Set(attachmentIds).size !== attachmentIds.length)
            invalid("附件不能重复");
        const files = await client.query<{ digest: string }>(
            `select digest from attachments where item_id=$1 and id=any($2::uuid[]) and completed_at is not null for share`,
            [item.id, attachmentIds],
        );
        if (files.rowCount !== attachmentIds.length) notFound();
        for (const file of files.rows) content.add("file:" + file.digest);
    }
    const seen = new Set<string>();
    for (const source of sources) {
        const key =
            source.kind === "document"
                ? source.documentId
                : new URL(source.url).href;
        if (seen.has(key)) invalid("每个来源只能选择一个版本");
        seen.add(key);
        if (source.kind === "link" && source.version)
            content.add("link:" + JSON.stringify([key, source.version]));
    }
    const documents = sources.filter((s) => s.kind === "document");
    if (documents.length) {
        // Item access already holds the membership and project locks. Exact
        // scope equality keeps this readable for every subsequent item reader.
        const revisions = await client.query<{
            digest: string;
            expected: string;
        }>(
            `select r.digest,s.digest as expected from jsonb_to_recordset($1::jsonb) s("documentId" uuid,revision int,digest text)
             join documents d on d.id=s."documentId" join document_revisions r on r.document_id=d.id and r.revision=s.revision
             where d.workspace_id=$2 and d.project_id is not distinct from $3::uuid and d.private=$4
               and (not d.private or d.author_id=$5) for share of d,r`,
            [
                JSON.stringify(documents),
                item.workspaceId,
                item.projectId,
                item.private,
                item.ownerId,
            ],
        );
        if (revisions.rowCount !== documents.length) notFound();
        for (const row of revisions.rows) {
            if (row.digest !== row.expected)
                invalid("文档修订摘要不符，请重新核对来源");
            content.add("document:" + row.digest);
        }
    }
    return {
        attachmentIds,
        sources,
        gitRevisionId: gitRevisionId ?? null,
        digest: content.size
            ? fingerprint({ body, materials: [...content].sort() })
            : sha256(body),
    };
}

export async function bindMaterials(
    client: PoolClient,
    item: Item,
    {
        attachmentIds,
        sources,
    }: Required<Pick<Materials, "attachmentIds" | "sources">>,
) {
    if (attachmentIds.length)
        await client.query(
            `insert into candidate_materials(item_id,candidate_id,attachment_id) select $1,$2,unnest($3::uuid[])`,
            [item.id, item.candidateId, attachmentIds],
        );
    if (sources.length)
        await client.query(
            `insert into candidate_sources(workspace_id,item_id,candidate_id,ordinal,document_id,revision,url,version)
        select $1,$2,$3,ordinality-1,(s->>'documentId')::uuid,(s->>'revision')::int,s->>'url',s->>'version'
        from jsonb_array_elements($4::jsonb) with ordinality input(s,ordinality)`,
            [
                item.workspaceId,
                item.id,
                item.candidateId,
                JSON.stringify(sources),
            ],
        );
}
