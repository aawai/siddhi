import type { Node } from "@milkdown/kit/prose/model";
import type { Selection } from "@milkdown/kit/prose/state";
import { plainText } from "../../../../shared/plain.ts";
import type { Source } from "../../../../shared/documents.ts";
export type SelectionRange = Pick<
    Source,
    "blockId" | "start" | "end" | "quote"
>;

// Inside a textblock both coordinates count UTF-16 units and hard breaks.
// Between siblings plainText counts one newline, not PM's closing/opening tokens.
export function translate(block: Node, position: number, toDocument: boolean) {
    let offset = 0;
    let result: number | undefined;
    function visit(node: Node, start: number) {
        if (node.isTextblock) {
            const delta = position - (toDocument ? offset : start + 1);
            if (delta >= 0 && delta <= node.content.size) {
                result = (toDocument ? start + 1 : offset) + delta;
            }
            offset += node.content.size;
            return;
        }
        for (let i = 0, pos = start + 1; i < node.childCount; i++) {
            if (i > 0) offset++;
            const child = node.child(i);
            visit(child, pos);
            if (result !== undefined) break;
            pos += child.nodeSize;
        }
    }
    visit(block, 0);
    return result;
}

export function selectedText(selection: Selection): SelectionRange | null {
    const { $from, $to } = selection;
    if (
        selection.empty ||
        !$from.depth ||
        !$to.depth ||
        $from.index(0) !== $to.index(0)
    )
        return null;
    const block = $from.node(1);
    const base = $from.before(1);
    const start = translate(block, $from.pos - base, false);
    const end = translate(block, $to.pos - base, false);
    if (start === undefined || end === undefined || end - start > 4096)
        return null;
    const quote = plainText(block.toJSON()).slice(start, end);
    return quote.trim()
        ? { blockId: block.attrs.blockId, start, end, quote }
        : null;
}
