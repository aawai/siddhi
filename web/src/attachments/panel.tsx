import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Download, Paperclip } from "lucide-react";
import {
    attachmentList,
    attachmentPath,
    storageUsage,
    type AttachmentInfo,
} from "../../../shared/attachments.ts";
import { success, type Workspace } from "../../../shared/identity.ts";
import { message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { useRead, ReadResult } from "../planning/read.tsx";
import { Form, Notice } from "../ui.tsx";
import { uploadFile, type FileTarget } from "./upload.ts";

const mib = 1024 ** 2;
function size(bytes: number) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < mib) return (bytes / 1024).toFixed(1) + " KiB";
    if (bytes < 1024 * mib) return (bytes / mib).toFixed(2) + " MiB";
    return (bytes / (mib * 1024)).toFixed(2) + " GiB";
}
function Preview({
    file,
    onFailure,
}: {
    file: AttachmentInfo;
    onFailure: () => void;
}) {
    const path = attachmentPath(file.id);
    const [show, open] = useState(false);
    const image = [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
    ].includes(file.mime);
    const video = ["video/mp4", "video/webm"].includes(file.mime);
    const audio = [
        "audio/mpeg",
        "audio/wav",
        "audio/x-wav",
        "audio/ogg",
    ].includes(file.mime);
    if (!(image || video || audio)) return null;
    return (
        <details
            onToggle={(e) => open(e.currentTarget.open)}
            onErrorCapture={onFailure}
        >
            <summary>预览</summary>
            {show &&
                (image ? (
                    <img src={path} alt={file.name} loading="lazy" />
                ) : video ? (
                    <video
                        controls
                        preload="metadata"
                        src={path}
                        aria-label={file.name}
                    >
                        <a href={path}>下载视频</a>
                    </video>
                ) : (
                    <audio
                        controls
                        preload="metadata"
                        src={path}
                        aria-label={file.name}
                    />
                ))}
        </details>
    );
}
type Props = FileTarget & {
    readOnly?: boolean;
    accessError?: (reason: unknown, host: boolean) => void;
};
function Files(props: Props & { opened: boolean; generation: number }) {
    const { api } = useLogin();
    const doc = "documentId" in props;
    const id = doc ? props.documentId : props.itemId;
    const files = useRead(
        (doc ? "/documents/" : "/items/") + id + "/attachments",
        attachmentList,
        String(props.generation),
        (reason) => props.accessError?.(reason, true),
    );
    const [error, setError] = useState("");
    const [progress, setProgress] = useState<{
        name: string;
        bytes: number;
        sent: number;
    }>();
    const active = useRef<AbortController | null>(null);
    const [busy, pending] = useState(false);
    useEffect(
        () => () => {
            active.current?.abort();
        },
        [],
    );
    const reload = files.reload;
    useEffect(() => {
        const refresh = (event: Event) => {
            if (event instanceof CustomEvent && event.detail === id) reload();
        };
        window.addEventListener("siddhi:attachment", refresh);
        return () => window.removeEventListener("siddhi:attachment", refresh);
    }, [id, reload]);
    async function upload(
        event: ChangeEvent<HTMLInputElement>,
        resume?: AttachmentInfo,
    ) {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (!file || busy || props.readOnly) return;
        pending(true);
        const controller = new AbortController();
        active.current = controller;
        setError("");
        const update = (sent: number) =>
            setProgress({ name: file.name, bytes: file.size, sent });
        update(0);
        try {
            await uploadFile(
                api,
                doc ? { documentId: id } : { itemId: id },
                file,
                update,
                controller.signal,
                resume,
            );
        } catch (e) {
            if (!controller.signal.aborted) props.accessError?.(e, false);
            setError(
                controller.signal.aborted
                    ? "已暂停。重新选择原文件可核对并继续上传。"
                    : message(e),
            );
            reload();
        } finally {
            active.current = null;
            setProgress(undefined);
            pending(false);
        }
    }
    async function cancel(file: AttachmentInfo) {
        if (
            !window.confirm("放弃未完成的「" + file.name + "」并释放预留空间？")
        )
            return;
        pending(true);
        setError("");
        try {
            await api.post("/attachments/" + file.id + "/cancel", {}, success);
            reload();
        } catch (e) {
            props.accessError?.(e, false);
            setError(message(e));
        } finally {
            pending(false);
        }
    }
    return (
        <div className="stack file-list">
            {!props.readOnly && (
                <label>
                    上传附件
                    <input
                        type="file"
                        disabled={busy}
                        onChange={(e) => void upload(e)}
                    />
                </label>
            )}
            {progress && (
                <div role="status" className="row wrap">
                    <span>
                        {progress.name} · {size(progress.sent)} /{" "}
                        {size(progress.bytes)}
                    </span>
                    <progress
                        value={progress.sent}
                        max={progress.bytes}
                        aria-label="上传进度"
                    />
                    <button
                        type="button"
                        onClick={() => active.current?.abort()}
                    >
                        暂停
                    </button>
                </div>
            )}
            {error && <Notice>{error}</Notice>}
            {props.opened && (
                <ReadResult load={files}>
                    {(data) =>
                        data.files.length ? (
                            data.files.map((f) => (
                                <div className="file-entry" key={f.id}>
                                    <div className="row between wrap">
                                        <strong>{f.name}</strong>
                                        <span className="meta">
                                            {size(f.bytes)}
                                        </span>
                                        {f.digest && (
                                            <a
                                                className="row"
                                                href={
                                                    attachmentPath(f.id) +
                                                    "?download=1"
                                                }
                                                download={f.name}
                                            >
                                                <Download />
                                                下载
                                            </a>
                                        )}
                                    </div>
                                    {f.digest ? (
                                        <>
                                            <p className="meta">
                                                SHA-256 ·{" "}
                                                <code>{f.digest}</code>
                                            </p>
                                            <Preview
                                                file={f}
                                                onFailure={() => {
                                                    setError(
                                                        "无法预览附件，请核对连接和文件格式。",
                                                    );
                                                    reload();
                                                }}
                                            />
                                        </>
                                    ) : (
                                        <>
                                            <p className="meta">
                                                待续传 · 已收到{" "}
                                                {size(f.received)}
                                            </p>
                                            {!props.readOnly && (
                                                <div className="row wrap">
                                                    <label>
                                                        续传 {f.name}
                                                        <input
                                                            type="file"
                                                            disabled={busy}
                                                            onChange={(e) =>
                                                                void upload(
                                                                    e,
                                                                    f,
                                                                )
                                                            }
                                                        />
                                                    </label>
                                                    <button
                                                        type="button"
                                                        className="quiet warn"
                                                        disabled={busy}
                                                        onClick={() =>
                                                            void cancel(f)
                                                        }
                                                    >
                                                        放弃上传
                                                    </button>
                                                </div>
                                            )}
                                        </>
                                    )}
                                </div>
                            ))
                        ) : (
                            <p className="meta">还没有附件。</p>
                        )
                    }
                </ReadResult>
            )}
        </div>
    );
}
export function AttachmentPanel(props: Props) {
    // Keep uploads alive across collapse, never the last authorized listing.
    const [panel, show] = useState({ opened: false, generation: 0 });
    return (
        <details
            className="section attachment-panel"
            onToggle={(e) => {
                if (e.target !== e.currentTarget) return;
                const opened = e.currentTarget.open;
                show(({ generation }) => ({
                    opened,
                    generation: opened ? generation + 1 : generation,
                }));
            }}
        >
            <summary>
                <Paperclip />
                附件
            </summary>
            {panel.generation > 0 && <Files {...props} {...panel} />}
        </details>
    );
}
export function StoragePanel({ workspace }: { workspace: Workspace }) {
    const { api } = useLogin();
    const [notice, setNotice] = useState("");
    const path = "/workspaces/" + workspace.id + "/storage";
    const load = useRead(path, storageUsage, workspace);
    return (
        <section className="section">
            <h2>附件存储</h2>
            <ReadResult load={load}>
                {(usage) => (
                    <div className="stack">
                        <p>
                            空间限额 {size(usage.quota)} · 可见附件{" "}
                            {size(usage.used)} · 我的上传预留{" "}
                            {size(usage.reserved)}
                        </p>
                        {workspace.role === "owner" && (
                            <Form
                                className="row wrap"
                                submit="保存限额"
                                onSubmit={async (data) => {
                                    const quota = Math.round(
                                        Number(data.get("quota")) * mib,
                                    );
                                    await api.post(
                                        path,
                                        { quota },
                                        storageUsage,
                                    );
                                    setNotice("已更新空间限额。");
                                    load.reload();
                                }}
                            >
                                <label>
                                    空间限额（MiB）
                                    <input
                                        required
                                        name="quota"
                                        type="number"
                                        min="0"
                                        step="any"
                                        max={Math.floor(
                                            Number.MAX_SAFE_INTEGER / mib,
                                        )}
                                        defaultValue={usage.quota / mib}
                                    />
                                </label>
                            </Form>
                        )}
                        <p className="meta">
                            限额按所有附件和未完成的上传计算。调低限额不会删除已有文件。
                        </p>
                    </div>
                )}
            </ReadResult>
            {notice && <p role="status">{notice}</p>}
        </section>
    );
}
