// Adapted from Searcher web/src/features/documents/document-replace.ts @ cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a.
import { closeHistory } from "@milkdown/kit/prose/history";
import { StepMap } from "@milkdown/kit/prose/transform";
import type { EditorView } from "@milkdown/kit/prose/view";
import {
    type DocumentHit,
    type ReplaceScope,
    replacementHits,
    replaceDocumentText,
} from "./document-find.ts";

export const expired = "内容或范围已变化，请重新预览";

export function previewReplacement(
    view: EditorView,
    scope: ReplaceScope,
    hits: readonly DocumentHit[],
    index: number,
    replacement: string,
): ReplacePreview | string {
    const { doc: original, selection } = view.state;
    const selected = replacementHits(hits, index, scope, selection);
    if (!selected.length)
        return scope === "selection"
            ? "请在正文选中要替换的文字"
            : "没有可替换的匹配";
    // A literal no-op spanning two styles must not flatten their marks.
    const changed = selected.filter((hit) => hit.matched !== replacement);
    if (!changed.length) return "替换前后内容相同";
    // Bound expansion before materializing strings: the entire API request is limited to 1 MiB.
    if (changed.length * replacement.length > 1024 * 1024)
        return "替换后正文过长，请缩小范围或精简替换内容";
    const next = replaceDocumentText(original, changed, replacement);
    function valid(target: EditorView) {
        return (
            target === view &&
            !view.isDestroyed &&
            view.editable &&
            !view.composing &&
            view.state.doc === original &&
            (scope !== "selection" || selection.eq(view.state.selection))
        );
    }
    return {
        scope,
        changed,
        valid,
        apply(target: EditorView) {
            if (!valid(target)) return false;
            const { tr, selection } = view.state;
            const from = changed[0].from;
            const to = changed[changed.length - 1].to;
            // A single slice avoids quadratic steps for repeated hits in one textblock.
            tr.replace(
                from,
                to,
                next.slice(
                    from,
                    to + next.content.size - original.content.size,
                ),
            );
            if (!tr.doc.eq(next)) return false;
            // Map just the actual edits, not the enclosing slice, including backward selections.
            const ranges: number[] = [];
            for (const hit of changed)
                ranges.push(hit.from, hit.to - hit.from, replacement.length);
            tr.setSelection(selection.map(tr.doc, new StepMap(ranges)));
            view.dispatch(closeHistory(tr));
            if (view.state.doc === original) return false;
            view.dispatch(closeHistory(view.state.tr));
            view.focus();
            return true;
        },
    };
}

export interface ReplacePreview {
    scope: ReplaceScope;
    changed: DocumentHit[];
    valid(target: EditorView): boolean;
    apply(target: EditorView): boolean;
}
