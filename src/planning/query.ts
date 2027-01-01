import type { PoolClient } from "pg";
import {
    pageSize,
    queuePage,
    milestoneList,
    type QueueQuery,
} from "../../shared/planning.ts";
import type { ProseNode } from "../../shared/documents.ts";
import { difference } from "../clauses/difference.ts";
import { blocksSubmission, decisionJoins } from "../reviews/state.ts";
import { workspaceAccess } from "../identity/access.ts";

const ordering = {
    updated: "i.updated_at desc,i.id desc",
    oldest: "i.updated_at,i.id",
    priority: "i.priority desc,i.updated_at desc,i.id desc",
    due: "i.due_at,i.id",
    title: "i.title,i.id",
};
const visibleProject = (
    alias: string,
) => `(${alias}.project_id is null or exists (
 select from projects p where p.id=${alias}.project_id and p.archived_at is null and (not p.private or exists (
 select from project_members g where g.project_id=p.id and g.user_id=$2))))`;
const visibleItem = (alias: string) =>
    `(not ${alias}.private or ${alias}.owner_id=$2) and ${visibleProject(alias)}`;
const following =
    "exists(select from item_follows f where f.user_id=$2 and f.item_id=i.id)";
const blockedQuestion = `exists(select from questions q ${decisionJoins}
    where q.item_id=i.id and (${blocksSubmission}))`;
const required = `exists(select from item_edges e where e.item_id=i.id and e.required)`;
const visibleDoc = (alias: string) =>
    `(not ${alias}.private or ${alias}.author_id=$2) and ${visibleProject(alias)}`;

// Only changed, visible blocks need the same AST comparison as readBasis.
// An inaccessible clause always blocks, even if its revision hasn't changed.
async function invalidClauses(
    client: PoolClient,
    userId: string,
    targets: string[],
) {
    const { rows } = await client.query<{
        id: string;
        before: ProseNode | null;
        after: ProseNode | null;
        approved: boolean;
    }>(
        `select b.item_id id, orig.body->'content'->ob.ordinal as before,
        head.body->'content'->hb.ordinal as after, review.approved is true approved
        from items t join review_rounds signed on signed.id=t.round_id
        join condition_clauses b on b.agreement_id=signed.agreement_id
        join clauses c on c.id=b.clause_id
        left join documents doc on doc.id=c.document_id and ${visibleDoc("doc")}
        left join document_blocks ob on ob.document_id=doc.id and ob.revision=c.revision and ob.block_id=c.block_id
        left join document_revisions orig on orig.document_id=doc.id and orig.revision=c.revision
        left join document_blocks hb on hb.document_id=doc.id and hb.revision=doc.revision and hb.block_id=c.block_id
        left join document_revisions head on head.document_id=doc.id and head.revision=doc.revision
        left join clause_assessments review on review.agreement_id=b.agreement_id and review.condition_id=b.condition_id
            and review.clause_id=c.id and review.new_revision=doc.revision and review.approved is true
        where t.id=any($1::uuid[]) and doc.revision is distinct from c.revision`,
        [targets, userId],
    );
    const invalid = new Set<string>();
    for (const { id, before, after, approved } of rows) {
        if (invalid.has(id)) continue;
        const state = before && difference(before, after).state;
        if (state !== "format" && !(state === "review" && approved))
            invalid.add(id);
    }
    return invalid;
}

// Closed ownership transfers retire the active agreement. Only the signed
// round identifies the agreement used to check clauses and nested snapshots.
// Visit each required node once, not once per path or queue entry. Propagate
// failures up the reverse edges, keeping inaccessible details out of the result.
async function blockedDependencies(
    client: PoolClient,
    roots: string,
    args: [string, string, ...(string | number | string[])[]],
) {
    const { rows } = await client.query<{
        parent: string;
        target: string;
        ready: boolean | null;
    }>(
        `with recursive reachable(id) as (
            ${roots} union select t.id from reachable x join item_edges e on e.item_id=x.id and e.required
            join items t on t.id=e.target_id and t.status='done' and t.archived_at is null and ${visibleItem("t")}
        ) select i.id parent,e.target_id target,
            t.status='done' and t.accepted_id=t.candidate_id and t.delivered_id=t.accepted_id
            and signed.status='signed' and (t.anchor_id is null or doc.revision=src.revision)
            and (i.status not in ('done','review') or frozen.dependency_snapshot @> jsonb_build_array(
                jsonb_build_object('id',t.id,'candidateId',t.accepted_id,'agreementId',signed.agreement_id,'roundId',t.round_id))) ready
        from reachable x join item_edges e on e.item_id=x.id and e.required
        join items i on i.id=x.id and i.workspace_id=$1
        left join items t on t.id=e.target_id and t.archived_at is null and ${visibleItem("t")}
        left join review_rounds signed on signed.id=t.round_id and signed.candidate_id=t.accepted_id
        left join review_rounds frozen on frozen.id=i.round_id
        left join anchors src on src.id=t.anchor_id
        left join documents doc on doc.id=src.document_id and ${visibleDoc("doc")}`,
        args,
    );
    const parents = new Map<string, string[]>();
    const blocked = new Set<string>();
    for (const { parent, target, ready } of rows) {
        if (!ready) blocked.add(parent);
        else {
            const incoming = parents.get(target);
            if (incoming) incoming.push(parent);
            else parents.set(target, [parent]);
        }
    }
    if (parents.size) {
        const blockParents = (id: string) => {
            const incoming = parents.get(id);
            if (incoming) for (const parent of incoming) blocked.add(parent);
        };
        for (const id of await invalidClauses(client, args[1], [
            ...parents.keys(),
        ]))
            blockParents(id);
        // Set iteration visits newly added parents, deduplicating shared paths.
        for (const id of blocked) blockParents(id);
    }
    return blocked;
}

export async function queue(
    client: PoolClient,
    workspaceId: string,
    userId: string,
    q: QueueQuery,
) {
    await workspaceAccess(client, workspaceId, userId);
    const args: [string, string, ...(string | number | string[])[]] = [
        workspaceId,
        userId,
    ];
    const bind = (v: string | number | string[]) => "$" + args.push(v);
    const where = [
        "i.workspace_id=$1",
        visibleItem("i"),
        q.archived
            ? "i.archived_at is not null and i.owner_id=$2"
            : "i.archived_at is null",
    ];
    if (q.projectId)
        where.push(
            q.projectId === "none"
                ? "i.project_id is null"
                : `i.project_id=${bind(q.projectId)}`,
        );
    if (q.assigneeId)
        where.push(
            q.assigneeId === "none"
                ? "i.assignee_id is null"
                : `i.assignee_id=${bind(q.assigneeId)}`,
        );
    if (q.ownerId) where.push(`i.owner_id=${bind(q.ownerId)}`);
    if (q.itemId) where.push(`i.id=${bind(q.itemId)}`);
    if (q.status) where.push(`i.status=${bind(q.status)}`);
    if (q.priority) where.push(`i.priority=${bind(q.priority)}`);
    if (q.tag) where.push(`i.tags @> array[${bind(q.tag)}]::text[]`);
    if (q.plannedRelease)
        where.push(`i.planned_release=${bind(q.plannedRelease)}`);
    if (q.milestoneId) where.push(`i.milestone_id=${bind(q.milestoneId)}`);
    if (q.dueFrom) where.push(`i.due_at>=${bind(q.dueFrom)}`);
    if (q.dueTo) where.push(`i.due_at<=${bind(q.dueTo)}`);
    if (q.following) where.push(following);
    // Filtering must resolve all matching roots before paging. Otherwise defer
    // dependency checks (null) to the selected page in this same read snapshot.
    let projection = `case when ${blockedQuestion} then true when ${required} then null else false end`;
    if (q.blocked) {
        const blocked = await blockedDependencies(
            client,
            `select i.id from items i where ${where.join(" and ")} and ${required}`,
            args,
        );
        const match = blocked.size
            ? `(i.id=any(${bind([...blocked])}::uuid[]) or ${blockedQuestion})`
            : blockedQuestion;
        where.push(q.blocked === "yes" ? match : `not ${match}`);
        projection = q.blocked === "yes" ? "true" : "false";
    }
    const { rows } = await client.query<{
        id: string;
        blocked: boolean | null;
    }>(
        `select i.id,i.workspace_id as "workspaceId",i.project_id as "projectId",i.private,i.title,i.kind,i.status,i.revision,
 i.owner_id as "ownerId",i.assignee_id as "assigneeId",to_json(i.updated_at) as "updatedAt", i.priority,i.tags,i.due_at::text as "dueAt",
 i.planned_release as "plannedRelease",i.milestone_id as "milestoneId",${q.following ? "true" : following} as following,${projection} as blocked
 from items i where ${where.join(" and ")} order by ${ordering[q.sort ?? "updated"]} limit ${pageSize + 1} offset ${bind((Number(q.page ?? 1) - 1) * pageSize)}`,
        args,
    );
    const hasMore = rows.length > pageSize;
    if (hasMore) rows.pop();
    const roots: string[] = [];
    for (const row of rows) if (row.blocked === null) roots.push(row.id);
    if (roots.length) {
        const blocked = await blockedDependencies(
            client,
            "select unnest($3::uuid[])",
            [workspaceId, userId, roots],
        );
        for (const row of rows) row.blocked ??= blocked.has(row.id);
    }
    return queuePage.parse({ items: rows, hasMore });
}

export async function milestones(
    client: PoolClient,
    workspaceId: string,
    userId: string,
) {
    await workspaceAccess(client, workspaceId, userId);
    const { rows } = await client.query(
        `select m.id,m.project_id as "projectId",m.name,m.due_at::text as "dueAt",count(i.id)::int as total,
 (count(i.id) filter(where i.status='done'))::int as done from milestones m
 left join items i on i.workspace_id=$1 and i.milestone_id=m.id and i.archived_at is null and ${visibleItem("i")}
 where m.workspace_id=$1 and ${visibleProject("m")} group by m.id order by m.due_at,m.id`,
        [workspaceId, userId],
    );
    return milestoneList.parse(rows);
}
