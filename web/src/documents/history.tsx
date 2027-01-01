import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { History } from "lucide-react";
import type { DocumentDetail, ProseNode } from "../../../shared/documents.ts";
import { message } from "../api.ts";
import { Compare } from "../compare.tsx";
import { when } from "../resource.tsx";
import { Notice } from "../ui.tsx";
import type { Draft, Entry } from "./drafts.ts";
import "./drafts.css";

// Text-only diffs hide changed destinations and even entire image-only edits.
// This is display text, not HTML or an alternative import/export format.
function describe(node: ProseNode): string {
    const { attrs, type } = node;
    const children = node.content ?? [];
    const join = (separator: string) => children.map(describe).join(separator);
    switch (type) {
        case "text":
        case "image": {
            const value =
                type === "image"
                    ? `![${attrs?.alt ?? ""}](${attrs?.src}${attrs?.title ? ' "' + attrs.title + '"' : ""})`
                    : (node.text ?? "");
            return (node.marks ?? []).reduce((text, mark) => {
                switch (mark.type) {
                    case "link":
                        return `[${text}](${mark.attrs?.href}${mark.attrs?.title ? ' "' + mark.attrs.title + '"' : ""})`;
                    case "strong":
                        return `**${text}**`;
                    case "emphasis":
                        return `*${text}*`;
                    default:
                        return "`" + text + "`";
                }
            }, value);
        }
        case "heading":
            return "#".repeat(Number(attrs?.level)) + " " + join("");
        case "code_block":
            return (
                "```" +
                (attrs?.language ?? "") +
                (attrs?.meta ? " " + attrs.meta : "") +
                "\n" +
                join("") +
                "\n```"
            );
        case "hardbreak":
        case "hard_break":
            return "  \n";
        case "hr":
            return "---";
        case "blockquote":
            return "> " + join("\n> ");
        case "ordered_list":
        case "bullet_list":
            return children
                .map(
                    (child, i) =>
                        (type === "bullet_list"
                            ? "- "
                            : `${Number(attrs?.order ?? 1) + i}. `) +
                        describe(child),
                )
                .join("\n");
        case "table_row":
        case "table_header_row":
            return "| " + join(" | ") + " |";
        case "table_header":
        case "table_cell":
            return (attrs?.alignment ? `[${attrs.alignment}] ` : "") + join("");
        case "paragraph":
            return join("");
        default:
            return join("\n");
    }
}
export function bodyText(value: Draft) {
    return value.title + "\n\n" + value.body.content.map(describe).join("\n\n");
}
export function DraftChoices({
    entries,
    base,
    disabled,
    recover,
}: {
    entries: Entry[];
    base?: DocumentDetail;
    disabled: boolean;
    recover: (entry: Entry, keep: boolean) => Promise<void>;
}) {
    return entries.map((item) => (
        <section
            key={item.writer}
            className="draft-choice stack"
            aria-label="本机草稿"
        >
            <h2>发现本机草稿 · {when(new Date(item.time).toISOString())}</h2>
            {base ? (
                <>
                    <p>
                        {item.base?.revision !== base.revision ||
                        item.base.digest !== base.digest
                            ? "远端已有不同修订，请比较后决定是否恢复。"
                            : "恢复不会自动提交，请核对后手动保存。"}
                    </p>
                    <Compare
                        before={{
                            label:
                                "本机草稿" +
                                (item.base
                                    ? " · 基于修订 " + item.base.revision
                                    : ""),
                            text: bodyText(item.draft),
                        }}
                        after={{
                            label: "最新修订 " + base.revision,
                            text: bodyText(base),
                        }}
                    />
                </>
            ) : (
                <div className="prose-text">{bodyText(item.draft)}</div>
            )}
            <div className="row wrap">
                <button
                    type="button"
                    disabled={disabled}
                    onClick={() => void recover(item, true)}
                >
                    恢复到编辑器
                </button>
                <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                        if (
                            window.confirm(
                                "确定删除这份本机草稿？已保存的修订不会改变。",
                            )
                        )
                            void recover(item, false);
                    }}
                >
                    丢弃本机草稿
                </button>
            </div>
        </section>
    ));
}

type Props = {
    doc: DocumentDetail;
    search: {
        fromItem?: string;
        reviewItemRevision?: number;
        queue?: "workspace";
        revision?: number;
    };
    clean: boolean;
    load: (id: string, revision?: number) => Promise<DocumentDetail>;
    restore: (doc: DocumentDetail) => void;
};
export function Versions({ doc, search, clean, load, restore }: Props) {
    const [comparison, setComparison] = useState<{
        old: DocumentDetail;
        head: DocumentDetail;
    }>();
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    async function compare(revision: number) {
        setBusy(true);
        setError("");
        setComparison(undefined);
        try {
            const [old, head] = await Promise.all([
                load(doc.id, revision),
                load(doc.id),
            ]);
            setComparison({ old, head });
        } catch (reason) {
            setError(message(reason));
        } finally {
            setBusy(false);
        }
    }
    const latest = search.revision
        ? doc.versions.reduce(
              (head, v) => Math.max(head, v.revision),
              doc.revision,
          )
        : doc.revision;
    const changed =
        comparison &&
        (comparison.head.revision !== doc.revision ||
            comparison.head.digest !== doc.digest);
    return (
        <details className="section activity">
            <summary>
                <History />
                修订记录 · {doc.versions.length}
            </summary>
            {busy && <p role="status">正在读取修订…</p>}
            {error && <Notice>{error}</Notice>}
            {comparison && (
                <section className="draft-choice stack" aria-label="修订比较">
                    <Compare
                        before={{
                            label: "历史修订 " + comparison.old.revision,
                            text: bodyText(comparison.old),
                        }}
                        after={{
                            label: "最新修订 " + comparison.head.revision,
                            text: bodyText(comparison.head),
                        }}
                    />
                    {search.revision ? (
                        <p>请打开最新正文后，在修订记录中恢复。</p>
                    ) : changed ? (
                        <Notice>正文已变化，请重新打开最新正文再比较。</Notice>
                    ) : (
                        <>
                            <p>
                                将历史内容放入编辑器，手动保存为新修订。已有历史不会被删除。
                            </p>
                            <button
                                type="button"
                                disabled={!clean}
                                onClick={() => {
                                    restore(comparison.old);
                                    setComparison(undefined);
                                    document
                                        .querySelector<HTMLInputElement>(
                                            ".doc-title input",
                                        )
                                        ?.focus();
                                }}
                            >
                                恢复修订 {comparison.old.revision} 到编辑器
                            </button>
                        </>
                    )}
                    <button
                        type="button"
                        onClick={() => setComparison(undefined)}
                    >
                        关闭比较
                    </button>
                </section>
            )}
            {doc.versions.map((v) => (
                <div key={v.revision} className="line wrap">
                    <Link
                        to="/documents/$id"
                        params={{ id: doc.id }}
                        search={{
                            revision: v.revision,
                            fromItem: search.fromItem,
                            reviewItemRevision: search.reviewItemRevision,
                            queue: search.queue,
                        }}
                    >
                        修订 {v.revision} · {v.title}
                    </Link>
                    <time className="meta" dateTime={v.createdAt}>
                        {when(v.createdAt)}
                    </time>
                    {v.revision !== latest && (
                        <button
                            type="button"
                            disabled={busy}
                            aria-label={`比较修订 ${v.revision} 与最新正文`}
                            onClick={() => void compare(v.revision)}
                        >
                            比较
                        </button>
                    )}
                </div>
            ))}
        </details>
    );
}
