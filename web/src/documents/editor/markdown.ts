import {
    editorViewCtx,
    parserCtx,
    remarkStringifyOptionsCtx,
    serializerCtx,
} from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";
import {
    blockquoteSchema,
    bulletListSchema,
    codeBlockSchema,
    codeBlockKeymap,
    commonmark,
    docSchema,
    hardbreakFilterNodes,
    hardbreakFilterPlugin,
    hardbreakSchema,
    imageSchema,
    headingBreakPlugin,
    headingSchema,
    hrSchema,
    linkSchema,
    orderedListSchema,
    paragraphSchema,
    syncHeadingIdPlugin,
    wrapInHeadingInputRule,
    wrapInOrderedListInputRule,
} from "@milkdown/kit/preset/commonmark";
import {
    addRowAfterCommand,
    autoInsertSpanPlugin,
    exitTable,
    keepTableAlignPlugin,
    remarkGFMPlugin,
    tableCellSchema,
    tableEditingPlugin,
    tableHeaderRowSchema,
    tableHeaderSchema,
    tableRowSchema,
    tableSchema,
} from "@milkdown/kit/preset/gfm";
import { imagePath } from "../../../../shared/attachments.ts";
import type { Node } from "@milkdown/kit/prose/model";
import {
    textblockTypeInputRule,
    wrappingInputRule,
} from "@milkdown/kit/prose/inputrules";
import { Plugin } from "@milkdown/kit/prose/state";
import type { SerializerState } from "@milkdown/kit/transformer";
import { $inputRule, $prose, $remark } from "@milkdown/kit/utils";
import { fromMarkdown } from "./blocks.ts";

const emptyParagraph = "&#x200B;";
const explicitBreak = "&#10;";
// Milkdown treats a decoded hex LF as an ordinary soft wrap, even where
// a literal newline would end the block.
const softBreak = "&#xA;";
export const unsupported =
    "不支持此格式。请检查表格列数、HTML、任务列表、删除线、脚注或不安全的链接。图片仅限本文档的图片附件。";

function safeLink(url: string) {
    return (
        !/\p{Cc}/u.test(url) &&
        /^(?:https?:\/\/|mailto:)[^\s\\]+$/i.test(url) &&
        URL.canParse(url)
    );
}

// Check the source tree before CommonMark rewrites references or HTML. An
// empty paragraph uses a character reference, never an HTML element.
const validate = $remark("validate-document", () => () => (tree, file) => {
    const source = String(file);
    const definitions = new Set<string>();
    const references = new Set<string>();
    function visit(node: typeof tree | (typeof tree.children)[number]) {
        // The inline-links plugin removes every definition, even an unused
        // one. Refuse orphaned and shadowed targets instead of losing them.
        if (node.type === "definition") {
            if (definitions.has(node.identifier)) throw new Error(unsupported);
            definitions.add(node.identifier);
        }
        if (node.type === "linkReference") references.add(node.identifier);
        if (
            (node.type === "image" &&
                (!imagePath.test(String(node.url)) ||
                    /[\r\n]/.test(String(node.alt)) ||
                    /[\r\n]/.test(String(node.title)))) ||
            (node.type === "listItem" && typeof node.checked === "boolean") ||
            (node.type === "link" && !node.children?.length) ||
            ["delete", "footnoteReference", "footnoteDefinition"].includes(
                node.type,
            ) ||
            node.type === "imageReference" ||
            (node.type === "code" &&
                (/[\p{Cc}\s]/u.test(String(node.lang)) ||
                    /[\r\n]/.test(String(node.meta)))) ||
            node.type === "html" ||
            ((node.type === "link" || node.type === "definition") &&
                !safeLink(String(node.url)))
        ) {
            throw new Error(unsupported);
        }
        if (
            node.type === "paragraph" &&
            node.children?.length === 1 &&
            node.children[0].type === "text" &&
            node.children[0].value === "\u200b" &&
            node.position &&
            source.slice(
                node.position.start.offset,
                node.position.end.offset,
            ) === emptyParagraph
        ) {
            node.children = [];
        }
        if (node.type === "table") {
            const rows = node.children;
            if (
                !rows?.length ||
                rows.some(
                    (row) => row.children?.length !== rows[0].children?.length,
                )
            )
                throw new Error(unsupported);
            if (rows.length === 1)
                rows.push({
                    type: "tableRow",
                    children: rows[0].children!.map(() => ({
                        type: "tableCell",
                        children: [],
                    })),
                });
        }
        if (!("children" in node)) return;
        const children: typeof tree.children = node.children;
        for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (child.type !== "text") {
                visit(child);
                continue;
            }
            if (!child.value.includes("\n") || !child.position) continue;
            const raw = source.slice(
                child.position.start.offset,
                child.position.end.offset,
            );
            if (!raw.includes(explicitBreak)) continue;
            // Remark has decoded the text (including escapes and entities).
            // Align only LF-producing tokens, skipping escaped ampersands and
            // backslashes. Leave natural wraps for Milkdown's soft-break pass.
            const parts = [];
            let start = 0;
            let cursor = 0;
            for (const [token] of raw.matchAll(
                /\\[\\&]|\n|&(?:#0{0,5}10|#[xX]0{0,5}[aA]|NewLine);/g,
            )) {
                if (token.startsWith("\\")) continue;
                const offset = child.value.indexOf("\n", cursor);
                if (offset < 0) break;
                cursor = offset + 1;
                if (token !== explicitBreak) continue;
                if (offset > start)
                    parts.push({
                        type: "text" as const,
                        value: child.value.slice(start, offset),
                    });
                parts.push({ type: "break" as const });
                start = cursor;
            }
            if (!start) continue;
            if (start < child.value.length)
                parts.push({
                    type: "text" as const,
                    value: child.value.slice(start),
                });
            children.splice(i, 1, ...parts);
        }
    }
    visit(tree);
    for (const key of definitions)
        if (!references.has(key)) throw new Error(unsupported);
});

// Keep keyboard shortcuts within the same CommonMark limits as the parser
// and server. A longer prefix is ordinary user text, not an invalid node.
const headingInput = $inputRule((ctx) =>
    textblockTypeInputRule(/^(#{1,6})\s$/, headingSchema.type(ctx), (match) => {
        const { attrs } = ctx.get(editorViewCtx).state.selection.$from.parent;
        return {
            blockId: attrs.blockId,
            level: Math.min(6, (attrs.level ?? 0) + match[1].length),
        };
    }),
);
const orderedInput = $inputRule((ctx) =>
    wrappingInputRule(
        /^\s*(\d{1,9})\.\s$/,
        orderedListSchema.type(ctx),
        (match) => ({ order: Number(match[1]) }),
        (match, node) =>
            node.childCount + node.attrs.order === Number(match[1]),
    ),
);

// Our explicit entity works at all heading levels. Keep Milkdown's other
// exclusions (notably code blocks) without its single-line heading rule.
const filterHardbreak = $prose((ctx) => {
    const excluded = ctx.get(hardbreakFilterNodes.key);
    return new Plugin({
        filterTransaction(tr, state) {
            if (!tr.getMeta("hardbreak")) return true;
            const { $from } = state.selection;
            for (let depth = $from.depth; depth > 0; depth--) {
                if (excluded.includes($from.node(depth).type.name))
                    return false;
            }
            return true;
        },
    });
});

export const preset = [
    ...remarkGFMPlugin,
    ...validate,
    // ProseMirror nests marks in schema order. Make links the outer span so
    // a label with inline emphasis remains one link for keyboard and AT users.
    ...linkSchema,
    ...commonmark.filter(
        (plugin) =>
            !codeBlockKeymap.some((candidate) => candidate === plugin) &&
            plugin !== linkSchema.ctx &&
            plugin !== linkSchema.mark &&
            plugin.meta?.group !== "Image" &&
            plugin.meta?.group !== "Html" &&
            plugin !== syncHeadingIdPlugin &&
            plugin !== hardbreakFilterPlugin &&
            plugin !== headingBreakPlugin &&
            plugin !== wrapInHeadingInputRule &&
            plugin !== wrapInOrderedListInputRule,
    ),
    ...imageSchema,
    ...tableSchema,
    ...tableHeaderRowSchema,
    ...tableRowSchema,
    ...tableHeaderSchema,
    ...tableCellSchema,
    exitTable,
    addRowAfterCommand,
    tableEditingPlugin,
    autoInsertSpanPlugin,
    keepTableAlignPlugin,
    filterHardbreak,
    headingInput,
    orderedInput,
];

// Feed continuous fragments to Milkdown: next(singleNode) would close
// marks at every boundary, splitting a link around nested emphasis.
function inline(state: SerializerState, node: Node, cell = false) {
    let start = 0;
    node.forEach((child, offset, i) => {
        if (child.type.name !== "hardbreak" || child.marks.length) return;
        // A literal wrap in a heading or beside another wrap can end the
        // block. The same is true at the start or end of a paragraph.
        if (
            !cell &&
            node.type.name !== "heading" &&
            i > 0 &&
            i < node.childCount - 1 &&
            node.child(i - 1).type.name !== "hardbreak" &&
            node.child(i + 1).type.name !== "hardbreak"
        )
            return;
        if (start < offset) state.next(node.content.cut(start, offset));
        state.addNode(
            "html",
            undefined,
            child.attrs.isInline ? softBreak : explicitBreak,
        );
        start = offset + child.nodeSize;
    });
    if (start < node.content.size) state.next(node.content.cut(start));
}

export function configure(ctx: Ctx) {
    for (const schema of [
        paragraphSchema,
        headingSchema,
        blockquoteSchema,
        bulletListSchema,
        orderedListSchema,
        codeBlockSchema,
        hrSchema,
        tableSchema,
    ]) {
        ctx.update(schema.key, (make) => (scope) => {
            const spec = make(scope);
            const attrs = { ...spec.attrs, blockId: { default: null } };
            if (schema === headingSchema) {
                return {
                    ...spec,
                    attrs: { blockId: attrs.blockId, level: { default: 1 } },
                    toDOM: (node) => [`h${node.attrs.level}`, 0],
                    toMarkdown: {
                        ...spec.toMarkdown,
                        runner(state, node) {
                            state.openNode("heading", undefined, {
                                depth: node.attrs.level,
                            });
                            inline(state, node);
                            state.closeNode();
                        },
                    },
                };
            }
            if (schema === paragraphSchema) {
                return {
                    ...spec,
                    attrs,
                    toMarkdown: {
                        ...spec.toMarkdown,
                        runner(state, node) {
                            state.openNode("paragraph");
                            if (!node.childCount)
                                state.addNode(
                                    "html",
                                    undefined,
                                    emptyParagraph,
                                );
                            else inline(state, node);
                            state.closeNode();
                        },
                    },
                };
            }
            return { ...spec, attrs };
        });
    }
    ctx.set(remarkGFMPlugin.options.key, { tablePipeAlign: false });
    ctx.set(hardbreakFilterNodes.key, ["code_block"]);
    // Keep a marked break inside the surrounding inline fragment rather
    // than closing and reopening the link or emphasis around it.
    ctx.update(hardbreakSchema.key, (make) => (scope) => {
        const spec = make(scope);
        return {
            ...spec,
            toMarkdown: {
                ...spec.toMarkdown,
                runner(state, node) {
                    if (node.marks.length)
                        state.addNode(
                            "html",
                            undefined,
                            node.attrs.isInline ? softBreak : explicitBreak,
                        );
                    else spec.toMarkdown.runner(state, node);
                },
            },
        };
    });
    ctx.update(imageSchema.key, (make) => (scope) => ({
        ...make(scope),
        draggable: false,
        parseDOM: [],
        toDOM: ({ attrs: { src, alt, title } }) =>
            typeof src === "string" && imagePath.test(src)
                ? ["img", { src, alt, title, decoding: "async" }]
                : [
                      "span",
                      { role: "img", "aria-label": "图片地址无效" },
                      "图片地址无效",
                  ],
    }));
    ctx.update(tableSchema.key, (make) => (scope) => ({
        ...make(scope),
        toDOM: () => [
            "div",
            { class: "table-scroll" },
            ["table", ["tbody", 0]],
        ],
    }));
    for (const cell of [tableHeaderSchema, tableCellSchema]) {
        ctx.update(cell.key, (make) => (scope) => {
            const spec = make(scope);
            return {
                ...spec,
                toMarkdown: {
                    ...spec.toMarkdown,
                    runner(state, node) {
                        state.openNode("tableCell");
                        inline(state, node.firstChild!, true);
                        state.closeNode();
                    },
                },
            };
        });
    }
    ctx.update(docSchema.key, (make) => (scope) => {
        const spec = make(scope);
        return {
            ...spec,
            toMarkdown: {
                ...spec.toMarkdown,
                runner: (state, node) => state.injectRoot("root", node.content),
            },
        };
    });
    ctx.update(linkSchema.key, (make) => (scope) => ({
        ...make(scope),
        toDOM: ({ attrs }) =>
            safeLink(attrs.href)
                ? [
                      "a",
                      {
                          href: attrs.href,
                          title: attrs.title,
                          rel: "noopener noreferrer",
                          target: "_blank",
                      },
                      0,
                  ]
                : ["span", 0],
    }));
    ctx.update(remarkStringifyOptionsCtx, (options) => ({
        ...options,
        handlers: {
            ...options.handlers,
            // The default Milkdown handler leaves trailing spaces unescaped;
            // the parser would then remove them or turn them into a break.
            text: (node, _parent, state, info) => state.safe(node.value, info),
        },
    }));
}

// Fail closed if a future serializer cannot express the document. Ignore
// identity, list spacing, and delimiter style, never text, marks, targets,
// code metadata, ordered starts, or column alignment.
function sameContent(a: Node, b: Node): boolean {
    if (
        a.type !== b.type ||
        a.text !== b.text ||
        a.childCount !== b.childCount ||
        a.marks.length !== b.marks.length
    )
        return false;
    if (
        a.marks.some(
            (mark, i) =>
                mark.type !== b.marks[i].type ||
                (mark.type.name === "link" && !mark.eq(b.marks[i])),
        )
    )
        return false;
    for (const key of [
        "src",
        "alt",
        "title",
        "alignment",
        "language",
        "meta",
        "order",
        "level",
        "isInline",
    ])
        if (a.attrs[key] !== b.attrs[key]) return false;
    for (let i = 0; i < a.childCount; i++)
        if (!sameContent(a.child(i), b.child(i))) return false;
    return true;
}

export function markdown(ctx: Ctx, doc: Node) {
    if (
        doc.childCount === 1 &&
        doc.firstChild?.type.name === "paragraph" &&
        !doc.firstChild.content.size
    )
        return "";
    const source = ctx.get(serializerCtx)(doc);
    if (!sameContent(doc, ctx.get(parserCtx)(source)))
        throw new Error(unsupported);
    return source;
}

export function parse(ctx: Ctx, doc: Node, source: string) {
    if (source.includes("\0")) throw new Error(unsupported);
    const parsed = ctx.get(parserCtx)(source);
    parsed.check();
    if (parsed.childCount > 10000) throw new Error(unsupported);
    markdown(ctx, parsed);
    return fromMarkdown(doc, parsed);
}
