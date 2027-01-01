import { useId, useLayoutEffect, useRef, useState } from "react";
import { Download, FileCode2 } from "lucide-react";
import { type Editor, editorViewCtx } from "@milkdown/kit/core";
import { closeHistory } from "@milkdown/kit/prose/history";
import { Selection, TextSelection } from "@milkdown/kit/prose/state";
import type { Node } from "@milkdown/kit/prose/model";
import {
    attachmentList,
    attachmentPath,
} from "../../../../shared/attachments.ts";
import { maxRequestBytes, tooLarge } from "../../../../shared/http.ts";
import { useLogin } from "../../identity/session.tsx";
import { message } from "../../api.ts";
import { Notice } from "../../ui.tsx";
import { markdown, parse, unsupported } from "./markdown.ts";
import { raster } from "./rich-tools.tsx";

function images(doc: Node) {
    const paths = new Set<string>();
    doc.descendants((node) => {
        if (node.type.name === "image") paths.add(node.attrs.src);
    });
    return paths;
}

// Replacing the entire document normally sends the caret to its end. Track
// selections within an untouched block by identity, even across reordering.
function remap(selection: Selection, next: Node) {
    const { $from, $to } = selection;
    if (
        selection instanceof TextSelection &&
        $from.depth &&
        $from.index(0) === $to.index(0)
    ) {
        const block = $from.node(1);
        let offset: number | undefined;
        next.forEach((node, pos) => {
            if (node.attrs.blockId === block.attrs.blockId && node.eq(block))
                offset = pos - $from.before(1);
        });
        if (offset !== undefined)
            return TextSelection.create(
                next,
                selection.anchor + offset,
                selection.head + offset,
            );
    }
    return Selection.atStart(next);
}

type Props = {
    editor: Editor;
    name?: string;
    documentId?: string;
    readOnly?: boolean;
    verifyAccess: (signal: AbortSignal) => Promise<void>;
    accessError: (reason: unknown, host: boolean) => void;
    onSourceOpen: (open: boolean) => void;
};
export function MarkdownSource({
    editor,
    name,
    documentId,
    readOnly,
    verifyAccess,
    accessError,
    onSourceOpen,
}: Props) {
    const title = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const field = useRef<HTMLTextAreaElement>(null);
    const original = useRef("");
    const request = useRef<AbortController | null>(null);
    const [error, setError] = useState("");
    const [pending, setPending] = useState(false);
    const [lossy, setLossy] = useState(false);
    const { ctx } = editor;
    const { api } = useLogin();
    const view = ctx.get(editorViewCtx);
    useLayoutEffect(
        () => () => request.current?.abort(),
        [api, documentId, readOnly],
    );
    function open() {
        if (view.composing) return;
        request.current?.abort();
        setPending(false);
        setError("");
        setLossy(false);
        try {
            original.current = markdown(ctx, view.state.doc);
        } catch {
            original.current = "";
            setLossy(true);
            setError(
                "当前格式无法完整导出为 Markdown。请检查嵌套样式与链接，正文未更改。",
            );
        }
        field.current!.value = original.current;
        dialog.current!.showModal();
        if (!readOnly) onSourceOpen(true);
        field.current!.focus();
    }
    function begin() {
        setError("");
        setPending(true);
        const controller = new AbortController();
        request.current = controller;
        return controller.signal;
    }
    async function load(file: File) {
        if (file.size > maxRequestBytes) return setError(tooLarge);
        if (!/\.(?:md|markdown)$/i.test(file.name))
            return setError("请选择 .md 或 .markdown 文件。");
        const signal = begin();
        try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(
                await file.arrayBuffer(),
            );
            if (!signal.aborted) field.current!.value = text;
        } catch {
            if (!signal.aborted)
                setError("无法读取文件，请使用 UTF-8 编码的 Markdown。");
        } finally {
            if (!signal.aborted) setPending(false);
        }
    }
    async function apply() {
        if (readOnly || pending || lossy) return;
        const source = field.current!.value;
        if (source !== original.current) {
            if (source.length > maxRequestBytes) return setError(tooLarge);
            const { doc, selection } = view.state;
            let next: Node;
            try {
                next = parse(ctx, doc, source);
                if (
                    new TextEncoder().encode(JSON.stringify(next)).length >
                    maxRequestBytes
                )
                    return setError(tooLarge);
            } catch (reason) {
                setError(
                    reason instanceof Error && reason.message === unsupported
                        ? unsupported
                        : "无法解析这段 Markdown。请检查格式后重试，正文未更改。",
                );
                return;
            }
            const added = images(next);
            if (added.size) {
                for (const path of images(doc)) added.delete(path);
            }
            if (added.size) {
                if (!documentId)
                    return setError("请先保存文档，再上传并插入图片。");
                const signal = begin();
                try {
                    const { files } = await api.get(
                        `/documents/${documentId}/attachments`,
                        attachmentList,
                        signal,
                    );
                    if (signal.aborted) return;
                    for (const file of files)
                        if (
                            file.documentId === documentId &&
                            file.digest &&
                            raster.includes(file.mime)
                        )
                            added.delete(attachmentPath(file.id));
                    if (added.size)
                        return setError(
                            "只支持本文档已上传的图片，请检查图片地址。",
                        );
                } catch (reason) {
                    if (!signal.aborted) {
                        accessError(reason, true);
                        setError(message(reason));
                    }
                    return;
                } finally {
                    if (!signal.aborted) setPending(false);
                }
            }
            if (
                view.isDestroyed ||
                !view.editable ||
                !dialog.current?.open ||
                view.state.doc !== doc
            )
                return setError("正文已变化，请重新打开 Markdown。");
            if (!next.eq(doc)) {
                const tr = view.state.tr.replaceWith(
                    0,
                    doc.content.size,
                    next.content,
                );
                view.dispatch(
                    closeHistory(tr.setSelection(remap(selection, tr.doc))),
                );
                view.dispatch(closeHistory(view.state.tr));
            }
        }
        dialog.current!.close();
        view.focus();
    }
    async function download() {
        const signal = begin();
        try {
            await verifyAccess(signal);
        } catch {
            if (!signal.aborted)
                setError(
                    "暂时无法核对文档权限，未下载。源码已保留，请检查连接后重试。",
                );
            return;
        } finally {
            if (!signal.aborted) setPending(false);
        }
        if (signal.aborted || !dialog.current?.open) return;
        const link = document.createElement("a");
        const url = URL.createObjectURL(
            new Blob([field.current!.value], {
                type: "text/markdown;charset=utf-8",
            }),
        );
        link.href = url;
        const label =
            name?.trim() ||
            view.state.doc.firstChild?.textContent.trim() ||
            documentId ||
            "未命名文档";
        link.download =
            Array.from(label.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_"))
                .slice(0, 60)
                .join("")
                .replace(/\.md$/i, "") + ".md";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    return (
        <>
            <button
                className="quiet source-toggle"
                type="button"
                onClick={open}
                aria-haspopup="dialog"
            >
                <FileCode2 aria-hidden="true" />
                Markdown
            </button>
            <dialog
                ref={dialog}
                aria-labelledby={title}
                className="source-dialog"
                onClose={(event) => {
                    if (event.currentTarget.open) return;
                    request.current?.abort();
                    if (!readOnly) onSourceOpen(false);
                }}
            >
                <div className="stack">
                    <h2 id={title}>Markdown 源码</h2>
                    {!readOnly && !lossy && (
                        <label>
                            导入 Markdown 文件
                            <input
                                type="file"
                                accept=".md,.markdown"
                                disabled={pending}
                                onChange={(event) => {
                                    const file = event.currentTarget.files?.[0];
                                    event.currentTarget.value = "";
                                    if (file) void load(file);
                                }}
                            />
                            <span className="meta">
                                应用后将替换正文，可撤销。图片需来自本文档附件。
                            </span>
                        </label>
                    )}
                    <textarea
                        hidden={lossy}
                        ref={field}
                        aria-label="Markdown 源码"
                        readOnly={readOnly || pending}
                        spellCheck={false}
                        placeholder="输入或粘贴 Markdown"
                    />
                    {error && <Notice>{error}</Notice>}
                    <div className="row wrap">
                        {!lossy && (
                            <button
                                type="button"
                                className="quiet"
                                onClick={() => void download()}
                                disabled={pending}
                            >
                                <Download aria-hidden="true" />
                                下载 .md
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => dialog.current!.close()}
                        >
                            {readOnly || lossy ? "关闭" : "取消"}
                        </button>
                        {!readOnly && !lossy && (
                            <button
                                type="button"
                                className="primary"
                                disabled={pending}
                                onClick={() => void apply()}
                            >
                                应用到正文
                            </button>
                        )}
                    </div>
                </div>
            </dialog>
        </>
    );
}
