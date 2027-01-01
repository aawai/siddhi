import type { PoolClient } from "pg";
import {
    attachmentInfo,
    imagePath,
    type AttachmentInfo,
    type AttachmentStart,
} from "../../shared/attachments.ts";
import type { Body, ProseNode } from "../../shared/documents.ts";
import { errorCode } from "../database/storage.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { openDocument } from "../documents/head.ts";
import { getItem } from "../items/store.ts";
import { applyOnce, audit, invalid, notFound, Rejection } from "../write.ts";
import {
    appendPart,
    checkFile,
    checkImage,
    commitFile,
    fileVersion,
    verifyExisting,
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
// A node upload belongs to the run, not the browser session of its issuer.
// The caller has already authorized and locked the item for a run scope.
type Uploader = string | { actorId: string; itemId: string; runId: string };
const personal =
    "not exists(select from execution_outputs o where o.attachment_id=attachments.id)";
async function fileRow(
    client: PoolClient,
    uploader: Uploader,
    id: string,
    writing = false,
) {
    const output = typeof uploader !== "string";
    const actor = output ? uploader.actorId : uploader;
    // Lock the host before the attachment, like execution material validation.
    if (writing && !output) {
        const target = await client.query<Target>(
            `select document_id as "documentId",item_id as "itemId" from attachments where id=$1 and owner_id=$2 and ${personal}`,
            [id, actor],
        );
        await host(client, actor, target.rows[0] ?? notFound(), true);
    }
    const scope = output
        ? `owner_id=$2 and item_id=$3 and exists(select from execution_outputs o where o.attachment_id=attachments.id and o.run_id=$4)`
        : writing
          ? `owner_id=$2 and ${personal}`
          : `(digest is not null or (owner_id=$2 and ${personal}))`;
    const { rows } = await client.query<FileRow>(
        `select ${fields},workspace_id as "workspaceId",expected_digest as "expectedDigest"
from attachments where id=$1 and cancelled_at is null and (digest is not null or generation=(select generation from installation)) and ${scope} ${writing ? "for update" : ""}`,
        output ? [id, actor, uploader.itemId, uploader.runId] : [id, actor],
    );
    const row = rows[0] ?? notFound();
    if (!writing && !output) await host(client, actor, row, false);
    return row;
}
export async function metadata(
    client: PoolClient,
    actor: Uploader,
    id: string,
) {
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
        (digest is not null or (owner_id=$2 and ${personal} and generation=(select generation from installation)))
        order by created_at desc,id desc`,
        [target.documentId ?? target.itemId, actor],
    );
    return attachmentInfo.array().parse(rows);
}
export async function reserveUpload(
    client: PoolClient,
    actor: string,
    workspaceId: string,
    data: AttachmentStart,
) {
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
            return reserveUpload(client, actor, workspaceId, data);
        },
    );
    return metadata(client, actor, result.id);
}
export async function receive(
    db: DatabaseTarget,
    client: PoolClient,
    actor: Uploader,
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
export type UploadTransaction = <T>(
    work: (client: PoolClient, actor: Uploader) => Promise<T>,
) => Promise<T>;

export async function complete(
    db: DatabaseTarget,
    id: string,
    authorize: UploadTransaction,
) {
    const stage = await authorize(async (client, actor) => {
        await retainObjects(client);
        const row = await fileRow(client, actor, id, true);
        if (row.digest) return { completed: info(row) };
        if (row.received !== row.bytes) invalid("附件尚未收完");
        // Once full, appendPart only permits identical replays. Cancellation
        // and concurrent completion can unlink the part, never reuse its ID.
        const path = await partPath(db.root, db.generation, id);
        return { path, row, version: await fileVersion(path) };
    });
    if (stage.completed) return stage.completed;
    const { path, row: pending, version } = stage;
    let hash: string;
    try {
        hash = await checkFile(path, pending.bytes);
        if (pending.expectedDigest && pending.expectedDigest !== hash)
            throw new Rejection(
                422,
                "DIGEST_MISMATCH",
                "文件摘要与预期不符，未发布",
            );
        await checkImage(path, pending.mime);
    } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
        // Cleanup may have won the race before the verifier opened the part.
        return authorize(async (client, actor) => {
            const row = await fileRow(client, actor, id, true);
            if (row.digest) return info(row);
            throw error;
        });
    }
    let existing: string | undefined;
    for (;;) {
        const published = await authorize(async (client, actor) => {
            await retainObjects(client);
            const row = await fileRow(client, actor, id, true);
            if (row.digest) return info(row);
            if (
                row.received !== pending.received ||
                row.bytes !== pending.bytes ||
                row.expectedDigest !== pending.expectedDigest ||
                row.mime !== pending.mime ||
                (await fileVersion(path)) !== version
            )
                invalid("附件已变更，请重新核对");
            if (!(await commitFile(db.root, path, hash, existing))) return null;
            return publish(client, actor, row, hash);
        });
        if (published) return published;
        // A different object appeared at this digest. Drop every lock before
        // its full-file pass, then reauthorize and compare versions again.
        existing = await verifyExisting(db.root, hash, pending.bytes);
    }
}

async function publish(
    client: PoolClient,
    actor: Uploader,
    row: FileRow,
    hash: string,
) {
    const { id } = row;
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
        actorId: typeof actor === "string" ? actor : actor.actorId,
        command: "attachment.complete",
        resourceId: id,
        details: {
            bytes: row.bytes,
            runId: typeof actor === "string" ? undefined : actor.runId,
        },
    });
    return info({ ...row, digest: hash });
}
export async function cancel(client: PoolClient, actor: Uploader, id: string) {
    const file = await fileRow(client, actor, id, true);
    if (file.digest) invalid("无法取消已完成附件");
    await client.query(
        "update attachments set cancelled_at=clock_timestamp() where id=$1",
        [id],
    );
    await audit(client, {
        workspaceId: file.workspaceId,
        actorId: typeof actor === "string" ? actor : actor.actorId,
        command: "attachment.cancel",
        details: typeof actor === "string" ? undefined : { runId: actor.runId },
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
