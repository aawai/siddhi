import { TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { plainText } from "../../../../shared/plain.ts";
import { translate, type SelectionRange } from "./text-range.ts";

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
