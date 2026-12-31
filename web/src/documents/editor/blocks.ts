import { Fragment, Slice, type Node } from "@milkdown/kit/prose/model";
import { Plugin, type Transaction } from "@milkdown/kit/prose/state";
import type { Body, ProseNode } from "../../../../shared/documents.ts";
import { plainText } from "../../../../shared/plain.ts";
import { uuid } from "../../uuid.ts";

export function bodyFrom(doc: Node): Body {
    const body: Body = doc.toJSON();
    function clean(node: ProseNode) {
        if (node.attrs?.blockId === null) {
            // PM shares the attrs object with the live node, even in toJSON().
            const attrs = { ...node.attrs };
            delete attrs.blockId;
            if (Object.keys(attrs).length) node.attrs = attrs;
            else delete node.attrs;
        }
        node.content?.forEach(clean);
    }
    body.content.forEach(clean);
    return body;
}

export function withoutIds(slice: Slice) {
    const nodes: Node[] = [];
    slice.content.forEach((node) => {
        nodes.push(
            node.attrs.blockId
                ? node.type.create(
                      { ...node.attrs, blockId: null },
                      node.content,
                      node.marks,
                  )
                : node,
        );
    });
    return new Slice(Fragment.from(nodes), slice.openStart, slice.openEnd);
}

// A wrap/lift can replace the outer node, losing its attrs. Follow the first
// surviving content position in that case, never a deleted block's boundary.
function mappedIds(doc: Node, changes: readonly Transaction[], next: Node) {
    const ids = new Map<number, string>();
    doc.forEach((node, pos) => {
        if (node.isLeaf) return;
        let start = pos + 1;
        let child = node;
        while (!child.isTextblock && child.firstChild) {
            child = child.firstChild;
            start++;
        }
        for (const change of changes) {
            const mapped = change.mapping.mapResult(start);
            if (mapped.deletedAcross) return;
            start = mapped.pos;
        }
        const target = next.resolve(start);
        if (target.depth && !ids.has(target.index(0)))
            ids.set(target.index(0), node.attrs.blockId);
    });
    return ids;
}

export function identities() {
    // History can reinsert removed nodes, including while a save is in
    // flight. Once a deletion is committed, that ID can never be reused.
    let saved: Body | undefined;
    const retired = new Set<string>();
    return new Plugin({
        props: { transformCopied: withoutIds },
        appendTransaction(changes, before, after) {
            const previousRetired = retired.size;
            for (const change of changes) {
                const body: Body | undefined = change.getMeta("savedBody");
                if (!body) continue;
                if (saved) {
                    const live = new Set(
                        body.content.map((b) => b.attrs.blockId),
                    );
                    for (const block of saved.content) {
                        if (!live.has(block.attrs.blockId))
                            retired.add(block.attrs.blockId);
                    }
                }
                saved = body;
            }
            if (before.doc === after.doc && retired.size === previousRetired)
                return;
            const keep = new Map<string, number>();
            after.doc.forEach((node, _, index) => {
                const id = node.attrs.blockId;
                if (!id || retired.has(id)) return;
                const previous = keep.get(id);
                // Enter at column zero inserts a blank before the old text. For
                // a real split, or a split at the end, the first half owns it.
                if (
                    previous === undefined ||
                    (!after.doc.child(previous).content.size &&
                        node.content.size)
                ) {
                    keep.set(id, index);
                }
            });
            const tr = after.tr;
            let mapped: Map<number, string> | undefined;
            const { $from, empty } = before.selection;
            // A multiline paste at column zero leaves the old attrs on the
            // first pasted line, although the original text moved to the last.
            if (
                empty &&
                $from.depth === 1 &&
                !$from.parentOffset &&
                $from.parent.content.size &&
                changes.some((change) => change.getMeta("paste"))
            ) {
                mapped = mappedIds(before.doc, changes, after.doc);
                const id = $from.parent.attrs.blockId;
                for (const [index, original] of mapped) {
                    if (
                        original === id &&
                        !after.doc.child(index).attrs.blockId
                    )
                        keep.delete(id);
                }
            }
            after.doc.forEach((node, pos, index) => {
                const id = node.attrs.blockId;
                if (!id || keep.get(id) !== index) {
                    mapped ??= mappedIds(before.doc, changes, after.doc);
                    const original = mapped.get(index);
                    const fresh =
                        original &&
                        !keep.has(original) &&
                        !retired.has(original)
                            ? original
                            : uuid();
                    keep.set(fresh, index);
                    tr.setNodeAttribute(pos, "blockId", fresh);
                }
                if (!node.isTextblock)
                    node.descendants((child, offset) => {
                        if (child.attrs.blockId)
                            tr.setNodeAttribute(
                                pos + offset + 1,
                                "blockId",
                                null,
                            );
                        return !child.isTextblock;
                    });
            });
            return tr.docChanged ? tr : null;
        },
    });
}

// Markdown contains no identity metadata. Reserve exact text matches first
// (including moved blocks and repeated paragraphs), then pair local edits
// between those anchors. A split/merge inherits the first block's identity.
export function fromMarkdown(previous: Node, parsed: Node): Node {
    const before: ProseNode[] = previous.toJSON().content;
    const after: ProseNode[] = parsed.toJSON().content;
    for (const block of before) block.attrs = { ...block.attrs, blockId: null };
    const old = before.map(plainText);
    const next = after.map(plainText);
    const source: (number | undefined)[] = Array.from({ length: next.length });
    const used = new Set<number>();
    // Same words with different formatting (e.g. a title and a paragraph)
    // can also trade places. Match structure before falling back to words.
    for (const exact of [true, false]) {
        const matching = new Map<string, number[]>();
        for (let i = old.length - 1; i >= 0; i--) {
            if (used.has(i)) continue;
            const key = exact ? JSON.stringify(before[i]) : old[i];
            const bucket = matching.get(key);
            if (bucket) bucket.push(i);
            else matching.set(key, [i]);
        }
        const keys = exact ? after.map((block) => JSON.stringify(block)) : next;
        const counts = new Map<string, number>();
        for (let i = 0; i < keys.length; i++) {
            if (source[i] === undefined)
                counts.set(keys[i], (counts.get(keys[i]) ?? 0) + 1);
        }
        // A changed number of identical Markdown paragraphs gives no
        // evidence of which copy survived. Never silently move its anchors.
        for (const [key, bucket] of matching) {
            const count = counts.get(key);
            if (count && count !== bucket.length) {
                matching.delete(key);
                if (!exact) for (const index of bucket) used.add(index);
            }
        }
        for (let i = 0; i < next.length; i++) {
            if (source[i] !== undefined) continue;
            const found = matching.get(keys[i])?.pop();
            if (found !== undefined) {
                source[i] = found;
                used.add(found);
            }
        }
    }
    let left = 0;
    for (let i = 0; i < next.length;) {
        if (source[i] !== undefined) {
            left = source[i++]! + 1;
            continue;
        }
        const first = i;
        while (i < next.length && source[i] === undefined) i++;
        const right = source[i] ?? old.length;
        const count = i - first;
        if (
            right - left === count ||
            (count === 1 && old.slice(left, right).join("") === next[first]) ||
            (right - left === 1 && next.slice(first, i).join("") === old[left])
        ) {
            for (let j = first; j < i && left < right; j++, left++) {
                if (!used.has(left)) {
                    source[j] = left;
                    used.add(left);
                }
            }
        }
    }
    const blocks = source.map((index, i) => {
        const block = parsed.child(i);
        const blockId =
            index === undefined ? uuid() : previous.child(index).attrs.blockId;
        return block.type.create({ ...block.attrs, blockId }, block.content);
    });
    return parsed.type.create(null, blocks);
}
