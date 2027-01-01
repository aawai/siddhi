import type { PoolClient } from "pg";
import type { Item } from "../items/store.ts";
import { invalid } from "../write.ts";
import { addCandidate, candidateSource } from "./candidates.ts";

// Restore content, never authority, verification, signatures or delivery state.
// Reuse submission's attachment, document scope and Git provenance checks.
export async function restoreCandidate(
    client: PoolClient,
    item: Item,
    actorId: string,
    candidateId: string,
) {
    const source = await candidateSource(client, item, candidateId);
    if (
        !source ||
        (source.status !== "abandoned" && source.status !== "accepted")
    )
        invalid("只可恢复当前约定下已放弃或已认可的候选");
    await addCandidate(
        client,
        item,
        actorId,
        source.body,
        source.implementations,
        {
            attachmentIds: source.attachmentIds,
            sources: source.sources,
            gitRevisionId: source.gitRevisionId ?? undefined,
        },
        { restoredFrom: candidateId },
    );
    const restored = await client.query(
        "select from candidates where id=$1 and digest=$2",
        [item.candidateId, source.digest],
    );
    if (!restored.rowCount) invalid("原候选材料摘要不符，无法恢复");
    return { restoredFrom: candidateId };
}
