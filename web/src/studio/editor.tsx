import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Clapperboard, Download, RefreshCw } from "lucide-react";
import { attachmentList } from "../../../shared/attachments.ts";
import type { ExecutionDirectory } from "../../../shared/execution.ts";
import { reconciliation } from "../../../shared/reconciliation.ts";
import {
    activeRevisionScope,
    receipt,
    type ItemDetail,
} from "../../../shared/items.ts";
import {
    parseStudioCut,
    storyboard,
    studioBoard,
    pageLimits,
    studioCapability,
    studioFiles,
    studioQuote,
    studioTask,
    type StudioBoard,
    type StudioQuote,
    type StudioRequest,
} from "../../../shared/studio.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import type { StandardProps } from "../items/standard.ts";
import { supports } from "../execution/plan.tsx";
import { nodeLabel } from "../execution/node.ts";
import { ReadResult, useRead } from "../planning/read.tsx";
import { Dialog, Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";
import {
    FileChoice,
    indexFiles,
    materialProblem,
    Original,
} from "./assets.tsx";
import { Approval, Impact } from "./review.tsx";
import { blankShot, Shots } from "./shots.tsx";
import "./editor.css";

type Props = {
    item: ItemDetail;
    agreement: ItemDetail["agreements"][number];
    members: StandardProps["members"];
    directory: ExecutionDirectory;
    done: () => void;
    recheck: () => Promise<void>;
};
type Mode = NonNullable<StudioRequest["change"]>["type"] | "";
function emptyBoard(): StudioBoard {
    return {
        title: "",
        kind: "comic",
        sourceId: "",
        license: "",
        direction: "",
        shots: [blankShot("C01")],
    };
}
const labels: Record<string, string> = {
    title: "片名",
    sourceId: "原作附件",
    license: "素材许可与使用范围",
    direction: "改编与叙事说明",
    source: "原作定位与引用依据",
    scene: "场景与剧情",
    speaker: "说话人",
    line: "台词",
    id: "镜号（以大写字母开头，仅可用大写字母、数字、下划线和短横线）",
    durationMs: "时长（1000～15000 毫秒，步长 40）",
    offsetMs: "对白起点（步长 20 毫秒）",
    expression: "表情说明",
    layers: "图层文件及动画参数",
    voice: "配音文件",
};
function validate(board: StudioBoard) {
    const parsed = studioBoard.safeParse(board);
    if (parsed.success) return parsed.data;
    const { path, code, message } = parsed.error.issues[0];
    const index = path[0] === "shots" ? Number(path[1]) : -1;
    const name = labels[String(index >= 0 ? path[2] : path[0])];
    return (
        (index >= 0 ? `第 ${index + 1} 镜：` : "") +
        (code === "custom"
            ? message
            : "请检查" + (name ?? "脚本内容与文件格式") + "。")
    );
}
function exportScript(board: StudioBoard) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
        new Blob([storyboard(board)], { type: "application/json" }),
    );
    a.download = studioFiles.script;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// A read/write transaction claims the slot before POST, even on LAN HTTP
// where Web Locks are unavailable. Only the operation ID survives a reload.
const notSent =
    "上次派发未提交，原编号已封存。请核对原稿并重新核价、逐镜授权。";
type Outcome = "committed" | "absent" | "released";
async function dispatchSlot(
    key: string,
    change?: { from: string | null; to: string | null; outcome?: Outcome },
) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("siddhi:studio", 1);
        request.onupgradeneeded = () =>
            request.result.createObjectStore("pending");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
    try {
        const prior = await new Promise<string | null>((resolve, reject) => {
            const tx = db.transaction(
                "pending",
                change ? "readwrite" : "readonly",
            );
            const store = tx.objectStore("pending");
            const read = store.get(key);
            tx.onabort = () => reject(tx.error);
            read.onsuccess = () => {
                const prior = read.result ?? null;
                if (change && change.from === prior) {
                    if (change.to === null) store.delete(key);
                    else store.put(change.to, key);
                }
                tx.oncomplete = () => {
                    resolve(prior);
                };
            };
        });
        if (change && prior === change.from) {
            const channel = new BroadcastChannel(key);
            channel.postMessage(change);
            channel.close();
        }
        return prior;
    } finally {
        db.close();
    }
}
function Workspace({
    item,
    agreement,
    members,
    directory,
    done,
    recheck,
    close,
    slot,
}: Props & { close: () => void; slot: string }) {
    const { api } = useLogin();
    const path = `/items/${item.id}/execution`;
    const load = useRead(
        `/items/${item.id}/attachments`,
        attachmentList,
        item.id,
    );
    const files = useMemo(
        () => indexFiles(load.value?.files ?? [], item.id),
        [load.value, item.id],
    );
    const accepted = item.candidates.find((c) => c.id === item.acceptedId);
    const cut = useMemo(
        () =>
            accepted && accepted.agreementId === agreement.id
                ? parseStudioCut(accepted.body)
                : null,
        [accepted, agreement.id],
    );
    const enabled = directory.capabilities.some(
        ({ definition, disabled }) =>
            !disabled &&
            definition.key === studioCapability.key &&
            definition.version === studioCapability.version,
    );
    const nodes = enabled
        ? directory.nodes.filter(
              (n) =>
                  n.projectId === item.projectId &&
                  n.kind === "node" &&
                  !n.revoked &&
                  supports(n, studioCapability),
          )
        : [];
    const [nodeId, choose] = useState(nodes[0]?.id ?? "");
    const node = nodes.find((n) => n.id === nodeId);
    const [board, setBoard] = useState(() => cut?.board ?? emptyBoard());
    const [mode, setMode] = useState<Mode>("");
    const [target, setTarget] = useState("");
    const [reason, explain] = useState("");
    const [all, setAll] = useState(false);
    const [selected, select] = useState(0);
    const [stage, review] = useState<StudioQuote>();
    const [error, warn] = useState("");
    const [busy, wait] = useState(false);
    // Only retain the key, not the script or attachment data. A lost response
    // must not turn closing and reopening the dialog into a second dispatch.
    const [unknown, hold] = useState<string | null | false>();
    const active = useRef(false);
    const sent = useRef<string | null>(null);
    const [sending, setSending] = useState(false);
    useLayoutEffect(() => {
        active.current = true;
        let channel: BroadcastChannel;
        try {
            channel = new BroadcastChannel(slot);
        } catch {
            hold(false);
            return;
        }
        function sync() {
            void dispatchSlot(slot).then(hold, () => hold(false));
        }
        channel.onmessage = ({ data }) => {
            if (data.to) review(undefined);
            if (data.from && data.from === sent.current) {
                sent.current = null;
                review(undefined);
                if (data.outcome === "committed") return done();
                if (data.outcome === "absent") warn(notSent);
            }
            sync();
        };
        window.addEventListener("pageshow", sync);
        sync();
        return () => {
            active.current = false;
            channel.close();
            window.removeEventListener("pageshow", sync);
        };
    }, [slot, done]);
    const top = useRef<HTMLDivElement>(null);
    const full = !item.acceptedId || mode === "rebuild";
    const person = (id: string) =>
        members.find((m) => m.id === id)?.handle ?? id;
    const verifier = agreement.snapshot.verifierId!;
    function reset(type: Mode, id = "") {
        setMode(type);
        setTarget(id);
        setBoard(cut?.board ?? emptyBoard());
        select(
            Math.max(0, cut?.board.shots.findIndex((s) => s.id === id) ?? 0),
        );
        setAll(false);
        explain("");
        warn("");
    }
    function update(fields: Partial<StudioBoard>) {
        warn("");
        setBoard({ ...board, ...fields });
        setAll(false);
    }
    function show(quote?: StudioQuote) {
        review(quote);
        warn("");
        setAll(false);
        top.current?.closest("dialog")?.scrollTo(0, 0);
    }
    async function importScript(file: File) {
        if (file.size > 256 * 1024)
            return warn("请导入不超过 256 KiB 的 script.json。");
        wait(true);
        try {
            const parsed = studioBoard.safeParse(JSON.parse(await file.text()));
            if (!parsed.success)
                return warn(
                    "无法导入：请使用完整、有效的分镜脚本，不含报价或授权。",
                );
            update(parsed.data);
            select(0);
        } catch (e) {
            if (e instanceof SyntaxError || e instanceof DOMException)
                warn("无法读取脚本，请检查 JSON 文件。");
            else throw e;
        } finally {
            wait(false);
        }
    }
    async function failure(e: unknown) {
        warn(message(e));
        if (e instanceof ApiError && [403, 404].includes(e.status)) {
            try {
                await recheck();
            } catch (reason) {
                warn(message(reason));
            }
        }
    }
    async function quote() {
        if (!node || !supports(node, studioCapability))
            return warn("请选择有效的私有合成节点。");
        const draft = validate(board);
        if (typeof draft === "string") return warn(draft);
        const issue = materialProblem(files, draft);
        if (issue) return warn(issue);
        let change: StudioRequest["change"] = null;
        if (item.acceptedId) {
            if (!accepted || !mode || !reason.trim())
                return warn("请选择修订方式并填写修订理由。");
            const prior = {
                id: accepted.id,
                digest: accepted.digest,
                reason: reason.trim(),
            };
            if (mode === "rebuild") {
                if (!all) return warn("请先明确确认全部镜头的重制范围。");
                change = { ...prior, type: mode, confirmAll: true };
            } else {
                if (!target || !cut) return warn("请选择要修订的目标镜号。");
                change = { ...prior, type: mode, shot: target };
            }
        }
        const request: StudioRequest = {
            operationId: uuid(),
            revision: item.revision,
            agreementId: agreement.id,
            nodeId: node.id,
            board: draft,
            change,
        };
        wait(true);
        warn("");
        try {
            const result = await api.post(
                path + "/studio/quote",
                request,
                studioQuote,
            );
            const { plan, task } = result;
            if (
                plan.operationId !== request.operationId ||
                plan.nodeId !== request.nodeId ||
                plan.agreementId !== agreement.id ||
                plan.revision !== item.revision ||
                task.recipientId !== agreement.acceptorId ||
                task.reviewerId !== verifier ||
                plan.capability.key !== studioCapability.key ||
                plan.capability.version !== studioCapability.version ||
                plan.executor !== "node" ||
                plan.model ||
                plan.limits.budgetMicros !== 0 ||
                plan.limits.maxCalls !== 0 ||
                plan.task !== JSON.stringify(task) ||
                JSON.stringify(task.board) !== JSON.stringify(draft) ||
                JSON.stringify(task.change) !== JSON.stringify(change) ||
                task.exportApproved ||
                task.shots.length !== draft.shots.length ||
                task.shots.some(
                    (s, i) =>
                        s.approved ||
                        s.id !== draft.shots[i].id ||
                        s.reuse !==
                            (full || s.id === target
                                ? null
                                : cut?.clips[i].file.id),
                )
            ) {
                return warn(
                    "核价与本次范围不符，已停止。请重新核对约定、材料与节点。",
                );
            }
            show(result);
        } catch (e) {
            await failure(e);
        } finally {
            wait(false);
        }
    }
    async function release(operationId: string, outcome: Outcome = "released") {
        try {
            const prior = await dispatchSlot(slot, {
                from: operationId,
                to: null,
                outcome,
            });
            if (prior === operationId) {
                sent.current = null;
                hold(null);
                review(undefined);
                return active.current;
            }
            return false;
        } catch {
            hold(false);
            return false;
        }
    }
    async function dispatch(quote: StudioQuote) {
        const { task, plan } = quote;
        const approved = studioTask.parse({
            ...task,
            exportApproved: true,
            shots: task.shots.map((s) => ({ ...s, approved: true })),
        });
        const { operationId } = plan;
        setSending(true);
        wait(true);
        warn("");
        try {
            let prior;
            try {
                prior = await dispatchSlot(slot, {
                    from: null,
                    to: operationId,
                });
            } catch {
                return hold(false);
            }
            if (prior !== null) {
                if (prior !== operationId) review(undefined);
                return hold(prior);
            }
            if (!active.current) {
                await release(operationId);
                return;
            }
            sent.current = operationId;
            review(undefined);
            hold(operationId);
            let result;
            try {
                result = await api.post(
                    path + "/actions",
                    { ...plan, task: JSON.stringify(approved) },
                    receipt,
                );
            } catch (e) {
                // Only a definitive rejection of this POST frees its own slot.
                // A failed lookup can never establish that the POST did not run.
                if (
                    e instanceof ApiError &&
                    e.status < 500 &&
                    e.status !== 408
                ) {
                    if (await release(operationId)) await failure(e);
                }
                return;
            }
            if (
                result.operationId === operationId &&
                (await release(operationId, "committed"))
            )
                done();
        } finally {
            setSending(false);
            wait(false);
        }
    }
    async function check(operationId: string) {
        wait(true);
        warn("");
        try {
            const result = await api.post(
                path + "/studio/check",
                { operationId },
                reconciliation,
            );
            if (
                result.state === "committed" &&
                result.receipt.operationId === operationId
            ) {
                if (await release(operationId, "committed")) done();
            } else if (
                result.state === "absent" &&
                result.retryToken === null
            ) {
                if (await release(operationId, "absent")) warn(notSent);
            } else warn("原操作仍在处理或无法核实。请稍后核对，切勿重复派发。");
        } catch (e) {
            if (active.current) await failure(e);
        } finally {
            wait(false);
        }
    }
    return (
        <Dialog
            title={stage ? "逐镜核价与授权" : "分镜工作室"}
            onClose={() => {
                if (!busy) close();
            }}
        >
            <div
                ref={top}
                className="studio-editor studio-group"
                aria-busy={busy}
                inert={busy}
            >
                <p>
                    约定 A{agreement.version} · 执行{" "}
                    {person(agreement.snapshot.assigneeId)} · 独立验证{" "}
                    {person(verifier)} · 接收 {person(agreement.acceptorId)}
                </p>
                {sending ? (
                    <p role="status">正在派发，等待原单回执…</p>
                ) : unknown === undefined ? (
                    <p>正在核对本机派发记录…</p>
                ) : unknown === false ? (
                    <Notice>
                        无法同步本机派发记录，已停止派发。请允许本站存储后重新打开工作室。
                    </Notice>
                ) : unknown ? (
                    <>
                        <Notice>
                            派发结果未知，已停止。只核对原操作 {unknown}
                            ，不会重新发送。如确认未提交，将封存原编号。
                        </Notice>
                        <button
                            type="button"
                            onClick={() => void check(unknown)}
                        >
                            核对原操作
                        </button>
                    </>
                ) : stage ? (
                    <>
                        <p>
                            {node && nodeLabel(node)} · FFmpeg 离线合成 · 960 ×
                            540
                        </p>
                        <Approval
                            quote={stage}
                            files={files}
                            cut={cut}
                            submit={() => void dispatch(stage)}
                            back={() => show()}
                        />
                    </>
                ) : (
                    <ReadResult load={load}>
                        {() => (
                            <>
                                <div className="studio-row">
                                    <label>
                                        私有合成节点
                                        <select
                                            value={nodeId}
                                            onChange={(e) => {
                                                choose(e.target.value);
                                                setAll(false);
                                            }}
                                        >
                                            {!node && (
                                                <option value="">
                                                    无可用节点
                                                </option>
                                            )}
                                            {nodes.map((n) => (
                                                <option value={n.id} key={n.id}>
                                                    {nodeLabel(n)}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                    <button type="button" onClick={load.reload}>
                                        <RefreshCw />
                                        刷新附件
                                    </button>
                                </div>
                                {!node && (
                                    <Notice>
                                        请在空间设置「执行能力与节点」登记分镜能力，签发同项目私有节点，再刷新行动进展。
                                    </Notice>
                                )}
                                <p className="meta">
                                    从事项附件选择原作（PNG 或 UTF-8 TXT，≤32
                                    MiB，漫画{pageLimits}）、图层（960 × 540
                                    PNG，≤4 MiB）与已录配音（单声道 PCM 16 位 24
                                    kHz WAV，≤2
                                    MiB）。请先核实第三方许可和声音授权，不使用音乐。
                                </p>
                                {item.acceptedId && (
                                    <div className="studio-group studio-impact">
                                        <strong>
                                            最近认可 · V{accepted?.version} ·{" "}
                                            {cut?.board.title ??
                                                "无同约定分镜脚本"}
                                        </strong>
                                        <p className="meta">
                                            更换修订方式或目标将还原原稿并清空未核价修改。采纳来源由服务核验。
                                        </p>
                                        <div className="exec-pair">
                                            <label>
                                                修订方式
                                                <select
                                                    value={mode}
                                                    onChange={(e) =>
                                                        reset(
                                                            e.target
                                                                .value as Mode,
                                                        )
                                                    }
                                                >
                                                    <option value="">
                                                        请选择修订范围
                                                    </option>
                                                    {cut?.board.shots.some(
                                                        (s) => s.expression,
                                                    ) && (
                                                        <option value="expression">
                                                            表情换层
                                                        </option>
                                                    )}
                                                    {cut && (
                                                        <option value="dialogue">
                                                            重配一句对白
                                                        </option>
                                                    )}
                                                    <option value="rebuild">
                                                        全量重制
                                                    </option>
                                                </select>
                                            </label>
                                            {mode && !full && (
                                                <label>
                                                    目标镜号
                                                    <select
                                                        value={target}
                                                        onChange={(e) =>
                                                            reset(
                                                                mode,
                                                                e.target.value,
                                                            )
                                                        }
                                                    >
                                                        <option value="">
                                                            选择单镜
                                                        </option>
                                                        {cut?.board.shots
                                                            .filter(
                                                                (s) =>
                                                                    mode !==
                                                                        "expression" ||
                                                                    s.expression,
                                                            )
                                                            .map((s) => (
                                                                <option
                                                                    key={s.id}
                                                                    value={s.id}
                                                                >
                                                                    {s.id}
                                                                </option>
                                                            ))}
                                                    </select>
                                                </label>
                                            )}
                                        </div>
                                        {mode && (
                                            <label>
                                                修订理由
                                                <input
                                                    maxLength={300}
                                                    value={reason}
                                                    onChange={(e) => {
                                                        explain(e.target.value);
                                                        setAll(false);
                                                    }}
                                                />
                                            </label>
                                        )}
                                        {target && (
                                            <p>
                                                {mode === "expression"
                                                    ? "只更换指定表情层 PNG 与说明，不改动效。"
                                                    : "只修改台词、重录配音及镜头时长，不改变说话人和对白起点。"}
                                            </p>
                                        )}
                                    </div>
                                )}
                                {(full || target) && (
                                    <>
                                        {full && (
                                            <>
                                                <div className="studio-row">
                                                    <label>
                                                        导入脚本
                                                        <input
                                                            type="file"
                                                            accept=".json,application/json"
                                                            onChange={(e) => {
                                                                const file =
                                                                    e.target
                                                                        .files?.[0];
                                                                e.target.value =
                                                                    "";
                                                                if (file)
                                                                    void importScript(
                                                                        file,
                                                                    );
                                                            }}
                                                        />
                                                    </label>
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            update(
                                                                emptyBoard(),
                                                            );
                                                            select(0);
                                                        }}
                                                    >
                                                        从零编排
                                                    </button>
                                                </div>
                                                <div className="exec-pair">
                                                    <label>
                                                        片名
                                                        <input
                                                            maxLength={80}
                                                            value={board.title}
                                                            onChange={(e) =>
                                                                update({
                                                                    title: e
                                                                        .target
                                                                        .value,
                                                                })
                                                            }
                                                        />
                                                    </label>
                                                    <label>
                                                        原作类型
                                                        <select
                                                            value={board.kind}
                                                            onChange={(e) =>
                                                                update({
                                                                    kind:
                                                                        e.target
                                                                            .value ===
                                                                        "comic"
                                                                            ? "comic"
                                                                            : "novel",
                                                                    sourceId:
                                                                        "",
                                                                })
                                                            }
                                                        >
                                                            <option value="comic">
                                                                漫画
                                                            </option>
                                                            <option value="novel">
                                                                小说
                                                            </option>
                                                        </select>
                                                    </label>
                                                </div>
                                                <FileChoice
                                                    label="原作附件"
                                                    value={board.sourceId}
                                                    options={files[board.kind]}
                                                    change={(sourceId) =>
                                                        update({ sourceId })
                                                    }
                                                />
                                                <div className="studio-columns">
                                                    <label>
                                                        素材许可与使用范围
                                                        <input
                                                            maxLength={500}
                                                            value={
                                                                board.license
                                                            }
                                                            onChange={(e) =>
                                                                update({
                                                                    license:
                                                                        e.target
                                                                            .value,
                                                                })
                                                            }
                                                        />
                                                    </label>
                                                    <label>
                                                        改编与叙事说明
                                                        <input
                                                            maxLength={500}
                                                            value={
                                                                board.direction
                                                            }
                                                            onChange={(e) =>
                                                                update({
                                                                    direction:
                                                                        e.target
                                                                            .value,
                                                                })
                                                            }
                                                        />
                                                    </label>
                                                </div>
                                            </>
                                        )}
                                        <Original files={files} board={board} />
                                        <Shots
                                            board={board}
                                            files={files}
                                            selected={selected}
                                            select={select}
                                            full={full}
                                            mode={mode}
                                            target={target}
                                            change={(shots) =>
                                                update({ shots })
                                            }
                                        />
                                        {cut && target && (
                                            <Impact
                                                cut={cut}
                                                board={board}
                                                target={target}
                                                files={files}
                                            />
                                        )}
                                        {mode === "rebuild" && (
                                            <label className="check">
                                                <input
                                                    type="checkbox"
                                                    checked={all}
                                                    onChange={(e) =>
                                                        setAll(e.target.checked)
                                                    }
                                                />
                                                确认重新制作全部{" "}
                                                {board.shots.length}{" "}
                                                镜，不复用旧镜
                                            </label>
                                        )}
                                        <p className="meta">
                                            FFmpeg
                                            离线合成，不调用模型。核价不派发，估价与上限
                                            0。脚本含授权须在 10000
                                            字以内。关闭前请导出草稿。
                                        </p>
                                        <div className="row wrap between">
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const draft =
                                                        validate(board);
                                                    if (
                                                        typeof draft ===
                                                        "string"
                                                    )
                                                        warn(draft);
                                                    else exportScript(draft);
                                                }}
                                            >
                                                <Download />
                                                导出脚本
                                            </button>
                                            <button
                                                type="button"
                                                className="primary"
                                                disabled={
                                                    !node ||
                                                    (!accepted &&
                                                        !!item.acceptedId) ||
                                                    (mode === "rebuild" && !all)
                                                }
                                                onClick={() => void quote()}
                                            >
                                                核价并核对范围
                                            </button>
                                        </div>
                                    </>
                                )}
                            </>
                        )}
                    </ReadResult>
                )}
                {error && <Notice>{error}</Notice>}
            </div>
        </Dialog>
    );
}
export function StudioEditor(props: Props) {
    const { session } = useLogin();
    const [open, set] = useState(false);
    const { item, agreement } = props;
    const key = `studio:${session.user.id}:${session.epoch}:${item.id}`;
    const { assigneeId, verifierId, independent } = agreement.snapshot;
    const blocked = activeRevisionScope(item)
        ? "当前只允许修改指定正文行，不能派发分镜制作。"
        : !independent ||
            !verifierId ||
            new Set([assigneeId, verifierId, agreement.acceptorId]).size !== 3
          ? "请在约定中启用独立验证，并分别指定不同的执行人、验证人与接收人。"
          : "";
    return (
        <>
            <button type="button" onClick={() => set(true)}>
                <Clapperboard />
                分镜工作室
            </button>
            {open &&
                (blocked ? (
                    <Dialog title="分镜工作室" onClose={() => set(false)}>
                        <Notice>{blocked}</Notice>
                    </Dialog>
                ) : (
                    <Workspace
                        key={key}
                        slot={key}
                        {...props}
                        close={() => set(false)}
                        done={() => {
                            set(false);
                            props.done();
                        }}
                    />
                ))}
        </>
    );
}
