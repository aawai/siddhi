import type { Node } from "@milkdown/kit/prose/model";
import type { EditorState, Transaction } from "@milkdown/kit/prose/state";
import { closeHistory } from "@milkdown/kit/prose/history";
import { textEdits } from "../merge.ts";

// Keep character edits separate from mark changes. Removing a mark in an
// inverse step must never restore the old string over later insertions.
function patchInline(tr: Transaction, pos: number, old: Node, next: Node) {
    const text = (block: Node) =>
        block.textBetween(0, block.content.size, "", "\ufffc");
    const original = text(old),
        updated = text(next);
    if (
        original.length !== old.content.size ||
        updated.length !== next.content.size
    )
        return false;
    if (original !== updated) {
        const changes = textEdits(original, updated);
        let delta = 0;
        for (const { start, end, text } of changes) {
            const offset = start + delta;
            tr.replaceWith(
                pos + offset,
                pos + end + delta,
                next.content.cut(offset, offset + text.length),
            );
            delta += text.length - (end - start);
        }
    }
    // Walk both sets of run boundaries. The remaining steps preserve all
    // offsets, including one position per inline image or hard break.
    const current = tr.doc.nodeAt(pos - 1)!;
    if (current.content.eq(next.content)) return true;
    let index = 0,
        limit = 0;
    next.forEach((target, start) => {
        const end = start + target.nodeSize;
        while (start < end) {
            if (start === limit) limit += current.child(index++).nodeSize;
            const source = current.child(index - 1);
            const from = pos + start,
                to = pos + Math.min(limit, end);
            if (
                (!source.isText || !target.isText) &&
                (source.type !== target.type ||
                    !source.mark([]).eq(target.mark([])))
            ) {
                tr.replaceWith(from, to, next.content.cut(start, to - pos));
            } else {
                for (const mark of source.marks)
                    if (!mark.isInSet(target.marks))
                        tr.removeMark(from, to, mark);
                for (const mark of target.marks)
                    if (!mark.isInSet(source.marks)) tr.addMark(from, to, mark);
            }
            start = to - pos;
        }
    });
    return true;
}
function patchNode(tr: Transaction, pos: number, old: Node, node: Node) {
    if (node.eq(old)) return;
    let compatible = node.sameMarkup(old);
    if (
        !compatible &&
        !old.isLeaf &&
        !node.isLeaf &&
        node.type.validContent(old.content)
    ) {
        tr.setNodeMarkup(pos, node.type, node.attrs, node.marks);
        compatible = true;
    }
    if (compatible) {
        if (node.content.eq(old.content)) return;
        if (node.isTextblock) {
            if (patchInline(tr, pos + 1, old, node)) return;
        } else if (old.childCount === node.childCount) {
            node.forEach((child, offset, index) =>
                patchNode(tr, pos + 1 + offset, old.child(index), child),
            );
            return;
        } else {
            // Preserve unchanged siblings around an insertion/removal inside
            // a list, table or any other container. Replace only the gap.
            let prefix = 0,
                start = 0,
                tail = 0,
                suffix = 0;
            const common = Math.min(old.childCount, node.childCount);
            while (prefix < common && old.child(prefix).eq(node.child(prefix)))
                start += old.child(prefix++).nodeSize;
            while (prefix + tail < common) {
                const previous = old.child(old.childCount - 1 - tail);
                if (!previous.eq(node.child(node.childCount - 1 - tail))) break;
                suffix += previous.nodeSize;
                tail++;
            }
            tr.replaceWith(
                pos + 1 + start,
                pos + 1 + old.content.size - suffix,
                node.content.cut(start, node.content.size - suffix),
            );
            return;
        }
    }
    tr.replaceWith(pos, pos + old.nodeSize, node);
}

// Local Markdown and remote edits both need narrow steps: PM maps history
// positions, not the old content embedded in a whole-document inverse.
export function patchTransaction(state: EditorState, next: Node) {
    const tr = closeHistory(state.tr);
    const blocks = new Map<
        string,
        { node: Node; pos: number; index: number; live: boolean }
    >();
    state.doc.forEach((node, pos, index) =>
        blocks.set(node.attrs.blockId, { node, pos, index, live: false }),
    );
    next.forEach((node) => {
        const match = blocks.get(node.attrs.blockId);
        if (match) match.live = true;
    });
    let oldEnd = 0,
        newEnd = 0;
    function gap(oldPos: number, newPos: number) {
        if (oldPos !== oldEnd || newPos !== newEnd)
            tr.replaceWith(
                newEnd,
                newEnd + oldPos - oldEnd,
                next.content.cut(newEnd, newPos),
            );
    }
    next.forEach((node, pos, index) => {
        if (pos < newEnd) return;
        const match = blocks.get(node.attrs.blockId);
        if (!match || match.pos < oldEnd) return;
        gap(match.pos, pos);
        let old = match.node;
        oldEnd = match.pos + old.nodeSize;
        newEnd = pos + node.nodeSize;
        if (!old.isTextblock || !node.isTextblock || old.eq(node)) {
            patchNode(tr, pos, old, node);
            return;
        }
        // Between stable IDs, account for paragraph boundaries separately
        // from text. A split's inverse removes only the boundary, so even a
        // later edit inside the new tail survives undo. Joins are symmetric.
        for (let i = match.index + 1; i < state.doc.childCount; i++) {
            const tail = state.doc.child(i);
            if (
                !tail.isTextblock ||
                blocks.get(tail.attrs.blockId)?.live ||
                !old.canAppend(tail)
            )
                break;
            tr.join(pos + old.nodeSize);
            oldEnd += tail.nodeSize;
            old = tr.doc.nodeAt(pos)!;
        }
        let joined = node;
        let last = index;
        while (last + 1 < next.childCount) {
            const tail = next.child(last + 1);
            if (
                !tail.isTextblock ||
                blocks.has(tail.attrs.blockId) ||
                !joined.canAppend(tail)
            )
                break;
            joined = joined.copy(joined.content.append(tail.content));
            newEnd += tail.nodeSize;
            last++;
        }
        patchNode(tr, pos, old, joined);
        let cut = pos + 1 + joined.content.size;
        for (let i = last; i > index; i--) {
            const tail = next.child(i);
            cut -= tail.content.size;
            tr.split(cut, 1, [{ type: tail.type, attrs: tail.attrs }]);
        }
    });
    gap(state.doc.content.size, next.content.size);
    return tr;
}
