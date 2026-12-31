import type { Node } from "@milkdown/kit/prose/model";
import { TextSelection, type Selection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { plainText } from "../../../../shared/plain.ts";
import type { SelectionRange } from "../editor.tsx";

// Inside a textblock both coordinates count UTF-16 units and hard breaks.
// Between siblings plainText counts one newline, not PM's closing/opening tokens.
function translate(block: Node, position: number, toDocument: boolean) {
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

export function reveal(view: EditorView, range: SelectionRange) {
    const { doc } = view.state;
    doc.forEach((block, base) => {
        if (block.attrs.blockId !== range.blockId) return;
        if (
            plainText(block.toJSON()).slice(range.start, range.end) !==
            range.quote
        )
            return;
        const from = translate(block, range.start, true);
        const to = translate(block, range.end, true);
        if (from === undefined || to === undefined) return;
        selectRange(view, base + from, base + to);
    });
}
export function selectRange(view: EditorView, from: number, to = from) {
    const selection = TextSelection.create(view.state.doc, from, to);
    view.dispatch(view.state.tr.setSelection(selection).scrollIntoView());
    view.focus();
    // A non-editable view doesn't own the browser selection.
    if (!view.editable) {
        const start = view.domAtPos(selection.from),
            end = view.domAtPos(selection.to);
        window
            .getSelection()
            ?.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
        const element =
            start.node instanceof Element
                ? start.node
                : start.node.parentElement;
        element?.scrollIntoView({ block: "nearest" });
    }
}
