import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import type { ActionPlan, RunEvent } from "../../shared/execution.ts";
import type { RunFileStart } from "../../shared/run-files.ts";
import {
    captions,
    clipName,
    formatStudioCut,
    parseStudioCut,
    parseStudioTask,
    storyboard,
    studioBounds,
    studioFiles,
    studioMime,
    type StudioAsset,
    type StudioTask,
} from "../../shared/studio.ts";
import type { Item } from "../items/store.ts";
import { invalid, notFound, sha256 } from "../write.ts";
import { acceptedCut } from "./plan.ts";

function specification(task: StudioTask, name: string) {
    if (name === studioFiles.movie)
        return { mime: studioMime.movie, max: studioBounds.movie };
    if (name === studioFiles.script)
        return {
            mime: studioMime.script,
            max: 128 * 1024,
            digest: sha256(storyboard(task.board)),
        };
    if (name === studioFiles.subtitles)
        return {
            mime: studioMime.subtitles,
            max: 8192,
            digest: sha256(captions(task.board)),
        };
    if (task.shots.some((t) => !t.reuse && clipName(t.id, t.version) === name))
        return { mime: studioMime.movie, max: studioBounds.clip };
    invalid("文件超出本次已批准的制作与导出范围");
}
function checkFile(
    task: StudioTask,
    file: { name: string; bytes: number; mime: string; digest: string },
) {
    const rule = specification(task, file.name);
    if (
        file.mime !== rule.mime ||
        file.bytes > rule.max ||
        (rule.digest && rule.digest !== file.digest)
    )
        invalid("文件类型、大小或内容与分镜清单不符");
}

// Check before quota reservation, after the original operation's replay check.
export async function authorizeStudioFile(
    client: PoolClient,
    runId: string,
    plan: ActionPlan,
    data: RunFileStart,
) {
    if (!data.expectedDigest) invalid("分镜文件须提供完整摘要");
    checkFile(parseStudioTask(plan)!, { ...data, digest: data.expectedDigest });
    const exists = await client.query(
        `select from execution_outputs o join attachments a on a.id=o.attachment_id
      where o.run_id=$1 and a.name=$2 and a.cancelled_at is null`,
        [runId, data.name],
    );
    if (exists.rowCount) invalid("已登记同名输出，请核对原上传回执");
}

type Submitted = Extract<RunEvent, { type: "submit" }>;
export async function verifiedStudioFiles(
    client: PoolClient,
    item: Item,
    plan: ActionPlan,
    event: Submitted,
) {
    const cut = parseStudioCut(event.body);
    const task = parseStudioTask(plan)!;
    if (
        !cut ||
        event.gitRevisionId ||
        event.implementations.length ||
        event.body !== formatStudioCut(cut) ||
        cut.operationId !== plan.operationId ||
        !isDeepStrictEqual(cut.board, task.board)
    )
        invalid("成片清单、脚本或行动编号与批准稿不一致");
    const base = task.change
        ? await acceptedCut(client, item, task.change)
        : null;
    const priorVideo = (file: StudioAsset) =>
        base &&
        (file.digest === base.movie.digest ||
            base.clips.some((old) => old.file.digest === file.digest));
    if (priorVideo(cut.movie)) invalid("成片不能用原视频改名交付");
    const pending = new Map<string, StudioAsset>([
        [studioFiles.movie, cut.movie],
        [studioFiles.script, cut.script],
        [studioFiles.subtitles, cut.subtitles],
    ]);
    const reused: string[] = [];
    for (const [i, clip] of cut.clips.entries()) {
        const take = task.shots[i];
        if (clip.version !== take.version) invalid("镜头版本与授权不符");
        if (take.reuse) {
            if (
                clip.file.id !== take.reuse ||
                clip.file.digest !== base!.clips[i].file.digest
            )
                invalid("不可替换锁定镜头");
            reused.push(take.reuse);
        } else {
            if (priorVideo(clip.file)) invalid("指定镜头未重新制作");
            pending.set(clipName(take.id, take.version), clip.file);
        }
    }
    const ids = new Set(event.attachmentIds);
    if (ids.size !== event.attachmentIds.length || ids.size !== pending.size)
        invalid("请且仅提交本次生成的文件");
    const { rows } = await client.query<
        StudioAsset & { name: string; bytes: number; mime: string }
    >(
        `select a.id,a.digest,a.name,a.mime,a.bytes::float8 as bytes from execution_outputs o join attachments a on a.id=o.attachment_id
     where o.run_id=$1 and a.item_id=$2 and a.completed_at is not null and a.cancelled_at is null for share of a,o`,
        [event.runId, item.id],
    );
    for (const row of rows) {
        const file = pending.get(row.name);
        if (!file || row.id !== file.id || !ids.delete(row.id)) notFound();
        if (row.digest !== file.digest) invalid("成片清单的摘要与已传文件不符");
        checkFile(task, row);
    }
    if (ids.size) notFound();
    return reused.length
        ? [...event.attachmentIds, ...reused]
        : event.attachmentIds;
}
