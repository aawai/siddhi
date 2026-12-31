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

// Only unique matches may establish context for repeated paragraphs. A
// heading can change both level and position in a single Markdown edit.
function pairUnique(
    before: string[],
    after: string[],
    source: (number | undefined)[],
    used: Set<number>,
) {
    const groups = new Map<string, { old: number[]; next: number[] }>();
    for (let i = 0; i < before.length; i++) {
        if (used.has(i)) continue;
        const key = before[i];
        const group = groups.get(key);
        if (group) group.old.push(i);
        else groups.set(key, { old: [i], next: [] });
    }
    for (let i = 0; i < after.length; i++) {
        if (source[i] === undefined) groups.get(after[i])?.next.push(i);
    }
    for (const [key, { old, next }] of groups) {
        if (old.length === 1 && next.length === 1) {
            source[next[0]] = old[0];
            used.add(old[0]);
        } else if (next.length) continue;
        groups.delete(key);
    }
    return groups;
}

// A moved paragraph can establish local context, but cannot take a
// repeated neighbour across a recognized section boundary.
function contexts(
    blocks: ProseNode[],
    matched: (i: number) => number | undefined,
) {
    let section = -1;
    let anchor = -1;
    return blocks.map((block, i) => {
        const id = matched(i);
        if (id !== undefined) {
            anchor = id;
            if (block.type === "heading") section = id;
        }
        return section + ":" + anchor;
    });
}

function byAnchor(
    indices: Iterable<number>,
    anchors: string[],
    skip?: (i: number) => boolean,
) {
    const runs = new Map<string, number[]>();
    for (const i of indices) {
        if (skip?.(i)) continue;
        const key = anchors[i];
        const run = runs.get(key);
        if (run) run.push(i);
        else runs.set(key, [i]);
    }
    return runs;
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
    // A heading and a paragraph can share the same words. Recognize the
    // heading independently of level, never inline formatting across sections.
    pairUnique(
        old.map(
            (text, i) => (before[i].type === "heading" ? "h:" : "b:") + text,
        ),
        next.map(
            (text, i) => (after[i].type === "heading" ? "h:" : "b:") + text,
        ),
        source,
        used,
    );
    const repeated = pairUnique(old, next, source, used);
    const ambiguous = new Set<number>();
    if (repeated.size) {
        const structure = (block: ProseNode) => JSON.stringify(block);
        const oldShape = before.map(structure);
        const newShape = after.map(structure);
        const left = contexts(before, (i) => (used.has(i) ? i : undefined));
        const right = contexts(after, (i) => source[i]);
        const edits = new Set<number>();
        for (const group of repeated.values()) {
            const runs = byAnchor(group.old, left);
            let unresolved = false;
            for (const [key, targets] of byAnchor(group.next, right)) {
                const originals = runs.get(key);
                // Preserve identical runs in order. Never let a changed run
                // borrow an unrelated ID via the local edit fallback below.
                if (
                    originals?.length === targets.length &&
                    (targets.length === 1 ||
                        targets.every(
                            (j, k) =>
                                oldShape[originals[k]] === newShape[j] &&
                                (k === 0 ||
                                    oldShape[originals[k] - 1] ===
                                        newShape[j - 1]) &&
                                originals[k] - originals[0] === j - targets[0],
                        ))
                ) {
                    targets.forEach((j, k) => {
                        source[j] = originals[k];
                        used.add(originals[k]);
                    });
                } else {
                    unresolved = true;
                    for (const j of targets) ambiguous.add(j);
                }
            }
            for (const i of group.old) {
                if (used.has(i)) continue;
                // An ownerless copy could be a move, not an edit.
                if (unresolved) used.add(i);
                else edits.add(i);
            }
        }
        if (edits.size) {
            // Compare all remaining candidates, not just repeated text.
            // Only a single unmatched pair in the same context is unique.
            const originals = byAnchor(old.keys(), left, (i) => used.has(i));
            const targets = byAnchor(
                next.keys(),
                right,
                (i) => source[i] !== undefined,
            );
            for (const i of edits) {
                const candidates = targets.get(left[i]);
                if (
                    originals.get(left[i])?.length === 1 &&
                    candidates?.length === 1 &&
                    !ambiguous.has(candidates[0])
                )
                    source[candidates[0]] = i;
                used.add(i);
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
                if (!used.has(left) && !ambiguous.has(j)) {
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
