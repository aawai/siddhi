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
                /[\p{Cc}\s]/u.test(href) ||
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
        case "code_block":
            return (
                allowed("language", "meta") &&
                (attrs.language === undefined ||
                    typeof attrs.language === "string") &&
                (attrs.meta == null || typeof attrs.meta === "string") &&
                content.every(
                    (child) =>
                        child.type === "text" &&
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
