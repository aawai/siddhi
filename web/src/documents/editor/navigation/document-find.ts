// Adapted from Searcher web/src/features/documents/document-find.ts @ cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a.
import {
    Fragment,
    type Mark,
    type Node as ProseNode,
} from "@milkdown/kit/prose/model";

interface FindRange {
    from: number;
    to: number;
}

export interface DocumentHit extends FindRange {
    protected: boolean;
    matched: string;
}

export type ReplaceScope = "current" | "selection" | "all";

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
    function scan(text: string, start: number, protectedText: boolean) {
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
                protected: protectedText,
                matched: m[0],
            });
        }
    }
    doc.descendants((block, pos) => {
        if (range && (pos >= range.to || pos + block.nodeSize <= range.from))
            return false;
        if (!block.isTextblock) return;
        // Join adjacent styles for literal search. Never splice across an atom,
        // link boundary, code span, or block when replacing.
        let text = "";
        let start = 0;
        const boundaries: number[] = [];
        const protectedRuns: FindRange[] = [];
        let link: Mark | undefined;
        let linkStart = 0;
        let protectedStart = 0;
        let bare = false;
        function closeLink(to: number) {
            if (link && bare && link.attrs.href.length === to - linkStart) {
                // The whole URL supersedes any code spans inside it. Keep the
                // intervals ordered for the linear intersection scan.
                protectedRuns.length = protectedStart;
                protectedRuns.push({ from: linkStart, to });
            }
        }
        function flush() {
            if (!text) return;
            closeLink(start + text.length);
            const first = hits.length;
            scan(
                text,
                start,
                Boolean(
                    block.type.spec.code || block.type.name === "code_block",
                ),
            );
            let b = 0,
                p = 0;
            for (let i = first; i < hits.length; i++) {
                const hit = hits[i];
                while (boundaries[b] <= hit.from) b++;
                while (
                    p < protectedRuns.length &&
                    protectedRuns[p].to <= hit.from
                )
                    p++;
                if (boundaries[b] < hit.to || protectedRuns[p]?.from < hit.to)
                    hit.protected = true;
            }
            text = "";
            boundaries.length = protectedRuns.length = 0;
        }
        block.forEach((node, offset) => {
            const from = pos + 1 + offset;
            if (!node.isText) {
                flush();
                return;
            }
            const mark = node.marks.find((m) => m.type.name === "link");
            if (!text) start = from;
            if (!text || (mark !== link && !(link && mark?.eq(link)))) {
                if (text) {
                    closeLink(from);
                    boundaries.push(from);
                }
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
            ) {
                protectedRuns.push({ from, to: from + node.nodeSize });
            }
            text += node.text;
        });
        flush();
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

/** Linear even for one-character searches in a long paragraph. Never interpret $& or Markdown. */
export function replaceDocumentText(
    doc: ProseNode,
    hits: readonly FindRange[],
    replacement: string,
) {
    let i = 0;
    function rewrite(text: string, pos: number) {
        const end = pos + text.length;
        let cursor = pos;
        let result = "";
        while (i < hits.length && hits[i].from < end) {
            const hit = hits[i];
            if (hit.from >= pos)
                result +=
                    text.slice(cursor - pos, hit.from - pos) + replacement;
            cursor = hit.to;
            if (cursor > end) return result;
            i++;
        }
        return result + text.slice(cursor - pos);
    }
    function visit(node: ProseNode, start: number): ProseNode {
        const children: ProseNode[] = [];
        node.forEach((child, offset) => {
            const pos = start + offset;
            if (i >= hits.length || hits[i].from >= pos + child.nodeSize)
                children.push(child);
            else if (!child.isText) children.push(visit(child, pos + 1));
            else {
                const value = rewrite(child.text!, pos);
                if (value)
                    children.push(node.type.schema.text(value, child.marks));
            }
        });
        return node.copy(Fragment.fromArray(children));
    }
    return visit(doc, 0);
}
