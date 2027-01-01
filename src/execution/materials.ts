import type { PoolClient } from "pg";
import type {
    ActionPlan,
    Capability,
    RunEvent,
} from "../../shared/execution.ts";
import type { Body } from "../../shared/documents.ts";
import type { Item } from "../items/store.ts";
import { openDocument } from "../documents/head.ts";
import { resolveGitInput, validateGitRevision } from "../git/service.ts";
import { invalid, notFound } from "../write.ts";
import { studioCapability } from "../../shared/studio.ts";
import { verifiedStudioFiles } from "../studio/output.ts";
import { inputFiles } from "./input-files.ts";
import { restrictPaths, stale } from "./policy.ts";

// Do not serialize ItemDetail for an executor: only explicit, fixed inputs travel.
export async function materials(
    client: PoolClient,
    actorId: string,
    item: Item,
    plan: ActionPlan,
    lock: boolean,
    read = false,
    historical = false,
) {
    const inputs = [];
    let files: Awaited<ReturnType<typeof inputFiles>> | undefined;
    for (const ref of plan.materials) {
        switch (ref.type) {
            case "git": {
                const checkout = await resolveGitInput(
                    client,
                    actorId,
                    item.id,
                    ref.id,
                    lock,
                );
                if (checkout.digest !== ref.digest) stale();
                restrictPaths(plan.paths, checkout.paths);
                if (read)
                    inputs.push({
                        ...ref,
                        baseline: checkout.baseline,
                        repository: checkout.repository,
                        ref: checkout.ref,
                    });
                break;
            }
            case "document": {
                const doc = await openDocument(client, actorId, ref.id, lock);
                if (
                    doc.workspaceId !== item.workspaceId ||
                    doc.projectId !== item.projectId ||
                    doc.private !== item.private
                )
                    notFound();
                if (!historical && doc.revision !== ref.revision) stale();
                const { rows } = await client.query<{
                    digest: string;
                    body: Body;
                    title: string;
                }>(
                    `select digest${read ? ",body,title" : ""} from document_revisions where document_id=$1 and revision=$2`,
                    [ref.id, ref.revision],
                );
                if (rows[0]?.digest !== ref.digest) stale();
                if (read)
                    inputs.push({
                        ...ref,
                        body: rows[0].body,
                        title: rows[0].title,
                    });
                break;
            }
            case "attachment": {
                files ??= await inputFiles(
                    client,
                    item.id,
                    plan.materials
                        .filter((m) => m.type === "attachment")
                        .map((m) => m.id),
                    lock,
                );
                const file = files.get(ref.id) ?? notFound();
                if (file.digest !== ref.digest) stale();
                if (read)
                    inputs.push({ ...ref, name: file.name, mime: file.mime });
                break;
            }
            case "candidate": {
                if (!historical && ref.id !== item.candidateId) stale();
                const { rows } = await client.query<{
                    digest: string;
                    body: string;
                }>(
                    `select digest${read ? ",body" : ""} from candidates where id=$1 and item_id=$2 and agreement_id=$3 ${lock ? "for share" : ""}`,
                    [ref.id, item.id, plan.agreementId],
                );
                if (rows[0]?.digest !== ref.digest) stale();
                if (read) inputs.push({ ...ref, body: rows[0].body });
                break;
            }
        }
    }
    return inputs;
}

export async function validateOutput(
    client: PoolClient,
    item: Item,
    plan: ActionPlan,
    cap: Capability,
    event: Extract<RunEvent, { type: "submit" | "progress" }>,
) {
    const { permissions } = cap;
    const checkout = plan.materials.find((m) => m.type === "git");
    if (event.type === "progress") {
        if (!permissions.includes("checkpoint") || cap.checkpoint === "none")
            invalid("未授予检查点权限");
        // Checkpoint text is an untrusted, recoverable work-in-progress. It
        // cannot be promoted to a Git result without a validated revision.
        if (
            event.patch !== undefined &&
            (!checkout || cap.checkpoint !== "patch")
        )
            invalid("未授予补丁检查点权限");
    } else {
        if (!permissions.includes("submit")) invalid("未授予提交权限");
        if (plan.capability.key === studioCapability.key)
            return verifiedStudioFiles(client, item, plan, event);
        if (plan.shadow) {
            if (
                !plan.hosted ||
                event.gitRevisionId ||
                event.attachmentIds.length ||
                event.implementations.length
            )
                invalid("影子对照不能关联正式成果");
            const checkpoint = await client.query(
                `select from execution_events where run_id=$1 and not isolated and kind='progress' and length(payload->>'patch')>0 limit 1`,
                [event.runId],
            );
            if (!checkpoint.rowCount) invalid("影子运行尚未提供对照差异");
        } else if (cap.preview === "diff" && !event.gitRevisionId)
            invalid("补丁交付必须绑定已核对的 Git 版本");
        if (cap.preview === "attachment" && !event.attachmentIds.length)
            invalid("文件交付必须包含本次运行的文件");
        if (event.gitRevisionId) {
            if (!checkout) invalid("未授权 Git 输入");
            const revision = await validateGitRevision(
                client,
                item.ownerId,
                item.id,
                event.gitRevisionId,
                plan.paths,
                event.runId,
            );
            if (revision.checkoutId !== checkout.id) stale();
        }
        if (event.implementations.length) {
            const ids = event.implementations.map((i) => i.decisionId);
            const decisions = await client.query(
                `select d.id from decisions d join questions q on q.id=d.question_id where q.item_id=$1 and d.id=any($2::uuid[]) and not exists(select from decisions next where next.predecessor_id=d.id)`,
                [item.id, ids],
            );
            if (decisions.rowCount !== ids.length)
                invalid("决定依据无效或重复");
        }
    }
    if (event.attachmentIds?.length) {
        if (!permissions.includes("files")) invalid("无附件权限");
        const files = await client.query(
            `select a.id from attachments a join execution_outputs o on o.attachment_id=a.id where o.run_id=$1 and a.item_id=$2 and a.completed_at is not null and a.id=any($3::uuid[]) for share of a,o`,
            [event.runId, item.id, event.attachmentIds],
        );
        if (files.rowCount !== event.attachmentIds.length) notFound();
    }
    return event.attachmentIds;
}
