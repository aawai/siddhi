import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
    Bold,
    Code,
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
import { toggleMark } from "@milkdown/kit/prose/commands";
import type { EditorView } from "@milkdown/kit/prose/view";
import { Plugin, Selection } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";
import type { Body } from "../../../shared/documents.ts";
import { bodyFrom, identities } from "./editor/blocks.ts";
import { clipboard } from "./editor/clipboard.ts";
import { configure, preset } from "./editor/markdown.ts";
import { goToNextCell, isInTable } from "@milkdown/kit/prose/tables";
import { RichTools } from "./editor/rich-tools.tsx";
import { MarkdownSource } from "./editor/source.tsx";
import { reveal } from "./editor/selection.ts";
import { patchTransaction } from "./editor/remote.ts";
import { historyGuard } from "./editor/history-guard.ts";
import { selectedText, type SelectionRange } from "./editor/text-range.ts";
import { analyzeDocument } from "./editor/navigation/editor-content.ts";
import { Navigation } from "./editor/navigation/panel.tsx";
import "./editor/style.css";

export type { SelectionRange };

type Props = {
    initial: Body;
    incoming?: Body;
    documentId?: string;
    title?: string;
    saved?: Body;
    status: string;
    hint: string;
    readOnly?: boolean;
    focusRange?: SelectionRange | null;
    onChange: (body: Body) => void;
    verifyAccess: (signal: AbortSignal) => Promise<void>;
    imageError: () => void;
    accessError: (reason: unknown, host: boolean) => void;
    onSourceOpen: (open: boolean, rich?: boolean) => void;
    onSelection: (selection: SelectionRange | null) => void;
};

// The preset code command clears other marks. A link or emphasis must
// survive adding/removing code; an inline atom cannot become a code span.
function codeAllowed(view: EditorView) {
    const { selection, doc, schema } = view.state;
    if (
        !selection.$from.sameParent(selection.$to) ||
        !selection.$from.parent.type.allowsMarkType(schema.marks.inlineCode)
    )
        return false;
    let allowed = true;
    doc.nodesBetween(selection.from, selection.to, (node) => {
        if (node.isInline && !node.isText) allowed = false;
        return allowed;
    });
    return allowed;
}
function toggleCode(view: EditorView) {
    if (codeAllowed(view))
        toggleMark(view.state.schema.marks.inlineCode)(
            view.state,
            view.dispatch,
        );
}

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
            disabled: !codeAllowed(view),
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
                if (command === toggleInlineCodeCommand) toggleCode(view);
                else if (command) commands.call(command.key);
                else commands.call(wrapInHeadingCommand.key, active ? 0 : 2);
                view.focus();
            }}
        >
            <Icon aria-hidden="true" />
        </button>
    ));
}

export function DocumentEditor(props: Props) {
    const { readOnly, focusRange } = props;
    const root = useRef<HTMLDivElement>(null);
    const latest = useRef(props);
    const applying = useRef(false);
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
                            event.key === "Tab" &&
                            !event.ctrlKey &&
                            !event.metaKey &&
                            !event.altKey &&
                            !view.composing &&
                            !event.isComposing &&
                            isInTable(view.state)
                        ) {
                            return goToNextCell(event.shiftKey ? -1 : 1)(
                                view.state,
                                view.dispatch,
                            );
                        }
                        if (
                            !(event.ctrlKey || event.metaKey) ||
                            event.altKey ||
                            event.shiftKey ||
                            view.composing ||
                            event.isComposing
                        )
                            return false;
                        if (event.key.toLowerCase() === "e" && view.editable) {
                            toggleCode(view);
                            return true;
                        }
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
            .use($prose(() => historyGuard(warn)))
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
                                    if (changed && !applying.current)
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
        if (!editor || !props.incoming || readOnly) return;
        const view = editor.ctx.get(editorViewCtx);
        if (latest.current.initial !== props.incoming) return;
        const nextDoc = view.state.schema.nodeFromJSON(props.incoming);
        const tr = patchTransaction(view.state, nextDoc)
            .setMeta("addToHistory", false)
            .setMeta("remoteRevision", true);
        if (!tr.docChanged) return;
        const previous = selectedText(view.state.selection);
        applying.current = true;
        try {
            view.dispatch(tr);
            const next = selectedText(view.state.selection);
            if (previous && next?.quote !== previous.quote)
                latest.current.onSelection(null);
        } finally {
            applying.current = false;
        }
    }, [editor, props.incoming, readOnly]);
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
                    {editor && !readOnly && (
                        <RichTools
                            onDialog={(open) => props.onSourceOpen(open, true)}
                            key={props.documentId}
                            accessError={props.accessError}
                            editor={editor}
                            documentId={props.documentId}
                        />
                    )}
                    {view && stats && (
                        <Navigation view={view} outline={stats.outline} />
                    )}
                    {editor && (
                        <MarkdownSource
                            editor={editor}
                            documentId={props.documentId}
                            name={props.title}
                            readOnly={readOnly}
                            verifyAccess={props.verifyAccess}
                            accessError={props.accessError}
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
                <div
                    ref={root}
                    onErrorCapture={(event) => {
                        if (event.target instanceof HTMLImageElement)
                            props.imageError();
                    }}
                />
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
