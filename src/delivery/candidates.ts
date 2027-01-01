import type { PoolClient } from "pg";
import { requireDependencies } from "../graph/edges.ts";
import type { AgreementSnapshot, ItemDetail } from "../../shared/items.ts";
import type { Item } from "../items/store.ts";
import {
    prepareMaterials,
    bindMaterials,
    type Materials,
} from "./materials.ts";
import { beginReview, invalidateRound, requireRevision } from "./review.ts";

export async function abandon(client: PoolClient, item: Item) {
    await invalidateRound(client, item);
    await client.query(
        "update candidates set status='abandoned' where id=$1 and status='submitted'",
        [item.candidateId],
    );
    item.candidateId = null;
}
export async function addCandidate(
    client: PoolClient,
    item: Item,
    actorId: string,
    body: string,
    implementations: ItemDetail["candidates"][number]["implementations"],
    materials: Materials = {},
    adoptionRunId?: string,
) {
    const prepared = await prepareMaterials(
        client,
        item,
        body,
        materials,
        adoptionRunId,
    );
    await abandon(client, item);
    const { rows } = await client.query<{ id: string }>(
        `insert into candidates(workspace_id,item_id,agreement_id,version,parent_id,author_id,body,digest,status,implementations,git_revision_id)
        select $1,$2,$3,coalesce(previous.version,0)+1,previous.id,$4,$5,$6,'submitted',$7,$8
        from (values(1)) seed(n) left join lateral (
            select id,version from candidates where item_id=$2 order by version desc limit 1
        ) previous on true returning id`,
        [
            item.workspaceId,
            item.id,
            item.agreementId,
            actorId,
            body,
            prepared.digest,
            JSON.stringify(implementations),
            prepared.gitRevisionId,
        ],
    );
    item.candidateId = rows[0].id;
    await bindMaterials(client, item, prepared);
    item.status = "working";
    // Quick submissions run the same check in beginReview in this transaction.
    if (item.kind === "standard") await requireRevision(client, item);
}
export async function quickResult(
    client: PoolClient,
    item: Item,
    body: string,
) {
    if (!item.agreementId) {
        const snapshot: AgreementSnapshot = {
            goal: item.title,
            description: item.description,
            scope: "",
            exclusions: "",
            preserve: "",
            sourceRevision: null,
            decisionIds: [],
            endpoint: "candidate",
            assigneeId: item.ownerId,
        };
        const { rows } = await client.query<{ id: string }>(
            `insert into agreements(workspace_id,item_id,version,status,snapshot,author_id,acceptor_id)
            values($1,$2,1,'active',$3,$4,$4) returning id`,
            [item.workspaceId, item.id, snapshot, item.ownerId],
        );
        item.agreementId = rows[0].id;
        item.assigneeId = item.ownerId;
        await client.query(
            "insert into conditions(agreement_id,ordinal,body) values($1,0,$2)",
            [item.agreementId, item.title],
        );
    }
    await addCandidate(client, item, item.ownerId, body, []);
    const snapshot = JSON.stringify(
        await requireDependencies(client, item, item.ownerId),
    );
    await client.query(
        `insert into evidence(workspace_id,item_id,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body,item_revision,dependency_snapshot)
        select $1,$2,agreement_id,$4,id,revision,$5,'pass',$6,$7,$8 from conditions where agreement_id=$3`,
        [
            item.workspaceId,
            item.id,
            item.agreementId,
            item.candidateId,
            item.ownerId,
            body,
            item.revision + 1,
            snapshot,
        ],
    );
    await beginReview(client, item, snapshot);
}
