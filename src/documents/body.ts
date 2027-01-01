import { imagePath } from "../../shared/attachments.ts";
import type { Body, ProseNode } from "../../shared/documents.ts";

type Attrs = NonNullable<ProseNode["attrs"]>;
type Mark = NonNullable<ProseNode["marks"]>[number];

function only(attrs: Attrs, ...allowed: string[]) {
    return Object.keys(attrs).every((key) => allowed.includes(key));
}
function validMark({ type, attrs = {} }: Mark) {
    switch (type) {
        case "link": {
            const { href } = attrs;
            if (
                !only(attrs, "href", "title") ||
                (attrs.title != null && typeof attrs.title !== "string") ||
                typeof href !== "string" ||
                /[\p{Cc}\s\\]/u.test(href) ||
                !/^(?:https?:\/\/|mailto:).+/i.test(href)
            )
                return false;
            return URL.canParse(href);
        }
        case "strong":
        case "emphasis":
            return (
                only(attrs, "marker") &&
                (attrs.marker === undefined ||
                    attrs.marker === "*" ||
                    attrs.marker === "_")
            );
        case "inlineCode":
            return only(attrs);
        default:
            return false;
    }
}
function inline(node: ProseNode) {
    const { type, attrs = {}, marks, content, text } = node;
    if (content || (marks && !marks.every(validMark))) return false;
    if (marks && new Set(marks.map((m) => m.type)).size !== marks.length)
        return false;
    if (type === "text") return only(attrs) && !!text;
    if (marks?.some((mark) => mark.type === "inlineCode")) return false;
    if (type === "image") {
        const { src, alt, title = "" } = attrs;
        return (
            text === undefined &&
            only(attrs, "src", "alt", "title") &&
            typeof src === "string" &&
            imagePath.test(src) &&
            typeof alt === "string" &&
            typeof title === "string" &&
            !/[\r\n]/.test(alt) &&
            !/[\r\n]/.test(title)
        );
    }
    return (
        type === "hardbreak" &&
        text === undefined &&
        only(attrs, "isInline") &&
        (attrs.isInline === undefined || typeof attrs.isInline === "boolean")
    );
}
function listItem(node: ProseNode): boolean {
    const { attrs = {}, content } = node;
    return (
        node.type === "list_item" &&
        node.marks === undefined &&
        node.text === undefined &&
        only(attrs, "label", "listType", "spread") &&
        (attrs.label === undefined ||
            (typeof attrs.label === "string" &&
                /^(?:•|\d+\.)$/.test(attrs.label))) &&
        (attrs.listType === undefined ||
            attrs.listType === "bullet" ||
            attrs.listType === "ordered") &&
        (attrs.spread === undefined || typeof attrs.spread === "boolean") &&
        content?.[0]?.type === "paragraph" &&
        content.every((child) => block(child, false))
    );
}
// GFM has column-level alignment and a single paragraph per cell. Refuse
// spans and ragged JSON before ProseMirror can repair them destructively.
function table(rows: ProseNode[]) {
    const header = rows[0]?.content;
    if (!header?.length || rows.length < 2) return false;
    return rows.every(
        (row, i) =>
            row.type === (i ? "table_row" : "table_header_row") &&
            row.text === undefined &&
            row.marks === undefined &&
            only(row.attrs ?? {}) &&
            row.content?.length === header.length &&
            row.content.every((cell, j) => {
                const attrs = cell.attrs ?? {};
                const {
                    alignment = "left",
                    rowspan = 1,
                    colspan = 1,
                    colwidth = null,
                } = attrs;
                const first = header[j].attrs?.alignment;
                return (
                    cell.type === (i ? "table_cell" : "table_header") &&
                    cell.text === undefined &&
                    cell.marks === undefined &&
                    only(
                        attrs,
                        "alignment",
                        "colspan",
                        "rowspan",
                        "colwidth",
                    ) &&
                    rowspan === 1 &&
                    colspan === 1 &&
                    colwidth === null &&
                    (alignment === null ||
                        alignment === "left" ||
                        alignment === "right" ||
                        alignment === "center") &&
                    alignment === (first === undefined ? "left" : first) &&
                    cell.content?.length === 1 &&
                    cell.content[0].type === "paragraph" &&
                    block(cell.content[0], false)
                );
            }),
    );
}
function block(node: ProseNode, top: boolean): boolean {
    if (node.text !== undefined || node.marks !== undefined) return false;
    const { type, attrs = {}, content = [] } = node;
    const allowed = (...keys: string[]) =>
        Object.keys(attrs).every(
            (key) => (top && key === "blockId") || keys.includes(key),
        );
    switch (type) {
        case "paragraph":
            return allowed() && content.every(inline);
        case "heading": {
            const { level = 1 } = attrs;
            return (
                allowed("level") &&
                typeof level === "number" &&
                Number.isInteger(level) &&
                level >= 1 &&
                level <= 6 &&
                content.every(inline)
            );
        }
        case "hr":
            return allowed() && !content.length;
        case "table":
            return allowed() && table(content);
        case "code_block":
            return (
                allowed("language", "meta") &&
                (attrs.language === undefined ||
                    (typeof attrs.language === "string" &&
                        !/[\s\p{Cc}]/u.test(attrs.language))) &&
                (attrs.meta == null ||
                    (typeof attrs.meta === "string" &&
                        !!attrs.language &&
                        !!attrs.meta &&
                        !/[\r\n]/.test(attrs.meta))) &&
                content.length <= 1 &&
                content.every(
                    (child) =>
                        child.type === "text" &&
                        !child.text?.includes("\r") &&
                        !child.marks?.length &&
                        inline(child),
                )
            );
        case "blockquote":
            return (
                allowed() &&
                !!content.length &&
                content.every((child) => block(child, false))
            );
        case "bullet_list":
        case "ordered_list": {
            const { spread = false, order = 1, delimiter, marker } = attrs;
            if (
                typeof spread !== "boolean" ||
                !content.length ||
                !content.every(listItem)
            )
                return false;
            if (type === "bullet_list")
                return (
                    allowed("spread", "marker") &&
                    (marker == null ||
                        marker === "-" ||
                        marker === "*" ||
                        marker === "+")
                );
            return (
                allowed("spread", "order", "delimiter") &&
                typeof order === "number" &&
                Number.isInteger(order) &&
                order >= 0 &&
                order <= 999999999 &&
                (delimiter == null || delimiter === "." || delimiter === ")")
            );
        }
        default:
            return false;
    }
}

// The request layer bounds depth/size and checks top-level UUIDs. Validate the
// editor grammar separately: ProseMirror drops some unknown fields on import.
export function validBody({ body }: { body: Body }) {
    return body.content.every((node) => block(node, true));
}
