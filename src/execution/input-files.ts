import type { PoolClient } from "pg";

// A storyboard can refer to dozens of layers. Lock the set in a stable
// order, but leave the plan's display order and per-use checks to the caller.
export async function inputFiles(
    client: PoolClient,
    itemId: string,
    ids: string[],
    lock: boolean,
) {
    const { rows } = await client.query<{
        id: string;
        name: string;
        digest: string;
        mime: string;
        bytes: number;
    }>(
        `select id,name,mime,digest,bytes::float8 as bytes from attachments
   where item_id=$1 and id=any($2::uuid[]) and completed_at is not null and cancelled_at is null
   order by id ${lock ? "for share" : ""}`,
        [itemId, ids],
    );
    return new Map(rows.map((file) => [file.id, file]));
}
