import type { PoolClient } from "pg";
import {
    attachmentInfo,
    imagePath,
    type AttachmentInfo,
    type AttachmentStart,
} from "../../shared/attachments.ts";
import type { Body, ProseNode } from "../../shared/documents.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { openDocument } from "../documents/head.ts";
import { getItem } from "../items/store.ts";
import { applyOnce, audit, invalid, notFound, Rejection } from "../write.ts";
import {
    appendPart,
    checkFile,
    checkImage,
    commitFile,
    inlineImages,
    partPath,
    retainObjects,
} from "./files.ts";
import { requireCapacity } from "./quota.ts";

type Target = { documentId?: string | null; itemId?: string | null };
type FileRow = AttachmentInfo & {
    workspaceId: string;
    expectedDigest: string | null;
};
const fields = `id,document_id as "documentId",item_id as "itemId",owner_id as "ownerId",name,mime,
    bytes::float8 as bytes,received::float8 as received,digest,to_json(created_at) as "createdAt"`;
function info(row: FileRow) {
    const { workspaceId: _, expectedDigest: __, ...value } = row;
    return attachmentInfo.parse(value);
}
async function host(
    client: PoolClient,
    actor: string,
    target: Target,
    lock: boolean,
) {
    if (target.documentId)
        return (await openDocument(client, actor, target.documentId, lock))
            .workspaceId;
    return (await getItem(client, actor, target.itemId!, lock)).workspaceId;
}
async function fileRow(
    client: PoolClient,
    actor: string,
    id: string,
    writing = false,
) {
    const { rows } = await client.query<FileRow>(
        `select ${fields},workspace_id as "workspaceId",expected_digest as "expectedDigest"
        from attachments where id=$1 and cancelled_at is null and
        (digest is not null or (owner_id=$2 and generation=(select generation from installation))) ${writing ? "for update" : ""}`,
        [id, actor],
    );
    const row = rows[0] ?? notFound();
    if (writing && row.ownerId !== actor) notFound();
    await host(client, actor, row, writing);
    return row;
}
export async function metadata(client: PoolClient, actor: string, id: string) {
    return info(await fileRow(client, actor, id));
}
export async function listFiles(
    client: PoolClient,
    actor: string,
    target: Target,
) {
    await host(client, actor, target, false);
    const { rows } = await client.query<AttachmentInfo>(
        `select ${fields} from attachments
        where ${target.documentId ? "document_id" : "item_id"}=$1 and cancelled_at is null and
        (digest is not null or (owner_id=$2 and generation=(select generation from installation)))
        order by created_at desc,id desc`,
        [target.documentId ?? target.itemId, actor],
    );
    return attachmentInfo.array().parse(rows);
}
export async function begin(
    client: PoolClient,
    actor: string,
    data: AttachmentStart,
) {
    const workspaceId = await host(client, actor, data, false);
    const action = {
        actorId: actor,
        workspaceId,
        command: "attachment.start",
        operationId: data.operationId,
    };
    const result = await applyOnce(
        client,
        action,
        data,
        async (id) => {
            await fileRow(client, actor, id, true);
        },
        async () => {
            await requireCapacity(client, workspaceId, data.bytes);
            await host(client, actor, data, true);
            const { rows } = await client.query<{ id: string }>(
                `insert into attachments(workspace_id,document_id,item_id,owner_id,name,mime,bytes,expected_digest,generation)
          select $1,$2,$3,$4,$5,$6,$7,$8,generation from installation returning id`,
                [
                    workspaceId,
                    data.documentId,
                    data.itemId,
                    actor,
                    data.name,
                    data.mime,
                    data.bytes,
                    data.expectedDigest,
                ],
            );
            return { id: rows[0].id, revision: 1 };
        },
    );
    return metadata(client, actor, result.id);
}
export async function receive(
    db: DatabaseTarget,
    client: PoolClient,
    actor: string,
    id: string,
    offset: number,
    bytes: Buffer,
) {
    await retainObjects(client);
    const row = await fileRow(client, actor, id, true);
    if (row.digest) invalid("附件已经完成，请核对附件清单");
    const path = await partPath(db.root, db.generation, id);
    const received = await appendPart(
        path,
        row.received,
        row.bytes,
        offset,
        bytes,
    );
    await client.query(
        "update attachments set received=$2,updated_at=clock_timestamp() where id=$1 and (received<>$2 or updated_at<now()-interval '5 minutes')",
        [id, received],
    );
    return { received };
}
export async function complete(
    db: DatabaseTarget,
    client: PoolClient,
    actor: string,
    id: string,
) {
    await retainObjects(client);
    const row = await fileRow(client, actor, id, true);
    if (row.digest) return info(row);
    if (row.received !== row.bytes) invalid("附件尚未收完");
    const path = await partPath(db.root, db.generation, id);
    const hash = await checkFile(path, row.bytes);
    if (row.expectedDigest && row.expectedDigest !== hash)
        throw new Rejection(
            422,
            "DIGEST_MISMATCH",
            "文件摘要与预期不符，未发布",
        );
    await checkImage(path, row.mime);
    await commitFile(db.root, path, hash, row.bytes);
    await client.query(
        "insert into storage_objects(digest,bytes) values($1,$2) on conflict(digest) do nothing",
        [hash, row.bytes],
    );
    await client.query(
        "update attachments set digest=$2,completed_at=clock_timestamp(),updated_at=clock_timestamp() where id=$1",
        [id, hash],
    );
    await audit(client, {
        workspaceId: row.workspaceId,
        actorId: actor,
        command: "attachment.complete",
        resourceId: id,
        details: { bytes: row.bytes },
    });
    return info({ ...row, digest: hash });
}
export async function cancel(client: PoolClient, actor: string, id: string) {
    const file = await fileRow(client, actor, id, true);
    if (file.digest) invalid("无法取消已完成附件");
    await client.query(
        "update attachments set cancelled_at=clock_timestamp() where id=$1",
        [id],
    );
    await audit(client, {
        workspaceId: file.workspaceId,
        actorId: actor,
        command: "attachment.cancel",
        resourceId: id,
    });
}

export async function bindImages(
    client: PoolClient,
    documentId: string,
    revision: number,
    body: Body,
) {
    const ids = new Set<string>();
    function collect(node: ProseNode) {
        if (node.type === "image") {
            const file =
                typeof node.attrs?.src === "string" &&
                imagePath.exec(node.attrs.src);
            if (!file) invalid("图片地址不符合要求");
            ids.add(file[1]);
        }
        node.content?.forEach(collect);
    }
    collect(body);
    if (!ids.size) return;
    const { rowCount } = await client.query(
        `insert into document_attachments(document_id,revision,attachment_id)
        select document_id,$2,id from attachments where document_id=$1 and id=any($3::uuid[])
        and digest is not null and mime=any($4::text[])`,
        [documentId, revision, [...ids], [...inlineImages]],
    );
    if (rowCount !== ids.size)
        invalid("请先上传本篇文档的图片，不能引用其他文档或未完成的附件");
}
