import { indexItem } from "../search/index.ts";
import type { PoolClient } from "pg";
import { targets, type Graph, type GraphWrite } from "../../shared/graph.ts";
import { acceptedClausesCurrent } from "../clauses/basis.ts";
import { readAnchor } from "../documents/anchors.ts";
import { resourceAccess, type ResourceScope } from "../identity/access.ts";
import { authorizeItem, itemScope, type Item } from "../items/store.ts";
import { audit, invalid, notFound, Rejection } from "../write.ts";

// Take this before any endpoint lock, including the command's parent row.
export async function serializeGraph(client: PoolClient, workspaceId: string) {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        "item-graph:" + workspaceId,
    ]);
}

export async function connect(
    client: PoolClient,
    item: Item,
    actorId: string,
    command: GraphWrite["edge"] | GraphWrite["unlink"],
) {
    if (command.targetId === item.id) invalid("事项不能关联自己");
    const { targetId } = command;
    await authorizeItem(client, actorId, targetId, true);
    if (
        !(
            await client.query(
                "select from items where workspace_id=$1 and id=$2",
                [item.workspaceId, targetId],
            )
        ).rowCount
    )
        notFound();
    const adding = "relation" in command;
    if (adding) {
        const cycle = await client.query(
            `with recursive downstream(id) as (
            select $1::uuid union select e.target_id from item_edges e join downstream d on d.id=e.item_id
        ) select from downstream where id=$2`,
            [targetId, item.id],
        );
        if (cycle.rowCount) invalid("子项和依赖不能形成循环");
    }
    if (!adding) {
        const removed = await client.query(
            "delete from item_edges where item_id=$1 and target_id=$2",
            [item.id, targetId],
        );
        if (!removed.rowCount) notFound();
        return { targetId };
    }
    return insertEdge(client, item, actorId, command);
}
async function insertEdge(
    client: PoolClient,
    item: Item,
    actorId: string,
    {
        targetId,
        relation,
        required,
    }: Pick<GraphWrite["edge"], "targetId" | "relation" | "required">,
) {
    const result = await client.query(
        `insert into item_edges(workspace_id,item_id,target_id,relation,required,author_id)
        values($1,$2,$3,$4,$5,$6) on conflict(item_id,target_id) do nothing`,
        [item.workspaceId, item.id, targetId, relation, required, actorId],
    );
    if (!result.rowCount) invalid("这两个事项已经关联");
    return { targetId, relation, required };
}
export async function split(
    client: PoolClient,
    item: Item,
    actorId: string,
    command: GraphWrite["decompose"],
) {
    const { assigneeId, title, description, required, operationId } = command;
    await resourceAccess(client, itemScope(item), assigneeId, true);
    const { rows } = await client.query<{ id: string }>(
        `insert into items(workspace_id,project_id,private,owner_id,assignee_id,title,description,kind)
        values($1,$2,$3,$4,$5,$6,$7,'standard') returning id`,
        [
            item.workspaceId,
            item.projectId,
            item.private,
            actorId,
            assigneeId,
            title,
            description,
        ],
    );
    const targetId = rows[0].id;
    await indexItem(client, targetId);
    await audit(client, {
        workspaceId: item.workspaceId,
        actorId,
        operationId,
        resourceId: targetId,
        command: "item.create",
        details: { assigneeId, revision: 1 },
    });
    return insertEdge(client, item, actorId, {
        targetId,
        relation: "child",
        required,
    });
}

type Dependency = {
    id: string;
    candidateId: string;
    agreementId: string;
    roundId: string;
};

// Read each level *after* locking the preceding level. A concurrently reopened
// branch cannot replace a descendant between traversal and acceptance.
async function ready(
    client: PoolClient,
    actorId: string,
    ids: string[],
    lock: boolean,
    verified: Set<string>,
    snapshot?: Dependency[],
    signed: string[] = [],
) {
    let frontier = ids;
    const seen = new Set(ids);
    let nested = false;
    while (frontier.length) {
        const { rows } = await client.query<
            ResourceScope & Dependency & { anchorId: string | null }
        >(
            `select i.id,i.private,i.owner_id as "authorId",i.workspace_id as "workspaceId",i.project_id as "projectId",i.anchor_id as "anchorId",
                i.accepted_id as "candidateId",r.agreement_id as "agreementId",i.round_id as "roundId"
            from items i join review_rounds r on r.id=i.round_id and r.candidate_id=i.accepted_id and r.status='signed'
            where i.id=any($1::uuid[]) and i.status='done' and i.accepted_id=i.candidate_id and i.delivered_id=i.accepted_id and i.archived_at is null
            order by i.id ${lock ? "for share of i" : ""}`,
            [frontier],
        );
        if (rows.length !== frontier.length) return false;
        for (const row of rows) {
            try {
                await resourceAccess(client, row, actorId, lock);
                for (const signer of signed)
                    await resourceAccess(client, row, signer, lock);
                if (
                    row.anchorId &&
                    (await readAnchor(client, actorId, row.anchorId, lock))
                        .sourceStatus !== "current"
                )
                    return false;
                if (
                    !(await acceptedClausesCurrent(
                        client,
                        row.id,
                        row.agreementId,
                        actorId,
                        lock,
                        signed,
                    ))
                )
                    return false;
            } catch (error) {
                if (error instanceof Rejection && error.code === "NOT_FOUND")
                    return false;
                throw error;
            }
        }
        if (snapshot)
            for (const { id, candidateId, agreementId, roundId } of rows)
                snapshot.push({ id, candidateId, agreementId, roundId });
        const next = await client.query<{ id: string }>(
            "select distinct target_id as id from item_edges where required and item_id=any($1::uuid[])",
            [frontier],
        );
        if (next.rows.length) nested = true;
        frontier = next.rows
            .map((row) => row.id)
            .filter((id) => !verified.has(id) && !seen.has(id));
        for (const id of frontier) seen.add(id);
    }
    // Compare only after all descendants are locked. A signed intermediate
    // cannot silently adopt a new child version on behalf of its parents.
    if (nested) {
        const stale = await client.query(
            `select from item_edges e join items i on i.id=e.item_id
             join review_rounds r on r.id=i.round_id join items t on t.id=e.target_id
             join review_rounds signed on signed.id=t.round_id and signed.candidate_id=t.accepted_id and signed.status='signed'
             where e.required and e.item_id=any($1::uuid[])
             and not (r.dependency_snapshot @> jsonb_build_array(jsonb_build_object(
                 'id',t.id,'candidateId',t.accepted_id,'agreementId',signed.agreement_id,'roundId',t.round_id))) limit 1`,
            [[...seen]],
        );
        if (stale.rowCount) return false;
    }
    for (const id of seen) verified.add(id);
    return true;
}
export async function requireDependencies(
    client: PoolClient,
    item: Item,
    actorId: string,
    signed: string[] = [],
    conditionId?: string,
    lock = true,
) {
    const snapshot: Dependency[] = [];
    const { rows } = await client.query<{ id: string }>(
        `select e.target_id as id from item_edges e where e.item_id=$1 and e.required
         and not exists (select from condition_exclusions x where x.agreement_id=$2 and x.condition_id=$3
          and x.item_id=e.item_id and x.target_id=e.target_id and x.edge_created_at=e.created_at)`,
        [item.id, item.agreementId, conditionId],
    );
    if (
        rows.length &&
        !(await ready(
            client,
            actorId,
            rows.map((r) => r.id),
            lock,
            new Set(),
            snapshot,
            signed,
        ))
    )
        invalid("请从底层依次复核并完成必要子项或前置依赖，检查依据和访问权限");
    return snapshot;
}

const fields = `i.id,i.title,i.status,i.owner_id as "ownerId",i.assignee_id as "assigneeId"`;
const visible = `i.workspace_id=$1 and i.archived_at is null and (not i.private or i.owner_id=$2) and (i.project_id is null or exists (
    select from projects p where p.id=i.project_id and p.archived_at is null and (not p.private or exists (
    select from project_members m where m.project_id=p.id and m.user_id=$2))))`;
export async function listTargets(
    client: PoolClient,
    item: Item,
    actorId: string,
    query: string,
) {
    const { rows } = await client.query(
        `select ${fields} from items i where ${visible} and i.id<>$3
        and not exists(select from item_edges where item_id=$3 and target_id=i.id)
        and ($4='' or strpos(lower(i.title),lower($4))>0 or i.id::text=$4) order by i.updated_at desc,i.id desc limit 50`,
        [item.workspaceId, actorId, item.id, query],
    );
    return targets.parse(rows);
}
export async function listEdges(
    client: PoolClient,
    item: Item,
    actorId: string,
) {
    const { rows } = await client.query<Graph["edges"][number]>(
        `select ${fields},e.relation,e.required,e.target_id=$3 as incoming,false as ready
        from item_edges e join items i on i.id=case when e.item_id=$3 then e.target_id else e.item_id end
        where (e.item_id=$3 or e.target_id=$3) and ${visible} order by incoming,e.created_at,i.id`,
        [item.workspaceId, actorId, item.id],
    );
    const verified = new Set<string>();
    for (const edge of rows) {
        if (!edge.incoming && edge.status === "done")
            edge.ready = await ready(
                client,
                actorId,
                [edge.id],
                false,
                verified,
            );
    }
    return rows;
}
