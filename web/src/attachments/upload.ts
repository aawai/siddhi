import { z } from "zod";
import {
    attachmentInfo,
    chunkBytes,
    maxFileBytes,
    type AttachmentInfo,
} from "../../../shared/attachments.ts";
import { ApiError, type ApiClient } from "../api.ts";
import { uuid } from "../uuid.ts";

export type FileTarget = { documentId: string } | { itemId: string };
const progress = z.strictObject({ received: z.int().nonnegative() });
export async function uploadFile(
    api: ApiClient,
    target: FileTarget,
    file: File,
    onProgress?: (sent: number) => void,
    signal?: AbortSignal,
    resume?: AttachmentInfo,
): Promise<AttachmentInfo> {
    if (!file.size || file.size > maxFileBytes)
        throw new ApiError(422, {
            code: "INVALID_FILE",
            message: "请选择非空且不超过 16 GiB 的文件",
            details: {},
        });
    if (
        resume &&
        (resume.name !== file.name.trim() || resume.bytes !== file.size)
    )
        throw new ApiError(409, {
            code: "WRONG_FILE",
            message: "请重新选择上次上传的原始文件",
            details: {},
        });
    const start =
        resume ??
        (await api.post(
            "/attachments",
            {
                ...target,
                operationId: uuid(),
                name: file.name,
                bytes: file.size,
                mime: file.type.toLowerCase() || "application/octet-stream",
            },
            attachmentInfo,
            undefined,
            signal,
        ));
    const path = "/attachments/" + start.id;
    // Revalidate the retained prefix as well as the file name and length. An
    // interrupted upload must never combine content from two different files.
    for (let startAt = 0; startAt < file.size;) {
        const end = Math.min(
            startAt + chunkBytes,
            startAt < start.received ? start.received : file.size,
        );
        const { received } = await api.post(
            path + "/chunks?offset=" + startAt,
            file.slice(startAt, end),
            progress,
            undefined,
            signal,
        );
        if (received < end) throw new Error("INCOMPLETE_UPLOAD");
        startAt = end;
        onProgress?.(end);
    }
    const result = await api.post(
        path + "/complete",
        {},
        attachmentInfo,
        undefined,
        signal ?? AbortSignal.timeout(120000),
    );
    window.dispatchEvent(
        new CustomEvent("siddhi:attachment", {
            detail: start.documentId ?? start.itemId,
        }),
    );
    return result;
}
