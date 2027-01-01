import { deepEqual } from "@tanstack/react-router";
import { diffChars } from "diff";
import type { Block, Body } from "../../../shared/documents.ts";
import type { Draft } from "./drafts.ts";

type Edit = { start: number; end: number; text: string };
// diffChars compares Unicode code points. Offsets stay in UTF-16, like
// ProseMirror and selection anchors. A replacement is ONE range, not an
// insertion followed by a deletion that another writer could split.
export function textEdits(before: string, after: string): Edit[] {
    // A single substituted code point has an exact positional alignment.
    // LCS alone may slide it over its equal neighbour (甲乙 -> 乙乙).
    if (before === after) return [];
    let offset = 0;
    for (const char of before) {
        if (!after.startsWith(char, offset)) {
            const replacement = after.codePointAt(offset);
            if (replacement !== undefined) {
                const text = String.fromCodePoint(replacement);
                const end = offset + char.length;
                if (before.slice(end) === after.slice(offset + text.length))
                    return [{ start: offset, end, text }];
            }
            break;
        }
        offset += char.length;
    }
    // Bound the diff to the changed middle. A large paste or a timed out
    // comparison must not put unchanged paragraph text into an inverse step.
    let end = before.length,
        limit = after.length;
    while (
        end > offset &&
        limit > offset &&
        before.charCodeAt(end - 1) === after.charCodeAt(limit - 1)
    ) {
        end--;
        limit--;
    }
    if (
        end < before.length &&
        before.charCodeAt(end) >= 0xdc00 &&
        before.charCodeAt(end) <= 0xdfff
    ) {
        end++;
        limit++;
    }
    const middle = after.slice(offset, limit);
    const parts =
        end === offset || limit === offset
            ? undefined
            : diffChars(before.slice(offset, end), middle, {
                  maxEditLength: 2048,
                  timeout: 60,
              });
    if (!parts) return [{ start: offset, end, text: middle }];
    let start = offset;
    const edits: Edit[] = [];
    for (const { added, removed, value } of parts) {
        if (added || removed) {
            let edit = edits.at(-1);
            if (!edit || edit.end !== start) {
                edit = { start, end: start, text: "" };
                edits.push(edit);
            }
            if (added) edit.text += value;
            else edit.end += value.length;
        }
        if (!added) start += value.length;
    }
    return edits;
}
// A diff for display can choose any shortest alignment. A merge cannot:
// compare both directions, refusing ambiguous repeated insertions/deletions.
function aligned(before: string, after: string) {
    const forward = textEdits(before, after);
    const reverse = (value: string) => Array.from(value).reverse().join("");
    const backward = textEdits(reverse(before), reverse(after));
    if (backward.length !== forward.length) return;
    for (const [i, edit] of forward.entries()) {
        const other = backward[backward.length - 1 - i];
        if (
            edit.start !== before.length - other.end ||
            edit.end !== before.length - other.start ||
            edit.text !== reverse(other.text)
        )
            return;
    }
    return forward;
}
function mergeText(before: string, left: string, right: string) {
    const a = aligned(before, left),
        b = aligned(before, right);
    if (!a || !b) return;
    const edits = a
        .concat(b)
        .sort((x, y) => x.start - y.start || x.end - y.end);
    let previous: Edit | undefined;
    let offset = 0,
        result = "";
    for (const edit of edits) {
        if (
            previous &&
            previous.start === edit.start &&
            previous.end === edit.end
        ) {
            if (previous.text !== edit.text) return;
            continue;
        }
        if (edit.start < offset) return;
        result += before.slice(offset, edit.start) + edit.text;
        offset = edit.end;
        previous = edit;
    }
    return result + before.slice(offset);
}
function mergeBlock(
    before: Block,
    left: Block,
    right: Block,
): Block | undefined {
    if (deepEqual(before, left) || deepEqual(left, right)) return right;
    if (deepEqual(before, right)) return left;
    const original = before.content?.[0];
    // One homogeneous text run only. Never infer mark, URL, embedded image,
    // table or list ownership from the apparent plain text of a block.
    for (const block of [before, left, right]) {
        if (
            block.type !== before.type ||
            !deepEqual(block.attrs, before.attrs) ||
            (block.content?.length ?? 0) > 1
        )
            return;
        const node = block.content?.[0];
        if (
            node &&
            (node.type !== "text" ||
                !deepEqual(node.marks, original?.marks) ||
                !deepEqual(node.attrs, original?.attrs))
        )
            return;
    }
    const text = mergeText(
        original?.text ?? "",
        left.content?.[0]?.text ?? "",
        right.content?.[0]?.text ?? "",
    );
    if (text === undefined) return;
    return text
        ? { ...before, content: [{ type: "text", ...original, text }] }
        : { type: before.type, attrs: before.attrs };
}
// An adjacent inserted block may own content removed from its predecessor,
// even when the author subsequently lengthened that predecessor. Only rule
// out a transfer if the original characters provably stayed in this block.
function maySplit(original: Block, head: Block) {
    const text = plainRun(original),
        updated = plainRun(head);
    if (!text || !updated) return true;
    const edits = aligned(text, updated);
    return !edits || edits.some((edit) => edit.start !== edit.end);
}
function plainRun(block: Block) {
    const node = block.content?.[0];
    if (
        block.content?.length === 1 &&
        node?.type === "text" &&
        !node.marks?.length &&
        !node.attrs
    )
        return node.text;
}
// Enter keeps the prefix ID and moves the suffix into a fresh block. Only
// project edits across a proven, lossless split, never across the cut itself.
function mergeSplit(original: Block, head: Block, tail: Block, other: Block) {
    const text = plainRun(original),
        prefix = plainRun(head),
        suffix = plainRun(tail),
        updated = plainRun(other);
    if (
        !text ||
        !prefix ||
        !suffix ||
        !updated ||
        prefix + suffix !== text ||
        other.type !== original.type ||
        !deepEqual(other.attrs, original.attrs)
    )
        return;
    const changes = aligned(text, updated);
    if (!changes) return;
    let cut = prefix.length;
    for (const change of changes) {
        if (change.start === prefix.length && change.end === change.start)
            return;
        if (change.end <= prefix.length)
            cut += change.text.length - (change.end - change.start);
        else if (change.start < prefix.length) return;
    }
    if (!cut || cut >= updated.length) return;
    return {
        head: {
            ...head,
            content: [{ type: "text", text: updated.slice(0, cut) }],
        },
        tail: {
            ...tail,
            content: [{ type: "text", text: updated.slice(cut) }],
        },
    };
}
function indexChanges(body: Body, positions: Map<string, number>) {
    const retained = new Map<string, Block>();
    const inserted = new Map<number, Block[]>();
    let gap = 0;
    for (const block of body.content) {
        const id = block.attrs.blockId;
        const index = positions.get(id);
        if (index === undefined) {
            const run = inserted.get(gap);
            if (run) run.push(block);
            else inserted.set(gap, [block]);
        } else {
            if (index < gap) return; // A move breaks the common ordering.
            retained.set(id, block);
            gap = index + 1;
        }
    }
    return { retained, inserted };
}
export function mergeDraft(
    base: Draft,
    local: Draft,
    remote: Draft,
): Draft | undefined {
    if (
        (base.title === local.title && deepEqual(base.body, local.body)) ||
        (remote.title === local.title && deepEqual(remote.body, local.body))
    )
        return remote;
    if (
        local.title !== base.title &&
        remote.title !== base.title &&
        local.title !== remote.title
    )
        return;
    const title = local.title === base.title ? remote.title : local.title;
    const blocks = base.body.content;
    const positions = new Map(blocks.map((b, i) => [b.attrs.blockId, i]));
    const left = indexChanges(local.body, positions),
        right = indexChanges(remote.body, positions);
    if (!left || !right) return;
    const content: Block[] = [];
    const additions = new Set<string>();
    let splitTail: Block | undefined;
    for (let i = 0; i <= blocks.length; i++) {
        const a = left.inserted.get(i),
            b = right.inserted.get(i);
        if (a && b && !deepEqual(a, b)) return;
        for (const block of a ?? b ?? []) {
            if (additions.has(block.attrs.blockId)) return;
            additions.add(block.attrs.blockId);
            content.push(splitTail ?? block);
            splitTail = undefined;
        }
        if (i === blocks.length) break;
        const before = blocks[i];
        const id = before.attrs.blockId;
        const l = left.retained.get(id),
            r = right.retained.get(id);
        if (!l || !r) {
            if ((l || r) && !deepEqual(l ?? r, before)) return;
            continue;
        }
        const afterLeft = left.inserted.get(i + 1),
            afterRight = right.inserted.get(i + 1);
        if (
            (afterLeft || afterRight) &&
            !deepEqual(before, l) &&
            !deepEqual(before, r)
        ) {
            const leftSplit = afterLeft && maySplit(before, l);
            const rightSplit = afterRight && maySplit(before, r);
            if (leftSplit || rightSplit) {
                if (afterLeft && afterRight) return;
                const split = leftSplit
                    ? mergeSplit(before, l, afterLeft[0], r)
                    : mergeSplit(before, r, afterRight![0], l);
                if (!split) return;
                content.push(split.head);
                splitTail = split.tail;
                continue;
            }
        }
        const merged = mergeBlock(before, l, r);
        if (!merged) return;
        content.push(merged);
    }
    if (!content.length || content.length > 10000) return;
    return { title, private: remote.private, body: { type: "doc", content } };
}
