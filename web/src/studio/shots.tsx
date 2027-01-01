import { useState } from "react";
import { ArrowLeft, ArrowRight, Plus } from "lucide-react";
import {
    formatClock,
    studioRate,
    type StudioBoard,
    type StudioLayer,
    type StudioShot,
} from "../../../shared/studio.ts";
import {
    FileChoice,
    Frame,
    frameCount,
    frameMs,
    LayerPreview,
    Voice,
    type Files,
} from "./assets.tsx";

export const clock = (ms: number) =>
    Number.isFinite(ms) && ms >= 0 && ms < 3600000
        ? formatClock(ms).slice(3)
        : "--:--.---";
export const lengthMs = (shots: StudioShot[]) =>
    shots.reduce((ms, s) => ms + s.durationMs, 0);
export function blankShot(id: string): StudioShot {
    return {
        id,
        source: "",
        scene: "",
        speaker: "",
        line: "",
        durationMs: 4000,
        offsetMs: 0,
        voice: null,
        layers: [{ file: "" }],
        expression: null,
    };
}
function NumberField({
    label,
    value,
    min,
    max,
    step = 1,
    change,
    locked,
}: {
    label: string;
    value: number;
    min: number;
    max: number;
    step?: number;
    change: (n: number) => void;
    locked?: boolean;
}) {
    return (
        <label>
            {label}
            <input
                type="number"
                value={Number.isFinite(value) ? value : ""}
                disabled={locked}
                min={min}
                max={max}
                step={step}
                required
                onChange={(e) => change(e.currentTarget.valueAsNumber)}
            />
        </label>
    );
}
const movements = [
    ["from", "起点（像素）", ["横向", "纵向"], -400, 400, [0, 0]],
    ["to", "终点（像素）", ["横向", "纵向"], -400, 400, [0, 0]],
    ["sway", "呼吸（像素）", ["横幅", "纵幅", "周期数"], -60, 60, [0, 0, 1]],
    ["show", "显示（%）", ["入点", "出点"], 0, 100, [0, 100]],
    ["fade", "渐变（%）", ["渐入", "渐出"], 0, 100, [0, 0]],
] as const;
function Motion({
    layer,
    change,
}: {
    layer: StudioLayer;
    change: (l: StudioLayer) => void;
}) {
    return (
        <details>
            <summary>动效与出入点</summary>
            <p className="meta">
                默认起点、终点均为原位（0,0）。平移 ±400，摆幅 ±60，周期 1～12
                次。百分比按全镜时长计算，渐入与渐出不能重叠。
            </p>
            {movements.map(([key, title, axes, min, max, defaults]) => {
                const values = layer[key];
                return (
                    <div className="studio-motion" key={key}>
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={!!values}
                                onChange={() => {
                                    const next = { ...layer };
                                    if (values) delete next[key];
                                    else
                                        Object.assign(next, {
                                            [key]: defaults,
                                        });
                                    change(next);
                                }}
                            />
                            {title}
                        </label>
                        {values &&
                            axes.map((axis, i) => (
                                <NumberField
                                    key={axis}
                                    label={axis}
                                    value={values[i]}
                                    min={i === 2 ? 1 : min}
                                    max={i === 2 ? 12 : max}
                                    change={(n) =>
                                        change({
                                            ...layer,
                                            [key]: values.with(i, n),
                                        })
                                    }
                                />
                            ))}
                    </div>
                );
            })}
        </details>
    );
}
function Layers({
    files,
    shot,
    full,
    expression,
    patch,
}: {
    files: Files;
    shot: StudioShot;
    full: boolean;
    expression: boolean;
    patch: (s: Partial<StudioShot>) => void;
}) {
    const { layers, expression: face } = shot;
    return (
        <div className="studio-group">
            <div className="row wrap between">
                <strong>图层 · 自下而上</strong>
                {full && (
                    <button
                        type="button"
                        disabled={layers.length >= 8}
                        onClick={() =>
                            patch({ layers: [...layers, { file: "" }] })
                        }
                    >
                        <Plus />
                        添加图层
                    </button>
                )}
            </div>
            {full && layers.length > 1 && (
                <label>
                    表情层
                    <select
                        value={face?.layer ?? ""}
                        onChange={(e) =>
                            patch({
                                expression: e.target.value
                                    ? {
                                          layer: Number(e.target.value),
                                          description: "",
                                      }
                                    : null,
                            })
                        }
                    >
                        <option value="">不指定表情层</option>
                        {layers.slice(1).map((_, i) => (
                            <option key={i} value={i + 1}>
                                第 {i + 1} 层
                            </option>
                        ))}
                    </select>
                </label>
            )}
            {layers.map((l, i) => {
                const isFace = face?.layer === i;
                const update = (value: StudioLayer) =>
                    patch({ layers: layers.with(i, value) });
                return (
                    <div key={i} className="studio-layer">
                        <div className="studio-row">
                            <FileChoice
                                label={
                                    isFace
                                        ? "表情图片"
                                        : i
                                          ? `第 ${i} 层图片`
                                          : "底图"
                                }
                                value={l.file}
                                options={files.png}
                                locked={!full && !(isFace && expression)}
                                change={(file) => update({ ...l, file })}
                            />
                            {full && i > 0 && (
                                <button
                                    className="quiet warn"
                                    type="button"
                                    onClick={() =>
                                        patch({
                                            layers: layers.filter(
                                                (_, index) => index !== i,
                                            ),
                                            expression:
                                                !face || isFace
                                                    ? null
                                                    : {
                                                          ...face,
                                                          layer:
                                                              face.layer > i
                                                                  ? face.layer -
                                                                    1
                                                                  : face.layer,
                                                      },
                                        })
                                    }
                                >
                                    移除层 {i}
                                </button>
                            )}
                        </div>
                        <LayerPreview files={files} id={l.file} />
                        {isFace && (
                            <label>
                                表情说明
                                <input
                                    maxLength={100}
                                    disabled={!full && !expression}
                                    value={face.description}
                                    onChange={(e) =>
                                        patch({
                                            expression: {
                                                ...face,
                                                description: e.target.value,
                                            },
                                        })
                                    }
                                />
                            </label>
                        )}
                        {i > 0 && full && <Motion layer={l} change={update} />}
                    </div>
                );
            })}
        </div>
    );
}
export function Shots({
    board,
    files,
    selected,
    select,
    change,
    full,
    target,
    mode,
}: {
    board: StudioBoard;
    files: Files;
    selected: number;
    select: (index: number) => void;
    change: (shots: StudioShot[]) => void;
    full: boolean;
    target: string;
    mode: string;
}) {
    const { shots } = board;
    const shot = shots[selected];
    const frames = frameCount(shot.durationMs);
    const [position, seek] = useState<number | null>(null);
    const frame = Math.min(position ?? Math.floor(frames / 2), frames - 1);
    const active = target === shot.id;
    const dialogue = full || (active && mode === "dialogue");
    const duration = lengthMs(shots);
    function patch(fields: Partial<StudioShot>) {
        change(shots.with(selected, { ...shot, ...fields }));
    }
    function move(to: number) {
        change(shots.with(selected, shots[to]).with(to, shot));
        select(to);
    }
    function add() {
        const prefix = board.kind === "comic" ? "C" : "N";
        let i = shots.length;
        let id: string;
        do id = prefix + String(++i).padStart(2, "0");
        while (shots.some((s) => s.id === id));
        change([...shots, blankShot(id)]);
        select(shots.length);
    }
    return (
        <div className="studio-group">
            <div className="row wrap between">
                <strong>剪辑顺序 · {shots.length} / 12 镜</strong>
                <span className={duration > 60000 ? "exec-warning" : "meta"}>
                    {clock(duration)} / 01:00.000
                </span>
                {full && (
                    <button
                        type="button"
                        onClick={add}
                        disabled={shots.length >= 12}
                    >
                        <Plus />
                        添加镜头
                    </button>
                )}
            </div>
            <div className="studio-strip" role="group" aria-label="剪辑顺序">
                {shots.map((s, i) => (
                    <button
                        type="button"
                        key={i}
                        aria-pressed={i === selected}
                        aria-label={`查看镜头 ${s.id}`}
                        onClick={() => select(i)}
                    >
                        <Frame shot={s} files={files} />
                        <strong>{s.id || "未编号"}</strong>
                        <span>{s.durationMs / 1000 || 0} 秒</span>
                        {!full && (
                            <span>{target === s.id ? "制作" : "锁定"}</span>
                        )}
                    </button>
                ))}
            </div>
            <div className="studio-columns">
                <div className="studio-monitor">
                    <Frame shot={shot} files={files} frame={frame} />
                    <label>
                        <span className="row between meta">
                            构图示意 · {studioRate} fps
                            <span>
                                第 {frame} 帧 · {clock(frame * frameMs)}
                            </span>
                        </span>
                        <input
                            type="range"
                            aria-label="预览进度"
                            min={0}
                            max={frames - 1}
                            step={1}
                            value={frame}
                            disabled={frames === 1}
                            onChange={(e) => seek(e.target.valueAsNumber)}
                        />
                    </label>
                    <Voice shot={shot} files={files} />
                    {full ? (
                        <div className="row wrap">
                            <button
                                type="button"
                                disabled={!selected}
                                onClick={() => move(selected - 1)}
                            >
                                <ArrowLeft />
                                前移
                            </button>
                            <button
                                type="button"
                                disabled={selected === shots.length - 1}
                                onClick={() => move(selected + 1)}
                            >
                                后移
                                <ArrowRight />
                            </button>
                            <button
                                className="quiet warn"
                                type="button"
                                disabled={shots.length === 1}
                                onClick={() => {
                                    change(
                                        shots.filter((_, i) => i !== selected),
                                    );
                                    select(
                                        Math.min(shots.length - 2, selected),
                                    );
                                }}
                            >
                                移除镜头
                            </button>
                        </div>
                    ) : (
                        <p>
                            {active
                                ? "仅开放指定字段，其余内容锁定。"
                                : "锁定复用 · 仅供查看"}
                        </p>
                    )}
                </div>
                <div className="studio-group">
                    <div className="exec-pair">
                        <label>
                            镜号
                            <input
                                value={shot.id}
                                maxLength={16}
                                disabled={!full}
                                onChange={(e) =>
                                    patch({ id: e.target.value.toUpperCase() })
                                }
                            />
                        </label>
                        <label>
                            说话人
                            <input
                                value={shot.speaker}
                                maxLength={40}
                                disabled={!full}
                                onChange={(e) =>
                                    patch({ speaker: e.target.value })
                                }
                            />
                        </label>
                    </div>
                    <label>
                        原作定位与引用依据
                        <input
                            value={shot.source}
                            maxLength={300}
                            disabled={!full}
                            placeholder="页码、画格或章节段落"
                            onChange={(e) => patch({ source: e.target.value })}
                        />
                    </label>
                    <label>
                        场景与剧情
                        <input
                            value={shot.scene}
                            maxLength={300}
                            disabled={!full}
                            onChange={(e) => patch({ scene: e.target.value })}
                        />
                    </label>
                    <label>
                        台词
                        <input
                            value={shot.line}
                            maxLength={48}
                            disabled={!dialogue}
                            onChange={(e) => patch({ line: e.target.value })}
                        />
                    </label>
                    <div className="exec-pair">
                        <NumberField
                            label="时长（毫秒）"
                            value={shot.durationMs}
                            min={1000}
                            max={15000}
                            step={frameMs}
                            locked={!dialogue}
                            change={(durationMs) => patch({ durationMs })}
                        />
                        <NumberField
                            label="对白起点（毫秒）"
                            value={shot.offsetMs}
                            min={0}
                            max={14500}
                            step={20}
                            locked={!full}
                            change={(offsetMs) => patch({ offsetMs })}
                        />
                    </div>
                    <p className="meta">
                        每镜 1～15 秒，步长 40 毫秒；对白按 20
                        毫秒定位，至少留出半秒。
                    </p>
                    <FileChoice
                        label="配音文件"
                        options={files.wav}
                        value={shot.voice}
                        optional
                        locked={!dialogue}
                        change={(id) => patch({ voice: id || null })}
                    />
                    <Layers
                        files={files}
                        shot={shot}
                        full={full}
                        expression={active && mode === "expression"}
                        patch={patch}
                    />
                </div>
            </div>
        </div>
    );
}
