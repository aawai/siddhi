import { useLayoutEffect, useRef, useState } from "react";
import { ImagePlus, SquareCode, Table2 } from "lucide-react";
import { commandsCtx, type Editor, editorViewCtx } from "@milkdown/kit/core";
import {
    addRowAfterCommand,
    createTable,
    exitTable,
} from "@milkdown/kit/preset/gfm";
import { closeHistory } from "@milkdown/kit/prose/history";
import { Selection } from "@milkdown/kit/prose/state";
import {
    addColumnAfter,
    deleteColumn,
    deleteRow,
    deleteTable,
    isInTable,
    selectedRect,
} from "@milkdown/kit/prose/tables";
import { attachmentPath } from "../../../../shared/attachments.ts";
import { uploadFile } from "../../attachments/upload.ts";
import { message } from "../../api.ts";
import { useLogin } from "../../identity/session.tsx";
import { Dialog, Notice } from "../../ui.tsx";

export const raster = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function ImageDialog({
    editor,
    documentId,
    accessError,
    close,
}: {
    editor: Editor;
    documentId: string;
    accessError: (reason: unknown, host: boolean) => void;
    close: () => void;
}) {
    const { api } = useLogin();
    const request = useRef<AbortController | null>(null);
    const [error, setError] = useState("");
    const [progress, setProgress] = useState<number>();
    const busy = progress !== undefined;
    useLayoutEffect(() => () => request.current?.abort(), [documentId, api]);
    async function insert(data: FormData) {
        if (busy) return;
        const file = data.get("image");
        const alt = String(data.get("alt")).trim();
        if (
            !(file instanceof File) ||
            !file.size ||
            !raster.includes(file.type)
        )
            return setError("请选择非空的 PNG、JPEG、GIF 或 WebP 图片。");
        if (!alt) return setError("请填写图片说明。");
        const view = editor.ctx.get(editorViewCtx);
        const { doc, selection } = view.state;
        const controller = new AbortController();
        request.current = controller;
        setProgress(0);
        setError("");
        try {
            const info = await uploadFile(
                api,
                { documentId },
                file,
                (sent: number) =>
                    setProgress(Math.floor((100 * sent) / file.size)),
                controller.signal,
            );
            if (controller.signal.aborted || view.isDestroyed) return;
            if (
                info.documentId !== documentId ||
                !info.digest ||
                !raster.includes(info.mime)
            )
                return setError("附件未通过图片校验，请重新选择。");
            if (
                !view.editable ||
                view.composing ||
                view.state.doc !== doc ||
                !selection.eq(view.state.selection)
            )
                return setError(
                    "正文或选区已改变。请关闭窗口，重新选择插入位置。",
                );
            const image = view.state.schema.node("image", {
                src: attachmentPath(info.id),
                alt,
            });
            view.dispatch(
                closeHistory(
                    view.state.tr.replaceSelectionWith(image, false),
                ).scrollIntoView(),
            );
            close();
            view.focus();
        } catch (reason) {
            if (!controller.signal.aborted) {
                accessError(reason, false);
                setError(message(reason));
            }
        } finally {
            if (!controller.signal.aborted) setProgress(undefined);
        }
    }
    return (
        <Dialog title="插入图片" onClose={close}>
            <form
                className="stack"
                onSubmit={(event) => {
                    event.preventDefault();
                    void insert(new FormData(event.currentTarget));
                }}
            >
                <label>
                    图片文件
                    <input
                        type="file"
                        name="image"
                        required
                        disabled={busy}
                        accept={raster.join(",")}
                    />
                </label>
                <label>
                    图片说明
                    <input
                        name="alt"
                        required
                        disabled={busy}
                        placeholder="简要描述图片内容，供读屏使用"
                    />
                </label>
                {error && <Notice>{error}</Notice>}
                {busy && <span role="status">已上传 {progress}%</span>}
                <button className="primary" disabled={busy} type="submit">
                    上传并插入
                </button>
            </form>
        </Dialog>
    );
}

export function RichTools({
    onDialog,
    editor,
    documentId,
    accessError,
}: {
    editor: Editor;
    documentId?: string;
    onDialog: (open: boolean) => void;
    accessError: (reason: unknown, host: boolean) => void;
}) {
    const { ctx } = editor;
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { selection, schema } = state;
    const { $from } = selection;
    const code = $from.parent.type.name === "code_block";
    const table = isInTable(state) ? selectedRect(state) : undefined;
    const [dialog, setDialog] = useState<
        "image" | { node: typeof state.doc; pos: number }
    >();
    function closeDialog() {
        setDialog(undefined);
        onDialog(false);
    }
    const [hasMeta, setHasMeta] = useState(false);
    function run(action: () => void) {
        if (view.composing || !view.editable) return;
        view.dispatch(closeHistory(view.state.tr));
        action();
        view.focus();
    }
    // Insert after the current block, not over a selection containing marks or images.
    function insert(kind: "table" | "code_block" | "paragraph") {
        const node =
            kind === "table" ? createTable(ctx, 3, 3) : schema.node(kind);
        const block = $from.depth ? $from.node(1) : null;
        const replace = block?.type.name === "paragraph" && !block.content.size;
        const from = block
            ? replace
                ? $from.before(1)
                : $from.after(1)
            : selection.to;
        const tr = view.state.tr.replaceWith(
            from,
            replace ? $from.after(1) : from,
            node,
        );
        view.dispatch(
            tr
                .setSelection(Selection.near(tr.doc.resolve(from + 1)))
                .scrollIntoView(),
        );
    }
    function editTable(action: string) {
        if (!table) return;
        const commands = ctx.get(commandsCtx);
        switch (action) {
            case "row":
                commands.call(addRowAfterCommand.key);
                break;
            case "column":
                addColumnAfter(view.state, view.dispatch);
                break;
            case "remove-row":
                deleteRow(view.state, view.dispatch);
                break;
            case "remove-column":
                deleteColumn(view.state, view.dispatch);
                break;
            case "remove":
                deleteTable(view.state, view.dispatch);
                break;
            case "exit":
                commands.call(exitTable.key);
                break;
            case "left":
            case "center":
            case "right": {
                const tr = view.state.tr;
                for (let i = table.left; i < table.right; i++)
                    tr.setNodeAttribute(
                        table.tableStart + table.map.map[i],
                        "alignment",
                        action,
                    );
                view.dispatch(tr);
            }
        }
    }
    return (
        <>
            <button
                type="button"
                className="icon"
                title="插入表格"
                aria-label="插入表格"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => run(() => insert("table"))}
            >
                <Table2 />
            </button>
            <button
                type="button"
                className="icon"
                title={code ? "编辑代码块" : "插入代码块"}
                aria-label={code ? "编辑代码块" : "插入代码块"}
                aria-pressed={code}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() =>
                    run(() => {
                        if (code) {
                            setHasMeta(!!$from.parent.attrs.meta);
                            onDialog(true);
                            setDialog({
                                node: $from.parent,
                                pos: $from.before(),
                            });
                        } else insert("code_block");
                    })
                }
            >
                <SquareCode />
            </button>
            <button
                type="button"
                className="icon"
                title={documentId ? "插入图片" : "保存文档后可插入图片"}
                aria-label="插入图片"
                disabled={
                    !documentId ||
                    code ||
                    !$from.parent.inlineContent ||
                    !selection.empty
                }
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                    if (!view.composing) {
                        onDialog(true);
                        setDialog("image");
                    }
                }}
            >
                <ImagePlus />
            </button>
            {table && (
                <select
                    className="table-actions"
                    aria-label="表格操作"
                    value=""
                    onChange={(event) => {
                        const action = event.target.value;
                        run(() => editTable(action));
                    }}
                >
                    <option value="" disabled>
                        表格操作
                    </option>
                    <option value="row">在下方插入行</option>
                    <option value="column">在右侧插入列</option>
                    <option value="left">列左对齐</option>
                    <option value="center">列居中</option>
                    <option value="right">列右对齐</option>
                    <option
                        value="remove-row"
                        disabled={
                            !table.top ||
                            table.bottom - table.top >= table.map.height - 1
                        }
                    >
                        删除所选行
                    </option>
                    <option
                        value="remove-column"
                        disabled={table.right - table.left >= table.map.width}
                    >
                        删除所选列
                    </option>
                    <option value="remove">删除表格</option>
                    <option value="exit">在表格后继续</option>
                </select>
            )}
            {code && (
                <button
                    className="quiet"
                    type="button"
                    onClick={() => run(() => insert("paragraph"))}
                >
                    在代码后继续
                </button>
            )}
            {dialog === "image" && documentId && (
                <ImageDialog
                    key={documentId}
                    accessError={accessError}
                    documentId={documentId}
                    editor={editor}
                    close={closeDialog}
                />
            )}
            {dialog && dialog !== "image" && (
                <Dialog title="编辑代码块" onClose={closeDialog}>
                    {state.doc.nodeAt(dialog.pos) !== dialog.node && (
                        <Notice>代码块已变化，请保留输入并重新选择。</Notice>
                    )}
                    <form
                        className="stack"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (
                                view.state.doc.nodeAt(dialog.pos) !==
                                    dialog.node ||
                                !view.editable ||
                                view.composing
                            )
                                return;
                            const data = new FormData(event.currentTarget);
                            const language = String(
                                data.get("language"),
                            ).trim();
                            const meta =
                                String(data.get("meta")).trim() || null;
                            run(() =>
                                view.dispatch(
                                    view.state.tr.setNodeMarkup(
                                        dialog.pos,
                                        undefined,
                                        {
                                            ...dialog.node.attrs,
                                            language,
                                            meta,
                                        },
                                    ),
                                ),
                            );
                            closeDialog();
                        }}
                    >
                        <label>
                            代码语言
                            <input
                                name="language"
                                defaultValue={dialog.node.attrs.language}
                                pattern="\S*"
                                required={hasMeta}
                                placeholder="例如 ts"
                            />
                        </label>
                        <label>
                            附加信息
                            <input
                                name="meta"
                                defaultValue={dialog.node.attrs.meta ?? ""}
                                placeholder="例如 title=example.ts"
                                onChange={(e) =>
                                    setHasMeta(!!e.currentTarget.value.trim())
                                }
                            />
                        </label>
                        <button className="primary" type="submit">
                            应用代码设置
                        </button>
                    </form>
                </Dialog>
            )}
        </>
    );
}
