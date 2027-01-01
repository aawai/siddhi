import {
    Fragment,
    Mark,
    type Node,
    type Schema,
} from "@milkdown/kit/prose/model";
import {
    Mapping,
    Step,
    StepMap,
    StepResult,
    type Mappable,
} from "@milkdown/kit/prose/transform";
import { replacementProtection, type DocumentHit } from "./document-find.ts";

// A sparse PM step: each hit has its own range and inverse, but the document
// tree is traversed only once, even for thousands of hits in one paragraph.
type Edit = { from: number; before: Fragment; after: Fragment };
// Only local history can prove that a replacement itself joined protected
// runs or made a link bare. Keep the immutable source block once per batch
// of marked hits, indexed by its first edit, never in the serialized step.
type Context = { block: Node; offset: number };
export class ReplaceHits extends Step {
    readonly edits: Edit[];
    private readonly contexts?: ReadonlyMap<number, Context>;
    private readonly inverse: boolean;
    constructor(
        edits: Edit[],
        contexts?: ReadonlyMap<number, Context>,
        inverse = false,
    ) {
        super();
        this.edits = edits;
        this.contexts = contexts;
        this.inverse = inverse;
    }
    static create(doc: Node, hits: DocumentHit[], replacement: string) {
        const edits: Edit[] = [];
        let contexts: Map<number, Context> | undefined;
        let i = 0,
            part = Fragment.empty,
            insert = Fragment.empty;
        doc.descendants((node, pos) => {
            const end = pos + node.nodeSize;
            if (i === hits.length || hits[i].from >= end) return false;
            if (
                node.isTextblock &&
                (node.childCount > 1 || node.firstChild?.marks.length) &&
                !hits[i].protected
            ) {
                contexts ??= new Map();
                contexts.set(i, {
                    block: node,
                    offset: hits[i].from - pos - 1,
                });
            }
            if (!node.isText) return;
            let next: Fragment | undefined;
            while (i < hits.length && hits[i].from < end) {
                const hit = hits[i];
                if (hit.from >= pos) {
                    next ??= replacement
                        ? Fragment.from(
                              doc.type.schema.text(replacement, node.marks),
                          )
                        : Fragment.empty;
                    insert = next;
                }
                const previous = edits.at(-1)?.before;
                if (
                    hit.from >= pos &&
                    hit.to <= end &&
                    previous?.childCount === 1 &&
                    previous.firstChild!.sameMarkup(node) &&
                    previous.firstChild!.text === hit.matched
                ) {
                    part = previous;
                } else
                    part = part.append(
                        Fragment.from(
                            node.cut(
                                Math.max(0, hit.from - pos),
                                Math.min(end, hit.to) - pos,
                            ),
                        ),
                    );
                if (hit.to > end) break;
                edits.push({ from: hit.from, before: part, after: insert });
                part = Fragment.empty;
                i++;
            }
        });
        return new ReplaceHits(edits, contexts);
    }
    override getMap() {
        const ranges: number[] = [];
        for (const { from, before, after } of this.edits)
            ranges.push(from, before.size, after.size);
        return new StepMap(ranges);
    }
    override invert() {
        let delta = 0;
        return new ReplaceHits(
            this.edits.map(({ from, before, after }) => {
                const position = from + delta;
                delta += after.size - before.size;
                return { from: position, before: after, after: before };
            }),
            this.contexts,
            !this.inverse,
        );
    }
    override map(mapping: Mappable) {
        // PM may pass another large batch (and its inverse) as part of
        // history remapping. Cancel directly mirrored pairs, then sweep each
        // ordered map once instead of searching it separately for every hit.
        const maps: StepMap[] = [];
        if (mapping instanceof Mapping) {
            const indices: number[] = [];
            for (let i = mapping.from; i < mapping.to; i++) {
                const map = mapping.maps[i];
                if (map === StepMap.empty) continue;
                if (indices.length && mapping.getMirror(i) === indices.at(-1)) {
                    indices.pop();
                    maps.pop();
                } else {
                    indices.push(i);
                    maps.push(map);
                }
            }
        } else if (mapping instanceof StepMap) maps.push(mapping);
        else {
            const edits: Edit[] = [];
            for (const { from, before, after } of this.edits) {
                const start = mapping.map(from, 1);
                if (
                    before.size &&
                    mapping.map(from + before.size, -1) !== start + before.size
                )
                    return null;
                edits.push({ from: start, before, after });
            }
            return new ReplaceHits(edits, this.contexts, this.inverse);
        }
        if (!maps.length) return this;
        const edits = this.edits.slice();
        for (const map of maps) {
            let i = 0,
                delta = 0,
                invalid = false;
            function advance(stop: number) {
                while (i < edits.length) {
                    const edit = edits[i];
                    if (
                        edit.from >= stop ||
                        edit.from + edit.before.size > stop
                    )
                        break;
                    if (delta) edits[i] = { ...edit, from: edit.from + delta };
                    i++;
                }
            }
            map.forEach((from, to, _newFrom, newTo) => {
                advance(from);
                if (i < edits.length && edits[i].from < to) invalid = true;
                delta = newTo - to;
            });
            if (invalid) return null;
            advance(Infinity);
        }
        return new ReplaceHits(edits, this.contexts, this.inverse);
    }
    override apply(doc: Node) {
        let i = 0,
            invalid = false;
        const edits = this.edits;
        const contexts = this.inverse ? this.contexts : undefined;
        function visit(node: Node, start: number): Node {
            if (
                invalid ||
                i === edits.length ||
                edits[i].from > start + node.content.size
            )
                return node;
            const children: Node[] = [];
            if (!node.isTextblock) {
                node.forEach((child, offset) =>
                    children.push(
                        child.isLeaf ? child : visit(child, start + offset + 1),
                    ),
                );
                return node.copy(Fragment.fromArray(children));
            }
            let index = 0,
                pos = start,
                cursor = start,
                buffer = "";
            let marks: readonly Mark[] = [];
            function flush() {
                if (buffer) children.push(node.type.schema.text(buffer, marks));
                buffer = "";
            }
            function emit(text: string, style: readonly Mark[]) {
                if (!Mark.sameSet(marks, style)) {
                    flush();
                    marks = style;
                }
                buffer += text;
            }
            function copyUntil(stop: number) {
                while (cursor < stop) {
                    const child = node.child(index);
                    const end = Math.min(pos + child.nodeSize, stop);
                    if (child.isText)
                        emit(
                            child.text!.slice(cursor - pos, end - pos),
                            child.marks,
                        );
                    else {
                        flush();
                        children.push(child);
                    }
                    cursor = end;
                    if (cursor === pos + child.nodeSize) {
                        index++;
                        pos = end;
                    }
                }
            }
            const limit = start + node.content.size;
            const protectedAt = replacementProtection(node, start);
            const first = i;
            let restore: Node | undefined;
            while (i < edits.length && edits[i].from <= limit) {
                const { from, before, after } = edits[i++];
                if (from < cursor || from + before.size > limit) {
                    invalid = true;
                    return node;
                }
                if (!restore && protectedAt(from, from + before.size)) {
                    const context = contexts?.get(first);
                    if (
                        !context ||
                        context.offset !== edits[first].from - start ||
                        !node.sameMarkup(context.block)
                    ) {
                        invalid = true;
                        return node;
                    }
                    restore = context.block;
                }
                copyUntil(from);
                // Check the exact marked source, not just the old length. If
                // a hit changed, fail the whole event, never a partial batch.
                for (let j = 0; j < before.childCount; j++) {
                    const run = before.child(j),
                        actual = node.maybeChild(index);
                    if (
                        !actual?.isText ||
                        !run.sameMarkup(actual) ||
                        !actual.text!.startsWith(run.text!, cursor - pos)
                    ) {
                        invalid = true;
                        return node;
                    }
                    cursor += run.nodeSize;
                    if (cursor === pos + actual.nodeSize) {
                        index++;
                        pos = cursor;
                    }
                }
                for (let j = 0; j < after.childCount; j++) {
                    const run = after.child(j);
                    if (!run.isText) {
                        invalid = true;
                        return node;
                    }
                    emit(run.text!, run.marks);
                }
            }
            copyUntil(limit);
            flush();
            const content = Fragment.fromArray(children);
            // Together with the exact matched fragments above, reconstructing
            // the complete original block proves the protected result was ours.
            if (
                !node.type.validContent(content) ||
                (restore && !content.eq(restore.content))
            ) {
                invalid = true;
                return node;
            }
            return node.copy(content);
        }
        const next = visit(doc, 0);
        return invalid || i !== edits.length
            ? StepResult.fail("替换范围已变化")
            : StepResult.ok(next);
    }
    override toJSON() {
        return {
            stepType: "siddhiReplaceHits",
            edits: this.edits.map(({ from, before, after }) => ({
                from,
                before: before.toJSON(),
                after: after.toJSON(),
            })),
        };
    }
    static override fromJSON(
        schema: Schema,
        value: { edits: { from: number; before: unknown; after: unknown }[] },
    ) {
        return new ReplaceHits(
            value.edits.map(({ from, before, after }) => ({
                from,
                before: Fragment.fromJSON(schema, before),
                after: Fragment.fromJSON(schema, after),
            })),
        );
    }
}
Step.jsonID("siddhiReplaceHits", ReplaceHits);
