import { z } from "zod";
import { id } from "../../shared/identity.ts";
import { failure } from "../database/storage.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { transaction } from "../write.ts";

// Exclusive host administration only. These missing originals have no
// business record that the recovered application's users could authorize.
export async function publicationReview(db: DatabaseTarget) {
    const { rows } = await db.pool.query<{
        approvalId: string;
        roundId: string;
        itemId: string;
        recordedAt: string;
    }>(`select b.approval_id as "approvalId",h.round_id as "roundId",b.item_id as "itemId",to_json(h.recorded_at) as "recordedAt"
   from publication_holds b join recovered_publications h using(approval_id) order by b.approval_id`);
    return { installationId: db.id, generation: db.generation, unknown: rows };
}
const confirmation = z.strictObject({
    installationId: id,
    generation: z.int().min(2),
    approvalId: id,
    roundId: id,
    outcome: z.enum(["success", "failed"]),
    proof: z.string().trim().min(1).max(2000),
});

export function settlePublication(db: DatabaseTarget, selection: unknown) {
    const input = confirmation.safeParse(selection);
    if (
        !input.success ||
        db.id !== input.data.installationId ||
        db.generation !== input.data.generation
    )
        throw failure("INVALID_PUBLICATION_CONFIRMATION");
    const { approvalId, roundId, outcome, proof } = input.data;
    return transaction(db.pool, async (client) => {
        const cleared = await client.query(
            `delete from publication_holds b using recovered_publications h,installation i
     where b.approval_id=h.approval_id and h.approval_id=$1 and h.round_id=$2 and h.outcome='unknown'
     and i.id=$3 and i.generation=$4 and not exists(select from publication_approvals p where p.id=h.approval_id)`,
            [approvalId, roundId, db.id, db.generation],
        );
        if (!cleared.rowCount)
            throw failure("INVALID_PUBLICATION_CONFIRMATION");
        const audit = await client.query<{ id: string }>(
            `insert into audit(command,resource_id,details) values('recovery.publication',$1,$2) returning id`,
            [
                approvalId,
                {
                    generation: db.generation,
                    roundId,
                    outcome,
                    proof,
                    hostUid: process.getuid?.(),
                },
            ],
        );
        const receiptId = audit.rows[0].id;
        await client.query(
            `update recovered_publications set receipt_id=$2,outcome=$3,recorded_at=clock_timestamp() where approval_id=$1`,
            [approvalId, receiptId, outcome],
        );
        return { approvalId, receiptId, outcome };
    });
}
