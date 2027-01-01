import type { ProseNode } from "../../shared/documents.ts";
import { plainText } from "../../shared/plain.ts";
import { fingerprint } from "../write.ts";

// Compare the tree, not just its display text. Adjacent equal runs may be split
// by the editor when emphasis is toggled. Links, code and media stay verbatim.
function canonical(node: ProseNode): ProseNode {
    const result: ProseNode = { type: node.type };
    if (node.attrs) {
        const attrs = { ...node.attrs };
        if (node.type === "table_cell" || node.type === "table_header") {
            delete attrs.alignment;
            delete attrs.colwidth;
        }
        if (
            node.type === "bullet_list" ||
            node.type === "ordered_list" ||
            node.type === "list_item"
        )
            delete attrs.spread;
        if (node.type === "bullet_list") delete attrs.marker;
        if (node.type === "ordered_list") delete attrs.delimiter;
        if (Object.keys(attrs).length) result.attrs = attrs;
    }
    if (node.text !== undefined) result.text = node.text;
    const marks = node.marks?.filter(
        (m) => m.type !== "strong" && m.type !== "emphasis",
    );
    if (marks?.length) result.marks = marks;
    if (node.content?.length) {
        const children: ProseNode[] = [];
        for (const child of node.content) {
            const next = canonical(child),
                prev = children.at(-1);
            if (
                next.type === "text" &&
                prev?.type === "text" &&
                JSON.stringify(prev.marks) === JSON.stringify(next.marks)
            ) {
                prev.text = (prev.text ?? "") + next.text;
            } else children.push(next);
        }
        result.content = children;
    }
    return result;
}

// Only presentation differences from this closed set can even be submitted for
// attestation. Never infer semantics from words, edit distance or the reason.
function typography(node: ProseNode) {
    const text = node.content?.[0];
    if (
        !["paragraph", "heading"].includes(node.type) ||
        node.content?.length !== 1 ||
        text?.type !== "text" ||
        text.marks ||
        !text.text
    )
        return null;
    return text.text.trim().replace(/(?<=\p{Script=Han})。$/u, "");
}
export function difference(before: ProseNode, after: ProseNode | null) {
    const body = plainText(before);
    if (!after) return { body, after: null, state: "removed" as const };
    const left = canonical(before),
        right = canonical(after);
    const oldText = typography(left);
    const state: "format" | "review" | "revise" =
        fingerprint(left) === fingerprint(right)
            ? "format"
            : oldText &&
                oldText === typography(right) &&
                left.type === right.type &&
                fingerprint(left.attrs) === fingerprint(right.attrs)
              ? "review"
              : "revise";
    return { body, after: plainText(after), state } as const;
}
