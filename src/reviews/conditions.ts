import { isDeepStrictEqual } from "node:util";
import { Hono } from "hono";
import type { PoolClient } from "pg";
import {
    conditionReport,
    recheck,
    selectDependencies,
    type ConditionReport,
} from "../../shared/suggestions.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { readBasis } from "../clauses/basis.ts";
import { currentBasis } from "../items/discussion.ts";
import { requireSettled } from "../delivery/publication.ts";
import { invalidateRound } from "../delivery/review.ts";
import { listEdges, requireDependencies } from "../graph/edges.ts";
import { authorizeItem, getItem, type Item } from "../items/store.ts";
import {
    applyOnce,
    forbidden,
    fingerprint,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";

export const conditionRoutes = new Hono<Environment>();
const prefix = "/items/:id/condition-review";
type Check = ConditionReport["checks"][number];

async function dependencies(
    client: PoolClient,
    item: Item,
    actorId: string,
    conditionId?: string,
) {
    try {
        return await requireDependencies(
            client,
            item,
            actorId,
            [],
            conditionId,
            false,
        );
    } catch (error) {
        if (error instanceof Rejection && error.code === "INVALID_TRANSITION")
            return null;
        throw error;
    }
}

async function inspect(
    client: PoolClient,
    item: Item,
    actorId: string,
): Promise<ConditionReport> {
    const { rows } = await client.query<{
        id: string;
        status: string;
        configured: boolean;
        snapshot: { sourceRevision: number | null; decisionIds: string[] };
        frozen: unknown;
    }>(
        `select a.id,a.status,a.snapshot,exists(select from condition_exclusions where agreement_id=a.id) as configured,r.dependency_snapshot as frozen
  from agreements a left join review_rounds r on r.id=$2 and r.agreement_id=a.id and r.status='pending'
  where a.item_id=$1 and a.status in ('draft','pending','active') order by a.version desc limit 1`,
        [item.id, item.roundId],
    );
    const agreement = rows[0];
    const result: ConditionReport = {
        revision: item.revision,
        agreementId: agreement?.id ?? null,
        candidateId: item.candidateId,
        editable: false,
        canRecheck: false,
        dependencies: [],
        checks: [],
    };
    if (!agreement) return result;
    const active = agreement.status === "active";
    const owner = item.ownerId === actorId;
    result.editable =
        owner &&
        !agreement.configured &&
        agreement.status === "draft" &&
        (item.status === "working" || item.status === "pending");
    const edges = await listEdges(client, item, actorId);
    const visible = new Set<string>();
    const ready = edges.filter(
        (edge) => !edge.incoming && edge.required && edge.ready,
    );
    const versions = new Map<string, number>();
    if (ready.length) {
        const candidates = await client.query<{ id: string; version: number }>(
            "select i.id,c.version from items i join candidates c on c.id=i.accepted_id where i.id=any($1::uuid[])",
            [ready.map((edge) => edge.id)],
        );
        for (const row of candidates.rows) versions.set(row.id, row.version);
    }
    for (const edge of edges) {
        if (edge.incoming || !edge.required) continue;
        visible.add(edge.id);
        result.dependencies.push({
            id: edge.id,
            title: edge.title,
            ready: edge.ready,
            version: versions.get(edge.id) ?? null,
        });
    }
    const { rows: checks } = await client.query<{
        id: string;
        excluded: string[];
        snapshot: unknown;
        verdict: string | null;
        ambiguous: boolean;
        clauses: number;
    }>(
        `select c.id,
  array(select x.target_id from condition_exclusions x join item_edges e on e.item_id=x.item_id and e.target_id=x.target_id and e.created_at=x.edge_created_at
    where x.agreement_id=c.agreement_id and x.condition_id=c.id and e.required order by x.target_id) as excluded,
  (select count(*)::int from condition_clauses l where l.agreement_id=c.agreement_id and l.condition_id=c.id) as clauses,
  latest.dependency_snapshot as snapshot, latest.verdict, latest.item_revision=0 and latest.total>1 as ambiguous
  from conditions c left join lateral (select e.dependency_snapshot,e.verdict,e.item_revision,count(*) over() as total from evidence e
    where e.candidate_id=$2 and e.agreement_id=c.agreement_id and e.condition_id=c.id and e.condition_revision=c.revision
    order by e.item_revision desc,e.id desc limit 1) latest on true where c.agreement_id=$1 order by c.ordinal`,
        [agreement.id, item.candidateId],
    );
    let validBasis = false;
    if (active) {
        try {
            const basis = await currentBasis(client, item, actorId, {
                readOnly: true,
            });
            validBasis =
                !!basis &&
                basis.sourceRevision === agreement.snapshot.sourceRevision &&
                isDeepStrictEqual(
                    basis.decisionIds,
                    agreement.snapshot.decisionIds,
                );
        } catch (error) {
            if (!(error instanceof Rejection && error.code === "NOT_FOUND"))
                throw error;
        }
    }
    const { links } = validBasis
        ? await readBasis(
              client,
              actorId,
              { itemId: item.id, agreementId: agreement.id },
              false,
          )
        : { links: [] };
    const currentClauses = new Map<string, number>();
    for (const link of links)
        if (["current", "format", "approved"].includes(link.state))
            currentClauses.set(
                link.conditionId,
                (currentClauses.get(link.conditionId) ?? 0) + 1,
            );
    const groups = new Map<string, object[] | null>();
    for (const row of checks) {
        const check: Check = {
            conditionId: row.id,
            excluded: row.excluded.filter((id) => visible.has(id)),
            state: "draft",
            dependencyDigest: null,
        };
        result.checks.push(check);
        if (!active) continue;
        if (!validBasis) {
            check.state = "basis";
            continue;
        }
        if ((currentClauses.get(row.id) ?? 0) !== row.clauses) {
            check.state = "clause";
            continue;
        }
        const key = row.excluded.join(":");
        if (!groups.has(key))
            groups.set(key, await dependencies(client, item, actorId, row.id));
        const current = groups.get(key);
        if (current?.length) check.dependencyDigest = fingerprint(current);
        if (!current) check.state = "blocked";
        else if (!row.verdict || row.ambiguous) check.state = "missing";
        else if (!isDeepStrictEqual(row.snapshot, current))
            check.state = "changed";
        else
            check.state =
                row.verdict === "pass"
                    ? "current"
                    : row.verdict === "fail"
                      ? "failed"
                      : "review";
    }
    if (validBasis && agreement.frozen && owner && item.status === "review") {
        const current = groups.has("")
            ? groups.get("")
            : await dependencies(client, item, actorId);
        result.canRecheck =
            !!current && !isDeepStrictEqual(current, agreement.frozen);
    }
    return result;
}
conditionRoutes.get(prefix, async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const item = await getItem(client, actor.id, pathId(c));
            if (item.kind !== "standard") notFound();
            return conditionReport.parse(await inspect(client, item, actor.id));
        }),
    ),
);

// Scope is attached once to an unconfirmed draft. Missing entries deliberately
// mean all required roots, including any added or reconnected in the future.
for (const suffix of ["scope", "recheck"] as const) {
    conditionRoutes.post(prefix + "/" + suffix, async (c) => {
        const data =
            suffix === "scope"
                ? await input(c, selectDependencies)
                : await input(c, recheck);
        return c.json(
            await authorized(c, async (client, { id: actorId }) => {
                const item = await getItem(client, actorId, pathId(c), true);
                if (actorId !== item.ownerId) forbidden();
                const { id, workspaceId } = item;
                const { operationId, agreementId } = data;
                if ("exclusions" in data) {
                    const targets = new Set(
                        data.exclusions.map((x) => x.targetId),
                    );
                    for (const target of [...targets].sort())
                        await authorizeItem(client, actorId, target, true);
                }
                return applyOnce(
                    client,
                    {
                        workspaceId,
                        actorId,
                        operationId,
                        command: "item.condition." + suffix,
                    },
                    { id, ...data },
                    (resource) =>
                        authorizeItem(client, actorId, resource, true),
                    async () => {
                        if (item.revision !== data.revision)
                            throw new Rejection(
                                409,
                                "ITEM_STALE",
                                "事项已变化，请刷新后再核对。",
                            );
                        if (item.kind !== "standard")
                            invalid("请在标准事项中复核条件");
                        await requireSettled(client, item);
                        if ("exclusions" in data) {
                            if (
                                item.status !== "working" &&
                                item.status !== "pending"
                            )
                                invalid("请在草案送确认前指定依赖");
                            const inserted = await client.query(
                                `insert into condition_exclusions(workspace_id,item_id,agreement_id,condition_id,target_id,edge_created_at)
       select distinct a.workspace_id,a.item_id,a.id,c.id,e.target_id,e.created_at from agreements a join conditions c on c.agreement_id=a.id
       join jsonb_to_recordset($3::jsonb) x("conditionId" uuid,"targetId" uuid) on x."conditionId"=c.id
       join item_edges e on e.item_id=a.item_id and e.required and e.target_id=x."targetId"
       where a.item_id=$1 and a.id=$2 and a.status='draft' and not exists(select from condition_exclusions where agreement_id=a.id)`,
                                [
                                    id,
                                    agreementId,
                                    JSON.stringify(data.exclusions),
                                ],
                            );
                            if (inserted.rowCount !== data.exclusions.length)
                                invalid(
                                    "草案、条件或依赖不符，已确定的范围须重新起草。",
                                );
                        } else {
                            if (
                                item.status !== "review" ||
                                item.roundId !== data.roundId ||
                                item.agreementId !== agreementId ||
                                item.candidateId !== data.candidateId
                            )
                                invalid("请核对当前候选和待签轮次");
                            const snapshot = await requireDependencies(
                                client,
                                item,
                                actorId,
                            );
                            const changed = await client.query(
                                `select from review_rounds where id=$1 and status='pending' and item_id=$2 and candidate_id=$3 and agreement_id=$4 and dependency_snapshot<>$5::jsonb`,
                                [
                                    data.roundId,
                                    id,
                                    data.candidateId,
                                    agreementId,
                                    JSON.stringify(snapshot),
                                ],
                            );
                            if (!changed.rowCount)
                                invalid("依赖版本未变，无需重开");
                            await invalidateRound(client, item);
                        }
                        await client.query(
                            "update items set revision=revision+1,status=$2,round_id=$3,updated_at=clock_timestamp() where id=$1",
                            [id, item.status, item.roundId],
                        );
                        return {
                            id,
                            revision: item.revision + 1,
                            details: {
                                agreementId,
                                status: item.status,
                                ...("roundId" in data
                                    ? {
                                          roundId: data.roundId,
                                          candidateId: data.candidateId,
                                      }
                                    : {}),
                            },
                        };
                    },
                );
            }),
        );
    });
}
