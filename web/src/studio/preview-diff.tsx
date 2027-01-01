import { useState } from "react";
import {
    attachmentPath,
    type AttachmentInfo,
} from "../../../shared/attachments.ts";
import type { ItemDetail } from "../../../shared/items.ts";
import {
    parseStudioCut,
    type StudioCut,
    type StudioLayer,
} from "../../../shared/studio.ts";
import { Compare } from "../compare.tsx";
import {
    bodySummary,
    clock,
    duration,
    references,
    type Clip,
} from "./preview-files.ts";

type Candidate = ItemDetail["candidates"][number];
function movement(layer: StudioLayer) {
    return [
        layer.from && `起点 ${layer.from.join(",")}`,
        layer.to && `终点 ${layer.to.join(",")}`,
        layer.sway && `摆动 ${layer.sway.join(",")}`,
        layer.show && `显示 ${layer.show.join("–")}%`,
        layer.fade && `淡入淡出 ${layer.fade.join("/")}%`,
    ]
        .filter(Boolean)
        .join(" · ");
}

function comparisonSide(
    candidate: Candidate,
    cut: StudioCut,
    itemId: string,
    files: AttachmentInfo[],
) {
    const media = references(itemId, files, candidate.attachmentIds ?? [], cut);
    const { board } = cut;
    const label = `V${candidate.version}`;
    function input(id: string, mime: string) {
        const file = media.input(id, mime);
        return file ? `${file.name} · ${id} · SHA-256 ${file.digest}` : id;
    }
    const overview = {
        label,
        text: [
            board.title,
            `${board.kind === "comic" ? "漫画" : "小说"} · ${board.sourceId}`,
            `许可：${board.license}`,
            `叙事：${board.direction}`,
            `${clock(duration(cut))} · ${cut.clips.map((c) => c.shot).join(" → ")}`,
            `操作号：${cut.operationId}`,
            `成片：${cut.movie.id} · SHA-256 ${cut.movie.digest}`,
            `脚本：${cut.script.id} · SHA-256 ${cut.script.digest}`,
            `字幕：${cut.subtitles.id} · SHA-256 ${cut.subtitles.digest}`,
        ].join("\n"),
    };
    function shot(clip?: Clip) {
        if (!clip) return { label, text: "无此镜" };
        const i = cut.clips.indexOf(clip);
        const s = board.shots[i];
        const end = clip.startMs + s.durationMs;
        return {
            label: `${label} · ${s.id} v${clip.version}`,
            text: [
                `衔接：${cut.clips[i - 1]?.shot ?? "片头"} → ${s.id} → ${cut.clips[i + 1]?.shot ?? "片尾"}`,
                `镜头：${clock(clip.startMs)} 至 ${clock(end)} · ${s.durationMs / 1000} 秒`,
                `字幕：${clock(clip.startMs + s.offsetMs)} 至 ${clock(end)} · 镜内 +${s.offsetMs} ms`,
                `依据：${s.source}`,
                `场景：${s.scene}`,
                `${s.speaker}：${s.line}`,
                `配音：${s.voice ? input(s.voice, "audio/wav") : "静音"}`,
                s.expression
                    ? `表情层 ${s.expression.layer}：${s.expression.description}`
                    : "未指定表情层",
                ...s.layers.map(
                    (l, j) =>
                        `层 ${j}：${input(l.file, "image/png")} ${movement(l)}`,
                ),
                `文件：${clip.file.id} · SHA-256 ${clip.file.digest}`,
            ].join("\n"),
        };
    }
    return { overview, shot, media };
}

function Take({ label, file }: { label: string; file?: AttachmentInfo }) {
    return (
        <figure>
            <figcaption>{label}</figcaption>
            {file ? (
                <video
                    controls
                    playsInline
                    preload="metadata"
                    aria-label={label}
                    src={attachmentPath(file.id)}
                />
            ) : (
                <span className="cut-missing">未匹配到随附镜头</span>
            )}
        </figure>
    );
}

export function BodyComparison({
    itemId,
    before,
    after,
    files,
}: {
    itemId: string;
    before: Candidate;
    after: Candidate;
    files: AttachmentInfo[];
}) {
    const [preview, setPreview] = useState("");
    const old = parseStudioCut(before.body);
    const next = parseStudioCut(after.body);
    if (!old || !next)
        return (
            <Compare
                before={{
                    label: `V${before.version}`,
                    text: bodySummary(before.body),
                }}
                after={{
                    label: `V${after.version}`,
                    text: bodySummary(after.body),
                }}
            />
        );
    const a = comparisonSide(before, old, itemId, files);
    const b = comparisonSide(after, next, itemId, files);
    const shots = new Set([...next.clips, ...old.clips].map((c) => c.shot));
    return (
        <section className="cut-desk" aria-label="剪辑差异">
            <details>
                <summary>
                    全片与导出文件对照 · {clock(duration(old))} →{" "}
                    {clock(duration(next))}
                </summary>
                <Compare before={a.overview} after={b.overview} />
            </details>
            <p className="meta">
                锁定指两版随附的同镜号、镜版、文件 ID 和 SHA-256
                一致。时间线移动仍需复查前后接缝。
            </p>
            {Array.from(shots, (id) => {
                const left = old.clips.find((c) => c.shot === id);
                const right = next.clips.find((c) => c.shot === id);
                const previous = left && a.media.clip(left);
                const current = right && b.media.clip(right);
                const same =
                    left &&
                    right &&
                    left.file.id === right.file.id &&
                    left.version === right.version &&
                    left.file.digest === right.file.digest;
                const status = !left
                    ? "新增"
                    : !right
                      ? "移除"
                      : !same
                        ? "镜版或文件变化"
                        : previous && current
                          ? "锁定 · 文件与摘要一致"
                          : "引用相同 · 附件未匹配";
                const shift = left && right ? right.startMs - left.startMs : 0;
                const first = a.shot(left);
                const second = b.shot(right);
                const previousLines = first.text.split("\n");
                const currentLines = second.text.split("\n");
                // Keep continuity and timing visible even for an expression-only edit.
                const changes = (lines: string[], other: string[]) =>
                    lines
                        .filter((line, i) => i < 3 || !other.includes(line))
                        .join("\n");
                return (
                    <section key={id} className="cut-change">
                        <div className="row wrap between">
                            <strong>
                                {id} · {status}
                                {shift !== 0 &&
                                    ` · 起点${shift > 0 ? "+" : ""}${shift} ms`}
                            </strong>
                            {(previous || current) && (
                                <button
                                    type="button"
                                    aria-expanded={preview === id}
                                    onClick={() =>
                                        setPreview(preview === id ? "" : id)
                                    }
                                >
                                    {preview === id ? "收起" : "对照播放"} {id}
                                </button>
                            )}
                        </div>
                        {preview === id && (
                            <div className="cut-pair">
                                {left && (
                                    <Take label={first.label} file={previous} />
                                )}
                                {right && (
                                    <Take label={second.label} file={current} />
                                )}
                            </div>
                        )}
                        {left && same && first.text === second.text ? (
                            <details>
                                <summary>
                                    镜版 {left.version} ·
                                    内容和衔接不变，查看依据
                                </summary>
                                <p className="prose-text">{first.text}</p>
                            </details>
                        ) : (
                            <>
                                <Compare
                                    before={{
                                        label: first.label,
                                        text: changes(
                                            previousLines,
                                            currentLines,
                                        ),
                                    }}
                                    after={{
                                        label: second.label,
                                        text: changes(
                                            currentLines,
                                            previousLines,
                                        ),
                                    }}
                                />
                                <details>
                                    <summary>完整镜头依据与文件摘要</summary>
                                    <Compare before={first} after={second} />
                                </details>
                            </>
                        )}
                    </section>
                );
            })}
        </section>
    );
}
