import type { Pool, PoolClient } from "pg";
import { transaction } from "../write.ts";
import { chunks } from "./terms.ts";

type Entry = {
    workspace_id: string;
    revision: number;
    block_id: string | null;
    decision_id: string | null;
    question_id: string | null;
    body: string;
};

async function replace(
    client: PoolClient,
    documentId: string | null,
    itemId: string | null,
    rows: Entry[],
) {
    await client.query(
        documentId
            ? "delete from search_entries where document_id=$1"
            : "delete from search_entries where item_id=$1",
        [documentId ?? itemId],
    );
    const blocks: (string | null)[] = [],
        decisions: (string | null)[] = [],
        questions: (string | null)[] = [];
    const parts: number[] = [],
        texts: string[] = [],
        vectors: string[] = [];
    async function flush() {
        const { workspace_id, revision } = rows[0];
        await client.query(
            `insert into search_entries(workspace_id,document_id,item_id,revision,block_id,decision_id,question_id,part,plain_text,terms)
            select $1,$2,$3,$4,block,decision,question,part,body,array_to_tsvector(string_to_array(tokens,' '))
            from unnest($5::uuid[],$6::uuid[],$7::uuid[],$8::int[],$9::text[],$10::text[]) as e(block,decision,question,part,body,tokens)`,
            [
                workspace_id,
                documentId,
                itemId,
                revision,
                blocks,
                decisions,
                questions,
                parts,
                texts,
                vectors,
            ],
        );
        questions.length =
            blocks.length =
            decisions.length =
            parts.length =
            texts.length =
            vectors.length =
                0;
    }
    for (const row of rows) {
        for (const chunk of chunks(row.body)) {
            blocks.push(row.block_id);
            decisions.push(row.decision_id);
            questions.push(row.question_id);
            parts.push(chunk.part);
            texts.push(chunk.plain);
            vectors.push(chunk.terms);
            if (parts.length === 64) await flush();
        }
    }
    if (parts.length) await flush();
}

export async function indexDocument(
    client: PoolClient,
    id: string,
    revision: number,
): Promise<void> {
    const { rows } = await client.query<Entry>(
        `select workspace_id,revision,null::uuid block_id,null::uuid decision_id,null::uuid question_id,title body
        from document_revisions where document_id=$1 and revision=$2
        union all
        select r.workspace_id,b.revision,b.block_id,null,null,b.plain_text
        from document_blocks b join document_revisions r using(document_id,revision)
        where b.document_id=$1 and b.revision=$2`,
        [id, revision],
    );
    await replace(client, id, null, rows);
}

export async function indexItem(client: PoolClient, id: string): Promise<void> {
    const { rows } = await client.query<Entry>(
        `select workspace_id,revision,null::uuid block_id,null::uuid decision_id,null::uuid question_id,title || chr(10) || description body
        from items where id=$1
        union all
        select i.workspace_id,i.revision,null,d.id,d.question_id,d.body
        from items i join questions q on q.item_id=i.id join decisions d on d.question_id=q.id
        where i.id=$1 and not exists (select from decisions n where n.question_id=q.id and n.predecessor_id=d.id)`,
        [id],
    );
    await replace(client, null, id, rows);
}

// The title/summary is committed with every other part of the same resource.
// Lock only a bounded page at a time. A restart resumes from committed pages;
// unrelated item commands advance revision without changing searchable text.
export async function rebuildMissing(pool: Pool): Promise<void> {
    for (const documents of [true, false]) {
        const table = documents ? "documents" : "items";
        const summary = documents
            ? "e.document_id=r.id and e.revision=r.revision and e.block_id is null"
            : "e.item_id=r.id and e.decision_id is null";
        let cursor: string | null = null;
        do {
            cursor = await transaction(
                pool,
                async (client): Promise<string | null> => {
                    const { rows } = await client.query<{
                        id: string;
                        revision: number;
                    }>(
                        `select id,revision from ${table} r
                    where ($1::uuid is null or id>$1) and not exists (select from search_entries e where ${summary} and part=0)
                    order by id limit 32 for update`,
                        [cursor],
                    );
                    for (const row of rows) {
                        if (documents)
                            await indexDocument(client, row.id, row.revision);
                        else await indexItem(client, row.id);
                    }
                    return rows.length === 32 ? rows[31].id : null;
                },
            );
        } while (cursor);
    }
}
