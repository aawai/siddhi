import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import type { ActionPlan } from "../../shared/execution.ts";
import {
    parseStudioCut,
    parseStudioTask,
    studioBounds,
    studioCapability,
    studioTask,
    type StudioRequest,
    type StudioQuote,
    type StudioCut,
} from "../../shared/studio.ts";
import type { activeAgreement } from "../delivery/agreements.ts";
import { currentScope } from "../delivery/review.ts";
import { inputFiles } from "../execution/input-files.ts";
import { stale } from "../execution/policy.ts";
import type { Item } from "../items/store.ts";
import { fingerprint, invalid, notFound, sha256 } from "../write.ts";
import { revisionTarget } from "./revision.ts";

type Agreement = Awaited<ReturnType<typeof activeAgreement>>;

// A manually submitted copy can have the same body and even the same
// material IDs. Reuse requires the actual adoption of the matching run.
export async function acceptedCut(
    client: PoolClient,
    item: Item,
    change: StudioRequest["change"],
) {
    if (!change) {
        if (item.acceptedId)
            invalid("已有认可版，请选择单镜修改或明确确认全部重制");
        return null;
    }
    if (item.acceptedId !== change.id) stale();
    const { rows } = await client.query<{
        body: string;
        trusted: boolean;
        files: string[];
    }>(
        `select c.body, array(select attachment_id from candidate_materials where candidate_id=c.id) as files,
   exists(select from audit d join execution_actions a on a.id=(d.details->>'actionId')::uuid
     join execution_runs r on r.action_id=a.id and r.id=(d.details->>'runId')::uuid
     join execution_events e on e.run_id=r.id and e.kind='submit' and not e.isolated
     where d.command='execution.adopt' and d.resource_id=c.item_id and d.workspace_id=c.workspace_id
       and d.details->>'candidateId'=c.id::text and d.actor_id=c.author_id
       and a.item_id=c.item_id and a.plan->'capability'=$4::jsonb and a.plan->>'agreementId'=c.agreement_id::text
       and c.agreement_id=$5 and r.state='submitted' and e.payload->>'body'=c.body) as trusted
    from candidates c where c.id=$1 and c.item_id=$2 and c.digest=$3 and c.status='accepted'`,
        [
            change.id,
            item.id,
            change.digest,
            { key: studioCapability.key, version: studioCapability.version },
            item.agreementId,
        ],
    );
    const { body, trusted, files } = rows[0] ?? stale();
    const cut = trusted ? parseStudioCut(body) : null;
    if (!cut || !cut.clips.every((c) => files.includes(c.file.id))) {
        if (change.type === "rebuild") return null;
        invalid("局部修订须基于本约定下采纳并认可的真实分镜版本");
    }
    return cut;
}

async function studioInputs(
    client: PoolClient,
    item: Item,
    request: StudioRequest,
    base: StudioCut | null,
    index: number | null,
) {
    const { board, change } = request;
    const ids = new Set([board.sourceId]);
    for (const shot of board.shots) {
        for (const layer of shot.layers) ids.add(layer.file);
        if (shot.voice) ids.add(shot.voice);
    }
    if (index !== null)
        for (const [i, clip] of base!.clips.entries())
            if (i !== index) ids.add(clip.file.id);
    if (ids.size > 100)
        invalid("单次最多引用 100 份不同素材，不能隐式拆分授权");
    const sources = [...ids];
    // Only compare an old file locally. It is not an additional node input.
    let replaced: string | null = null,
        replacement: string | null = null;
    if (index !== null) {
        const old = base!.board.shots[index],
            next = board.shots[index];
        if (change?.type === "dialogue") {
            replaced = old.voice;
            replacement = next.voice;
        } else {
            const at = old.expression!.layer;
            replaced = old.layers[at].file;
            replacement = next.layers[at].file;
        }
        if (replaced) ids.add(replaced);
    }
    const files = await inputFiles(client, item.id, [...ids], true);
    const get = (id: string) => files.get(id) ?? notFound();
    if (
        replaced &&
        replacement &&
        get(replaced).digest === get(replacement).digest
    )
        invalid("换名或重复上传原文件不算修改");
    function check(id: string, limit: number, ...mime: string[]) {
        const file = get(id);
        if (!mime.includes(file.mime) || file.bytes > limit)
            invalid("素材类型或大小不符合要求：" + file.name);
        return file;
    }
    check(
        board.sourceId,
        studioBounds.reference,
        board.kind === "comic" ? "image/png" : "text/plain",
    );
    for (const shot of board.shots) {
        for (const l of shot.layers)
            check(l.file, studioBounds.png, "image/png");
        if (shot.voice)
            check(shot.voice, studioBounds.wav, "audio/wav", "audio/x-wav");
    }
    if (index !== null)
        for (const [i, clip] of base!.clips.entries())
            if (
                i !== index &&
                check(clip.file.id, studioBounds.clip, "video/webm").digest !==
                    clip.file.digest
            )
                stale();
    return sources.map((id) => ({
        type: "attachment" as const,
        id,
        digest: get(id).digest,
    }));
}

export async function buildStudioQuote(
    client: PoolClient,
    item: Item,
    agreement: Agreement,
    request: StudioRequest,
    approved = false,
): Promise<StudioQuote> {
    const { operationId, revision, agreementId, nodeId, board, change } =
        request;
    const { snapshot, acceptorId: recipientId } = agreement;
    const { verifierId: reviewerId, assigneeId } = snapshot;
    if (
        !snapshot.independent ||
        !reviewerId ||
        new Set([assigneeId, reviewerId, recipientId]).size !== 3
    )
        invalid("请在约定中分别指定执行人、独立审片人和接收方");
    if (await currentScope(client, item))
        invalid("本次只获准修订指定正文行，不可替换媒体");
    const base = await acceptedCut(client, item, change);
    const index =
        change && change.type !== "rebuild"
            ? revisionTarget(base!, board, change)
            : null;
    const materials = await studioInputs(client, item, request, base, index);
    const { key, version, limits } = studioCapability;
    const scope = fingerprint({
        request,
        owner: item.ownerId,
        item: item.id,
        candidate: item.candidateId,
        assigneeId,
        reviewerId,
        recipientId,
        materials,
        key,
        version,
        limits,
    });
    const task = studioTask.parse({
        format: "studio.ffmpeg/1",
        board,
        change,
        reviewerId,
        recipientId,
        exportMicros: 0,
        exportApproved: approved,
        shots: board.shots.map(({ id }, i) => {
            const source = base?.clips.find((c) => c.shot === id);
            const reuse =
                index !== null && index !== i ? source!.file.id : null;
            return {
                id,
                version: reuse ? source!.version : (source?.version ?? 0) + 1,
                reuse,
                micros: 0,
                digest: sha256(scope + ":" + id),
                approved,
            };
        }),
    });
    const text = JSON.stringify(task);
    if (text.length > 10000)
        invalid("分镜清单超过本次行动上限，请缩减说明或分层后重新核价");
    return {
        task,
        plan: {
            operationId,
            revision,
            agreementId,
            nodeId,
            capability: { key, version },
            materials,
            title: "分镜合成 · " + board.title,
            task: text,
            executor: "node",
            control: "manual",
            mode: 0,
            model: null,
            shadow: false,
            limits,
            dependsOn: [],
            paths: { allow: [], deny: [] },
            stop: "仅按已批准清单离线制作。费用、投料、范围或权限变化立即停止；结果未知只核对原单。",
        },
    };
}

export async function requireStudioPlan(
    client: PoolClient,
    item: Item,
    agreement: Agreement,
    plan: ActionPlan,
) {
    const task = parseStudioTask(plan);
    if (
        !task ||
        !task.exportApproved ||
        !task.shots.every((s) => s.approved) ||
        !plan.nodeId
    )
        invalid("请按本次报价逐镜批准，并确认整片导出");
    const { operationId, revision, agreementId, nodeId } = plan;
    const quote = await buildStudioQuote(
        client,
        item,
        agreement,
        {
            operationId,
            revision,
            agreementId,
            nodeId,
            board: task.board,
            change: task.change,
        },
        true,
    );
    if (!isDeepStrictEqual(quote.plan, plan))
        invalid("素材、节点、范围或授权已改变，请重新核价并确认");
}
