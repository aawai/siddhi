import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, ListTree, Search } from "lucide-react";
import type { EditorView } from "@milkdown/kit/prose/view";
import { Dialog, Notice } from "../../../ui.tsx";
import { selectRange } from "../selection.ts";
import type { DocumentOutlineItem } from "./editor-content.ts";
import { findDocumentText, type ReplaceScope } from "./document-find.ts";
import {
    expired,
    previewReplacement,
    type ReplacePreview,
} from "./document-replace.ts";

type Navigate = (from: number, to?: number) => void;
function Find({
    view,
    go,
    close,
}: {
    view: EditorView;
    go: Navigate;
    close: () => void;
}) {
    const [query, setQuery] = useState("");
    const [replacement, setReplacement] = useState("");
    const [scope, setScope] = useState<ReplaceScope>("current");
    const [index, setIndex] = useState(0);
    const [preview, setPreview] = useState<ReplacePreview | string>();
    const { doc, selection } = view.state;
    const range = scope === "selection" ? selection : undefined;
    const hits = useMemo(
        () => findDocumentText(doc, query, range),
        [doc, query, range],
    );
    const hit = hits[index];
    const locked = hits.reduce(
        (count, item) => count + Number(item.protected),
        0,
    );
    function step(amount: number) {
        if (!hits.length) return;
        setIndex((n) => (n + amount + hits.length) % hits.length);
        setPreview(undefined);
    }
    return (
        <Dialog
            title={view.editable ? "查找和替换" : "查找正文"}
            onClose={close}
        >
            <div className="stack find-dialog">
                <div className="row">
                    <label>
                        查找内容
                        <input
                            type="search"
                            maxLength={1000}
                            value={query}
                            onChange={(e) => {
                                setQuery(e.target.value);
                                setIndex(0);
                                setPreview(undefined);
                            }}
                            onKeyDown={(e) => {
                                if (
                                    e.key === "Enter" &&
                                    !e.nativeEvent.isComposing
                                ) {
                                    e.preventDefault();
                                    step(e.shiftKey ? -1 : 1);
                                }
                            }}
                        />
                    </label>
                    <button
                        type="button"
                        className="icon"
                        aria-label="上一处"
                        disabled={!hits.length}
                        onClick={() => step(-1)}
                    >
                        <ChevronUp />
                    </button>
                    <button
                        type="button"
                        className="icon"
                        aria-label="下一处"
                        disabled={!hits.length}
                        onClick={() => step(1)}
                    >
                        <ChevronDown />
                    </button>
                </div>
                <div role="status" className="meta">
                    {!query
                        ? "输入要查找的原文"
                        : hit
                          ? index + 1 + " / " + hits.length
                          : "没有匹配的文字"}
                    {locked > 0 && " · " + locked + " 处代码或链接受保护"}
                </div>
                {hit && (
                    <>
                        <p className="find-context prose-text">
                            {doc.textBetween(
                                Math.max(0, hit.from - 30),
                                hit.from,
                                " ",
                            )}
                            <mark>{hit.matched}</mark>
                            {doc.textBetween(
                                hit.to,
                                Math.min(doc.content.size, hit.to + 30),
                                " ",
                            )}
                        </p>
                        <button
                            type="button"
                            onClick={() => go(hit.from, hit.to)}
                        >
                            在正文中定位
                        </button>
                    </>
                )}
                {view.editable && (
                    <>
                        <label>
                            替换为
                            <input
                                value={replacement}
                                maxLength={4096}
                                placeholder="留空将删除匹配文本"
                                onChange={(e) => {
                                    setReplacement(e.target.value);
                                    setPreview(undefined);
                                }}
                            />
                        </label>
                        <label>
                            替换范围
                            <select
                                value={scope}
                                onChange={(e) => {
                                    setScope(e.target.value as ReplaceScope);
                                    setIndex(0);
                                    setPreview(undefined);
                                }}
                            >
                                <option value="current">当前匹配</option>
                                <option value="selection">原选区内</option>
                                <option value="all">全部匹配</option>
                            </select>
                        </label>
                        {typeof preview === "string" && (
                            <Notice>{preview}</Notice>
                        )}
                        {preview && typeof preview !== "string" ? (
                            <>
                                <p className="replacement-preview">
                                    <del>{preview.changed[0].matched}</del> →{" "}
                                    <ins>{replacement || "删除"}</ins> · 共{" "}
                                    {preview.changed.length} 处
                                </p>
                                <button
                                    type="button"
                                    className="primary"
                                    onClick={() => {
                                        if (!preview.apply(view))
                                            setPreview(expired);
                                        else close();
                                    }}
                                >
                                    确认替换
                                </button>
                            </>
                        ) : (
                            <button
                                type="button"
                                disabled={!hit}
                                onClick={() =>
                                    setPreview(
                                        previewReplacement(
                                            view,
                                            scope,
                                            hits,
                                            index,
                                            replacement,
                                        ),
                                    )
                                }
                            >
                                预览替换
                            </button>
                        )}
                    </>
                )}
            </div>
        </Dialog>
    );
}
export function Navigation({
    view,
    outline,
}: {
    view: EditorView;
    outline: DocumentOutlineItem[];
}) {
    const [panel, setPanel] = useState<"outline" | "search">();
    useEffect(() => {
        const key = (e: KeyboardEvent) => {
            if (
                view.composing ||
                e.isComposing ||
                !(e.ctrlKey || e.metaKey) ||
                e.altKey ||
                e.key.toLowerCase() !== "f"
            )
                return;
            e.preventDefault();
            setPanel("search");
        };
        view.dom.addEventListener("keydown", key);
        return () => view.dom.removeEventListener("keydown", key);
    }, [view]);
    function close() {
        setPanel(undefined);
    }
    const go: Navigate = (from, to) => {
        close();
        const doc = view.state.doc;
        requestAnimationFrame(() => {
            if (!view.isDestroyed && view.state.doc === doc)
                selectRange(view, from, to);
        });
    };
    return (
        <>
            <button
                type="button"
                className="icon"
                title="查找正文"
                aria-label="查找正文"
                aria-haspopup="dialog"
                onClick={() => setPanel("search")}
            >
                <Search />
            </button>
            <button
                type="button"
                className="icon"
                title="文档大纲"
                aria-label="文档大纲"
                aria-haspopup="dialog"
                onClick={() => setPanel("outline")}
            >
                <ListTree />
            </button>
            {panel === "search" && <Find view={view} go={go} close={close} />}
            {panel === "outline" && (
                <Dialog title="文档大纲" onClose={close}>
                    {outline.length === 0 ? (
                        <p className="muted">
                            添加标题后，可从这里跳转到相应段落。
                        </p>
                    ) : (
                        <div className="outline-list">
                            {outline.map((item) => (
                                <button
                                    key={item.key}
                                    type="button"
                                    className="quiet"
                                    style={{
                                        paddingInlineStart:
                                            (item.level - 1) * 0.8 +
                                            0.45 +
                                            "rem",
                                    }}
                                    onClick={() => go(item.pos)}
                                >
                                    {item.text}
                                </button>
                            ))}
                        </div>
                    )}
                </Dialog>
            )}
        </>
    );
}
