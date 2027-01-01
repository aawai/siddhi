import type { PoolClient } from "pg";
import { invalid, notFound } from "../write.ts";

// Literal copying only. Short stock phrases are not evidence of an excerpt.
// Count Unicode characters, not UTF-16 units, and ignore paste whitespace.
function normalize(value: string) {
    return value.normalize("NFKC").replace(/[\s\u200b\u2060]/gu, "");
}

export function containsExcerpt(
    title: string,
    blocks: string[],
    fields: string[],
) {
    const name = normalize(title);
    const embeddedTitle = Array.from(name).length >= 4;
    const rules = fields.map(normalize).filter(Boolean);
    if (
        name &&
        rules.some(
            (rule) => rule === name || (embeddedTitle && rule.includes(name)),
        )
    )
        return true;
    // Index the bounded rule fields rather than building an index of every
    // source block. Eight consecutive CJK characters or sixteen Latin ones.
    const excerpts = new Set<string>();
    function scan(text: string, source: boolean) {
        // Sliding Unicode window: avoid allocating a character array and two
        // subarrays per position for potentially long source documents.
        let wide = 0,
            start = 0,
            end = 0,
            count = 0;
        for (const char of text) {
            end += char.length;
            if (++count < 8) continue;
            const fragment = text.slice(start, end);
            if (/\p{Script=Han}/u.test(fragment)) {
                if (source) {
                    if (excerpts.has(fragment)) return true;
                } else excerpts.add(fragment);
            }
            if (count >= 16) {
                const longer = text.slice(wide, end);
                if (source) {
                    if (excerpts.has(longer)) return true;
                } else excerpts.add(longer);
                wide += text.codePointAt(wide)! > 65535 ? 2 : 1;
            }
            start += text.codePointAt(start)! > 65535 ? 2 : 1;
        }
        return false;
    }
    for (const rule of rules) scan(rule, false);
    for (const block of blocks) {
        const text = normalize(block);
        // Catch a short complete block wrapped in instructions, without
        // treating ordinary single words as excerpts.
        if (/^.{6}/u.test(text) && rules.some((rule) => rule.includes(text)))
            return true;
        if (excerpts.size && scan(text, true)) return true;
    }
    return false;
}

export async function requireIndependent(
    client: PoolClient,
    documentId: string,
    revision: number,
    fields: string[],
) {
    const { rows } = await client.query<{ title: string; blocks: string[] }>(
        `select title,array(select plain_text from document_blocks where document_id=$1 and revision=$2) as blocks
        from document_revisions where document_id=$1 and revision=$2`,
        [documentId, revision],
    );
    const source = rows[0] ?? notFound();
    if (containsExcerpt(source.title, source.blocks, fields))
        invalid("请单独撰写可公开复用的规则，不要摘录标题或正文");
}
