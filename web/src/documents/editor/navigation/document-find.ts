// Adapted from Searcher web/src/features/documents/document-find.ts @ cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a.
import { type Mark, type Node as ProseNode } from "@milkdown/kit/prose/model";

interface FindRange {
    from: number;
    to: number;
}

export interface DocumentHit extends FindRange {
    protected: boolean;
    matched: string;
}

export type ReplaceScope = "current" | "selection" | "all";

// Search and history replay consume intervals in document order. Keep the
// protection decision identical for both, including zero-width restorations.
export function replacementProtection(block: ProseNode, start: number) {
    if (block.type.spec.code || block.type.name === "code_block")
        return () => true;
    const boundaries: number[] = [],
        protectedRuns: FindRange[] = [];
    let link: Mark | undefined,
        linkStart = 0,
        protectedStart = 0,
        bare = false;
    function closeLink(to: number) {
        if (link && bare && link.attrs.href.length === to - linkStart) {
            // A bare URL supersedes any inline code runs in its label.
            protectedRuns.length = protectedStart;
            protectedRuns.push({ from: linkStart, to });
        }
    }
    block.forEach((node, offset) => {
        const from = start + offset;
        if (!node.isText) {
            closeLink(from);
            link = undefined;
            protectedRuns.push({ from, to: from + node.nodeSize });
            return;
        }
        const mark = node.marks.find((m) => m.type.name === "link");
        if (mark !== link && !(link && mark?.eq(link))) {
            closeLink(from);
            boundaries.push(from);
            link = mark;
            linkStart = from;
            protectedStart = protectedRuns.length;
            bare = true;
        }
        if (link && bare)
            bare = link.attrs.href.startsWith(node.text, from - linkStart);
        if (
            node.marks.some(
                (m) => m.type.spec.code || m.type.name === "inlineCode",
            )
        )
            protectedRuns.push({ from, to: from + node.nodeSize });
    });
    closeLink(start + block.content.size);
    let boundary = 0,
        run = 0;
    return (from: number, to: number) => {
        while (boundaries[boundary] <= from) boundary++;
        while (run < protectedRuns.length && protectedRuns[run].to <= from)
            run++;
        if (
            from === to &&
            protectedRuns[run - 1]?.to === from &&
            protectedRuns[run]?.from === from
        )
            return true;
        return boundaries[boundary] < to || protectedRuns[run]?.from < to;
    };
}

export function findDocumentText(
    doc: ProseNode,
    query: string,
    range?: FindRange,
) {
    const hits: DocumentHit[] = [];
    if (!query) return hits;
    const literal = new RegExp(
        query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        "giu",
    );
    function scan(
        text: string,
        start: number,
        protectedAt: (from: number, to: number) => boolean,
    ) {
        // Match inside the selection, not over the full run: an earlier
        // overlapping match outside the selection must not consume its prefix.
        if (range) {
            const lo = Math.max(0, range.from - start);
            const hi = Math.min(text.length, range.to - start);
            if (hi <= lo) return;
            text = text.slice(lo, hi);
            start += lo;
        }
        for (let m; (m = literal.exec(text));) {
            const from = start + m.index;
            hits.push({
                from,
                to: from + m[0].length,
                protected: protectedAt(from, from + m[0].length),
                matched: m[0],
            });
        }
    }
    doc.descendants((block, pos) => {
        if (range && (pos >= range.to || pos + block.nodeSize <= range.from))
            return false;
        if (!block.isTextblock) return;
        const protectedAt = replacementProtection(block, pos + 1);
        let text = "",
            start = 0;
        block.forEach((node, offset) => {
            if (!node.isText) {
                if (text) scan(text, start, protectedAt);
                text = "";
                return;
            }
            if (!text) start = pos + offset + 1;
            text += node.text;
        });
        if (text) scan(text, start, protectedAt);
        return false;
    });
    return hits;
}

export function replacementHits(
    hits: readonly DocumentHit[],
    index: number,
    scope: ReplaceScope,
    selection: FindRange,
) {
    if (scope === "current")
        return hits[index] && !hits[index].protected ? [hits[index]] : [];
    if (scope === "all") return hits.filter((hit) => !hit.protected);
    return hits.filter(
        (hit) =>
            !hit.protected &&
            selection.from <= hit.from &&
            hit.to <= selection.to,
    );
}
