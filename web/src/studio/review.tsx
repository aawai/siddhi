import { useState } from "react";
import { Copy } from "lucide-react";
import {
    clipName,
    pageLimits,
    type StudioBoard,
    type StudioCut,
    type StudioQuote,
    type StudioTask,
} from "../../../shared/studio.ts";
import { Frame, LayerPreview, Original, Voice, type Files } from "./assets.tsx";
import { clock, lengthMs } from "./shots.tsx";

export function StudioCommand({ id }: { id: string }) {
    const [status, set] = useState("");
    async function copy() {
        try {
            await navigator.clipboard.writeText(id);
            set("已复制");
        } catch {
            set("请手动复制左侧编号。");
        }
    }
    return (
        <div>
            <div className="row wrap">
                <span>
                    行动编号：<code className="studio-id">{id}</code>
                </span>
                <button
                    type="button"
                    className="quiet"
                    onClick={() => void copy()}
                >
                    <Copy />
                    复制行动编号
                </button>
                <span role="status">{status}</span>
            </div>
            <p className="meta">
                仅在获派节点运行：
                <code>
                    {"./studio <连接文件绝对路径> "}
                    {id}
                </code>
                。源码使用 <code>node scripts/studio/run.ts</code> 和相同参数。
            </p>
        </div>
    );
}
const changeName = {
    expression: "表情换层",
    dialogue: "重配一句对白",
    rebuild: "全量重制",
};
export function StudioSummary({ task }: { task: StudioTask }) {
    const { board, change } = task;
    return (
        <div className="studio-group">
            <strong>
                {board.title} · {clock(lengthMs(board.shots))} ·{" "}
                {change ? changeName[change.type] : "初稿"}
            </strong>
            {change && (
                <p>
                    {"shot" in change && change.shot + " · "}
                    {change.reason} · 原版本 {change.id} · SHA-256{" "}
                    {change.digest}
                </p>
            )}
            <p>
                改编：{board.direction} · 许可：{board.license}
            </p>
            <p className="meta">
                独立验证 {task.reviewerId} · 接收 {task.recipientId}
            </p>
            {task.shots.map((s, i) => (
                <details key={s.id}>
                    <summary>
                        {s.reuse ? "锁定复用" : "制作"} {s.id} · v{s.version} ·{" "}
                        {board.shots[i].line}
                    </summary>
                    <p>
                        {board.shots[i].source} · {board.shots[i].scene} ·{" "}
                        {board.shots[i].durationMs} 毫秒
                    </p>
                    <p className="meta">
                        {s.reuse && "原镜文件 " + s.reuse + " · "}授权摘要{" "}
                        {s.digest} · 费用与上限 0
                    </p>
                </details>
            ))}
            <p>
                整片导出 · 费用及上限 0 ·{" "}
                {task.exportApproved ? "已授权" : "待授权"}
            </p>
        </div>
    );
}
function shotTimes(start: number, offset: number, duration: number) {
    return `${clock(start)} → ${clock(start + duration)} · 字幕 ${clock(start + offset)} 起`;
}
export function Impact({
    cut,
    board,
    target,
    files,
}: {
    cut: StudioCut;
    board: StudioBoard;
    target: string;
    files: Files;
}) {
    const index = cut.board.shots.findIndex((s) => s.id === target);
    if (index < 0) return null;
    const before = cut.board.shots[index];
    const after = board.shots[index];
    const delta = after.durationMs - before.durationMs;
    return (
        <section className="studio-group studio-impact">
            <strong>{target} · 修改前后</strong>
            <div className="studio-columns">
                {[before, after].map((s, i) => {
                    const face =
                        s.expression && s.layers[s.expression.layer].file;
                    return (
                        <div className="studio-group" key={i}>
                            <strong>
                                {i
                                    ? "本次制作"
                                    : `原镜 v${cut.clips[index].version}`}{" "}
                                · {s.durationMs} 毫秒
                            </strong>
                            <Frame shot={s} files={files} />
                            <p>
                                {s.speaker}：{s.line}
                            </p>
                            <p className="meta">
                                {s.voice
                                    ? (files.all.get(s.voice)?.name ??
                                      "录音不可用")
                                    : "静音"}
                                {s.voice &&
                                    " · " +
                                        (files.all
                                            .get(s.voice)
                                            ?.digest?.slice(0, 12) ?? "未核实")}
                            </p>
                            <Voice files={files} shot={s} />
                            {face && <LayerPreview files={files} id={face} />}
                            {face && (
                                <p>
                                    表情层 {s.expression?.layer} ·{" "}
                                    {s.expression?.description} ·{" "}
                                    {files.all.get(face)?.name} ·{" "}
                                    {files.all.get(face)?.digest?.slice(0, 12)}
                                </p>
                            )}
                        </div>
                    );
                })}
            </div>
            <p>
                只制作 {target}，其余镜头保持原文件及顺序。后镜与字幕
                {delta
                    ? `同步${delta > 0 ? "后移" : "前移"} ${Math.abs(delta)} 毫秒`
                    : "不偏移"}
                。重新串接整片，导出脚本与字幕。
            </p>
            {cut.clips.map((clip, i) => {
                const s = board.shots[i];
                return (
                    <div key={clip.shot} className="studio-time">
                        <strong>
                            {i === index ? "制作" : "锁定复用"} {clip.shot} · 原
                            v{clip.version}
                        </strong>
                        <span>
                            原{" "}
                            {shotTimes(
                                clip.startMs,
                                s.offsetMs,
                                clip.durationMs,
                            )}
                        </span>
                        <span>
                            新{" "}
                            {shotTimes(
                                clip.startMs + (i > index ? delta : 0),
                                s.offsetMs,
                                s.durationMs,
                            )}
                        </span>
                        <details className="meta">
                            <summary>原镜文件与摘要</summary>
                            {clip.file.id} · SHA-256 {clip.file.digest}
                        </details>
                    </div>
                );
            })}
        </section>
    );
}
type ApprovalProps = {
    quote: StudioQuote;
    files: Files;
    cut: StudioCut | null;
    submit: () => void;
    back: () => void;
};
export function Approval(props: ApprovalProps) {
    const { plan, task } = props.quote;
    const recordings = task.board.shots.map((s) =>
        s.voice
            ? [
                  s.id,
                  s.voice,
                  props.files.wav.find((f) => f.id === s.voice)?.digest,
                  s.durationMs,
                  s.offsetMs,
              ]
            : null,
    );
    return (
        <ApprovalSession
            key={JSON.stringify([plan.operationId, recordings])}
            {...props}
        />
    );
}
function ApprovalSession({ quote, files, cut, submit, back }: ApprovalProps) {
    const { plan, task } = quote;
    const { board, change } = task;
    const [approved, mark] = useState(() => task.shots.map(() => false));
    const [output, confirm] = useState(false);
    const [pageOk, pageChecked] = useState<boolean | null>(null);
    const [ready, setReady] = useState(() => board.shots.map((s) => !s.voice));
    function checkVoice(index: number, valid: boolean) {
        setReady((prev) =>
            prev[index] === valid ? prev : prev.with(index, valid),
        );
        if (!valid)
            mark((prev) => (prev[index] ? prev.with(index, false) : prev));
    }
    let start = 0;
    return (
        <div className="studio-group">
            <div className="row between wrap">
                <strong>
                    {board.title} · {board.shots.length} 镜 ·{" "}
                    {clock(lengthMs(board.shots))}
                </strong>
                <button type="button" onClick={back}>
                    返回改稿并撤销本次核价
                </button>
            </div>
            <p>
                {change
                    ? `${changeName[change.type]}：${change.reason}`
                    : "初稿 · 制作全部镜头"}
                。{board.direction}
            </p>
            <p>许可与使用范围：{board.license}</p>
            <Original files={files} board={board} onPage={pageChecked} />
            {pageOk === null ? (
                <p role="status">正在核验漫画原页或小说原文…</p>
            ) : (
                !pageOk && (
                    <p role="alert">
                        {board.kind === "comic"
                            ? `请换用可解码、符合限制的单帧漫画原页：${pageLimits}。`
                            : "无法读取完整原文，请核对权限和 UTF-8 编码。"}
                    </p>
                )
            )}
            {cut && change && "shot" in change && (
                <Impact
                    cut={cut}
                    board={board}
                    target={change.shot}
                    files={files}
                />
            )}
            <details>
                <summary>核对本次操作与 {plan.materials.length} 份材料</summary>
                <p>
                    操作 {plan.operationId} · 节点 {plan.nodeId} · 约定{" "}
                    {plan.agreementId} · 事项修订 {plan.revision}
                </p>
                <p>
                    独立验证 {task.reviewerId} · 接收 {task.recipientId}
                </p>
                {plan.materials.map((m) => (
                    <p key={m.id}>
                        {files.all.get(m.id)?.name ?? "来源版本"} · {m.id} ·
                        SHA-256 {m.digest}
                    </p>
                ))}
            </details>
            <p>
                逐镜确认授权。锁定镜头只用于串接，不重新上传。每镜与整片估价、硬上限均为
                0 微单位。
            </p>
            {task.shots.map((take, i) => {
                const s = board.shots[i];
                const label = (take.reuse ? "锁定复用 " : "制作 ") + take.id;
                const timing = shotTimes(start, s.offsetMs, s.durationMs);
                start += s.durationMs;
                return (
                    <section className="studio-take" key={take.id}>
                        <div>
                            <Frame shot={s} files={files} />
                            <Voice
                                files={files}
                                shot={s}
                                onCheck={(valid) => checkVoice(i, valid)}
                            />
                        </div>
                        <div className="studio-group">
                            <label className="check">
                                <input
                                    type="checkbox"
                                    aria-label={label}
                                    disabled={!pageOk || !ready[i]}
                                    checked={approved[i]}
                                    onChange={(e) =>
                                        mark(approved.with(i, e.target.checked))
                                    }
                                />
                                <strong>
                                    {label} · v{take.version} · 估价{" "}
                                    {take.micros} / 上限 0
                                </strong>
                            </label>
                            <span>{timing}</span>
                            <p>
                                {s.source} · {s.scene}
                            </p>
                            <p>
                                {s.speaker}：{s.line}
                            </p>
                            <p className="meta">
                                {s.layers
                                    .map((l) => files.all.get(l.file)?.name)
                                    .join(" + ")}{" "}
                                ·{" "}
                                {s.voice
                                    ? files.all.get(s.voice)?.name
                                    : "静音"}
                            </p>
                            {s.expression && (
                                <p>
                                    表情层 {s.expression.layer} ·{" "}
                                    {s.expression.description}
                                </p>
                            )}
                            <details className="meta">
                                <summary>
                                    {clipName(take.id, take.version)} ·
                                    授权与图层
                                </summary>
                                {take.reuse && (
                                    <p>
                                        锁定文件 {take.reuse} · SHA-256{" "}
                                        {files.all.get(take.reuse)?.digest}
                                    </p>
                                )}
                                <p>授权摘要 {take.digest}</p>
                                {s.layers.map((l, j) => (
                                    <p key={j}>
                                        第 {j} 层 · {l.file} · 平移{" "}
                                        {(l.from ?? [0, 0]).join(",")} →{" "}
                                        {(l.to ?? [0, 0]).join(",")} · 呼吸{" "}
                                        {l.sway?.join(",") ?? "无"} · 显示{" "}
                                        {(l.show ?? [0, 100]).join("–")}% · 渐入
                                        / 出 {(l.fade ?? [0, 0]).join(" / ")}%
                                    </p>
                                ))}
                            </details>
                        </div>
                    </section>
                );
            })}
            <label className="check">
                <input
                    type="checkbox"
                    checked={output}
                    onChange={(e) => confirm(e.target.checked)}
                />
                确认本次整片导出
            </label>
            <p>
                导出 movie.webm、script.json 与 dialogue.srt。总价 0，上限
                0，不付费、不重试、不发布。{plan.stop}
            </p>
            <button
                type="button"
                className="primary"
                disabled={
                    !pageOk ||
                    !output ||
                    !ready.every(Boolean) ||
                    !approved.every(Boolean)
                }
                onClick={submit}
            >
                批准并派发
            </button>
        </div>
    );
}
