import type { ProseNode, Body } from "./documents.ts";

// Mirrors ProseMirror textBetween with a newline between textblocks and a
// newline for explicit hard breaks. A rule is a boundary, not literal text.
export function plainText(block: ProseNode): string {
    if (block.type === "text") return block.text ?? "";
    if (block.type === "hardbreak" || block.type === "hard_break") return "\n";
    // Keep the same one-unit width as the inline ProseMirror atom.
    if (block.type === "image") return "\uFFFC";
    if (!block.content) return "";
    const inline = ["paragraph", "heading", "code_block"].includes(block.type);
    return block.content.map(plainText).join(inline ? "" : "\n");
}
export function fullText(body: Body) {
    return body.content.map(plainText).join("\n\n");
}
