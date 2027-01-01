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
import { Sources } from "./preview.tsx";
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
        if (!clip) return { label, lines: ["无此镜"], text: "无此镜" };
        const i = cut.clips.indexOf(clip);
        const s = board.shots[i];
        const end = clip.startMs + s.durationMs;
        // Keep long identities below the fold. Equality and expanded evidence
        // always use the complete identifiers and digests.
        const evidence: string[] = [];
        function reference(name: string, id: string, digest: string) {
            evidence.push(`${name}：${id} · SHA-256 ${digest}`);
            return `${name} · ${digest.slice(0, 12)}…`;
        }
        function input(id: string, mime: string) {
            const file = media.input(id, mime);
            return file?.digest
                ? reference(file.name, id, file.digest)
                : `缺件 · ${id}`;
        }
        const lines = [
            `衔接：${cut.clips[i - 1]?.shot ?? "片头"} → ${s.id} → ${cut.clips[i + 1]?.shot ?? "片尾"}`,
            `镜头：${clock(clip.startMs)} 至 ${clock(end)} · ${s.durationMs / 1000} 秒`,
            `字幕：${clock(clip.startMs + s.offsetMs)} 至 ${clock(end)} · 镜内 +${s.offsetMs} ms`,
            `依据：${s.source}`,
            `场景：${s.scene}`,
            `说话人：${s.speaker}`,
            `台词：${s.line}`,
            `配音：${s.voice ? input(s.voice, "audio/wav") : "静音"}`,
            s.expression
                ? `表情层 ${s.expression.layer}：${s.expression.description}`
                : "未指定表情层",
            ...s.layers.map(
                (l, j) =>
                    `层 ${j}：${input(l.file, "image/png")} ${movement(l)}`,
            ),
            reference("镜头文件", clip.file.id, clip.file.digest),
        ];
        return {
            label: `${label} · ${s.id} v${clip.version}`,
            lines,
            text: lines.join("\n") + "\n" + evidence.join("\n"),
        };
    }
    return { overview, shot, media, label };
}

function Take({ label, file }: { label: string; file?: AttachmentInfo }) {
    const [failed, setFailed] = useState(false);
    return (
        <figure>
            <figcaption>{label}</figcaption>
            {file && !failed ? (
                <video
                    controls
                    playsInline
                    preload="metadata"
                    aria-label={label}
                    onError={() => setFailed(true)}
                    src={attachmentPath(file.id)}
                />
            ) : (
                <span className="cut-missing">
                    {failed
                        ? "此浏览器无法播放，请下载原件核对"
                        : "随附文件缺失或摘要不符"}
                </span>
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
    const [whole, setWhole] = useState(false);
    const [onlyChanged, setOnlyChanged] = useState(false);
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
    const pairs = Array.from(shots, (id) => {
        const left = old.clips.find((c) => c.shot === id);
        const right = next.clips.find((c) => c.shot === id);
        const previous = left && a.media.clip(left);
        const current = right && b.media.clip(right);
        const first = a.shot(left);
        const second = b.shot(right);
        const same = !!(
            left &&
            right &&
            left.file.id === right.file.id &&
            left.version === right.version &&
            left.file.digest === right.file.digest
        );
        const unchanged = !!(
            same &&
            previous &&
            current &&
            first.text === second.text
        );
        return {
            id,
            left,
            right,
            previous,
            current,
            first,
            second,
            same,
            unchanged,
        };
    });
    const changes = pairs.filter((pair) => !pair.unchanged);
    return (
        <section className="cut-desk" aria-label="剪辑差异">
            <details onToggle={(e) => setWhole(e.currentTarget.open)}>
                <summary>
                    全片与导出文件对照 · {clock(duration(old))} →{" "}
                    {clock(duration(next))}
                </summary>
                {whole && (
                    <>
                        <div className="cut-pair">
                            <Take
                                label={a.label + " · 成片"}
                                file={a.media.movie}
                            />
                            <Take
                                label={b.label + " · 成片"}
                                file={b.media.movie}
                            />
                        </div>
                        <Compare before={a.overview} after={b.overview} />
                    </>
                )}
            </details>
            <p className="meta">
                锁定指两版随附的同镜号、镜版、文件 ID 和 SHA-256
                一致。时间线移动仍需复查前后接缝。
            </p>
            <label className="row wrap">
                <input
                    type="checkbox"
                    checked={onlyChanged}
                    onChange={(e) => setOnlyChanged(e.currentTarget.checked)}
                />
                只看变动或缺件镜头 · {changes.length} / {pairs.length}
            </label>
            {onlyChanged && changes.length === 0 && (
                <p role="status">
                    镜头、衔接和时间线均未变化。全片信息可在上方对照。
                </p>
            )}
            {(onlyChanged ? changes : pairs).map(
                ({
                    id,
                    left,
                    right,
                    previous,
                    current,
                    first,
                    second,
                    same,
                    unchanged,
                }) => {
                    const status = !left
                        ? "新增"
                        : !right
                          ? "移除"
                          : !same
                            ? "镜版或文件变化"
                            : previous && current
                              ? "锁定 · 文件与摘要一致"
                              : "引用相同 · 附件未匹配";
                    const shift =
                        left && right ? right.startMs - left.startMs : 0;
                    const previousLines = first.lines;
                    const currentLines = second.lines;
                    // Keep continuity and timing visible even for an expression-only edit.
                    const changedLines = (lines: string[], other: string[]) =>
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
                                        {preview === id ? "收起" : "对照播放"}{" "}
                                        {id}
                                    </button>
                                )}
                            </div>
                            {preview === id && (
                                <div className="cut-pair">
                                    {left && (
                                        <div className="cut-section">
                                            <Take
                                                label={first.label}
                                                file={previous}
                                            />
                                            <Sources
                                                board={old.board}
                                                shot={
                                                    old.board.shots[
                                                        old.clips.indexOf(left)
                                                    ]
                                                }
                                                media={a.media}
                                                version={a.label}
                                            />
                                        </div>
                                    )}
                                    {right && (
                                        <div className="cut-section">
                                            <Take
                                                label={second.label}
                                                file={current}
                                            />
                                            <Sources
                                                board={next.board}
                                                shot={
                                                    next.board.shots[
                                                        next.clips.indexOf(
                                                            right,
                                                        )
                                                    ]
                                                }
                                                media={b.media}
                                                version={b.label}
                                            />
                                        </div>
                                    )}
                                </div>
                            )}
                            {left && unchanged ? (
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
                                            text: changedLines(
                                                previousLines,
                                                currentLines,
                                            ),
                                        }}
                                        after={{
                                            label: second.label,
                                            text: changedLines(
                                                currentLines,
                                                previousLines,
                                            ),
                                        }}
                                    />
                                    <details>
                                        <summary>
                                            完整镜头依据与文件摘要
                                        </summary>
                                        <Compare
                                            before={first}
                                            after={second}
                                        />
                                    </details>
                                </>
                            )}
                        </section>
                    );
                },
            )}
        </section>
    );
}
