import { maxQueryLength } from "../../shared/search.ts";

const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
// Use the same ASCII folding as lower(... collate "C") in the literal check.
// Neither normalization nor locale-dependent expansions may shift offsets.
const fold = (value: string) => value.replace(/[A-Z]/g, (s) => s.toLowerCase());

function words(value: string) {
    const terms = new Set<string>();
    for (const { isWordLike, segment } of segmenter.segment(value)) {
        // A single identifier can be larger than a PostgreSQL lexeme. Its
        // individual grams remain searchable even when the word is omitted.
        if (
            isWordLike &&
            segment.length <= maxQueryLength &&
            !segment.includes(" ")
        )
            terms.add("w" + segment);
    }
    return terms;
}

function grams(value: string, indexing: boolean) {
    const terms = new Set<string>();
    let previous = "";
    for (const ch of value) {
        if (ch === " ") {
            previous = "";
            continue;
        }
        if (indexing || !previous) terms.add("g" + ch);
        if (previous) terms.add("g" + previous + ch);
        previous = ch;
    }
    return terms;
}

// Pre-tokenized tsvectors and tsqueries avoid the built-in parser dropping
// punctuation, splitting mixed scripts, or treating user text as operators.
function conjunction(terms: Set<string>) {
    return Array.from(
        terms,
        (term) => "'" + term.replace(/['\\]/g, "$&$&") + "'",
    ).join(" & ");
}
export function queryTerms(text: string) {
    const value = fold(text);
    const required = conjunction(grams(value, false));
    return { required, boost: conjunction(words(value)) || required };
}

// Each vector is positionless and bounded to about 3 * 4K terms. Overlap
// by the longest accepted query, without ever cutting a surrogate pair.
const stride = 4096;
export function* chunks(text: string) {
    for (let part = 0, start = 0; ; part++) {
        let next = start + stride;
        if (text.codePointAt(next - 1)! > 0xffff) next++;
        let end = next + maxQueryLength;
        if (text.codePointAt(end - 1)! > 0xffff) end++;
        const plain = text.slice(start, end);
        const value = fold(plain);
        const terms = grams(value, true);
        for (const word of words(value)) terms.add(word);
        yield { part, plain, terms: Array.from(terms).join(" ") };
        if (end >= text.length) return;
        start = next;
    }
}
