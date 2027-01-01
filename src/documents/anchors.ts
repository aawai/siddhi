import type { PoolClient } from "pg";
import type { ProseNode, Source } from "../../shared/documents.ts";
import type { ItemDetail } from "../../shared/items.ts";
import type { ResourceScope } from "../identity/access.ts";
import { invalid, notFound, Rejection, sha256 } from "../write.ts";
import { openDocument, staleDocument } from "./head.ts";

type Location = Pick<ItemDetail, "source" | "locatedSource" | "sourceStatus">;

export async function authorizeDocument(
    client: PoolClient,
    userId: string,
    documentId: string,
    lock = false,
): Promise<void> {
    await openDocument(client, userId, documentId, lock);
}

// Compare only context that actually existed at creation. A selection at the
// start of a block can still move when text is prepended to that block.
function contextHash(
    text: string,
    start: number,
    source: Source,
    originalLength: number,
) {
    const end = start + source.quote.length;
    const left = Math.min(source.start, 32);
    const right = Math.min(originalLength - source.end, 32);
    return sha256(
        JSON.stringify([
            text.slice(Math.max(0, start - left), start),
            text.slice(start, end),
            text.slice(end, end + right),
        ]),
    );
}

export async function createAnchor(
    client: PoolClient,
    userId: string,
    scope: ResourceScope,
    source: Source,
): Promise<string> {
    const { documentId, revision, blockId, start, end, quote } = source;
    const head = await openDocument(client, userId, documentId, true);
    if (
        head.workspaceId !== scope.workspaceId ||
        head.projectId !== scope.projectId ||
        (head.private && (!scope.private || scope.authorId !== head.authorId))
    )
        notFound();
    if (head.revision !== revision) return staleDocument(client, documentId);
    const block = await client.query<{ plain_text: string }>(
        `select plain_text from document_blocks
        where document_id=$1 and revision=$2 and block_id=$3`,
        [documentId, revision, blockId],
    );
    const text = block.rows[0]?.plain_text;
    if (
        text === undefined ||
        end > text.length ||
        text.slice(start, end) !== quote
    )
        invalid("选区与文档原文不符，请重新选择");
    const { rows } = await client.query<{ id: string }>(
        `insert into anchors(workspace_id,document_id,revision,block_id,
            start_offset,end_offset,quote,context_hash)
        values($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [
            scope.workspaceId,
            documentId,
            revision,
            blockId,
            start,
            end,
            quote,
            contextHash(text, start, source, text.length),
        ],
    );
    return rows[0].id;
}

export function locateSource(
    source: Source,
    hash: string,
    original: string,
    revision: number,
    current: string | null,
): Location {
    if (current === null)
        return { source, locatedSource: null, sourceStatus: "removed" };
    let start = source.start;
    if (current !== original) {
        start = current.indexOf(source.quote);
        if (start === -1)
            return { source, locatedSource: null, sourceStatus: "changed" };
        // Count overlapping occurrences too. Never choose the nearest copy.
        if (
            current.indexOf(source.quote, start + 1) !== -1 ||
            original.indexOf(source.quote) !== source.start ||
            original.indexOf(source.quote, source.start + 1) !== -1
        )
            return { source, locatedSource: null, sourceStatus: "ambiguous" };
    }
    if (contextHash(current, start, source, original.length) !== hash)
        return { source, locatedSource: null, sourceStatus: "changed" };
    return {
        source,
        locatedSource: {
            ...source,
            revision,
            start,
            end: start + source.quote.length,
        },
        sourceStatus: revision === source.revision ? "current" : "moved",
    };
}

// Keep historical text hashes intact. Count literal U+FFFC characters too:
// they occupy the same offsets as inline images but have no attachment ID.
function* imagePaths(node: ProseNode): Generator<unknown> {
    if (node.type === "image") yield node.attrs?.src;
    else if (node.text) {
        for (
            let i = node.text.indexOf("\uFFFC");
            i !== -1;
            i = node.text.indexOf("\uFFFC", i + 1)
        )
            yield null;
    } else if (node.content) {
        for (const child of node.content) yield* imagePaths(child);
    }
}
function windowImages(block: ProseNode, text: string, from: number) {
    const paths = imagePaths(block);
    for (
        let i = text.indexOf("\uFFFC");
        i !== -1 && i < from;
        i = text.indexOf("\uFFFC", i + 1)
    )
        paths.next();
    return paths;
}

export async function readAnchor(
    client: PoolClient,
    userId: string,
    anchorId: string,
    lock = false,
): Promise<Location> {
    const anchor = await client.query<Source & { hash: string }>(
        `select document_id as "documentId",revision,block_id as "blockId",
            start_offset as start,end_offset as "end",quote,context_hash as hash
        from anchors where id=$1 ${lock ? "for share" : ""}`,
        [anchorId],
    );
    const { hash, ...source } = anchor.rows[0] ?? notFound();
    let head;
    try {
        head = await openDocument(client, userId, source.documentId, lock);
    } catch (error) {
        if (error instanceof Rejection && error.code === "NOT_FOUND")
            return {
                source: null,
                locatedSource: null,
                sourceStatus: "hidden",
            };
        throw error;
    }
    const { rows } = await client.query<{
        original: string;
        current: string | null;
    }>(
        `select b.plain_text as original,c.plain_text as current
        from document_blocks b left join document_blocks c
            on c.document_id=b.document_id and c.block_id=b.block_id and c.revision=$4
        where b.document_id=$1 and b.revision=$2 and b.block_id=$3`,
        [source.documentId, source.revision, source.blockId, head.revision],
    );
    const result = locateSource(
        source,
        hash,
        rows[0].original,
        head.revision,
        rows[0].current,
    );
    if (result.sourceStatus !== "moved" || !result.locatedSource) return result;
    const from = Math.max(0, source.start - 32);
    const to = Math.min(rows[0].original.length, source.end + 32);
    const window = rows[0].original.slice(from, to);
    if (!window.includes("\uFFFC")) return result;
    const { rows: blocks } = await client.query<{ block: ProseNode }>(
        `select r.body->'content'->b.ordinal as block
         from document_blocks b join document_revisions r using(document_id, revision)
         where b.document_id=$1 and b.block_id=$2 and b.revision in ($3,$4)
         order by b.revision`,
        [source.documentId, source.blockId, source.revision, head.revision],
    );
    const shift = result.locatedSource.start - source.start;
    const before = windowImages(blocks[0].block, rows[0].original, from);
    const after = windowImages(blocks[1].block, rows[0].current!, from + shift);
    for (
        let i = window.indexOf("\uFFFC");
        i !== -1;
        i = window.indexOf("\uFFFC", i + 1)
    ) {
        if (before.next().value !== after.next().value)
            return { source, locatedSource: null, sourceStatus: "changed" };
    }
    return result;
}
