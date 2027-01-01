import assert from "node:assert/strict";
import type {
    ItemDetail,
    ItemCommand,
    Receipt,
    Baseline,
} from "../../shared/items.ts";
import type { browserClient } from "./identity.ts";

type People = {
    a: Actor;
    b: Actor;
    actorId: string;
    executorId: string;
    scope: { workspaceId: string; projectId: string | null; private: boolean };
};
type Actor = ReturnType<typeof browserClient>;
type Intent<T = ItemCommand> = T extends ItemCommand
    ? Omit<T, "revision" | "operationId">
    : never;
export const rule = "保存超时后如何处理";
export const cases = [
    "已保存但响应丢失时先核对原操作，检查文档数量。",
    "远端更新后分别核对有新编辑和无新编辑两种情况。",
    "访问权变化时验证禁止重试和展示原文。",
];
export const reason = "AC2 没写清有新编辑和无新编辑两种情况，请分别说明。";
export const firstDraft =
    "先核对原操作。远端变化时保留内容并核对版本。撤权后不得重试或展示正文。";
export const secondDraft =
    "先核对原操作。远端变化时，无新编辑则读取新版，有新编辑则保留草稿并显示冲突。撤权后不得重试或展示正文。";
export function baseline(item: ItemDetail): Baseline {
    const pending = item.rounds.find((r) => r.roundId === item.roundId);
    assert.ok(pending);
    const { roundId, agreementId, candidateId, evidence } = pending;
    return { roundId, agreementId, candidateId, evidence };
}
export async function selection(people: People, title: string) {
    const { a, b, scope, executorId, actorId } = people;
    const blockId = crypto.randomUUID();
    const doc = await a.write<Receipt>("/documents", {
        ...scope,
        operationId: crypto.randomUUID(),
        title: "保存处理规范",
        body: {
            type: "doc",
            content: [
                {
                    type: "paragraph",
                    attrs: { blockId },
                    content: [{ type: "text", text: rule }],
                },
            ],
        },
    });
    const source = {
        documentId: doc.id,
        revision: doc.revision,
        blockId,
        start: 0,
        end: rule.length,
        quote: rule,
    };
    const { id } = await a.write("/items", {
        ...scope,
        title,
        source,
        question: { respondentId: executorId, body: rule, blocking: true },
        operationId: crypto.randomUUID(),
    });
    const path = "/items/" + id;
    const read = (actor: Actor = a) => actor.read<ItemDetail>(path);
    let item = await read();
    const questionId = item.questions[0].id;
    function command(input: Intent) {
        return {
            ...input,
            revision: item.revision,
            operationId: crypto.randomUUID(),
        };
    }
    const post = (actor: Actor, input: Intent) =>
        actor.post(path + "/commands", command(input));
    async function send(actor: Actor, input: Intent) {
        const result = await actor.write<Receipt>(
            path + "/commands",
            command(input),
        );
        item = await read(actor);
        assert.equal(result.revision, item.revision);
        return item;
    }
    function proposal() {
        return {
            type: "propose" as const,
            sourceRevision: item.source?.revision ?? null,
            assigneeId: executorId,
            acceptorId: actorId,
            scope: "只交处理规范",
            exclusions: "不改代码",
            preserve: "不允许重复创建",
            conditions: cases.map((body) => ({ body, required: true })),
        };
    }
    function decision() {
        return {
            type: "decide" as const,
            questionId,
            predecessorId: item.questions[0].decisions.at(-1)?.id ?? null,
            sourceRevision: item.source?.revision ?? null,
            body: "先核对原操作",
        };
    }
    function candidate(body: string) {
        return {
            type: "submit" as const,
            agreementId: item.agreementId!,
            body,
            implementations: [
                {
                    decisionId: item.questions[0].decisions.at(-1)!.id,
                    change: "首句写明先核对原操作",
                    evidence: "见候选首句，禁止直接重试",
                },
            ],
        };
    }
    function verify(index: number, verdict: "pass" | "fail" = "pass") {
        const condition = item.agreements.find(
            (a) => a.id === item.agreementId,
        )!.conditions[index];
        return {
            type: "verify" as const,
            candidateId: item.candidateId!,
            conditionId: condition.id,
            conditionRevision: condition.revision,
            verdict,
            body:
                verdict === "pass"
                    ? "已核对：" + condition.body
                    : "没有说明本地新增编辑",
        };
    }
    function review() {
        return {
            type: "requestReview" as const,
            candidateId: item.candidateId!,
        };
    }
    async function agree() {
        await send(b, {
            type: "answer",
            questionId,
            body: "先查保存回执，再决定是否重试。",
        });
        assert.deepEqual(item.questions[0].decisions, []);
        await send(a, decision());
        await send(a, proposal());
        const agreementId = item.agreements.at(-1)!.id;
        await send(a, { type: "requestConfirmation", agreementId });
        await send(a, { type: "activate", agreementId });
        return send(a, { type: "assign", assigneeId: executorId });
    }
    async function checkAndSend() {
        for (const index of cases.keys()) await send(b, verify(index));
        return send(b, review());
    }
    return {
        id,
        path,
        source,
        questionId,
        read,
        command,
        post,
        send,
        proposal,
        decision,
        candidate,
        verify,
        review,
        agree,
        checkAndSend,
    };
}
export async function signedDelivery(people: People) {
    const { a, b } = people;
    const flow = await selection(people, "处理规范二次复核");
    await flow.agree();
    await flow.send(b, flow.candidate(firstDraft));
    const round = await flow.checkAndSend();
    await flow.send(a, { type: "return", baseline: baseline(round), reason });
    await flow.send(b, flow.candidate(secondDraft));
    const revised = await flow.checkAndSend();
    return flow.send(a, { type: "accept", baseline: baseline(revised) });
}
