import {
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import {
    Bold,
    Code,
    Download,
    FileCode2,
    Heading2,
    Italic,
    List,
    ListOrdered,
    Quote,
    Redo2,
    Undo2,
    X,
} from "lucide-react";
import {
    commandsCtx,
    defaultValueCtx,
    Editor,
    editorViewCtx,
    editorViewOptionsCtx,
    rootCtx,
} from "@milkdown/kit/core";
import {
    history,
    redoCommand,
    undoCommand,
} from "@milkdown/kit/plugin/history";
import {
    getCommonmarkFormat,
    toggleBlockquoteCommand,
    toggleBulletListCommand,
    toggleEmphasisCommand,
    toggleInlineCodeCommand,
    toggleOrderedListCommand,
    toggleStrongCommand,
    wrapInHeadingCommand,
} from "@milkdown/kit/preset/commonmark";
import {
    closeHistory,
    redoDepth,
    undoDepth,
} from "@milkdown/kit/prose/history";
import { Plugin, Selection } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";
import type { Body, Source } from "../../../shared/documents.ts";
import { bodyFrom, identities } from "./editor/blocks.ts";
import { clipboard } from "./editor/clipboard.ts";
import {
    configure,
    markdown,
    parse,
    preset,
    unsupported,
} from "./editor/markdown.ts";
import { reveal, selectedText } from "./editor/selection.ts";
import { analyzeDocument } from "./editor/navigation/editor-content.ts";
import { Navigation } from "./editor/navigation/panel.tsx";
import "./editor/style.css";

export type SelectionRange = Pick<
    Source,
    "blockId" | "start" | "end" | "quote"
>;

type Props = {
    initial: Body;
    saved?: Body;
    status: string;
    hint: string;
    readOnly?: boolean;
    focusRange?: SelectionRange | null;
    onChange: (body: Body) => void;
    onSourceOpen: (open: boolean) => void;
    onSelection: (selection: SelectionRange | null) => void;
};

function Toolbar({ editor }: { editor: Editor }) {
    const { ctx } = editor;
    const view = ctx.get(editorViewCtx);
    const format = getCommonmarkFormat(ctx);
    const commands = ctx.get(commandsCtx);
    const tools = [
        {
            icon: Undo2,
            label: "撤销",
            command: undoCommand,
            disabled: !undoDepth(view.state),
        },
        {
            icon: Redo2,
            label: "重做",
            command: redoCommand,
            disabled: !redoDepth(view.state),
        },
        {
            icon: Heading2,
            label: "二级标题",
            active: format.headingLevel === 2,
        },
        {
            icon: Bold,
            label: "加粗",
            command: toggleStrongCommand,
            active: format.strong,
        },
        {
            icon: Italic,
            label: "斜体",
            command: toggleEmphasisCommand,
            active: format.emphasis,
        },
        {
            icon: Code,
            label: "行内代码",
            command: toggleInlineCodeCommand,
            active: format.inlineCode,
        },
        {
            icon: List,
            label: "无序列表",
            command: toggleBulletListCommand,
            active: format.list === "bullet",
        },
        {
            icon: ListOrdered,
            label: "有序列表",
            command: toggleOrderedListCommand,
            active: format.list === "ordered",
        },
        {
            icon: Quote,
            label: "引用",
            command: toggleBlockquoteCommand,
            active: format.blockquote,
        },
    ];
    return tools.map(({ icon: Icon, label, command, disabled, active }) => (
        <button
            key={label}
            type="button"
            className="icon"
            title={label}
            aria-label={label}
            aria-pressed={active}
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
                if (view.composing) return;
                if (command) commands.call(command.key);
                else commands.call(wrapInHeadingCommand.key, active ? 0 : 2);
                view.focus();
            }}
        >
            <Icon aria-hidden="true" />
        </button>
    ));
}

function MarkdownSource({
    editor,
    readOnly,
    onSourceOpen,
}: Pick<Props, "readOnly" | "onSourceOpen"> & { editor: Editor }) {
    const title = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const field = useRef<HTMLTextAreaElement>(null);
    const original = useRef("");
    const [error, setError] = useState("");
    const { ctx } = editor;
    const view = ctx.get(editorViewCtx);
    function open() {
        setError("");
        original.current = markdown(ctx, view.state.doc);
        field.current!.value = original.current;
        dialog.current!.showModal();
        if (!readOnly) onSourceOpen(true);
        field.current!.focus();
    }
    function apply() {
        if (readOnly) return;
        const source = field.current!.value;
        if (source !== original.current) {
            const { doc, tr } = view.state;
            let next;
            try {
                next = parse(ctx, doc, source);
            } catch (reason) {
                setError(
                    reason instanceof Error && reason.message === unsupported
                        ? unsupported
                        : "无法解析这段 Markdown。请检查格式后重试，正文未更改。",
                );
                return;
            }
            if (!next.eq(doc))
                view.dispatch(
                    closeHistory(
                        tr.replaceWith(0, doc.content.size, next.content),
                    ),
                );
        }
        dialog.current!.close();
        view.focus();
    }
    function download() {
        const link = document.createElement("a");
        const url = URL.createObjectURL(
            new Blob([field.current!.value], {
                type: "text/markdown;charset=utf-8",
            }),
        );
        link.href = url;
        link.download = "文档.md";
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
                    if (!readOnly && !event.currentTarget.open)
                        onSourceOpen(false);
                }}
            >
                <div className="stack">
                    <h2 id={title}>Markdown 源码</h2>
                    <textarea
                        ref={field}
                        aria-label="Markdown 源码"
                        readOnly={readOnly}
                        spellCheck={false}
                        placeholder="输入或粘贴 Markdown"
                    />
                    {error && (
                        <p role="alert" className="notice">
                            {error}
                        </p>
                    )}
                    <div className="row wrap">
                        <button
                            type="button"
                            className="quiet"
                            onClick={download}
                        >
                            <Download aria-hidden="true" />
                            下载 .md
                        </button>
                        <button
                            type="button"
                            onClick={() => dialog.current!.close()}
                        >
                            {readOnly ? "关闭" : "取消"}
                        </button>
                        {!readOnly && (
                            <button
                                type="button"
                                className="primary"
                                onClick={apply}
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

export function DocumentEditor(props: Props) {
    const { readOnly, focusRange } = props;
    const root = useRef<HTMLDivElement>(null);
    const latest = useRef(props);
    useLayoutEffect(() => {
        latest.current = props;
    });
    const [editor, setEditor] = useState<Editor>();
    const [warning, warn] = useState("");
    const [, refresh] = useState(0);
    useEffect(() => {
        let disposed = false;
        const mount = root.current;
        const instance = Editor.make()
            .config((ctx) => {
                configure(ctx);
                ctx.set(rootCtx, mount);
                ctx.set(defaultValueCtx, {
                    type: "json",
                    value: latest.current.initial,
                });
                ctx.set(editorViewOptionsCtx, {
                    editable: () => !latest.current.readOnly,
                    attributes: {
                        "aria-label": "文档正文",
                        spellcheck: "false",
                    },
                    handleDOMEvents: clipboard(warn),
                    // Chrome can reset the DOM selection on focus. Make an
                    // explicit jump authoritative even in that same event turn.
                    handleKeyDown(view, event) {
                        if (
                            !(event.ctrlKey || event.metaKey) ||
                            event.altKey ||
                            event.shiftKey ||
                            view.composing ||
                            event.isComposing
                        )
                            return false;
                        const { doc, tr } = view.state;
                        if (event.key !== "Home" && event.key !== "End")
                            return false;
                        const selection =
                            event.key === "Home"
                                ? Selection.atStart(doc)
                                : Selection.atEnd(doc);
                        view.dispatch(
                            tr.setSelection(selection).scrollIntoView(),
                        );
                        return true;
                    },
                });
            })
            .use(preset)
            .use(history)
            .use($prose(() => identities()))
            .use(
                $prose(
                    () =>
                        new Plugin({
                            filterTransaction: (tr) =>
                                !tr.docChanged || !latest.current.readOnly,
                            view: () => ({
                                update(view, before) {
                                    if (disposed) return;
                                    const { doc, selection } = view.state;
                                    const changed = !before.doc.eq(doc);
                                    if (changed)
                                        latest.current.onChange(bodyFrom(doc));
                                    if (
                                        changed ||
                                        !before.selection.eq(selection)
                                    )
                                        latest.current.onSelection(
                                            selectedText(selection),
                                        );
                                    if (view.state !== before)
                                        refresh((n) => n + 1);
                                },
                            }),
                        }),
                ),
            );
        void instance.create().then(
            () => {
                if (disposed) void instance.destroy();
                else setEditor(instance);
            },
            () => {
                if (!disposed)
                    warn("无法打开此版本的正文。请重新加载或查看其他修订。");
            },
        );
        return () => {
            disposed = true;
            if (instance.status === "Created") void instance.destroy();
        };
    }, []);
    useLayoutEffect(() => {
        editor?.ctx.get(editorViewCtx).setProps({
            editable: () => !readOnly,
            attributes: {
                "aria-label": "文档正文",
                "aria-readonly": String(!!readOnly),
                spellcheck: "false",
            },
        });
    }, [editor, readOnly]);
    useLayoutEffect(() => {
        if (!editor || !props.saved || readOnly) return;
        const view = editor.ctx.get(editorViewCtx);
        view.dispatch(
            closeHistory(view.state.tr).setMeta("savedBody", props.saved),
        );
    }, [editor, props.saved, readOnly]);
    useEffect(() => {
        if (editor && focusRange)
            reveal(editor.ctx.get(editorViewCtx), focusRange);
    }, [editor, focusRange]);
    const view = editor?.ctx.get(editorViewCtx);
    const doc = view?.state.doc;
    const stats = useMemo(
        () => (doc ? analyzeDocument(doc) : undefined),
        [doc],
    );
    return (
        <>
            <div className="document-editor">
                <div
                    className="document-tools"
                    role="group"
                    aria-label="文档工具"
                >
                    {editor && !readOnly && <Toolbar editor={editor} />}
                    {view && stats && (
                        <Navigation view={view} outline={stats.outline} />
                    )}
                    {editor && (
                        <MarkdownSource
                            editor={editor}
                            readOnly={readOnly}
                            onSourceOpen={props.onSourceOpen}
                        />
                    )}
                </div>
                {warning && (
                    <div role="alert" className="notice row between">
                        {warning}
                        <button
                            type="button"
                            className="icon"
                            aria-label="关闭提示"
                            onClick={() => warn("")}
                        >
                            <X />
                        </button>
                    </div>
                )}
                <div ref={root} />
            </div>
            <footer className="row between meta doc-status">
                <span>{props.hint}</span>
                <span className="row">
                    {stats && (
                        <span
                            title={"约 " + stats.readingMinutes + " 分钟阅读"}
                        >
                            {stats.wordCount} 字
                        </span>
                    )}
                    <span role="status">{props.status}</span>
                </span>
            </footer>
        </>
    );
}
