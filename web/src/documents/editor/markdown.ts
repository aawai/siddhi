import {
    parserCtx,
    remarkStringifyOptionsCtx,
    serializerCtx,
} from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";
import {
    blockquoteSchema,
    bulletListSchema,
    codeBlockSchema,
    commonmark,
    docSchema,
    headingSchema,
    hrSchema,
    linkSchema,
    orderedListSchema,
    paragraphSchema,
    syncHeadingIdPlugin,
} from "@milkdown/kit/preset/commonmark";
import type { Node } from "@milkdown/kit/prose/model";
import { $remark } from "@milkdown/kit/utils";
import { fromMarkdown } from "./blocks.ts";

const emptyParagraph = "&#x200B;";
export const unsupported =
    "不支持 HTML、图片或不安全的链接。请使用纯文本、代码块或完整的 HTTP、HTTPS、mailto 链接。";

function safeLink(url: string) {
    return /^(?:https?:\/\/|mailto:)[^\s\\]+$/i.test(url) && URL.canParse(url);
}

// Check the source tree before CommonMark rewrites references or HTML. An
// empty paragraph uses a character reference, never an HTML element.
const validate = $remark("validate-document", () => () => (tree, file) => {
    function visit(node: typeof tree | (typeof tree.children)[number]) {
        if (
            node.type === "image" ||
            node.type === "imageReference" ||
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
            String(file).slice(
                node.position.start.offset,
                node.position.end.offset,
            ) === emptyParagraph
        ) {
            node.children = [];
        }
        if ("children" in node) node.children.forEach(visit);
    }
    visit(tree);
});

export const preset = [
    ...validate,
    ...commonmark.filter(
        (plugin) =>
            plugin.meta?.group !== "Image" &&
            plugin.meta?.group !== "Html" &&
            plugin !== syncHeadingIdPlugin,
    ),
];

export function configure(ctx: Ctx) {
    for (const schema of [
        paragraphSchema,
        headingSchema,
        blockquoteSchema,
        bulletListSchema,
        orderedListSchema,
        codeBlockSchema,
        hrSchema,
    ]) {
        ctx.update(schema.key, (make) => (scope) => {
            const spec = make(scope);
            const attrs = { ...spec.attrs, blockId: { default: null } };
            if (schema === headingSchema) {
                return {
                    ...spec,
                    attrs: { blockId: attrs.blockId, level: { default: 1 } },
                    toDOM: (node) => [`h${node.attrs.level}`, 0],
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
                            else if (
                                node.lastChild?.type.name === "hardbreak"
                            ) {
                                state.next(
                                    node.content.cut(0, node.content.size - 1),
                                );
                                state.addNode("html", undefined, "&#10;");
                            } else state.next(node.content);
                            state.closeNode();
                        },
                    },
                };
            }
            return { ...spec, attrs };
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

export function markdown(ctx: Ctx, doc: Node) {
    return doc.childCount === 1 &&
        doc.firstChild?.type.name === "paragraph" &&
        !doc.firstChild.content.size
        ? ""
        : ctx.get(serializerCtx)(doc);
}

export function parse(ctx: Ctx, doc: Node, source: string) {
    const parsed = ctx.get(parserCtx)(source);
    parsed.check();
    return fromMarkdown(doc, parsed);
}
