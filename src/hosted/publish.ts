import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
    approvalRequest,
    type ApprovalRequest,
} from "../../shared/approvals.ts";
import type { Lease } from "../../shared/execution.ts";
import { commitSha } from "../../shared/git-reference.ts";
import {
    refName,
    type GitCheckout,
    type GitRevision,
} from "../../shared/git.ts";
import type { ApprovalBounds } from "../../shared/metering.ts";
import { consumeApproval } from "../approvals/service.ts";
import { stale } from "../execution/policy.ts";
import { authorizeRun, type ExecutionPrincipal } from "../execution/service.ts";
import { publicationRemote, withCandidate } from "../git/repository.ts";
import { validatedRevision } from "../git/service.ts";
import { audit, fingerprint, invalid, transaction } from "../write.ts";
import { createPull, credential, destination } from "./publication/forge.ts";

export function writable(repository: string): boolean {
    const target = destination(repository);
    return target !== null && credential(target.tokenFile, false) !== null;
}

export function publishableRef(ref: string): boolean {
    const base = ref.replace(/^refs\/heads\//, "");
    return (
        ref.startsWith("refs/heads/") &&
        refName.safeParse(ref).success &&
        refName.safeParse(base).success &&
        !base.startsWith("refs/") &&
        !commitSha.safeParse(base).success
    );
}

type Intent = Pick<ApprovalBounds, "action" | "target" | "version" | "params">;
type Parameters = ApprovalRequest["parameters"];
type Input = {
    pool: Pool;
    principal: ExecutionPrincipal;
    lease: Lease;
    checkout: GitCheckout;
    revision: GitRevision;
    title: string;
    signal: AbortSignal;
    approve: (
        bounds: Intent,
        parameters: Parameters,
    ) => Promise<{ id: string; bounds: ApprovalBounds }>;
    onDispatch: () => void;
};

// Do not let either a manual revision or a patch-only plan become a write
// capability. Check the durable run provenance again after each owner decision.
async function current(
    client: PoolClient,
    { principal, lease, checkout, revision }: Input,
) {
    const { plan, item, run } = await authorizeRun(client, principal, lease);
    const source = plan.materials.find((m) => m.type === "git");
    if (
        plan.hosted?.delivery !== "pull_request" ||
        plan.shadow ||
        (plan.executor !== "omp" && plan.executor !== "codex") ||
        (run.state !== "running" && run.state !== "claimed") ||
        source?.id !== checkout.id ||
        source.digest !== checkout.digest
    )
        stale();
    const candidate = await validatedRevision(
        client,
        item.id,
        revision.id,
        run.id,
        plan.paths,
    );
    if (
        candidate.checkoutId !== checkout.id ||
        candidate.commit !== revision.commit ||
        candidate.digest !== revision.digest ||
        candidate.baseline !== checkout.baseline
    )
        stale();
    const proof = await client.query(
        `select from audit where workspace_id=$1 and actor_id=$2 and resource_id=$3 and command='execution.git' and details @> $4::jsonb for share`,
        [
            item.workspaceId,
            principal.actorId,
            revision.id,
            { ...lease, nodeId: principal.nodeId },
        ],
    );
    if (proof.rowCount !== 1) stale();
    return item.workspaceId;
}

export async function publish(input: Input) {
    const {
        pool,
        principal,
        lease,
        checkout,
        revision,
        signal,
        approve,
        onDispatch,
    } = input;
    const { runId, itemId } = lease;
    const { repository, baseline: baseSha } = checkout;
    const ref = `siddhi/${runId}`;
    const base = checkout.ref.replace(/^refs\/heads\//, "");
    if (
        !publishableRef(checkout.ref) ||
        base === ref ||
        !revision.commit ||
        !writable(repository)
    )
        invalid("发布需要已授权的 HTTPS 仓库、目标分支和候选提交");
    const commit = revision.commit;
    const common = { revisionId: revision.id, commit, ref };
    const push = { ...common, action: "push" } as const;
    const request = {
        ...common,
        action: "pull_request",
        base,
        title: input.title.trim(),
    } as const;
    if (!approvalRequest.shape.parameters.safeParse(request).success)
        invalid("合并请求参数无效");
    signal.throwIfAborted();
    await transaction(pool, (client) => current(client, input));

    async function permission(parameters: typeof push | typeof request) {
        signal.throwIfAborted();
        const intent = {
            action: parameters.action,
            target: repository,
            version: checkout.digest,
            params: fingerprint(parameters),
        };
        const { id, bounds } = await approve(intent, parameters);
        const expected = {
            ...lease,
            ...intent,
            maxMicros: 0,
            expiresAt: bounds.expiresAt,
        };
        if (fingerprint(bounds) !== fingerprint(expected)) stale();
        return async (verify: () => Promise<void>) => {
            signal.throwIfAborted();
            const operationId = randomUUID();
            const workspaceId = await transaction(pool, async (client) => {
                const workspace = await current(client, input);
                // A lost response is not permission to repeat a write, even
                // with a second approval or after a restart.
                const prior = await client.query(
                    `select from execution_approvals where run_id=$1 and bounds->>'action'=$2 and state='consumed'`,
                    [runId, parameters.action],
                );
                if (prior.rowCount) stale();
                signal.throwIfAborted();
                await consumeApproval(client, id, expected, operationId);
                return workspace;
            });
            // Consumption can block on locks. Check the real refs afterwards,
            // outside the transaction. The forge must enforce creation-only
            // candidate refs; neither PR API atomically pins the mutable base.
            await verify();
            signal.throwIfAborted();
            await transaction(pool, async (client) => {
                const { item } = await authorizeRun(client, principal, lease);
                const valid = await client.query(
                    `select from execution_approvals p
                     join execution_runs r on r.id=p.run_id
                     join execution_nodes n on n.id=r.node_id
                     where p.id=$1 and p.run_id=$2 and p.consumption_id=$3
                       and p.state='consumed' and p.bounds=$4::jsonb and p.decided_by=$5
                       and (p.bounds->>'expiresAt')::timestamptz>clock_timestamp()
                       and r.state in ('claimed','running')
                       and r.expires_at>clock_timestamp() and r.deadline>clock_timestamp()
                       and n.disabled_at is null and n.expires_at>clock_timestamp()`,
                    [id, runId, operationId, expected, item.ownerId],
                );
                if (valid.rowCount !== 1) stale();
            });
            signal.throwIfAborted();
            const target = destination(repository);
            const token = target && credential(target.tokenFile, true);
            if (!target || !token) invalid("仓库发布凭据不可用");
            return {
                target,
                token,
                operationId,
                workspaceId,
                approvalId: id,
                action: parameters.action,
            };
        };
    }

    async function record(
        receipt: {
            operationId: string;
            workspaceId: string;
            approvalId: string;
            action: "push" | "pull_request";
        },
        link?: { url: string; kind: "github" | "external"; title: string },
    ) {
        const { operationId, workspaceId, approvalId, action } = receipt;
        const payload = {
            action,
            runId,
            approvalId,
            ref,
            base,
            headSha: commit,
            baseSha,
            ...link,
        };
        // Record verified effects even if the run stopped during the request.
        // A subsequent dispatch still requires a fresh live lease.
        await transaction(pool, async (client) => {
            const { rows } = await client.query<{ id: string }>(
                `insert into git_events(item_id,actor_id,revision_id,commit_sha,source,payload) values ($1,$2,$3,$4,'hosted',$5) returning id`,
                [itemId, principal.actorId, revision.id, commit, payload],
            );
            await audit(client, {
                workspaceId,
                actorId: principal.actorId,
                command: "execution.git.publish",
                operationId,
                resourceId: rows[0].id,
                details: {
                    ...lease,
                    nodeId: principal.nodeId,
                    revisionId: revision.id,
                    checkoutId: checkout.id,
                    ...payload,
                },
            });
        });
    }

    const authorizePush = await permission(push);
    return withCandidate(checkout, revision, async (cwd) => {
        const remote = publicationRemote(repository, cwd, signal);
        await remote.verify(base, baseSha, ref);
        const pushed = await authorizePush(() =>
            remote.verify(base, baseSha, ref),
        );
        onDispatch();
        await remote.create(
            ref,
            commit,
            Buffer.from(`${pushed.target.username}:${pushed.token}`).toString(
                "base64",
            ),
        );
        await record(pushed);

        await remote.verify(base, baseSha, ref, commit);
        const authorizePull = await permission(request);
        const created = await authorizePull(() =>
            remote.verify(base, baseSha, ref, commit),
        );
        const url = await createPull(
            created.target,
            { ref, base, title: request.title, headSha: commit, baseSha },
            created.token,
            signal,
        );
        await record(created, {
            url,
            kind: created.target.github ? "github" : "external",
            title: request.title,
        });
    });
}
