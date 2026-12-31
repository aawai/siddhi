import type { PoolClient } from "pg";
import { resourceAccess, type ResourceScope } from "../identity/access.ts";
import { notFound, Rejection } from "../write.ts";

export async function openDocument(
    client: PoolClient,
    userId: string,
    documentId: string,
    lock: boolean | "access" = false,
) {
    const { rows } = await client.query<ResourceScope & { revision: number }>(
        `select workspace_id as "workspaceId",project_id as "projectId",
            private,author_id as "authorId",revision
        from documents where id=$1 ${lock === true ? "for share" : ""}`,
        [documentId],
    );
    const head = rows[0] ?? notFound();
    await resourceAccess(client, head, userId, !!lock);
    return head;
}

export async function staleDocument(
    client: PoolClient,
    documentId: string,
): Promise<never> {
    const { rows } = await client.query<{ revision: number; digest: string }>(
        `select d.revision,r.digest from documents d
        join document_revisions r on r.document_id=d.id and r.revision=d.revision
        where d.id=$1`,
        [documentId],
    );
    throw new Rejection(
        409,
        "DOCUMENT_STALE",
        "文档已更新，请核对最新版本",
        rows[0] ?? notFound(),
    );
}
