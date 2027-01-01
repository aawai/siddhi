import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
    actionPlan,
    lease,
    type ActionPlan,
    type EventReceipt,
} from "../../shared/execution.ts";
import { id } from "../../shared/identity.ts";
import {
    captions,
    clipName,
    formatStudioCut,
    parseStudioTask,
    storyboard,
    studioBounds,
    studioCapability,
    studioFiles,
    studioMime,
    type StudioAsset,
    type StudioCut,
} from "../../shared/studio.ts";
import {
    connectNode,
    NodeError,
    NodeRejection,
} from "../private-node/client.ts";
import { assemble, renderShot } from "./render.ts";
import { SourceProblem, verifySource } from "./ffmpeg.ts";

const { key, version, limits } = studioCapability;
const capability = { key, version };

// The server binds the individual approval digests to the current actors,
// agreement and source version. Never infer permission from board text alone.
function approved(plan: ActionPlan) {
    const task = parseStudioTask(plan);
    if (
        !task?.exportApproved ||
        task.reviewerId === task.recipientId ||
        task.shots.length !== task.board.shots.length ||
        plan.executor !== "node" ||
        !plan.nodeId ||
        plan.mode !== 0 ||
        plan.control !== "manual" ||
        plan.model ||
        plan.hosted ||
        plan.shadow ||
        plan.modeToken ||
        plan.dependsOn.length ||
        plan.paths.allow.length ||
        plan.paths.deny.length ||
        !isDeepStrictEqual(plan.limits, limits)
    )
        throw new NodeError("行动不属于已批准的零费用离线合成范围");
    const { board, change, shots } = task;
    const target = change && change.type !== "rebuild" ? change.shot : null;
    if (target && !board.shots.some((s) => s.id === target))
        throw new NodeError("未找到批准的修订镜头");
    const expected = new Set([board.sourceId]);
    for (const shot of board.shots) {
        for (const layer of shot.layers) expected.add(layer.file);
        if (shot.voice) expected.add(shot.voice);
    }
    for (const [index, take] of shots.entries()) {
        const locked = target !== null && take.id !== target;
        if (
            !take.approved ||
            take.id !== board.shots[index].id ||
            locked !== Boolean(take.reuse) ||
            (take.reuse && expected.has(take.reuse))
        )
            throw new NodeError("镜头顺序、复用范围或逐镜批准不一致");
        if (take.reuse) expected.add(take.reuse);
    }
    const digests = new Map<string, string>();
    for (const ref of plan.materials) {
        if (ref.type !== "attachment" || !expected.delete(ref.id))
            throw new NodeError("发现重复或未授权的材料");
        digests.set(ref.id, ref.digest);
    }
    if (expected.size) throw new NodeError("缺少批准清单中的材料");
    return { board, shots, digests };
}

export async function runStudio(
    connection: string,
    actionId: string,
    signal?: AbortSignal,
    progress?: (message: string) => void,
): Promise<EventReceipt> {
    let stage = "读取节点凭据与行动编号";
    const timeout = AbortSignal.timeout(limits.maxSeconds * 1000);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let pending = "";
    let acknowledge: (() => Promise<string>) | undefined;
    try {
        stop.throwIfAborted();
        const selected = id.parse(actionId);
        const node = await connectNode(connection);
        stage = "查找指定的分镜行动";
        const { actions } = await node.poll(
            { capabilities: [capability], active: [] },
            stop,
        );
        const action = actions.find((a) => a.actionId === selected);
        if (
            !action ||
            !isDeepStrictEqual(action.capability, capability) ||
            !isDeepStrictEqual(action.limits, limits)
        )
            throw new NodeError("指定行动不可领取或能力与限额不符");
        const { runId, generation, authGeneration } = action;
        stage = "领取行动";
        pending = randomUUID();
        const claim = await node.claim(
            {
                actionId: selected,
                runId,
                generation,
                authGeneration,
                operationId: pending,
            },
            stop,
        );
        const active = lease.parse(claim.lease);
        const plan = actionPlan.parse(claim.plan);
        if (
            active.actionId !== selected ||
            active.runId !== runId ||
            active.generation !== generation ||
            active.authGeneration !== authGeneration ||
            active.agreementId !== plan.agreementId ||
            !(Date.parse(claim.expiresAt) > Date.now())
        )
            throw new NodeError("领取回执与指定行动或约定不符");
        pending = "";
        // Only acknowledge after all local work and heartbeats have drained.
        // A lost claim, upload, or event response must be reconciled instead.
        acknowledge = async () => {
            const grace = AbortSignal.timeout(8000);
            let state = await node.status(runId, grace);
            if (state.generation !== generation || state.actionId !== selected)
                return "";
            if (
                stop.aborted &&
                state.authGeneration === authGeneration &&
                ["claimed", "running"].includes(state.state)
            ) {
                pending = randomUUID();
                await node.cancel(
                    {
                        ...active,
                        operationId: pending,
                        reason: "分镜节点取消或超时",
                    },
                    grace,
                );
                state = await node.status(runId, grace);
                pending = "";
            }
            if (
                state.state !== "stopping" ||
                state.authGeneration !== authGeneration + 1 ||
                state.generation !== generation ||
                state.actionId !== selected
            )
                return "";
            pending = randomUUID();
            const ack = await node.event(
                {
                    ...active,
                    eventId: pending,
                    sequence: state.sequence + 1,
                    type: "stopped",
                    body: "已停止本地分镜处理，未发布或付费",
                    effects: "none",
                },
                grace,
            );
            if (
                ack.eventId !== pending ||
                ack.isolated ||
                !["stopped", "review"].includes(ack.state)
            )
                throw new NodeError("停止回执不符");
            pending = "";
            return (
                (ack.state === "review" ? "待复核" : "停止回执") +
                " " +
                ack.eventId
            );
        };
        stage = "核对审批、限额和锁定范围";
        const { board, shots, digests } = approved(plan);

        async function send(
            payload:
                | {
                      type: "progress";
                      progress: string;
                      blockers: string;
                      next: string;
                  }
                | {
                      type: "submit";
                      body: string;
                      attachmentIds: string[];
                      implementations: [];
                  }
                | { type: "fail"; body: string; effects: "none" },
        ) {
            const cursor = await node.renew(active, stop);
            if (
                cursor.isolated !== false ||
                !["claimed", "running"].includes(cursor.state) ||
                !cursor.expiresAt ||
                !(Date.parse(cursor.expiresAt) > Date.now())
            )
                throw new NodeError("租约已失效，请停止执行");
            const sequence = cursor.sequence + 1;
            pending = randomUUID();
            const receipt = await node.event(
                { ...active, eventId: pending, sequence, ...payload },
                stop,
            );
            const expected = {
                submit: "submitted",
                progress: "running",
                fail: "failed",
            };
            if (receipt.eventId !== pending || receipt.sequence !== sequence)
                throw new NodeError("事件回执不符");
            pending = "";
            if (
                receipt.isolated !== false ||
                receipt.state !== expected[payload.type]
            )
                throw new NodeError("事件未生效或已隔离");
            return receipt;
        }

        stage = "创建私有临时目录";
        const dir = await mkdtemp(resolve(tmpdir(), "studio-"));
        try {
            const downloaded = new Map<string, string>();
            async function download(
                fileId: string,
                kind: "png" | "wav" | "clip" | "reference",
                name = `${fileId}.${kind}`,
            ) {
                const path = join(dir, name);
                const previous = downloaded.get(fileId);
                if (previous === path) return;
                if (previous) throw new NodeError("材料类型冲突");
                const mime =
                    kind === "clip"
                        ? [studioMime.movie]
                        : kind === "reference" && board.kind === "novel"
                          ? ["text/plain"]
                          : kind === "wav"
                            ? ["audio/wav", "audio/x-wav"]
                            : ["image/png"];
                await node.download(active, fileId, path, {
                    signal: stop,
                    checkInfo(info) {
                        if (
                            info.itemId !== active.itemId ||
                            info.digest !== digests.get(fileId) ||
                            info.bytes < 1 ||
                            info.bytes > studioBounds[kind] ||
                            info.received !== info.bytes ||
                            !mime.includes(info.mime) ||
                            (kind === "clip" && info.name !== name)
                        )
                            throw new NodeError(
                                "附件与批准范围、格式或大小不符",
                            );
                    },
                });
                downloaded.set(fileId, path);
            }

            // Keep the sender sequence exclusively with work() during rendering.
            // Only report a definite local failure, never guess after a lost reply.
            async function render(task: (live: AbortSignal) => Promise<void>) {
                const { result } = await node.work(
                    active,
                    async (live) => {
                        try {
                            await task(live);
                            return null;
                        } catch (error) {
                            live.throwIfAborted();
                            return error instanceof SourceProblem
                                ? error.message
                                : "请核对素材格式、时长、FFmpeg、字体和磁盘空间";
                        }
                    },
                    stop,
                );
                if (result) {
                    const body = `${stage}失败：${result}`;
                    const failed = await send({
                        type: "fail",
                        body,
                        effects: "none",
                    });
                    throw new NodeError(`${body}；失败回执 ${failed.eventId}`);
                }
            }

            stage = "核验原稿";
            const original =
                board.sourceId + (board.kind === "comic" ? ".png" : ".txt");
            await download(board.sourceId, "reference", original);
            await render((live) =>
                verifySource(dir, original, board.kind, live),
            );
            const timeline: { path: string; durationMs: number }[] = [];
            for (const [i, shot] of board.shots.entries()) {
                const take = shots[i];
                const name = clipName(shot.id, take.version);
                const path = join(dir, name);
                const label = `镜头 ${i + 1}/${shots.length}`;
                stage = `${take.reuse ? "复用" : "制作"}${label}`;
                progress?.(stage);
                await send({
                    type: "progress",
                    progress: stage,
                    blockers: "",
                    next: "核对镜头并按顺序合成",
                });
                if (take.reuse) {
                    await download(take.reuse, "clip", name);
                } else {
                    stage = `下载并校验${label}的素材`;
                    for (const layer of shot.layers)
                        await download(layer.file, "png");
                    if (shot.voice) await download(shot.voice, "wav");
                    stage = `渲染${label}`;
                    await render((live) => renderShot(dir, shot, path, live));
                    if ((await lstat(path)).size > studioBounds.clip)
                        throw new NodeError("镜头超过文件上限");
                }
                timeline.push({ path, durationMs: shot.durationMs });
            }
            stage = "合成整片并导出脚本和字幕";
            progress?.(stage);
            await send({
                type: "progress",
                progress: stage,
                blockers: "",
                next: "仅上传新文件并提交候选",
            });
            const movie = join(dir, studioFiles.movie);
            await render((live) => assemble(dir, timeline, movie, live));
            if ((await lstat(movie)).size > studioBounds.movie)
                throw new NodeError("成片超过文件上限");
            const options = { flag: "wx", mode: 0o600, signal: stop };
            await writeFile(
                join(dir, studioFiles.script),
                storyboard(board),
                options,
            );
            await writeFile(
                join(dir, studioFiles.subtitles),
                captions(board),
                options,
            );

            const attachmentIds: string[] = [];
            async function upload(
                name: string,
                mime: string,
            ): Promise<StudioAsset> {
                const reservation = randomUUID();
                const file = await node.upload(
                    active,
                    join(dir, name),
                    reservation,
                    {
                        mime,
                        signal: stop,
                        onReserve: () => {
                            pending = reservation;
                        },
                    },
                );
                if (
                    file.itemId !== active.itemId ||
                    file.name !== name ||
                    file.mime !== mime ||
                    !file.digest ||
                    file.received !== file.bytes ||
                    digests.has(file.id) ||
                    attachmentIds.includes(file.id)
                )
                    throw new NodeError("输出文件回执不符");
                pending = "";
                attachmentIds.push(file.id);
                return { id: file.id, digest: file.digest };
            }
            stage = "上传新镜头和交付文件";
            progress?.(stage);
            const clips: StudioCut["clips"] = [];
            let startMs = 0;
            for (const [i, take] of shots.entries()) {
                const { id: shot, version, reuse } = take;
                const file = reuse
                    ? { id: reuse, digest: digests.get(reuse)! }
                    : await upload(clipName(shot, version), studioMime.movie);
                const { durationMs } = timeline[i];
                clips.push({ shot, version, file, startMs, durationMs });
                startMs += durationMs;
            }
            const body = formatStudioCut({
                format: "studio.cut/1",
                operationId: plan.operationId,
                board,
                clips,
                movie: await upload(studioFiles.movie, studioMime.movie),
                script: await upload(studioFiles.script, studioMime.script),
                subtitles: await upload(
                    studioFiles.subtitles,
                    studioMime.subtitles,
                ),
            });
            stage = "提交候选";
            return await send({
                type: "submit",
                body,
                attachmentIds,
                implementations: [],
            });
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    } catch (error) {
        const ack =
            acknowledge && (!pending || error instanceof NodeRejection)
                ? await acknowledge().catch(() => "停止回执未知")
                : "";
        const reason = stop.aborted
            ? "已取消或超时"
            : error instanceof NodeError
              ? error.message
              : "请检查连接、租约、文件和运行环境";
        throw new NodeError(
            `${stage}已停止：${reason}。${ack}请核对原回执${pending ? " " + pending : ""}，勿重复执行。`,
        );
    }
}
