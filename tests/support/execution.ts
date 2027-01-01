import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { PoolClient } from "pg";
import {
    executionOverview,
    nodeRegistration,
    type ActionPlan,
    type Capability,
    type NodeRegistration,
    type RunEvent,
} from "../../shared/execution.ts";
import type { Receipt } from "../../shared/items.ts";
import type { DocumentDetail } from "../../shared/documents.ts";
import {
    authenticateExecutor,
    executionTransaction,
    listActions,
    sendEvent,
    type ExecutionPrincipal,
} from "../../src/execution/service.ts";
import { database } from "./database.ts";
import { threePeople } from "./identity.ts";
import { selection } from "./delivery.ts";

const id = () => crypto.randomUUID();
export async function executionFixture(
    t: TestContext,
    memberPlans = false,
    customize?: {
        capability?: Partial<Capability>;
        plan?: Partial<ActionPlan>;
        accountLimitMicros?: number;
    },
    instance?:
        | Awaited<ReturnType<typeof database>>
        | {
              db: Awaited<ReturnType<typeof database>>;
              people: Awaited<ReturnType<typeof threePeople>>;
          },
) {
    const { db, people } =
        instance && "people" in instance ? instance : await create(instance);
    async function create(supplied?: Awaited<ReturnType<typeof database>>) {
        const db = supplied ?? (await database(t));
        return { db, people: await threePeople(t, db) };
    }
    const { a, projectId, workspaceId } = people;
    const roles = memberPlans
        ? {
              ...people,
              a: people.b,
              b: a,
              actorId: people.executorId,
              executorId: people.actorId,
          }
        : people;
    const flow = await selection(roles, "AC1 保存丢响应与 AC2 新编辑冲突");
    const item = await flow.agree();
    const root = `/workspaces/${workspaceId}/execution`;
    const path = flow.path + "/execution";
    const limits = {
        budgetMicros: 0,
        maxCalls: 0,
        maxParallel: 1,
        maxSeconds: 600,
        retries: 1,
    };
    const ref = { key: "docs.save", version: 1 };
    const capability: Capability = {
        ...ref,
        name: "核对保存策略",
        inputs: ["document"],
        outputs: ["text"],
        permissions: ["read", "checkpoint", "submit"],
        prerequisites: [],
        executors: ["node"],
        estimateMicros: 0,
        limits,
        interruptible: true,
        reversible: false,
        checkpoint: "snapshot",
        unit: "paragraph",
        dependencies: [],
        verification: "人工核对原文",
        preview: "text",
        metering: "free",
        lookup: "byOperation",
        ...customize?.capability,
    };
    const registration = await a.write<Receipt>(root + "/capabilities", {
        operationId: id(),
        capability,
    });
    const grant = {
        operationId: id(),
        name: "本地核对",
        projectId,
        kind: "node",
        capabilities: [ref],
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    const issue = async (data: typeof grant) =>
        nodeRegistration.parse(await a.write(root + "/nodes", data));
    const node = await issue(grant);
    assert.ok(node.token);
    assert.deepEqual(await issue(grant), { ...node, token: null });
    const second = await issue({
        ...grant,
        name: "离线替代",
        operationId: id(),
    });
    const doc = await a.read<DocumentDetail>(
        "/documents/" + flow.source.documentId,
    );
    const plan: ActionPlan = {
        revision: item.revision,
        operationId: id(),
        agreementId: item.agreementId!,
        title: "处理规范",
        task: "保留新编辑",
        stop: "不清楚先询问",
        paths: { allow: [], deny: [] },
        capability: ref,
        executor: "node",
        nodeId: node.id,
        mode: 0,
        control: "manual",
        shadow: false,
        model: null,
        dependsOn: [],
        limits,
        materials: [
            {
                type: "document",
                id: doc.id,
                revision: doc.revision,
                digest: doc.digest,
            },
        ],
        ...customize?.plan,
    };
    const accountLimit =
        customize?.accountLimitMicros ?? plan.limits.budgetMicros;
    if (accountLimit > 0)
        for (const project of [null, projectId])
            await a.write(`/workspaces/${workspaceId}/metering/budgets`, {
                operationId: id(),
                projectId: project,
                revision: 0,
                limitMicros: accountLimit,
            });
    const action = await roles.a.write<Receipt>(path + "/actions", plan);
    function as<T>(
        identity: NodeRegistration,
        fn: (client: PoolClient, p: ExecutionPrincipal) => Promise<T>,
    ) {
        return executionTransaction(db.pool, async (client) =>
            fn(client, await authenticateExecutor(client, identity.token!)),
        );
    }
    const available = async (identity = node) => {
        const [{ actionId, runId, generation, authGeneration }] = await as(
            identity,
            listActions,
        );
        return {
            actionId,
            runId,
            generation,
            authGeneration,
            operationId: id(),
        };
    };
    const send = (event: RunEvent, identity = node) =>
        as(identity, (client, p) => sendEvent(client, p, event));
    const overview = async () => executionOverview.parse(await a.read(path));
    const runPath = (runId: string) => path + "/runs/" + runId;
    return {
        ...people,
        db,
        flow,
        plan,
        item,
        node,
        second,
        registration,
        grant,
        doc,
        capability,
        action,
        as,
        send,
        available,
        overview,
        runPath,
        root,
        path,
    };
}
