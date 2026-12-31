// Adapted from Searcher web/src/features/documents/editor-content.ts @ cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a.
import type { Node } from "@milkdown/kit/prose/model";

export interface DocumentOutlineItem {
    text: string;
    level: number;
    pos: number;
    key: string;
}

const CJK_SINGLE_CHAR_REGEX =
    /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;

const isAsciiAlnum = (code: number) =>
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a);

function isCjkCodePoint(code: number, text: string, index: number): number {
    if (
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0x3041 && code <= 0x3096) ||
        (code >= 0x30a1 && code <= 0x30fa)
    )
        return 1;
    if (code < 0x1100 || (code >= 0x2000 && code < 0x2e80)) return 0;
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
        return CJK_SINGLE_CHAR_REGEX.test(text.slice(index, index + 2))
            ? 2
            : -2;
    }
    return CJK_SINGLE_CHAR_REGEX.test(text[index]) ? 1 : 0;
}

/** Deterministic single-pass word count: CJK chars + tokenized alphanumeric words. */
function countDocumentWords(text: string): number {
    const len = text.length;
    let count = 0;
    let i = 0;
    while (i < len) {
        const code = text.charCodeAt(i);
        if (isAsciiAlnum(code)) {
            count++;
            i++;
            while (i < len && isAsciiAlnum(text.charCodeAt(i))) i++;
            if (
                i + 1 < len &&
                (text.charCodeAt(i) === 0x27 ||
                    text.charCodeAt(i) === 0x2019) &&
                isAsciiAlnum(text.charCodeAt(i + 1))
            ) {
                i += 2;
                while (i < len && isAsciiAlnum(text.charCodeAt(i))) i++;
            }
            continue;
        }
        if (code >= 0x1100) {
            const step = isCjkCodePoint(code, text, i);
            if (step !== 0) {
                if (step > 0) count++;
                i += Math.abs(step);
                continue;
            }
        }
        i++;
    }
    return count;
}

const calculateReadingMinutes = (wordCount: number): number =>
    wordCount <= 0 ? 0 : Math.max(1, Math.ceil(wordCount / 300));

// PM nodes are immutable. Editing one paragraph needn't retokenize the rest.
const words = new WeakMap<Node, number>();

export function analyzeDocument(doc: Node) {
    const outline: DocumentOutlineItem[] = [];
    let wordCount = 0;
    doc.descendants((block, pos) => {
        if (!block.isTextblock) return;
        let count = words.get(block);
        if (count === undefined) {
            count = countDocumentWords(
                block.textBetween(0, block.content.size, "", " "),
            );
            words.set(block, count);
        }
        wordCount += count;
        if (block.type.name === "heading") {
            outline.push({
                text: block.textContent.trim() || "未命名标题",
                level: block.attrs.level,
                pos: pos + 1,
                key: block.attrs.blockId ?? String(pos),
            });
        }
        return false;
    });
    return {
        wordCount,
        readingMinutes: calculateReadingMinutes(wordCount),
        outline,
    };
}
