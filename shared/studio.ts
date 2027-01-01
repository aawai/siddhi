import { z } from "zod";
import { id } from "./identity.ts";
import { digest, operation, revision } from "./documents.ts";
import { capability, actionPlan, type ActionPlan } from "./execution.ts";

export const studioCapability = capability.parse({
    key: "studio.ffmpeg",
    version: 1,
    name: "分镜工作室 · 离线合成",
    inputs: ["attachment"],
    outputs: ["attachment", "clip", "script", "subtitles", "video"],
    permissions: ["read", "files", "checkpoint", "submit"],
    prerequisites: [
        "同一事项的原创或已获许可材料，明确验证人与接收方，逐镜批准",
        "私有节点自备 FFmpeg、ffprobe、中文字体；无模型或付费服务",
    ],
    executors: ["node"],
    estimateMicros: 0,
    limits: {
        budgetMicros: 0,
        maxCalls: 0,
        maxParallel: 1,
        retries: 0,
        maxSeconds: 3600,
    },
    interruptible: true,
    reversible: false,
    checkpoint: "file",
    unit: "shot",
    dependencies: ["attachment"],
    verification:
        "逐镜核对原稿、角色、声音及授权；复检接缝、时长、字幕、成片和锁定镜头摘要。",
    preview: "video",
    metering: "free",
    lookup: "manual",
});
const label = (max: number) =>
    z
        .string()
        .trim()
        .min(1)
        .max(max)
        .regex(/^[^\p{Cc}]+$/u);
const shift = z.int().min(-400).max(400);
const point = z.tuple([shift, shift]);
const wave = z.int().min(-60).max(60);
const percentage = z.int().min(0).max(100);
const pair = z.tuple([percentage, percentage]);
export const layer = z
    .strictObject({
        file: id,
        from: point.optional(),
        to: point.optional(),
        sway: z.tuple([wave, wave, z.int().min(1).max(12)]).optional(),
        show: pair.optional(),
        fade: pair.optional(),
    })
    .refine((l) => {
        const [begin, end] = l.show ?? [0, 100];
        const [up, down] = l.fade ?? [0, 0];
        return begin < end && up + down <= end - begin;
    }, "图层的出入点或渐变范围不符");
const shotKey = z.string().regex(/^[A-Z][A-Z0-9_-]{0,15}$/);
export const studioShot = z
    .strictObject({
        id: shotKey,
        source: label(300),
        scene: label(300),
        speaker: label(40),
        line: label(48),
        durationMs: z.int().min(1000).max(15000).multipleOf(40),
        offsetMs: z.int().min(0).max(14500).multipleOf(20),
        voice: id.nullable(),
        layers: z.array(layer).min(1).max(8),
        expression: z
            .strictObject({
                layer: z.int().min(1).max(7),
                description: label(100),
            })
            .nullable(),
    })
    .refine(
        (s) => Object.keys(s.layers[0] ?? {}).length === 1,
        "底图须覆盖完整画面",
    )
    .refine((s) => s.offsetMs <= s.durationMs - 500, "对白起点过晚")
    .refine((s) => {
        if (!s.expression) return true;
        const face = s.layers[s.expression.layer];
        if (!face) return false;
        const { first, after, up } = layerFrames(
            face,
            (s.durationMs * studioRate) / 1000,
        );
        return first + (up ? 1 : 0) < after;
    }, "须指定至少显示一帧的表情层");
export const studioBoard = z
    .strictObject({
        title: label(80),
        kind: z.enum(["comic", "novel"]),
        sourceId: id,
        license: label(500),
        direction: label(500),
        shots: z.array(studioShot).min(1).max(12),
    })
    .refine(
        (b) => new Set(b.shots.map((s) => s.id)).size === b.shots.length,
        "镜号不可重复",
    )
    .refine(
        (b) => b.shots.reduce((n, s) => n + s.durationMs, 0) <= 60000,
        "本机成片最长 60 秒",
    );
const previous = z.strictObject({ id, digest, reason: label(300) });
const edit = z.discriminatedUnion("type", [
    previous.extend({ type: z.literal("expression"), shot: shotKey }),
    previous.extend({ type: z.literal("dialogue"), shot: shotKey }),
    previous.extend({
        type: z.literal("rebuild"),
        confirmAll: z.literal(true),
    }),
]);
export const studioRequest = operation.extend({
    revision,
    agreementId: id,
    nodeId: id,
    board: studioBoard,
    change: edit.nullable(),
});
const take = z.strictObject({
    id: shotKey,
    version: revision,
    reuse: id.nullable(),
    micros: z.literal(0),
    digest,
    approved: z.boolean(),
});
export const studioTask = z.strictObject({
    format: z.literal("studio.ffmpeg/1"),
    board: studioBoard,
    change: edit.nullable(),
    reviewerId: id,
    recipientId: id,
    shots: take.array().min(1).max(12),
    exportMicros: z.literal(0),
    exportApproved: z.boolean(),
});
export const studioQuote = z.strictObject({
    plan: actionPlan,
    task: studioTask,
});
const asset = z.strictObject({ id, digest });
const clip = z.strictObject({
    shot: shotKey,
    version: revision,
    file: asset,
    startMs: z.int().nonnegative(),
    durationMs: revision,
});
export const studioCut = z
    .strictObject({
        format: z.literal("studio.cut/1"),
        operationId: id,
        board: studioBoard,
        clips: clip.array().min(1).max(12),
        movie: asset,
        script: asset,
        subtitles: asset,
    })
    .refine((c) => {
        if (
            c.clips.length !== c.board.shots.length ||
            new Set([
                c.movie.id,
                c.script.id,
                c.subtitles.id,
                ...c.clips.map((l) => l.file.id),
            ]).size !==
                c.clips.length + 3
        )
            return false;
        let start = 0;
        for (const [index, item] of c.clips.entries()) {
            const s = c.board.shots[index];
            if (
                item.shot !== s.id ||
                item.durationMs !== s.durationMs ||
                item.startMs !== start
            )
                return false;
            start += item.durationMs;
        }
        return true;
    }, "镜号、时长、剪辑顺序或交付文件不一致");
export type StudioBoard = z.infer<typeof studioBoard>;
export type StudioShot = z.infer<typeof studioShot>;
export type StudioLayer = z.infer<typeof layer>;
export type StudioRequest = z.infer<typeof studioRequest>;
export type StudioTask = z.infer<typeof studioTask>;
export type StudioQuote = z.infer<typeof studioQuote>;
export type StudioCut = z.infer<typeof studioCut>;
export type StudioAsset = z.infer<typeof asset>;
export const clipName = (shot: string, version: number) =>
    shot + "-v" + version + ".webm";
export const studioMime = {
    movie: "video/webm",
    script: "application/json",
    subtitles: "application/x-subrip",
};
export const studioFiles = {
    movie: "movie.webm",
    script: "script.json",
    subtitles: "dialogue.srt",
};
export const studioRate = 25;
export const pageBounds = { edge: 8192, pixels: 24_000_000, chunks: 4096 };
export const pageLimits = `单边≤${pageBounds.edge} 像素、总计≤${pageBounds.pixels / 10000} 万像素、≤${pageBounds.chunks} 个 PNG 数据块`;
export function permittedPage(width: number, height: number) {
    return (
        width > 0 &&
        height > 0 &&
        width <= pageBounds.edge &&
        height <= pageBounds.edge &&
        width * height <= pageBounds.pixels
    );
}
// Convert percentages to half-open frame intervals once. FFmpeg uses the
// explicit frame numbers (time-based fades round against the filter timebase).
export function layerFrames(layer: StudioLayer, frames: number) {
    const [on, off] = layer.show ?? [0, 100];
    const [rise, fall] = layer.fade ?? [0, 0];
    const first = Math.ceil((on * frames) / 100),
        after = Math.ceil((off * frames) / 100);
    const up = rise
        ? Math.max(1, Math.ceil(((on + rise) * frames) / 100) - first)
        : 0;
    const down = fall ? after - Math.ceil(((off - fall) * frames) / 100) : 0;
    return { first, after, up, down };
}

export const studioBounds = {
    png: 4 * 1024 ** 2,
    wav: 2 * 1024 ** 2,
    reference: 32 * 1024 ** 2,
    clip: 64 * 1024 ** 2,
    movie: 512 * 1024 ** 2,
};
export function formatClock(ms: number) {
    return new Date(ms).toISOString().slice(11, 23);
}
export function storyboard(board: StudioBoard) {
    return JSON.stringify(studioBoard.parse(board), null, 2) + "\n";
}
export function captions(board: StudioBoard) {
    let start = 0;
    return board.shots
        .map((s, i) => {
            const entry =
                i +
                1 +
                "\n" +
                formatClock(start + s.offsetMs).replace(".", ",") +
                " --> " +
                formatClock(start + s.durationMs).replace(".", ",") +
                "\n" +
                s.line +
                "\n";
            start += s.durationMs;
            return entry;
        })
        .join("\n");
}
export function formatStudioCut(cut: StudioCut) {
    return JSON.stringify(studioCut.parse(cut));
}
export function parseStudioCut(body: string): StudioCut | null {
    if (!body.startsWith('{"format":"studio.cut/1",')) return null;
    try {
        return studioCut.safeParse(JSON.parse(body)).data ?? null;
    } catch {
        return null;
    }
}
export function parseStudioTask(plan: ActionPlan): StudioTask | null {
    if (
        plan.capability.key !== studioCapability.key ||
        plan.capability.version !== studioCapability.version
    )
        return null;
    try {
        return studioTask.safeParse(JSON.parse(plan.task)).data ?? null;
    } catch {
        return null;
    }
}
