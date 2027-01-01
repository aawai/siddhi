import { lstatSync } from "node:fs";
import { Hono } from "hono";
import type { PoolClient } from "pg";
import {
    branchApproval,
    branchConfirmation,
    branchEntry,
    branchHistory,
    branchIntent,
    branchObservation,
    branchRecord,
    recoveredBranches,
    sourceFile,
    sourceTree,
    type BranchApproval,
    type BranchRecord,
} from "../../shared/branches.ts";
import type { GitCheckout } from "../../shared/git.ts";
import {
    authorized,
    input,
    pathId,
    sessionHash,
    type RequestContext,
} from "../api.ts";
import type { Environment } from "../app.ts";
import { credential, destination } from "../hosted/publication/forge.ts";
import { publishableRef, writable } from "../hosted/publish.ts";
import { getItem, type Item } from "../items/store.ts";
import {
    applyOnce,
    audit,
    fingerprint,
    invalid,
    notFound,
    Rejection,
    sha256,
    transaction,
} from "../write.ts";
import {
    readBranchHead,
    readSource,
    repositories,
    withBranchRemote,
} from "./repository.ts";
import { canWriteGit, resolveGitInput } from "./service.ts";

export const branchRoutes = new Hono<Environment>();
const prefix = "/items/:id/git/checkouts/:checkoutId";
const branches = prefix + "/branches";

function stale(): never {
    throw new Rejection(
        409,
        "BRANCH_STALE",
        "授权已失效、已使用或基线已变化，请刷新并核对分支记录",
    );
}

// A grant lost and re-granted between preview and confirmation is not the
// same grant. Include row versions as well as the live installation and session.
async function authority(
    client: PoolClient,
    c: RequestContext,
    actorId: string,
    item: Item,
    checkout: Pick<GitCheckout, "digest" | "repository">,
    preparingWrite = false,
) {
    const { rows } = await client.query<{
        generation: number;
        session: string;
        member: string;
        project: string | null;
        grantVersion: string | null;
        account: string;
        itemVersion: string;
    }>(
        `select i.generation,s.id as session,m.xmin::text as member,p.xmin::text as project,
          pm.xmin::text as "grantVersion",a.xmin::text as account,t.xmin::text as "itemVersion"
         from installation i join sessions s using(generation)
         join accounts a on a.id=s.user_id join members m on m.user_id=a.id
         join items t on t.workspace_id=m.workspace_id
         left join projects p on p.id=t.project_id
         left join project_members pm on pm.project_id=p.id and pm.user_id=a.id
         where s.token_hash=$1 and s.expires_at>clock_timestamp() and a.id=$2 and t.id=$3 and not i.safe_mode`,
        [sessionHash(c), actorId, item.id],
    );
    const live = rows[0] ?? notFound();
    const target = preparingWrite ? destination(checkout.repository) : null;
    // A replacement credential is a different grant even at the same path.
    const meta =
        target && lstatSync(target.tokenFile, { throwIfNoEntry: false });
    if (preparingWrite && !meta) stale();
    return {
        generation: live.generation,
        stamp: fingerprint({
            live,
            actorId,
            checkout: checkout.digest,
            target,
            credentialVersion: meta && [meta.dev, meta.ino, meta.ctimeMs],
        }),
    };
}

branchRoutes.get(prefix + "/source", async (c) => {
    const path = c.req.query("path");
    if (
        Object.keys(c.req.query()).some((key) => key !== "path") ||
        (c.req.queries("path")?.length ?? 0) > 1
    )
        notFound();
    const load = () =>
        authorized(c, async (client, actor) => {
            const item = await getItem(client, actor.id, pathId(c));
            const checkout = await resolveGitInput(
                client,
                actor.id,
                item.id,
                pathId(c, "checkoutId"),
                false,
            );
            return {
                checkout,
                ...(await authority(client, c, actor.id, item, checkout)),
            };
        });
    const start = await load();
    const result = await readSource(start.checkout, path, c.req.raw.signal);
    if ((await load()).stamp !== start.stamp) notFound();
    c.header("Cache-Control", "private, no-store");
    return c.json(
        path === undefined
            ? sourceTree.parse(result)
            : sourceFile.parse(result),
    );
});

async function owner(
    client: PoolClient,
    c: RequestContext,
    actorId: string,
    lock: boolean,
) {
    const item = await getItem(client, actorId, pathId(c), lock);
    if (item.ownerId !== actorId) notFound();
    const checkout = await resolveGitInput(
        client,
        actorId,
        item.id,
        pathId(c, "checkoutId"),
        lock,
    );
    return { item, checkout };
}

async function record(
    client: PoolClient,
    item: Item,
    checkout: GitCheckout,
    id: string,
) {
    const { rows } = await client.query<{
        approval: BranchApproval;
        status: BranchRecord["status"] | "pending";
        authority: string;
        consumption: string | null;
        valid: boolean;
    }>(
        `select a.details->'approval' as approval,g.status,g.authority,g.consumption_id as consumption,
          g.expires_at>clock_timestamp() and g.generation=i.generation and not i.safe_mode as valid
         from git_branch_approvals g join audit a on a.resource_id=g.id and a.actor_id=g.actor_id and a.command='git.branch.preview'
         cross join installation i where g.id=$1 and g.item_id=$2 and g.checkout_id=$3 and g.actor_id=$4
          and g.repository=$5 and g.baseline=$6 and a.workspace_id=$7
          and a.details->'approval'->>'branch'=g.branch and a.details->'approval'->>'revision'=g.revision::text
          and a.details->'approval'->>'generation'=g.generation::text
          and (a.details->'approval'->>'expiresAt')::timestamptz=date_trunc('milliseconds',g.expires_at)`,
        [
            id,
            item.id,
            checkout.id,
            item.ownerId,
            checkout.repository,
            checkout.baseline,
            item.workspaceId,
        ],
    );
    const row = rows[0] ?? notFound();
    return { ...row, approval: branchApproval.parse(row.approval) };
}

async function frozenAfterRestore(client: PoolClient) {
    const { rows } = await client.query<{
        frozen: boolean;
    }>(`select i.generation>1 and not coalesce(r.verified and r.outcome->>'branchesFrozen'='false'
        and (not (r.outcome @> '{"legacy":true}') or (r.reviewed_at is not null
            and not exists(select from recoveries where generation=r.epoch and completed_at is null)))
        and (exists(select from metering_journal where blocked is null)
            or (r.outcome @> '{"legacy":true}' and not exists(select from metering_journal) and not exists(select from execution_orders))
        ),false) as frozen
        from installation i left join execution_recovery r on r.epoch=i.generation`);
    return rows[0].frozen;
}

// Access is through the *current* owner and verified checkout. Consumption
// remains attributed to the original actor and never conveys a pending grant.
// A restore can predate the checkout ID. Its verified digest binds the same
// repository, ref, baseline and paths, independent of the replacement ID.
async function history(
    client: PoolClient,
    item: Item,
    checkout: GitCheckout,
    id?: string,
) {
    const { rows } = await client.query(
        `select distinct on (approval_id) actor_id as "actorId",status,
        jsonb_build_object('id',approval_id,'revision',revision,'branch',branch,'baseline',$4::text) as approval
        from (
          select g.id as approval_id,g.actor_id,g.revision,g.branch,g.status from git_branch_approvals g
          join audit a on a.resource_id=g.id and a.actor_id=g.actor_id and a.command='git.branch.confirm' and a.operation_id=g.consumption_id
          where g.item_id=$1 and g.checkout_id=$2 and a.workspace_id=$3 and g.baseline=$4 and g.repository=$5 and g.status<>'pending'
          union all
          select approval_id,actor_id,revision,branch,status from recovered_git_branches
          where item_id=$1 and checkout_digest=$6 and repository_digest=$7
          and workspace_id=$3 and project_id is not distinct from $9::uuid and private=$10
        ) records where ($8::uuid is null or approval_id=$8)
        order by approval_id desc,(status='unknown')`,
        [
            item.id,
            checkout.id,
            item.workspaceId,
            checkout.baseline,
            checkout.repository,
            checkout.digest,
            sha256(checkout.repository),
            id ?? null,
            item.projectId,
            item.private,
        ],
    );
    return rows;
}

branchRoutes.get(branches, async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const { item, checkout } = await owner(client, c, actor.id, false);
            const frozen = await frozenAfterRestore(client);
            return branchHistory.parse({
                records: await history(client, item, checkout),
                frozen,
                canCreate:
                    !frozen &&
                    checkout.paths.allow.length > 0 &&
                    canWriteGit(item, actor.id) &&
                    publishableRef(checkout.ref) &&
                    writable(checkout.repository),
            });
        }),
    ),
);

branchRoutes.post(branches, async (c) => {
    const data = await input(c, branchIntent);
    const result = await authorized(c, async (client, actor) => {
        const { item, checkout } = await owner(client, c, actor.id, true);
        const { repository, baseline, ref } = checkout;
        if (!canWriteGit(item, actor.id)) notFound();
        if (!checkout.paths.allow.length)
            invalid("此检出只记录基线，不允许创建分支");
        if (await frozenAfterRestore(client))
            invalid("恢复后缺少可核验的授权或流水，建分支已冻结");
        if (!publishableRef(ref) || !writable(repository))
            invalid("仅可从已配置发布目标的 HTTPS 分支创建");
        if (ref === "refs/heads/" + data.branch) invalid("请选择其他新分支名");
        if (data.revision !== item.revision || data.baseline !== baseline)
            stale();
        const { generation, stamp } = await authority(
            client,
            c,
            actor.id,
            item,
            checkout,
            true,
        );
        const payload = { itemId: item.id, checkoutId: checkout.id, ...data };
        const receipt = await applyOnce(
            client,
            {
                workspaceId: item.workspaceId,
                actorId: actor.id,
                command: "git.branch.preview",
                operationId: data.operationId,
            },
            payload,
            async (id) => {
                await record(client, item, checkout, id);
            },
            async () => {
                const { rows } = await client.query<{
                    id: string;
                    expires: Date;
                }>(
                    `insert into git_branch_approvals(item_id,actor_id,revision,checkout_id,baseline,repository,branch,generation,authority)
                     values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id,expires_at as expires`,
                    [
                        item.id,
                        actor.id,
                        item.revision,
                        checkout.id,
                        baseline,
                        repository,
                        data.branch,
                        generation,
                        stamp,
                    ],
                );
                const { id, expires } = rows[0];
                const approval = branchApproval.parse({
                    id,
                    itemId: item.id,
                    checkoutId: checkout.id,
                    title: item.title,
                    revision: item.revision,
                    repository,
                    ref,
                    baseline,
                    branch: data.branch,
                    generation,
                    expiresAt: expires.toISOString(),
                });
                return {
                    id,
                    revision: item.revision,
                    details: { itemId: item.id, approval },
                };
            },
        );
        const row = await record(client, item, checkout, receipt.id);
        if (row.status !== "pending" || !row.valid || row.authority !== stamp)
            stale();
        return row.approval;
    });
    return c.json(result);
});

branchRoutes.post(branches + "/:approvalId/confirm", async (c) => {
    const data = await input(c, branchConfirmation);
    const { approval, operationId } = data;
    const id = pathId(c, "approvalId");
    if (
        id !== approval.id ||
        pathId(c) !== approval.itemId ||
        pathId(c, "checkoutId") !== approval.checkoutId
    )
        notFound();
    const { repository, baseline, branch, ref, itemId, revision } = approval;
    async function current(
        client: PoolClient,
        item: Item,
        checkout: GitCheckout,
    ) {
        const { stamp } = await authority(
            client,
            c,
            item.ownerId,
            item,
            checkout,
            true,
        );
        const row = await record(client, item, checkout, id);
        if (
            !row.valid ||
            row.authority !== stamp ||
            fingerprint(row.approval) !== fingerprint(approval) ||
            !canWriteGit(item, item.ownerId) ||
            !checkout.paths.allow.length ||
            (await frozenAfterRestore(client)) ||
            item.revision !== revision ||
            item.title !== approval.title ||
            checkout.ref !== ref ||
            checkout.baseline !== baseline ||
            checkout.repository !== repository ||
            !publishableRef(ref) ||
            !writable(repository)
        )
            stale();
        return row;
    }
    // Commit an uncertain receipt *before* doing I/O. Only the transaction
    // which actually consumed this approval receives permission to dispatch.
    const plan = await authorized(c, async (client, actor) => {
        const { item, checkout } = await owner(client, c, actor.id, true);
        let dispatch = false;
        const action = {
            actorId: actor.id,
            workspaceId: item.workspaceId,
            command: "git.branch.confirm",
            operationId,
        };
        await applyOnce(
            client,
            action,
            data,
            async (resource) => {
                await record(client, item, checkout, resource);
            },
            async () => {
                if (
                    (await current(client, item, checkout)).status !== "pending"
                )
                    stale();
                await client.query(
                    "select pg_advisory_xact_lock(hashtextextended($1,0))",
                    [fingerprint({ repository, branch })],
                );
                const consumed = await client.query(
                    `update git_branch_approvals set status='unknown',consumption_id=$2 where id=$1 and status='pending' and expires_at>clock_timestamp()
                 and not exists (select from git_branch_approvals where repository=$3 and branch=$4 and status in ('unknown','created'))
                 and not exists (select from recovered_git_branches where repository_digest=$5 and branch=$4 and status in ('unknown','created'))`,
                    [id, operationId, repository, branch, sha256(repository)],
                );
                if (!consumed.rowCount) stale();
                dispatch = true;
                return {
                    id,
                    revision,
                    details: { itemId, approval, status: "unknown" },
                };
            },
        );
        return { action, checkout, dispatch };
    });
    const readReceipt = () =>
        authorized(c, async (client, actor) => {
            const { item, checkout } = await owner(client, c, actor.id, true);
            const row = await record(client, item, checkout, id);
            if (row.consumption !== operationId) stale();
            return branchRecord.parse({
                approval: row.approval,
                status: row.status,
            });
        });
    if (!plan.dispatch) return c.json(await readReceipt());
    const signal = c.req.raw.signal;
    let sent = false;
    let status: BranchRecord["status"] = "unknown";
    try {
        const created = await withBranchRemote(
            plan.checkout,
            signal,
            async (remote) => {
                await remote.verify(
                    ref.slice("refs/heads/".length),
                    baseline,
                    branch,
                );
                const { push } = await authorized(c, async (client, actor) => {
                    const { item, checkout } = await owner(
                        client,
                        c,
                        actor.id,
                        true,
                    );
                    const row = await current(client, item, checkout);
                    if (
                        row.status !== "unknown" ||
                        row.consumption !== operationId
                    )
                        stale();
                    const target = destination(repository);
                    const token = target && credential(target.tokenFile, true);
                    if (!target || !token) stale();
                    signal.throwIfAborted();
                    if (Date.now() >= Date.parse(approval.expiresAt)) stale();
                    // Start under the ACL locks; never hold them waiting for HTTPS.
                    sent = true;
                    const push = remote.create(
                        branch,
                        baseline,
                        Buffer.from(`${target.username}:${token}`).toString(
                            "base64",
                        ),
                    );
                    return {
                        push: push.then(
                            () => true,
                            () => false,
                        ),
                    };
                });
                return push;
            },
        );
        if (created) status = "created";
    } catch (error) {
        if (!sent) status = "blocked";
        if (
            !(error instanceof Rejection) &&
            !signal.aborted &&
            !(error instanceof DOMException)
        )
            throw error;
    }
    if (status !== "unknown")
        await transaction(c.get("db").pool, async (client) => {
            await client.query(
                "update git_branch_approvals set status=$3 where id=$1 and consumption_id=$2 and status='unknown'",
                [id, operationId, status],
            );
            await audit(client, {
                ...plan.action,
                command: "git.branch.result",
                resourceId: id,
                details: { itemId, revision, branch, baseline, status },
            });
        });
    return c.json(await readReceipt());
});

// A matching ref is evidence of its current head, not who created it.
branchRoutes.get(branches + "/:approvalId", async (c) => {
    const load = () =>
        authorized(c, async (client, actor) => {
            const { item, checkout } = await owner(client, c, actor.id, false);
            const rows = await history(
                client,
                item,
                checkout,
                pathId(c, "approvalId"),
            );
            return {
                checkout,
                ...branchEntry.parse(rows[0] ?? notFound()),
                ...(await authority(client, c, actor.id, item, checkout)),
            };
        });
    const start = await load();
    const head = await readBranchHead(
        start.checkout.repository,
        start.approval.branch,
        c.req.raw.signal,
    );
    const { approval, actorId, status, stamp } = await load();
    if (stamp !== start.stamp) notFound();
    return c.json(branchObservation.parse({ approval, actorId, status, head }));
});

// These facts may outlive their original checkout. Resolve repository names
// only through today's HTTPS allowlist, and never use them to grant a write.
const recoveredPath = "/items/:id/git/recovered-branches";
async function recovered(c: RequestContext, id?: string) {
    return authorized(c, async (client, actor) => {
        const item = await getItem(client, actor.id, pathId(c));
        if (item.ownerId !== actor.id) notFound();
        const allowed = new Map(
            repositories()
                .filter((repository) => repository.startsWith("https://"))
                .map((repository) => [sha256(repository), repository]),
        );
        const { rows } = await client.query(
            `select actor_id as "actorId",status,source_ref as ref,repository_digest,
            jsonb_build_object('id',approval_id,'revision',revision,'branch',branch,'baseline',baseline) as approval
            from recovered_git_branches where item_id=$1 and workspace_id=$2 and project_id is not distinct from $3::uuid and private=$4
            and repository_digest=any($5::text[])
            and ($6::uuid is null or approval_id=$6) order by approval_id desc`,
            [
                item.id,
                item.workspaceId,
                item.projectId,
                item.private,
                [...allowed.keys()],
                id ?? null,
            ],
        );
        const records = recoveredBranches.parse(
            rows.map(({ repository_digest, ...row }) => ({
                ...row,
                repository: allowed.get(repository_digest),
            })),
        );
        const entry = records[0];
        const grant =
            id && entry
                ? await authority(client, c, actor.id, item, {
                      repository: entry.repository,
                      digest: fingerprint(entry),
                  })
                : null;
        return { records, stamp: grant?.stamp };
    });
}
branchRoutes.get(recoveredPath, async (c) =>
    c.json((await recovered(c)).records),
);
branchRoutes.get(recoveredPath + "/:approvalId", async (c) => {
    const id = pathId(c, "approvalId");
    const start = await recovered(c, id);
    const entry = start.records[0] ?? notFound();
    const head = await readBranchHead(
        entry.repository,
        entry.approval.branch,
        c.req.raw.signal,
    );
    const end = await recovered(c, id);
    if (!end.stamp || start.stamp !== end.stamp) notFound();
    const { approval, actorId, status } = end.records[0];
    return c.json(branchObservation.parse({ approval, actorId, status, head }));
});
