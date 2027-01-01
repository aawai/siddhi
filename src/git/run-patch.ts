import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { lease as leaseSchema, type Lease } from "../../shared/execution.ts";
import { sourceRevision } from "../../shared/git.ts";
import { id } from "../../shared/identity.ts";
import { stale } from "../execution/policy.ts";
import {
    authorizeRun,
    executionTransaction,
    type ExecutionPrincipal,
} from "../execution/service.ts";
import { expired } from "../execution/store.ts";
import {
    audit,
    fingerprint,
    invalid,
    lockOperation,
    notFound,
    Rejection,
} from "../write.ts";
import {
    inspectHostedPatch,
    inspectRevision,
    withGitWorkspace,
} from "./repository.ts";
import { resolveGitInput, validatedRevision } from "./service.ts";

const omit = { revision: true, operationId: true } as const;
export const runPatchPayload = z.union([
    sourceRevision.options[0].omit(omit),
    sourceRevision.options[1].omit(omit),
]);
type Payload = z.infer<typeof runPatchPayload>;
type PatchReceipt = {
    id: string;
    operationId: string;
    revision: number;
    digest: string;
};

async function authorize(
    client: PoolClient,
    principal: ExecutionPrincipal,
    lease: Lease,
    workspaceOnly = false,
) {
    const { item, run, plan, capability } = await authorizeRun(
        client,
        principal,
        lease,
    );
    if (run.state !== "claimed" && run.state !== "running") stale();
    const ref = plan.materials.find((material) => material.type === "git");
    if (
        !ref ||
        !capability.permissions.includes("git") ||
        !capability.permissions.includes("submit") ||
        !capability.outputs.includes("patch") ||
        !plan.paths.allow.length ||
        (plan.shadow && !(workspaceOnly && plan.hosted))
    )
        invalid("当前行动未授权 Git 补丁交付");
    const checkout = await resolveGitInput(
        client,
        principal.actorId,
        item.id,
        ref.id,
        true,
    );
    if (checkout.digest !== ref.digest) stale();
    return {
        checkout,
        run,
        plan,
        binding: fingerprint({ plan, checkout, capability }),
    };
}

// Stage only a verified revision. Neither a submit event nor a formal item
// candidate is created here. All remote work is between the two transactions.
export async function storeRunPatch(
    pool: Pool,
    identity: ExecutionPrincipal,
    expected: Lease,
    operationId: string,
    payload: Payload,
): Promise<PatchReceipt> {
    const principal = { ...identity };
    const { nodeId, workspaceId, actorId } = principal;
    const request = z
        .strictObject({
            lease: leaseSchema,
            operationId: id,
            payload: runPatchPayload,
        })
        .safeParse({ lease: expected, operationId, payload });
    if (!request.success) invalid("补丁请求格式无效");
    const { lease, payload: data } = request.data;
    const { runId, itemId } = lease;
    const { checkoutId, baseline } = data;
    const digest = fingerprint(request.data);
    async function prepare(client: PoolClient) {
        await lockOperation(client, {
            workspaceId,
            actorId: nodeId,
            operationId,
            command: "execution.node",
        });
        const bound = await authorize(client, principal, lease);
        const prior = await client.query<{
            digest: string;
            result: PatchReceipt;
        }>(
            `select digest,result from execution_receipts where node_id=$1 and operation_id=$2`,
            [nodeId, operationId],
        );
        const row = prior.rows[0];
        if (row && row.digest !== digest)
            throw new Rejection(
                409,
                "IDEMPOTENCY_CONFLICT",
                "此执行编号已用于其他内容",
            );
        if (checkoutId !== bound.checkout.id) notFound();
        if (baseline !== bound.checkout.baseline)
            throw new Rejection(409, "GIT_BASELINE", "基线不匹配，请重新检出");
        if (row) {
            const revision = await validatedRevision(
                client,
                itemId,
                row.result.id,
                runId,
                bound.plan.paths,
            );
            if (
                revision.digest !== row.result.digest ||
                revision.checkoutId !== checkoutId
            )
                stale();
        }
        return { ...bound, prior: row?.result };
    }
    const initial = await executionTransaction(pool, prepare);
    if (initial.prior) return initial.prior;
    const { revision, executor, paths } = initial.plan;
    // authorizeRun resolved the current assignment against the live node;
    // neither caller-provided identity fields nor payload select hosted mode.
    const inspected =
        "patch" in data && (executor === "omp" || executor === "codex")
            ? await inspectHostedPatch(initial.checkout, paths, data.patch)
            : {
                  ...(await inspectRevision(
                      initial.checkout,
                      { ...data, revision, operationId },
                      paths,
                  )),
                  commit: "commit" in data ? data.commit : null,
              };
    const { commit } = inspected;
    return executionTransaction(pool, async (client) => {
        const current = await prepare(client);
        if (current.binding !== initial.binding) stale();
        if (current.prior) return current.prior;
        const { rows } = await client.query<{ id: string }>(
            `insert into git_revisions(item_id,actor_id,revision,checkout_id,baseline,commit_sha,patch,files,digest)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
            [
                itemId,
                actorId,
                revision,
                checkoutId,
                baseline,
                commit,
                inspected.patch,
                JSON.stringify(inspected.files),
                inspected.digest,
            ],
        );
        const result = {
            id: rows[0].id,
            operationId,
            revision,
            digest: inspected.digest,
        };
        await client.query(
            `insert into execution_receipts(node_id,operation_id,run_id,digest,result) values($1,$2,$3,$4,$5)`,
            [nodeId, operationId, runId, digest, result],
        );
        await audit(client, {
            workspaceId,
            actorId,
            command: "execution.git",
            resourceId: result.id,
            operationId,
            details: {
                ...lease,
                nodeId,
                kind: "revision",
                revision,
                checkoutId,
                baseline,
                commit,
                digest: result.digest,
                filesDigest: fingerprint(inspected.files),
            },
        });
        if (await expired(client, current.run)) stale();
        return result;
    });
}

// readOnly is a host-authorized list of exact supplemental files, never an
// executor input. The callback must wait for sandbox teardown before return.
export async function withRunWorkspace(
    pool: Pool,
    identity: ExecutionPrincipal,
    expected: Lease,
    readOnly: readonly string[],
    run: (directory: string) => Promise<void>,
    onPatch?: (data: {
        checkoutId: string;
        baseline: string;
        patch: string;
    }) => Promise<void>,
) {
    const principal = { ...identity };
    const lease = leaseSchema.parse(expected);
    const files = [...readOnly];
    const check = () =>
        executionTransaction(pool, (client) =>
            authorize(client, principal, lease, true),
        );
    const { checkout, plan, binding } = await check();
    const recheck = async () => {
        if ((await check()).binding !== binding) stale();
    };
    const { patch } = await withGitWorkspace(
        checkout,
        plan.paths,
        files,
        async (directory) => {
            await recheck();
            await run(directory);
            if (!onPatch) await recheck();
        },
    );
    // A stopped run may still leave an isolated handoff. This is not a
    // submission: the final lease check still gates the returned payload.
    const data = {
        checkoutId: checkout.id,
        baseline: checkout.baseline,
        patch,
    };
    if (onPatch) await onPatch({ ...data });
    await recheck();
    return data;
}
