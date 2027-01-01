import { isHistoryTransaction } from "@milkdown/kit/prose/history";
import { Fragment, type Node, type Schema } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey, type Transaction } from "@milkdown/kit/prose/state";
import {
    ReplaceStep,
    Step,
    StepResult,
    StepMap,
} from "@milkdown/kit/prose/transform";
import { ReplaceHits } from "./navigation/replacement-step.ts";

// formatOnly: absent = inserted text, false = inserted then explicitly
// styled, true = a format edit on otherwise unprotected local text.
type Span = {
    from: number;
    to: number;
    source: number;
    offset: number;
    formatOnly?: boolean;
};
// Coordinates relative to a single changed range within a PM step. Size and
// source identity let us reject a vanished or ambiguously remapped inverse.
type Piece = Span & { range: number; size: number };
type Transfer = {
    distance: number;
    batch?: boolean;
    take: Piece[];
    give: Piece[];
    removed?: number;
    added?: number;
};
type Projection = {
    spans: Span[];
    record?: Transfer[];
    repair?: { at: number; content: Fragment };
};
const tracking = new PluginKey<Span[]>("committedRanges");

// Store provenance in the same event as the edit, not a second undo stack.
// The marker changes plugin state only. Its inverse travels with PM's own
// inverse steps, even when the history is trimmed, grouped or remapped.
class Origins extends Step {
    readonly transfers: Transfer[];
    constructor(transfers: Transfer[]) {
        super();
        this.transfers = transfers;
    }
    override apply(doc: Node) {
        return StepResult.ok(doc);
    }
    override invert() {
        return new Origins(
            this.transfers.map(
                ({ distance, take, give, removed, added, batch }) => ({
                    batch,
                    removed: added,
                    added: removed,
                    distance: -distance,
                    take: give,
                    give: take,
                }),
            ),
        );
    }
    override map() {
        return this;
    }
    override toJSON() {
        return { stepType: "siddhiOrigins", transfers: this.transfers };
    }
    static override fromJSON(
        _schema: Schema,
        value: { transfers: Transfer[] },
    ) {
        return new Origins(value.transfers);
    }
}
Step.jsonID("siddhiOrigins", Origins);

// Map only surviving intervals. An insertion inside a protected span splits
// it; deletion records exactly which portion of which origin disappeared.
function project(
    map: StepMap,
    spans: Span[],
    source: number,
    give: Piece[] = [],
    formatting = false,
) {
    const next: Span[] = [],
        taken: Piece[] = [];
    let index = 0,
        start = spans[0]?.from,
        range = 0,
        restored = 0,
        delta = 0,
        removed = 0,
        added = 0;
    function retain(until: number) {
        while (index < spans.length && start < until) {
            const span = spans[index];
            const end = Math.min(span.to, until);
            next.push({
                from: start + delta,
                to: end + delta,
                formatOnly: span.formatOnly,
                source: span.source,
                offset: span.offset + start - span.from,
            });
            if (end < span.to) {
                start = end;
                break;
            }
            start = spans[++index]?.from;
        }
    }
    map.forEach((from, to, newFrom, newTo) => {
        retain(from);
        // forEach supplies ordered ranges. A running delta also avoids
        // repeatedly scanning all earlier hits in a large replacement.
        delta = newTo - to;
        removed += to - from;
        added += newTo - newFrom;
        let styled = from;
        while (index < spans.length && start < to) {
            const span = spans[index];
            taken.push({
                formatOnly: span.formatOnly,
                from: start - from,
                to: Math.min(span.to, to) - from,
                source: span.source,
                offset: span.offset + start - span.from,
                range,
                size: to - from,
            });
            if (formatting) {
                if (styled < start)
                    next.push({
                        from: styled,
                        to: start,
                        source,
                        offset: styled,
                        formatOnly: true,
                    });
                styled = Math.min(span.to, to);
                next.push({
                    from: start,
                    to: styled,
                    source,
                    offset: start,
                    formatOnly: span.formatOnly ?? false,
                });
            }
            if (span.to > to) {
                start = to;
                break;
            }
            start = spans[++index]?.from;
        }
        if (formatting) {
            if (styled < to)
                next.push({
                    from: styled,
                    to,
                    source,
                    offset: styled,
                    formatOnly: true,
                });
        } else if (source && newFrom < newTo)
            next.push({ from: newFrom, to: newTo, source, offset: newFrom });
        while (restored < give.length && give[restored].range === range) {
            const part = give[restored];
            if (part.size !== newTo - newFrom) break;
            next.push({
                from: newFrom + part.from,
                to: newFrom + part.to,
                source: part.source,
                formatOnly: part.formatOnly,
                offset: part.offset,
            });
            restored++;
        }
        range++;
    });
    retain(Infinity);
    // An unrelated insertion and its inverse may temporarily split an
    // interval. Compare ownership, not that incidental segmentation.
    let count = 0;
    for (const span of next) {
        const last = next[count - 1];
        if (
            last &&
            last.to === span.from &&
            last.source === span.source &&
            last.formatOnly === span.formatOnly &&
            last.offset + last.to - last.from === span.offset
        )
            last.to = span.to;
        else next[count++] = span;
    }
    next.length = count;
    return {
        spans: next,
        taken,
        complete: restored === give.length,
        removed,
        added,
    };
}
function matches(actual: Piece[], expected: Piece[]) {
    return (
        actual.length === expected.length &&
        actual.every((a, i) => {
            const b = expected[i];
            return (
                a.source === b.source &&
                a.formatOnly === b.formatOnly &&
                a.offset === b.offset &&
                a.from === b.from &&
                a.to === b.to &&
                a.size === b.size &&
                a.range === b.range
            );
        })
    );
}
function projectEvent(
    tr: Transaction,
    spans: Span[],
    remote: number,
): Projection | undefined {
    const history = isHistoryTransaction(tr);
    const replay = new Map<number, Transfer>();
    if (history) {
        for (const [i, step] of tr.steps.entries()) {
            if (!(step instanceof Origins)) continue;
            for (const transfer of step.transfers) {
                const target = i + transfer.distance;
                if (
                    !tr.steps[target] ||
                    // PM skips failed steps when constructing history. The
                    // surviving marker must still point at its entire batch,
                    // not a neighbouring step that happened to slide over.
                    !!transfer.batch !==
                        tr.steps[target] instanceof ReplaceHits ||
                    tr.steps[target] instanceof Origins ||
                    replay.has(target)
                )
                    return;
                replay.set(target, transfer);
            }
        }
    }
    const record: Transfer[] = [];
    for (const [i, map] of tr.mapping.maps.entries()) {
        const transfer = replay.get(i);
        const step = tr.steps[i];
        if (history && step instanceof ReplaceHits && !transfer?.batch) return;
        // Mark changes move no positions, but invalidate the old content
        // credentials for the affected run, including URL destinations.
        if (!remote && map === StepMap.empty) {
            // A local mark operation neither removes nor restores characters.
            // Bind its inverse to the same explicitly formatted origins. An
            // inherited style on inserted text is not an independent edit.
            const touched = step.touchedMap();
            if (touched !== StepMap.empty) {
                const changed = project(touched, spans, 0).taken.filter(
                    (part) => part.formatOnly !== undefined,
                );
                if (history) {
                    if (!matches(changed, transfer?.take ?? [])) return;
                } else if (changed.length) {
                    record.push({
                        distance: i - tr.steps.length,
                        take: changed,
                        give: changed,
                    });
                }
                continue;
            }
        }
        const formatting = !!remote && map === StepMap.empty;
        const result = project(
            formatting ? step.touchedMap() : map,
            spans,
            remote ? remote + i : 0,
            transfer?.give,
            formatting,
        );
        // Deleting one's own insertion is still legitimate after a peer
        // formatted it. Never copy a stale marked slice back over it.
        if (
            history &&
            !transfer &&
            step instanceof ReplaceStep &&
            !step.slice.size
        ) {
            result.taken = result.taken.filter((piece) => !piece.formatOnly);
        }
        const checkShape =
            !history &&
            (step instanceof ReplaceHits ||
                (step instanceof ReplaceStep &&
                    result.removed > 0 &&
                    result.added > 0));
        if (!result.complete) return;
        if (transfer) {
            // In particular, a later remote deletion must NOT let a redo
            // resurrect an old slice whose contributing origin is now gone.
            if (!matches(result.taken, transfer.take)) return;
            if (
                transfer.removed !== undefined &&
                (result.removed !== transfer.removed ||
                    result.added !== transfer.added)
            )
                return;
        } else if (!remote && (result.taken.length || checkShape)) {
            // An inverse replacement may not reintroduce an old wide slice
            // after a remote deletion contracted its source. Pure insertions
            // and deletions remain mappable without recording their width.
            record.push({
                batch: step instanceof ReplaceHits,
                removed: checkShape ? result.removed : undefined,
                added: checkShape ? result.added : undefined,
                distance: i - tr.steps.length,
                take: result.taken,
                give: [],
            });
        }
        spans = result.spans;
    }
    if (!record.length || tr.getMeta("addToHistory") === false)
        return { spans };
    if (!history) return { spans, record };
    // A previously unguarded inverse deletion now crosses a remote insertion.
    // Reinsert just its protected slices before the view or journal sees it.
    const step = tr.steps[0];
    if (
        tr.steps.length !== 1 ||
        !(step instanceof ReplaceStep) ||
        step.slice.size
    )
        return;
    const start = tr.before.resolve(step.from);
    if (
        !start.parent.isTextblock ||
        !start.sameParent(tr.before.resolve(step.to))
    )
        return;
    let content = Fragment.empty;
    const give: Piece[] = [];
    for (const part of record[0].take) {
        const kept = tr.before.slice(
            step.from + part.from,
            step.from + part.to,
        ).content;
        if (kept.textBetween(0, kept.size, "").length !== kept.size) return;
        const from = content.size;
        content = content.append(kept);
        give.push({ ...part, from, to: content.size });
    }
    if (content.size === step.to - step.from) return;
    for (const part of give) part.size = content.size;
    record[0].distance--;
    record.push({ distance: -1, take: [], give });
    return { spans, record, repair: { at: step.from, content } };
}

export function historyGuard(warn: (message: string) => void) {
    let revision = 0;
    return new Plugin<Span[]>({
        key: tracking,
        // Neighbouring replace steps must keep their identity and order.
        historyPreserveItems: true,
        state: {
            init: () => [],
            apply(tr, previous) {
                const projection: Projection | undefined = tr.getMeta(tracking);
                return projection?.spans ?? previous;
            },
        },
        filterTransaction(tr, state) {
            if (!tr.docChanged) return true;
            const spans = tracking.getState(state)!;
            const source = tr.getMeta("remoteRevision") ? revision + 1 : 0;
            if (source) revision += tr.steps.length;

            const projection = projectEvent(tr, spans, source);
            if (!projection) {
                warn(
                    "这次撤销或重做会覆盖协作者的修改，已保留正文。请手动编辑。",
                );
                return false;
            }
            tr.setMeta(tracking, projection);
            return true;
        },
        appendTransaction(transactions, _before, after) {
            for (const transaction of transactions) {
                const projection: Projection | undefined =
                    transaction.getMeta(tracking);
                if (!projection?.record) continue;
                const tr = after.tr;
                if (projection.repair) {
                    const { at, content } = projection.repair;
                    tr.insert(at, content);
                    // The plugin does not filter its own appended steps.
                    const mapped = project(
                        tr.mapping.maps[0],
                        projection.spans,
                        0,
                        projection.record[1].give,
                    );
                    tr.setMeta(tracking, { spans: mapped.spans });
                }
                return tr.step(new Origins(projection.record));
            }
        },
    });
}
