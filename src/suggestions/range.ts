import type { PoolClient } from "pg";
import { isDeepStrictEqual } from "node:util";
import { diffChars } from "diff";
import type { Block, ProseNode, Source } from "../../shared/documents.ts";
import { plainText } from "../../shared/plain.ts";
import { fingerprint, invalid, Rejection } from "../write.ts";

function conflict(): never {
    throw new Rejection(
        409,
        "SUGGESTION_CONFLICT",
        "选区已变化或不能唯一定位。请对照原文，重新选择后再提建议。",
    );
}

// Walk the same UTF-16 coordinates as plainText. A suggestion can cross
// formatting runs, but never consume an inline atom or structural boundary.
function span(block: Block, start: number, quote: string) {
    const end = start + quote.length;
    // Nested containers have no block IDs. Bind their sibling positions,
    // not inline run positions, which may split on unrelated formatting.
    const path: { node: ProseNode; ordinal: number }[] = [];
    let offset = 0;
    function visit(
        node: ProseNode,
        ordinal = 0,
    ):
        | {
              children: ProseNode[];
              first: number;
              last: number;
              left: string;
              right: string;
              signature: string;
          }
        | undefined {
        if (!node.content) {
            offset += plainText(node).length;
            return;
        }
        const children = node.content;
        const inline = ["paragraph", "heading", "code_block"].includes(
            node.type,
        );
        path.push({ node, ordinal });
        for (let i = 0; i < children.length; i++) {
            if (i && !inline) offset++;
            const child = children[i];
            if (
                inline &&
                child.type === "text" &&
                child.text &&
                offset <= start &&
                start < offset + child.text.length
            ) {
                const left = child.text.slice(0, start - offset);
                const runs = [];
                for (let j = i; j < children.length; j++) {
                    const run = children[j];
                    if (run.type !== "text" || !run.text) return;
                    runs.push([
                        run.marks,
                        run.attrs,
                        Math.min(offset + run.text.length, end) -
                            Math.max(offset, start),
                    ]);
                    if (offset + run.text.length >= end) {
                        return {
                            children,
                            first: i,
                            last: j,
                            left,
                            right: run.text.slice(end - offset),
                            signature: fingerprint([
                                path.map(({ node: n, ordinal }) => [
                                    ordinal,
                                    n.type,
                                    n.attrs,
                                    n.marks,
                                ]),
                                runs,
                            ]),
                        };
                    }
                    offset += run.text.length;
                }
                return;
            }
            const found = visit(child, i);
            if (found) return found;
            if (offset > start) break;
        }
        path.pop();
    }
    return visit(block);
}

export function validateRange(block: Block, source: Source) {
    const { quote, start, end } = source;
    if (
        plainText(block).slice(start, end) !== quote ||
        !span(block, start, quote)
    )
        invalid("请在同一段内选择连续文字，不含图片和分隔符。");
}

type Step = {
    block: Block;
    applied: number | null;
    quote: string | null;
    replacement: string | null;
};
// Use only a single uninterrupted unchanged run, never a search hit. An
// insertion inside the quote splits the run; large or ambiguous diffs fail closed.
function alignedStart(
    before: string,
    after: string,
    start: number,
    end: number,
) {
    const parts =
        diffChars(before, after, { maxEditLength: 2048, timeout: 60 }) ??
        conflict();
    let old = 0,
        next = 0;
    for (const part of parts) {
        if (
            !part.added &&
            !part.removed &&
            old <= start &&
            end <= old + part.value.length
        )
            return next + start - old;
        if (!part.added) old += part.value.length;
        if (!part.removed) next += part.value.length;
    }
    return conflict();
}

// Known edits carry exact half-open intervals. For ordinary saves prove the
// same range in both directions, across every intermediate revision.
function mapRange(before: string, after: string, start: number, quote: string) {
    if (
        before.indexOf(quote) !== before.lastIndexOf(quote) ||
        after.indexOf(quote) !== after.lastIndexOf(quote)
    )
        conflict();
    const end = start + quote.length;
    if (after.startsWith(before.slice(0, end))) return start;
    if (after.endsWith(before.slice(start)))
        return start + after.length - before.length;
    const forward = alignedStart(before, after, start, end);
    const reverse = (s: string) => Array.from(s).reverse().join("");
    const backward = alignedStart(
        reverse(before),
        reverse(after),
        before.length - end,
        before.length - start,
    );
    if (forward !== after.length - backward - quote.length) conflict();
    return forward;
}

// Editing and restoring a quote cannot resurrect a proposal.
export async function applyRange(
    client: PoolClient,
    source: Source,
    head: number,
    replacement: string,
) {
    const { documentId, blockId, revision, quote } = source;
    let start = source.start;
    let previous: string | undefined;
    let signature: string | undefined;
    let result: Block | undefined;
    for (let first = revision; first <= head; first += 16) {
        const last = Math.min(head, first + 15);
        const { rows } = await client.query<Step>(
            `select r.body->'content'->b.ordinal as block,s.applied_offset as applied,s.quote,s.replacement
    from document_blocks b join document_revisions r using(document_id,revision)
    left join document_suggestions s on s.document_id=b.document_id and s.decided_revision=b.revision and s.block_id=b.block_id and s.decision='accept'
    where b.document_id=$1 and b.block_id=$2 and b.revision between $3 and $4 order by b.revision`,
            [documentId, blockId, first, last],
        );
        if (rows.length !== last - first + 1) conflict();
        for (const step of rows) {
            const text = plainText(step.block);
            if (previous !== undefined && step.applied !== null) {
                const at = step.applied;
                if (at + step.quote!.length <= start)
                    start += step.replacement!.length - step.quote!.length;
                else if (at < start + quote.length) conflict();
            } else if (previous !== undefined && text !== previous) {
                start = mapRange(previous, text, start, quote);
            }
            if (text.slice(start, start + quote.length) !== quote) conflict();
            const range = span(step.block, start, quote) ?? conflict();
            if (signature !== undefined && signature !== range.signature)
                conflict();
            signature = range.signature;
            previous = text;
            result = step.block;
        }
    }
    const block = result ?? conflict();
    const { children, first, last, left, right } =
        span(block, start, quote) ?? conflict();
    const nodes: ProseNode[] = [];
    if (first === last) {
        const text = left + replacement + right;
        if (text) nodes.push({ ...children[first], text });
    } else {
        if (left) nodes.push({ ...children[first], text: left });
        if (replacement) {
            const runs = children.slice(first, last + 1);
            const marks = runs[0].marks?.filter((mark) =>
                runs.every((run) =>
                    run.marks?.some((m) => isDeepStrictEqual(m, mark)),
                ),
            );
            if (
                runs.some((run) =>
                    run.marks?.some(
                        (mark) =>
                            mark.type === "link" &&
                            !marks?.some((m) => isDeepStrictEqual(m, mark)),
                    ),
                )
            )
                throw new Rejection(
                    409,
                    "SUGGESTION_CONFLICT",
                    "选区包含不同链接，无法保留原目标。请按链接分别提交建议。",
                );
            nodes.push({
                type: "text",
                text: replacement,
                ...(marks?.length ? { marks } : {}),
            });
        }
        if (right) nodes.push({ ...children[last], text: right });
    }
    children.splice(first, last - first + 1, ...nodes);
    return { block, start };
}
