import { useMemo, useRef, useState } from "react";
import {
    attachmentList,
    attachmentPath,
    type AttachmentInfo,
} from "../../../shared/attachments.ts";
import {
    captions,
    formatStudioCut,
    parseStudioCut,
    storyboard,
    studioBoard,
    type StudioBoard,
    type StudioCut,
    type StudioShot,
} from "../../../shared/studio.ts";
import { ReadResult, useRead } from "../planning/read.tsx";
import {
    clock,
    duration,
    references,
    type References,
} from "./preview-files.ts";
import { Excerpt } from "./assets.tsx";
import "./preview.css";

function Download({ file, label }: { file?: AttachmentInfo; label: string }) {
    return file ? (
        <a href={attachmentPath(file.id)} download={file.name}>
            {label}
        </a>
    ) : (
        <span className="cut-missing">{label}未匹配</span>
    );
}

function exportText(name: string, text: string) {
    const link = document.createElement("a");
    const type = name.endsWith(".json")
        ? "application/json"
        : "application/x-subrip";
    const url = URL.createObjectURL(
        new Blob([text], { type: type + ";charset=utf-8" }),
    );
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Draft({ board }: { board: StudioBoard }) {
    const [draft, setDraft] = useState(board);
    const result = studioBoard.safeParse(draft);
    function update(index: number, patch: Partial<StudioShot>) {
        setDraft({
            ...draft,
            shots: draft.shots.with(index, { ...draft.shots[index], ...patch }),
        });
    }
    return (
        <div className="cut-section">
            <p className="meta">
                仅在本页编辑副本。导出不会改变原版、配音或烧录字幕。对白变更后，请在新行动中重新核对配音和时长。
            </p>
            <label>
                片名
                <input
                    maxLength={80}
                    value={draft.title}
                    onChange={(e) =>
                        setDraft({ ...draft, title: e.target.value })
                    }
                />
            </label>
            <label>
                叙事处理
                <input
                    maxLength={500}
                    value={draft.direction}
                    onChange={(e) =>
                        setDraft({ ...draft, direction: e.target.value })
                    }
                />
            </label>
            {draft.shots.map((s, i) => (
                <fieldset key={s.id} className="cut-fields">
                    <legend>
                        {s.id} · {s.source}
                    </legend>
                    <label>
                        场景
                        <input
                            maxLength={300}
                            value={s.scene}
                            onChange={(e) =>
                                update(i, { scene: e.target.value })
                            }
                        />
                    </label>
                    <label>
                        说话人
                        <input
                            maxLength={40}
                            value={s.speaker}
                            onChange={(e) =>
                                update(i, { speaker: e.target.value })
                            }
                        />
                    </label>
                    <label>
                        对白 / 字幕
                        <input
                            maxLength={48}
                            value={s.line}
                            onChange={(e) =>
                                update(i, { line: e.target.value })
                            }
                        />
                    </label>
                </fieldset>
            ))}
            {!result.success && (
                <p role="alert" className="cut-missing">
                    请填全片名、叙事、场景、说话人和对白，不要使用控制字符。
                </p>
            )}
            <div className="row wrap">
                <button
                    type="button"
                    disabled={!result.success}
                    onClick={() => exportText("draft.json", storyboard(draft))}
                >
                    导出编辑脚本 JSON
                </button>
                <button
                    type="button"
                    disabled={!result.success}
                    onClick={() =>
                        result.success &&
                        exportText("draft.srt", captions(result.data))
                    }
                >
                    导出编辑字幕 SRT
                </button>
                <button
                    type="button"
                    className="quiet"
                    disabled={draft === board}
                    onClick={() => setDraft(board)}
                >
                    还原脚本
                </button>
            </div>
        </div>
    );
}

export function Sources({
    board,
    shot,
    media,
    version,
}: {
    board: StudioBoard;
    shot: StudioShot;
    media: References;
    version?: string;
}) {
    const comic = board.kind === "comic";
    const source = media.input(
        board.sourceId,
        comic ? "image/png" : "text/plain",
    );
    const voice = shot.voice ? media.input(shot.voice, "audio/wav") : undefined;
    const [show, setShow] = useState(false);
    return (
        <details onToggle={(e) => setShow(e.currentTarget.open)}>
            <summary>
                {version && version + " · "}核对原稿、图层与配音 · {shot.id}
            </summary>
            {show && (
                <div className="cut-section">
                    <p>
                        依据：{shot.source} ·{" "}
                        <Download
                            file={source}
                            label={comic ? "下载漫画原页" : "下载小说原文"}
                        />
                    </p>
                    <p>许可声明：{board.license}</p>
                    {!comic && source && (
                        <>
                            <strong>
                                {source.name}
                                {source.bytes > 65536 ? " · 前 64 KiB" : ""}
                            </strong>
                            <Excerpt key={source.id} file={source} />
                        </>
                    )}
                    {comic && source && (
                        <img
                            className="cut-source"
                            src={attachmentPath(source.id)}
                            alt={source.name}
                            loading="lazy"
                        />
                    )}
                    {shot.voice ? (
                        <div>
                            <Download file={voice} label="原配音 WAV" />
                            {voice && (
                                <audio
                                    controls
                                    preload="none"
                                    aria-label={`${shot.id} 原配音`}
                                    src={attachmentPath(voice.id)}
                                />
                            )}
                        </div>
                    ) : (
                        <p>无配音，静音加字幕。</p>
                    )}
                    <div className="cut-layers">
                        {shot.layers.map((layer, i) => {
                            const file = media.input(layer.file, "image/png");
                            const label =
                                i === 0
                                    ? "底图"
                                    : i === shot.expression?.layer
                                      ? `表情层 ${i}`
                                      : `图层 ${i}`;
                            return (
                                <figure key={i}>
                                    {file && (
                                        <img
                                            src={attachmentPath(file.id)}
                                            alt={`${shot.id} ${label}`}
                                            loading="lazy"
                                        />
                                    )}
                                    <figcaption>
                                        <Download file={file} label={label} />{" "}
                                        {file?.name}
                                    </figcaption>
                                </figure>
                            );
                        })}
                    </div>
                </div>
            )}
        </details>
    );
}

function Timeline({
    cut,
    media,
    run,
}: {
    cut: StudioCut;
    media: References;
    run: boolean;
}) {
    const player = useRef<HTMLVideoElement>(null);
    const [index, select] = useState(0);
    const [failed, setFailed] = useState(false);
    const clip = cut.clips[index];
    const shot = cut.board.shots[index];
    const file = media.clip(clip);
    const end = clip.startMs + clip.durationMs;
    function seek(i: number) {
        select(i);
        if (player.current)
            player.current.currentTime = cut.clips[i].startMs / 1000;
    }
    return (
        <div className="cut-section">
            {media.movie ? (
                <video
                    ref={player}
                    controls
                    playsInline
                    preload="metadata"
                    aria-label={`成片 · ${cut.board.title}`}
                    src={attachmentPath(media.movie.id)}
                    onError={() => setFailed(true)}
                    onTimeUpdate={(e) => {
                        const ms = Math.round(
                            e.currentTarget.currentTime * 1000,
                        );
                        if (ms < clip.startMs || ms >= end)
                            select(
                                Math.max(
                                    0,
                                    cut.clips.findLastIndex(
                                        (c) => c.startMs <= ms,
                                    ),
                                ),
                            );
                    }}
                />
            ) : (
                <p className="cut-missing">
                    成片引用与随附文件不匹配，无法播放。
                </p>
            )}
            {failed && (
                <p role="alert" className="cut-missing">
                    无法在浏览器播放，请检查权限或下载成片复核。
                </p>
            )}
            <div className="cut-strip" role="group" aria-label="按镜头定位成片">
                {cut.clips.map((c, i) => (
                    <button
                        key={c.shot}
                        type="button"
                        style={{ flexGrow: c.durationMs / 1000 }}
                        aria-current={i === index ? "step" : undefined}
                        aria-label={`定位 ${c.shot} · 镜版 ${c.version} · ${clock(c.startMs)}`}
                        onClick={() => seek(i)}
                    >
                        <strong>
                            {c.shot} · v{c.version}
                        </strong>
                        <span>{clock(c.startMs)}</span>
                    </button>
                ))}
            </div>
            <div className="row wrap between">
                <strong>
                    {shot.id} · 镜版 {clip.version} · {clip.durationMs / 1000}{" "}
                    秒
                </strong>
                {run && !file ? (
                    <span className="meta">
                        本次输出中未匹配此镜，请在采纳版本核对。
                    </span>
                ) : (
                    <Download file={file} label="下载单镜" />
                )}
            </div>
            <p>
                {shot.scene}
                {shot.expression && ` · 表情：${shot.expression.description}`}
            </p>
            <p className="cut-line">
                <strong>{shot.speaker}</strong>：{shot.line}
            </p>
            <p className="meta">
                {shot.voice ? "配音与字幕" : "静音字幕"} ·{" "}
                {clock(clip.startMs + shot.offsetMs)} 至 {clock(end)} ·{" "}
                {shot.source}
            </p>
            <Sources board={cut.board} shot={shot} media={media} />
        </div>
    );
}

export function CutPreview({
    cut,
    itemId,
    files,
    attachmentIds,
    run = false,
}: {
    cut: StudioCut;
    itemId: string;
    files: AttachmentInfo[];
    attachmentIds: string[];
    run?: boolean;
}) {
    const media = references(itemId, files, attachmentIds, cut);
    const [editing, setEditing] = useState(false);
    return (
        <section className="cut-desk" aria-label="分镜审片">
            <div className="row wrap between">
                <h3>{cut.board.title}</h3>
                <span className="meta">
                    {cut.clips.length} 镜 · {clock(duration(cut))}
                </span>
            </div>
            <p>{cut.board.direction}</p>
            <Timeline cut={cut} media={media} run={run} />
            <div className="row wrap cut-exports">
                <Download file={media.movie} label="下载成片 WebM" />
                <Download file={media.script} label="原始脚本 JSON" />
                <Download file={media.subtitles} label="原始字幕 SRT" />
                <button
                    type="button"
                    onClick={() => exportText("cut.json", formatStudioCut(cut))}
                >
                    导出剪辑清单 JSON
                </button>
            </div>
            <details
                onToggle={(e) => {
                    if (e.currentTarget.open) setEditing(true);
                }}
            >
                <summary>编辑脚本与字幕副本</summary>
                {editing && <Draft board={cut.board} />}
            </details>
            <p className="meta">
                按正文清单展示，文件匹配不代表来源、授权或审片通过。请复播并核对接缝、画面、声音与字幕。
            </p>
        </section>
    );
}

export function RunPreview({
    itemId,
    body,
    attachmentIds,
}: {
    itemId: string;
    body: string;
    attachmentIds: string[];
}) {
    const cut = useMemo(() => parseStudioCut(body), [body]);
    const load = useRead(`/items/${itemId}/attachments`, attachmentList, body);
    if (!cut) return <p className="exec-text">{body}</p>;
    return (
        <ReadResult load={load}>
            {({ files }) => (
                <CutPreview
                    key={cut.operationId}
                    cut={cut}
                    itemId={itemId}
                    files={files}
                    attachmentIds={attachmentIds}
                    run
                />
            )}
        </ReadResult>
    );
}
