import { useState } from "react";
import type { Method } from "../../../shared/methods.ts";
import { z } from "zod";
import { Check, ChevronRight } from "lucide-react";
import { documentDetail, documentSummary } from "../../../shared/documents.ts";
import { studioCapability } from "../../../shared/studio.ts";
import { attachmentList } from "../../../shared/attachments.ts";
import { gitOverview } from "../../../shared/git.ts";
import { receipt, type ItemDetail } from "../../../shared/items.ts";
import type {
    ActionPlan,
    ActionView,
    Capability,
    ExecutionDirectory,
    MaterialRef,
    NodeView,
} from "../../../shared/execution.ts";
import { useLogin } from "../identity/session.tsx";
import { useIntent } from "../operations.ts";
import { nodeLabel } from "./node.ts";
import { ReadResult, useRead } from "../planning/read.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";

export function supports(n: NodeView, c: ActionPlan["capability"]) {
    return (
        !n.disabled &&
        Date.parse(n.expiresAt) > Date.now() &&
        n.capabilities.some((r) => r.key === c.key && r.version === c.version)
    );
}
const docs = z.array(documentSummary);
export const lines = (d: FormData, key: string) =>
    String(d.get(key) ?? "")
        .split(/\r?\n/)
        .filter(Boolean);
type Plan = Omit<ActionPlan, "operationId">;
type Props = {
    selection?: { method: Method; nodeId: string };
    item: ItemDetail;
    actions: ActionView[];
    directory: ExecutionDirectory;
    close: () => void;
    done: () => void;
    recheck: () => Promise<void>;
};
const selected = (ref: MaterialRef, label: string) =>
    JSON.stringify({ ref, label });
function FileFields({ itemId }: { itemId: string }) {
    const files = useRead(
        "/items/" + itemId + "/attachments",
        attachmentList,
        itemId,
    );
    return (
        <ReadResult load={files}>
            {({ files }) => (
                <>
                    {files
                        .filter((f) => f.digest)
                        .map((f) => (
                            <label key={f.id} className="row">
                                <input
                                    type="checkbox"
                                    name="material"
                                    value={selected(
                                        {
                                            type: "attachment",
                                            id: f.id,
                                            digest: f.digest!,
                                        },
                                        f.name,
                                    )}
                                />
                                {f.name}
                            </label>
                        ))}
                </>
            )}
        </ReadResult>
    );
}
export function PathFields({ paths }: { paths: ActionPlan["paths"] }) {
    return (
        <>
            {" "}
            <label>
                允许修改的路径
                <textarea
                    name="allow"
                    required
                    defaultValue={paths.allow.join("\n")}
                />
            </label>
            <label>
                禁止修改的路径
                <textarea name="deny" defaultValue={paths.deny.join("\n")} />
            </label>
            <p className="meta">
                每行一条相对路径，子目录以 / 结尾。只能缩小检出时的授权。
            </p>
        </>
    );
}
function GitFields({ itemId }: { itemId: string }) {
    const sources = useRead("/items/" + itemId + "/git", gitOverview, itemId);
    const [gitId, selectGit] = useState("");
    const current = sources.value?.checkouts.find((c) => c.id === gitId);
    return (
        <ReadResult load={sources}>
            {({ checkouts }) => (
                <>
                    <label>
                        已检出的 Git 基线
                        <select
                            required
                            value={gitId}
                            onChange={(e) => selectGit(e.target.value)}
                        >
                            <option value="">请选择检出记录</option>
                            {checkouts.map((c) => (
                                <option key={c.id} value={c.id}>
                                    {c.ref} · {c.baseline.slice(0, 12)}
                                </option>
                            ))}
                        </select>
                    </label>
                    {!checkouts.length && (
                        <p className="meta">请先在 Git 工作区检出授权仓库。</p>
                    )}
                    {current && (
                        <div className="stack" key={current.id}>
                            <input
                                name="material"
                                type="hidden"
                                value={selected(
                                    {
                                        type: "git",
                                        id: current.id,
                                        digest: current.digest,
                                    },
                                    current.repository +
                                        " · " +
                                        current.baseline,
                                )}
                            />
                            <PathFields paths={current.paths} />
                        </div>
                    )}
                </>
            )}
        </ReadResult>
    );
}
function DocumentFields({ item }: { item: ItemDetail }) {
    const { api } = useLogin();
    const documents = useRead(
        "/workspaces/" + item.workspaceId + "/documents",
        docs,
        item.id,
    );
    const [docId, selectDoc] = useState("");
    const [invalid, setInvalid] = useState("");
    const [checking, setChecking] = useState(false);
    const [doc, readDoc] = useState<{
        id: string;
        digest: string;
        revision: number;
        title: string;
    }>();
    const blocked = !!docId && doc?.id !== docId;
    async function chooseDocument(id: string) {
        selectDoc(id);
        readDoc(undefined);
        setInvalid("");
        if (!id) return;
        setChecking(true);
        try {
            const detail = await api.get("/documents/" + id, documentDetail);
            if (
                detail.revision !==
                documents.value?.find((d) => d.id === id)?.revision
            ) {
                documents.reload();
                selectDoc("");
                setInvalid("文档已更新，请重新选择资料。");
                return;
            }
            readDoc({
                id,
                title: detail.title,
                digest: detail.digest,
                revision: detail.revision,
            });
        } catch {
            setInvalid("无法核对文档版本，请检查访问权限或连接。");
        } finally {
            setChecking(false);
        }
    }

    return (
        <>
            <ReadResult load={documents}>
                {(rows) => (
                    <label>
                        来源文档
                        <select
                            value={docId}
                            disabled={checking}
                            onChange={(e) =>
                                void chooseDocument(e.target.value)
                            }
                        >
                            <option value="">不发送文档</option>
                            {rows
                                .filter(
                                    (d) =>
                                        d.projectId === item.projectId &&
                                        d.private === item.private &&
                                        (!d.private ||
                                            d.authorId === item.ownerId),
                                )
                                .map((d) => (
                                    <option key={d.id} value={d.id}>
                                        {d.title} · 修订 {d.revision}
                                    </option>
                                ))}
                        </select>
                    </label>
                )}
            </ReadResult>
            {(blocked || invalid) && (
                <>
                    {invalid ? (
                        <>
                            <Notice>{invalid}</Notice>
                            <button
                                type="button"
                                onClick={() => void chooseDocument("")}
                            >
                                不发送此文档
                            </button>
                        </>
                    ) : (
                        <p role="status">正在核对版本…</p>
                    )}
                    <input name="unverified" type="hidden" value="true" />
                </>
            )}
            {doc && (
                <input
                    type="hidden"
                    name="material"
                    value={selected(
                        {
                            type: "document",
                            id: doc.id,
                            digest: doc.digest,
                            revision: doc.revision,
                        },
                        doc.title + " · 修订 " + doc.revision,
                    )}
                />
            )}
        </>
    );
}
function MaterialFields({
    item,
    cap,
    actions,
}: {
    item: ItemDetail;
    cap: Capability;
    actions: ActionView[];
}) {
    const candidate = item.candidates.find((c) => c.id === item.candidateId);
    const deps = actions.filter(
        (a) =>
            a.plan &&
            !a.plan.shadow &&
            !a.missing.length &&
            !["failed", "stopped", "review"].includes(a.state),
    );
    return (
        <>
            <fieldset className="stack">
                <legend>随行动发送的材料</legend>
                <p className="meta">
                    仅发送下方选中的版本。未选择的内容、私聊与账号凭据不会放入交接包。
                </p>
                {cap.inputs.includes("document") && (
                    <DocumentFields item={item} />
                )}
                {candidate && cap.inputs.includes("candidate") && (
                    <label className="row">
                        <input
                            type="checkbox"
                            name="material"
                            value={selected(
                                {
                                    type: "candidate",
                                    id: candidate.id,
                                    digest: candidate.digest,
                                },
                                "候选 V" + candidate.version,
                            )}
                        />
                        候选 V{candidate.version}
                    </label>
                )}
                {cap.inputs.includes("attachment") &&
                    cap.permissions.includes("files") && (
                        <FileFields itemId={item.id} />
                    )}
                {cap.permissions.includes("git") && (
                    <GitFields itemId={item.id} />
                )}
            </fieldset>
            {deps.length > 0 && (
                <fieldset>
                    <legend>等待以下行动提交</legend>
                    {deps.map((a) => (
                        <label key={a.id} className="row">
                            <input
                                type="checkbox"
                                name="dependsOn"
                                value={a.id}
                            />
                            {a.plan!.title}
                        </label>
                    ))}
                </fieldset>
            )}
        </>
    );
}
export function PlanAction({
    selection,
    item,
    actions,
    directory,
    close,
    done,
    recheck,
}: Props) {
    const method = selection?.method;
    const nodes = directory.nodes.filter(
        (n) =>
            n.projectId === item.projectId &&
            (!selection || n.id === selection.nodeId),
    );
    const options = directory.capabilities.filter(
        (c) =>
            !c.disabled &&
            c.definition.key !== studioCapability.key &&
            (!method || method.capabilityId === c.id) &&
            c.definition.metering === "free" &&
            !c.definition.permissions.includes("tool") &&
            nodes.some(
                (n) =>
                    supports(n, c.definition) &&
                    c.definition.executors.includes(n.kind),
            ),
    );
    const [capId, choose] = useState(options[0]?.id);
    const cap = options.find((c) => c.id === capId)?.definition;
    const eligible = nodes.filter(
        (n) => cap && supports(n, cap) && cap.executors.includes(n.kind),
    );
    const submit = useIntent(recheck);
    const [stage, review] = useState<{
        plan: Plan;
        labels: string[];
        recipient: string;
    }>();
    const [error, setError] = useState("");
    async function preview(data: FormData) {
        if (!cap) return;
        setError("");
        if (data.has("unverified")) {
            setError("文档尚未核对完成。");
            return;
        }
        const node = eligible.find((n) => n.id === data.get("node"));
        if (!node) {
            setError("请重新选择有效的执行身份。");
            return;
        }
        const selection = data.getAll("material").map(
            (value) =>
                JSON.parse(String(value)) as {
                    ref: MaterialRef;
                    label: string;
                },
        );
        const materials = selection.map((s) => s.ref);
        const labels = selection.map((s) => s.label);
        if (
            cap.permissions.includes("git") &&
            !materials.some((m) => m.type === "git")
        ) {
            setError("请选择有权使用的 Git 基线。");
            return;
        }
        review({
            labels,
            recipient: nodeLabel(node),
            plan: {
                revision: item.revision,
                agreementId: item.agreementId!,
                title: String(data.get("title")).trim(),
                ...(method
                    ? { method: { id: method.id, version: method.version } }
                    : {}),
                task: [method?.instructions, String(data.get("task")).trim()]
                    .filter(Boolean)
                    .join("\n\n"),
                capability: { key: cap.key, version: cap.version },
                executor: node.kind,
                nodeId: node.id,
                mode: 0,
                control: "manual",
                model: null,
                limits: {
                    ...cap.limits,
                    maxSeconds: Number(data.get("duration")),
                    maxParallel: 1,
                    budgetMicros: 0,
                    maxCalls: 0,
                },
                shadow: false,
                dependsOn: data.getAll("dependsOn").map(String),
                materials,
                paths: {
                    allow: lines(data, "allow"),
                    deny: lines(data, "deny"),
                },
                stop: String(data.get("stop")).trim(),
            },
        });
    }
    return (
        <Dialog title={stage ? "确认交出范围" : "新建行动"} onClose={close}>
            {!cap ? (
                <p>
                    没有与当前项目匹配的执行身份。请先在空间设置中登记能力和节点。
                </p>
            ) : (
                <>
                    <div hidden={!!stage}>
                        <Form submit="核对授权范围" onSubmit={preview}>
                            {method && (
                                <>
                                    <strong>
                                        {method.title} · 方法 v{method.version}
                                    </strong>
                                    <p className="exec-text">
                                        {method.instructions}
                                    </p>
                                    <p className="meta">
                                        只附上方法步骤；来源文档须另行勾选。
                                    </p>
                                </>
                            )}
                            <label>
                                行动名称
                                <input name="title" required maxLength={300} />
                            </label>
                            <label>
                                任务说明
                                <textarea
                                    name="task"
                                    required={!method}
                                    maxLength={
                                        method
                                            ? 9998 - method.instructions.length
                                            : 10000
                                    }
                                    placeholder="这里只写允许发送给执行者的内容"
                                />
                            </label>
                            <label>
                                登记能力
                                <select
                                    disabled={!!method}
                                    value={capId}
                                    onChange={(e) => choose(e.target.value)}
                                >
                                    {options.map((c) => (
                                        <option key={c.id} value={c.id}>
                                            {c.definition.name} · v
                                            {c.definition.version}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <div key={capId} className="stack">
                                <label>
                                    交给
                                    <select required name="node">
                                        {eligible.map((n) => (
                                            <option key={n.id} value={n.id}>
                                                {nodeLabel(n)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <MaterialFields
                                    item={item}
                                    actions={actions}
                                    cap={cap}
                                />
                                <label>
                                    最长执行秒数
                                    <input
                                        name="duration"
                                        type="number"
                                        min={1}
                                        max={cap.limits.maxSeconds}
                                        defaultValue={cap.limits.maxSeconds}
                                        required
                                    />
                                </label>
                            </div>
                            <label>
                                停止条件
                                <textarea
                                    name="stop"
                                    required
                                    maxLength={10000}
                                    defaultValue="交回待核对结果即停止；遇到歧义先提问。"
                                />
                            </label>
                            {error && <Notice>{error}</Notice>}
                        </Form>
                    </div>
                    {stage && (
                        <Form
                            submit="确认交出"
                            onSubmit={async () => {
                                await submit(
                                    "/items/" + item.id + "/execution/actions",
                                    stage.plan,
                                    receipt,
                                );
                                done();
                            }}
                        >
                            <div className="exec-route">
                                <span>
                                    {cap.name} · v{cap.version}
                                </span>
                                <ChevronRight aria-hidden />
                                <strong>{stage.recipient}</strong>
                            </div>
                            <strong>{stage.plan.title}</strong>
                            {method && (
                                <p>
                                    {method.title} · 方法 v{method.version} ·
                                    来源修订 {method.sourceRevision}
                                </p>
                            )}
                            <p className="exec-text">{stage.plan.task}</p>
                            <p className="meta">
                                交付约定 A
                                {
                                    item.agreements.find(
                                        (a) => a.id === item.agreementId,
                                    )?.version
                                }{" "}
                                · 最长 {stage.plan.limits.maxSeconds} 秒 ·
                                不调用模型 · 不允许付费
                            </p>
                            <div>
                                <strong>将发送的材料</strong>
                                {stage.labels.length ? (
                                    stage.labels.map((label, i) => (
                                        <p
                                            key={stage.plan.materials[i].id}
                                            className="row"
                                        >
                                            <Check aria-hidden />
                                            {label}
                                        </p>
                                    ))
                                ) : (
                                    <p>仅发送行动说明和必要的版本标识。</p>
                                )}
                            </div>
                            {stage.plan.paths.allow.length > 0 && (
                                <p>
                                    允许修改：
                                    {stage.plan.paths.allow.join("、")}；禁止：
                                    {stage.plan.paths.deny.join("、") ||
                                        "其余路径"}
                                </p>
                            )}
                            <p>停止条件：{stage.plan.stop}</p>
                            <p>核验办法：{cap.verification}</p>
                            <Notice>
                                外部执行可能在接回后继续。可以撤销后续读写，无法收回已发送的副本。
                            </Notice>
                            <button
                                type="button"
                                onClick={() => review(undefined)}
                            >
                                返回修改
                            </button>
                        </Form>
                    )}
                </>
            )}
        </Dialog>
    );
}
