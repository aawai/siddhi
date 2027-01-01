import type { PoolClient } from "pg";
import type {
    CreateDocument,
    DocumentDetail,
    DocumentSummary,
    SaveDocument,
} from "../../shared/documents.ts";
import { plainText } from "../../shared/plain.ts";
import { resourceAccess, workspaceAccess } from "../identity/access.ts";
import { applyOnce, fingerprint, invalid, notFound } from "../write.ts";
import { authorizeDocument } from "./anchors.ts";
import { openDocument, staleDocument } from "./head.ts";
import { bindImages } from "../attachments/store.ts";
import { indexDocument } from "../search/index.ts";
import { permitWrite } from "./reconciliation.ts";

async function appendRevision(
    client: PoolClient,
    workspaceId: string,
    authorId: string,
    id: string,
    revision: number,
    { title, body }: CreateDocument | SaveDocument,
) {
    const ids = body.content.map((block) => block.attrs.blockId);
    if (revision > 1) {
        // Only new IDs need a history lookup. Removing a block retires its ID;
        // reusing it could make a previously deleted selection appear valid.
        const retired = await client.query(
            `select from (
                select unnest($2::uuid[]) as block_id
                except select block_id from document_blocks where document_id=$1 and revision=$3
            ) fresh join document_blocks old using(block_id)
            where old.document_id=$1 limit 1`,
            [id, ids, revision - 1],
        );
        if (retired.rowCount) invalid("已删除的文档块标识不能复用");
    }
    await client.query(
        `insert into document_revisions(workspace_id,document_id,revision,title,body,digest,author_id)
        values($1,$2,$3,$4,$5,$6,$7)`,
        [
            workspaceId,
            id,
            revision,
            title,
            body,
            fingerprint({ title, body }),
            authorId,
        ],
    );
    await client.query(
        `insert into document_blocks(document_id,revision,block_id,ordinal,plain_text)
        select $1,$2,block_id,ordinality-1,plain_text
        from unnest($3::uuid[],$4::text[]) with ordinality as b(block_id,plain_text,ordinality)`,
        [id, revision, ids, body.content.map(plainText)],
    );
    await bindImages(client, id, revision, body);
    await indexDocument(client, id, revision);
    return { id, revision };
}

export function create(
    client: PoolClient,
    actorId: string,
    data: CreateDocument,
    retryToken?: string,
) {
    const { workspaceId, projectId, operationId } = data;
    const action = {
        actorId,
        workspaceId,
        command: "document.create",
        operationId,
    } as const;
    return applyOnce(
        client,
        action,
        data,
        (id) => authorizeDocument(client, actorId, id, true),
        async (digest) => {
            await resourceAccess(
                client,
                { ...data, authorId: actorId },
                actorId,
                true,
            );
            await permitWrite(client, action, projectId, digest, retryToken);
            const { rows } = await client.query<{
                id: string;
                revision: number;
            }>(
                `insert into documents(workspace_id,project_id,author_id,private)
                values($1,$2,$3,$4) returning id,revision`,
                [workspaceId, projectId, actorId, data.private],
            );
            const { id, revision } = rows[0];
            return appendRevision(
                client,
                workspaceId,
                actorId,
                id,
                revision,
                data,
            );
        },
    );
}

export async function save(
    client: PoolClient,
    actorId: string,
    id: string,
    data: SaveDocument,
    retryToken?: string,
) {
    const head = await openDocument(client, actorId, id, "access");
    const { workspaceId } = head;
    const { operationId, base } = data;
    const action = {
        actorId,
        workspaceId,
        command: "document.save",
        operationId,
    } as const;
    return applyOnce(
        client,
        action,
        { id, ...data },
        (resource) => authorizeDocument(client, actorId, resource, true),
        async (digest) => {
            await permitWrite(client, action, id, digest, retryToken);
            // The UPDATE takes the head lock and rechecks the expected revision
            // after a concurrent writer commits. Never upgrade a shared lock.
            const { rows } = await client.query<{ revision: number }>(
                `update documents d set revision=d.revision+1,updated_at=now()
                from document_revisions r
                where d.id=$1 and d.revision=$2::bigint and r.document_id=d.id
                    and r.revision=d.revision and r.digest=$3 returning d.revision`,
                [id, base.revision, base.digest],
            );
            if (!rows[0]) return staleDocument(client, id);
            return appendRevision(
                client,
                workspaceId,
                actorId,
                id,
                rows[0].revision,
                data,
            );
        },
    );
}

export async function list(
    client: PoolClient,
    userId: string,
    workspaceId: string,
) {
    await workspaceAccess(client, workspaceId, userId);
    const { rows } = await client.query<DocumentSummary>(
        `select d.id,d.workspace_id as "workspaceId",d.project_id as "projectId",d.private,
            d.author_id as "authorId",d.revision,to_json(d.updated_at) as "updatedAt",r.title
        from documents d
        join document_revisions r on r.document_id=d.id and r.revision=d.revision
        where d.workspace_id=$1 and (not d.private or d.author_id=$2)
            and (d.project_id is null or exists (
                select from projects p where p.id=d.project_id and p.archived_at is null
                    and (not p.private or exists (
                        select from project_members where project_id=p.id and user_id=$2
                    ))
            ))
        order by d.updated_at desc,d.id desc`,
        [workspaceId, userId],
    );
    return rows;
}

export async function detail(
    client: PoolClient,
    userId: string,
    id: string,
    requested?: number,
): Promise<DocumentDetail> {
    const head = await openDocument(client, userId, id);
    const revision = requested ?? head.revision;
    if (revision > head.revision) notFound();
    const { rows } = await client.query<
        Pick<DocumentDetail, "body" | "digest" | "title" | "updatedAt">
    >(
        `select body,digest,title,to_json(created_at) as "updatedAt" from document_revisions
        where document_id=$1 and revision=$2`,
        [id, revision],
    );
    const version = rows[0] ?? notFound();
    const versions = await client.query<DocumentDetail["versions"][number]>(
        `select revision,title,author_id as "authorId",digest,to_json(created_at) as "createdAt"
        from document_revisions where document_id=$1 order by revision desc`,
        [id],
    );
    return { id, ...head, revision, ...version, versions: versions.rows };
}
