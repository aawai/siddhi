import assert from "node:assert/strict";
import { hash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { connectNode } from "../../scripts/private-node/client.ts";
import {
    type ActionPlan,
    executionOverview,
    nodeRegistration,
} from "../../shared/execution.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import {
    parseStudioCut,
    studioCapability,
    studioQuote,
    studioTask,
    type StudioBoard,
    type StudioQuote,
    type StudioRequest,
} from "../../shared/studio.ts";
import { baseline } from "./delivery.ts";
import { database, dataRoot } from "./database.ts";
import { threePeople } from "./identity.ts";

export function approve({ plan, task }: StudioQuote): ActionPlan {
    return {
        ...plan,
        task: JSON.stringify(
            studioTask.parse({
                ...task,
                shots: task.shots.map((s) => ({ ...s, approved: true })),
                exportApproved: true,
            }),
        ),
    };
}

export async function studioFixture(t: TestContext, independent = true) {
    const db = await database(t);
    const people = await threePeople(t, db);
    const {
        a,
        b,
        c,
        actorId,
        executorId,
        outsiderId,
        api,
        workspaceId,
        projectId,
        scope,
    } = people;
    const access = async (grant: boolean) =>
        a.write("/projects/" + projectId + "/access", {
            userId: outsiderId,
            grant,
        });
    await access(true);
    const root = await dataRoot(t);
    const registry = "/workspaces/" + workspaceId + "/execution";
    const ref = {
        key: studioCapability.key,
        version: studioCapability.version,
    };
    await a.write(registry + "/capabilities", {
        operationId: randomUUID(),
        capability: studioCapability,
    });
    async function issue() {
        return nodeRegistration.parse(
            await a.write(registry + "/nodes", {
                operationId: randomUUID(),
                kind: "node",
                capabilities: [ref],
                projectId,
                name: "分镜剪辑间",
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
            }),
        );
    }
    const registration = await issue();
    const connection = join(root, "connection.json");
    await writeFile(
        connection,
        JSON.stringify({ origin: api.origin, token: registration.token }),
        { mode: 0o600 },
    );
    const node = await connectNode(connection);
    const create = () =>
        a.write<Receipt>("/items", {
            operationId: randomUUID(),
            ...scope,
            title: "两帧之间",
        });
    const created = await create();
    const path = "/items/" + created.id;
    const execution = path + "/execution";
    const plans = execution + "/actions";
    const quotePath = execution + "/studio/quote";
    const read = () => a.read<ItemDetail>(path);
    const overview = async () =>
        executionOverview.parse(await a.read(execution));
    async function edit(actor: typeof a, body: object) {
        const { revision } = await read();
        await actor.write(path + "/commands", {
            operationId: randomUUID(),
            revision,
            ...body,
        });
        return read();
    }
    await edit(a, { type: "expand" });
    const proposal = await edit(a, {
        type: "propose",
        assigneeId: executorId,
        verifierId: outsiderId,
        acceptorId: actorId,
        independent,
        scope: "仅按核定分镜合成",
        preserve: "其余镜头不重制",
        exclusions: "无付费和发布",
        sourceRevision: null,
        conditions: [{ body: "核对片长与镜头顺序", required: true }],
    });
    const agreementId = proposal.agreements.at(-1)!.id;
    await edit(a, { type: "requestConfirmation", agreementId });
    await edit(a, { type: "activate", agreementId });
    await edit(a, { type: "assign", assigneeId: executorId });
    async function upload(
        name: string,
        mime: string,
        bytes: Buffer<ArrayBuffer>,
        itemId = created.id,
    ) {
        const { id } = await a.write("/attachments", {
            operationId: randomUUID(),
            itemId,
            name,
            mime,
            bytes: bytes.length,
            expectedDigest: hash("sha256", bytes),
        });
        const target = "/attachments/" + id;
        const response = await a.send(target + "/chunks?offset=0", {
            method: "POST",
            headers: {
                Origin: api.origin,
                "Content-Type": "application/octet-stream",
            },
            body: bytes,
        });
        assert.equal(response.status, 200);
        await a.write(target + "/complete");
        return id;
    }
    async function request(
        board: StudioBoard,
        change: StudioRequest["change"] = null,
    ): Promise<StudioRequest> {
        return {
            operationId: randomUUID(),
            revision: (await read()).revision,
            agreementId,
            nodeId: registration.id,
            board,
            change,
        };
    }
    const quote = async (input: StudioRequest) =>
        studioQuote.parse(await a.write(quotePath, input));
    async function plan(input: StudioRequest) {
        const offer = await quote(input);
        return a.write<Receipt>(plans, approve(offer));
    }
    const poll = () => node.poll({ capabilities: [ref], active: [] });
    async function claim() {
        const { actions } = await poll();
        assert.equal(actions.length, 1);
        const { actionId, runId, generation, authGeneration } = actions[0];
        return node.claim({
            actionId,
            runId,
            generation,
            authGeneration,
            operationId: randomUUID(),
        });
    }
    async function adopt(actionId: string) {
        const action = (await overview()).actions.find(
            (act) => act.id === actionId,
        )!;
        assert.equal(action.state, "submitted");
        const submitted = action.runs[0];
        const route = execution + "/runs/" + submitted.id + "/adopt";
        const data = {
            operationId: randomUUID(),
            revision: (await read()).revision,
        };
        const receipt = await b.write<Receipt>(route, data);
        assert.deepEqual(await b.write(route, data), receipt);
        const item = await read();
        const candidate = item.candidates.at(-1)!;
        const cut = parseStudioCut(candidate.body);
        assert.ok(cut);
        assert.equal(candidate.status, "submitted");
        return { candidate, cut, item };
    }
    async function sign(body: string) {
        const item = await read();
        const candidateId = item.candidateId!;
        const condition = item.agreements.at(-1)!.conditions[0];
        await edit(c, {
            type: "verify",
            candidateId,
            conditionId: condition.id,
            conditionRevision: condition.revision,
            verdict: "pass",
            body,
        });
        const pending = await edit(b, { type: "requestReview", candidateId });
        return edit(a, { type: "accept", baseline: baseline(pending) });
    }
    return {
        ...people,
        db,
        access,
        registration,
        issue,
        connection,
        node,
        root,
        registry,
        create,
        execution,
        plans,
        quotePath,
        read,
        edit,
        overview,
        upload,
        request,
        quote,
        plan,
        poll,
        claim,
        adopt,
        sign,
    };
}
