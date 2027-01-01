import { useState } from "react";
import { Boxes, KeyRound } from "lucide-react";
import type { Workspace } from "../../../shared/identity.ts";
import {
    executionDirectory,
    nodeRegistration,
    type ExecutionDirectory,
    type Capability,
} from "../../../shared/execution.ts";
import { studioCapability } from "../../../shared/studio.ts";
import { softwareCapability } from "../../../shared/hosted.ts";
import { receipt } from "../../../shared/items.ts";
import { useIntent } from "../operations.ts";
import { nodeLabel } from "./node.ts";
import { planningScope, ReadResult, useRead } from "../planning/read.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";
import { when } from "../resource.tsx";
import "./execution.css";

type Sheet =
    | { kind: "capability" | "node" | "studio" }
    | { kind: "disable"; path: string; name: string };
const formats = { text: "文字", attachment: "文件", diff: "Git 补丁" } as const;
const words = (data: FormData, key: string) =>
    String(data.get(key) ?? "").trim();
function capabilityInput(data: FormData): Capability {
    const preview = words(data, "preview");
    if (preview === "hosted")
        return {
            ...softwareCapability,
            key: words(data, "key"),
            version: Number(data.get("version")),
        };
    const seconds = Number(data.get("duration"));
    const files = preview === "attachment",
        git = preview === "diff";
    const permissions: Capability["permissions"] = [
        "read",
        "checkpoint",
        "submit",
    ];
    if (files) permissions.push("files");
    if (git) permissions.push("git");
    const tool = data.has("tool");
    if (tool) permissions.push("tool");
    return {
        key: words(data, "key"),
        version: Number(data.get("version")),
        name: words(data, "name"),
        inputs: git
            ? ["git"]
            : files
              ? ["document", "attachment"]
              : ["document", "candidate"],
        outputs: [git ? "patch" : preview],
        permissions,
        prerequisites: ["当前交付约定有效且已指派执行人"],
        executors: ["external", "node"],
        estimateMicros: Number(data.get("estimate") ?? 0),
        limits: {
            budgetMicros: Number(data.get("budget") ?? 0),
            maxCalls: Number(data.get("calls") ?? 0),
            maxSeconds: seconds,
            maxParallel: 1,
            retries: Number(data.get("retries")),
        },
        interruptible: false,
        reversible: false,
        checkpoint: git ? "patch" : files ? "file" : "snapshot",
        unit: git ? "file" : preview,
        dependencies: git ? ["git"] : [],
        verification: words(data, "verification"),
        preview: preview as keyof typeof formats,
        metering: tool ? "gateway" : "free",
        lookup: tool ? "byOperation" : "manual",
    };
}
function CapabilityFields() {
    const [hosted, setHosted] = useState(false);
    const [tool, setTool] = useState(false);
    return (
        <>
            <label>
                交付形式
                <select
                    name="preview"
                    onChange={(e) => setHosted(e.target.value === "hosted")}
                >
                    {Object.entries(formats).map(([key, label]) => (
                        <option value={key} key={key}>
                            {label}
                        </option>
                    ))}
                    <option value="hosted">站内 Git 补丁</option>
                </select>
            </label>

            {hosted ? (
                <p>
                    {softwareCapability.name} · omp / Codex ·
                    每次运行只需批准一次免费模型授权，可在委托的次数上限内调用。L1
                    / L2 文件写入逐个确认；L3 / L4
                    按约定自检，最多修正两次。推送分支和创建 PR 须分别审批。
                </p>
            ) : (
                <label>
                    能力名称
                    <input
                        name="name"
                        required
                        maxLength={100}
                        placeholder="例如：交付说明校对"
                    />
                </label>
            )}
            <div key={String(hosted)} className="exec-pair">
                <label>
                    稳定标识
                    <input
                        name="key"
                        required
                        pattern="[a-z][a-z0-9_\-]*(\.[a-z][a-z0-9_\-]*)*"
                        defaultValue={hosted ? softwareCapability.key : ""}
                        maxLength={100}
                        placeholder="team.proofread"
                    />
                </label>
                <label>
                    版本
                    <input
                        name="version"
                        type="number"
                        required
                        min={1}
                        max={2147483647}
                        defaultValue={hosted ? softwareCapability.version : 1}
                    />
                </label>
            </div>
            {hosted ? (
                <p className="meta">
                    {softwareCapability.verification}
                    。登记不授权运行，已登记或停用的版本不可覆盖。
                </p>
            ) : (
                <>
                    {" "}
                    <label>
                        核验办法
                        <textarea
                            name="verification"
                            required
                            maxLength={10000}
                            placeholder="说明如何独立检查提交结果"
                        />
                    </label>
                    <div className="exec-pair">
                        <label>
                            最长用时（秒）
                            <input
                                name="duration"
                                type="number"
                                required
                                min={1}
                                max={86400}
                                defaultValue={1800}
                            />
                        </label>
                        <label>
                            最多重试次数
                            <input
                                name="retries"
                                type="number"
                                required
                                min={0}
                                max={5}
                                defaultValue={1}
                            />
                        </label>
                    </div>
                    <label className="check">
                        <input
                            type="checkbox"
                            name="tool"
                            checked={tool}
                            onChange={(event) => setTool(event.target.checked)}
                        />
                        登记计量工具声明（暂不可派发）
                    </label>
                    {tool && (
                        <>
                            <label>
                                单次估价（微单位）
                                <input
                                    type="number"
                                    required
                                    name="estimate"
                                    min={0}
                                    max={1000000000000}
                                />
                            </label>
                            <label>
                                行动费用硬上限（微单位）
                                <input
                                    type="number"
                                    required
                                    name="budget"
                                    min={0}
                                    max={1000000000000}
                                />
                            </label>
                            <label>
                                最多调用次数
                                <input
                                    type="number"
                                    required
                                    name="calls"
                                    min={1}
                                    max={1000}
                                />
                            </label>
                            <p>
                                费用上限不得低于估价；零表示明确零报价，不代表未知。登记不授予付款权限。
                            </p>
                        </>
                    )}
                    <p className="meta">
                        {tool
                            ? "未接入受控适配器时，不能通过团队方法派发工具。"
                            : "仅用于免费、非 AI 执行。"}
                        登记后本版本不可改写；变更请登记新版本。
                    </p>
                </>
            )}
        </>
    );
}
function forNode(c: ExecutionDirectory["capabilities"][number]) {
    return (
        !c.disabled &&
        c.definition.executors.some((k) => k === "external" || k === "node")
    );
}
function ExecutorFields({
    workspace,
    directory,
}: {
    workspace: Workspace;
    directory: ExecutionDirectory;
}) {
    const [kind, selectKind] = useState("node");
    return (
        <>
            <label>
                执行身份名称
                <input
                    name="name"
                    maxLength={120}
                    required
                    placeholder="例如：工作室校对机"
                />
            </label>
            <label>
                接入方式
                <select
                    name="kind"
                    value={kind}
                    onChange={(e) => selectKind(e.target.value)}
                >
                    <option value="node">私有节点</option>
                    <option value="external">外部 API / MCP</option>
                </select>
            </label>
            <label>
                可见范围
                <select name="project">
                    <option value="">仅空间直属事项</option>
                    {workspace.projects.map((p) => (
                        <option key={p.id} value={p.id}>
                            {p.name}
                        </option>
                    ))}
                </select>
            </label>
            <label>
                允许使用的能力
                <select key={kind} name="capability" required>
                    {directory.capabilities
                        .filter(forNode)
                        .filter(({ definition }) =>
                            definition.executors.some((k) => k === kind),
                        )
                        .map(({ id, definition: d }) => (
                            <option key={id} value={id}>
                                {d.name} · v{d.version}
                            </option>
                        ))}
                </select>
            </label>
            <label>
                凭据有效期（天）
                <input
                    name="days"
                    type="number"
                    min={1}
                    max={365}
                    defaultValue={30}
                    required
                />
            </label>
            <p className="meta">
                凭据只显示一次。仅可查看明确指派的行动，不能替人签署。撤销后不再接受领取与续租。
            </p>
        </>
    );
}
function Directory({ workspace }: { workspace: Workspace }) {
    const path = "/workspaces/" + workspace.id + "/execution";
    const load = useRead(path, executionDirectory, planningScope(workspace));
    const [duplicate, setDuplicate] = useState(false);
    const [sheet, show] = useState<Sheet>();
    const [issued, issue] = useState<string | null>();
    const [start, setStart] = useState(0);
    const submit = useIntent();
    function close() {
        show(undefined);
        issue(undefined);
        setDuplicate(false);
    }
    return (
        <>
            <ReadResult load={load}>
                {(directory) => {
                    const { canManage, nodes, capabilities } = directory;
                    async function act(form: FormData) {
                        if (!sheet) return;
                        if (sheet.kind === "disable")
                            await submit(sheet.path, {}, receipt);
                        else if (
                            sheet.kind === "capability" ||
                            sheet.kind === "studio"
                        ) {
                            const capability =
                                sheet.kind === "studio"
                                    ? studioCapability
                                    : capabilityInput(form);
                            const duplicateVersion = capabilities.some(
                                ({ definition }) =>
                                    definition.key === capability.key &&
                                    definition.version === capability.version,
                            );
                            setDuplicate(duplicateVersion);
                            if (duplicateVersion) return;
                            await submit(
                                path + "/capabilities",
                                { capability },
                                receipt,
                            );
                        } else {
                            const { definition } = capabilities.find(
                                (c) => c.id === form.get("capability"),
                            )!;
                            const result = await submit(
                                path + "/nodes",
                                {
                                    name: words(form, "name"),
                                    projectId: words(form, "project") || null,
                                    kind: words(form, "kind"),
                                    capabilities: [
                                        {
                                            key: definition.key,
                                            version: definition.version,
                                        },
                                    ],
                                    expiresAt: new Date(
                                        start +
                                            Number(form.get("days")) * 86400000,
                                    ).toISOString(),
                                },
                                nodeRegistration,
                            );
                            issue(result.token);
                        }
                        show(undefined);
                        load.reload();
                    }
                    return (
                        <div className="stack execution-pane">
                            <div>
                                <div className="line">
                                    <strong>
                                        <Boxes aria-hidden /> 登记能力
                                    </strong>
                                    {canManage && (
                                        <button
                                            onClick={() =>
                                                show({ kind: "capability" })
                                            }
                                        >
                                            新增能力
                                        </button>
                                    )}
                                    {canManage &&
                                        !capabilities.some(
                                            ({ definition }) =>
                                                definition.key ===
                                                studioCapability.key,
                                        ) && (
                                            <button
                                                onClick={() =>
                                                    show({ kind: "studio" })
                                                }
                                            >
                                                登记分镜能力
                                            </button>
                                        )}
                                </div>
                                {!capabilities.length && (
                                    <p className="meta">
                                        先定义接收的成果和核验办法，再分配执行身份。
                                    </p>
                                )}
                                {capabilities.map(
                                    ({ id, definition: d, disabled }) => (
                                        <div className="line" key={id}>
                                            <div>
                                                <strong>
                                                    {d.name} · v{d.version}
                                                </strong>
                                                <p className="meta">
                                                    {d.key} ·{" "}
                                                    {d.limits.maxSeconds} 秒 ·{" "}
                                                    {d.verification}
                                                    {d.permissions.includes(
                                                        "tool",
                                                    ) &&
                                                        " · 单次估价 " +
                                                            d.estimateMicros +
                                                            " 微单位 · 最多 " +
                                                            d.limits.maxCalls +
                                                            " 次 · 上限 " +
                                                            d.limits
                                                                .budgetMicros +
                                                            " 微单位"}
                                                </p>
                                            </div>
                                            {disabled ? (
                                                <span>已停用</span>
                                            ) : (
                                                canManage && (
                                                    <button
                                                        onClick={() =>
                                                            show({
                                                                kind: "disable",
                                                                path:
                                                                    path +
                                                                    "/capabilities/" +
                                                                    id +
                                                                    "/disable",
                                                                name:
                                                                    d.name +
                                                                    " v" +
                                                                    d.version,
                                                            })
                                                        }
                                                    >
                                                        停用能力
                                                    </button>
                                                )
                                            )}
                                        </div>
                                    ),
                                )}
                            </div>
                            <div>
                                <div className="line">
                                    <strong>
                                        <KeyRound aria-hidden /> 执行身份
                                    </strong>
                                    {canManage && (
                                        <button
                                            disabled={
                                                !capabilities.some(forNode)
                                            }
                                            onClick={() => {
                                                setStart(Date.now());
                                                show({ kind: "node" });
                                            }}
                                        >
                                            登记执行身份
                                        </button>
                                    )}
                                </div>
                                {capabilities.some(
                                    (c) =>
                                        !c.disabled &&
                                        c.definition.key ===
                                            studioCapability.key,
                                ) && (
                                    <p className="meta">
                                        分镜工作室仅支持私有节点。登记执行身份时选择事项所在项目和分镜能力。派发后在节点执行：
                                        <code>
                                            {
                                                "./studio <连接文件绝对路径> <行动编号>"
                                            }
                                        </code>
                                        。源码使用{" "}
                                        <code>node scripts/studio/run.ts</code>{" "}
                                        和相同参数。
                                    </p>
                                )}
                                {!nodes.length && (
                                    <p className="meta">
                                        尚未登记私有节点或外部执行者。
                                    </p>
                                )}
                                {nodes.map((n) => (
                                    <div className="line" key={n.id}>
                                        <div>
                                            <strong>{nodeLabel(n)}</strong>
                                            <p className="meta">
                                                {n.projectId
                                                    ? (workspace.projects.find(
                                                          (p) =>
                                                              p.id ===
                                                              n.projectId,
                                                      )?.name ?? "受限项目")
                                                    : "空间直属"}{" "}
                                                · {when(n.expiresAt)} 到期
                                            </p>
                                        </div>
                                        {n.disabled && !n.revoked && (
                                            <span>
                                                {Date.parse(n.expiresAt) <=
                                                Date.now()
                                                    ? "已过期"
                                                    : "暂不可用 · 请核对签发人权限"}
                                            </span>
                                        )}
                                        {n.revoked ? (
                                            <span>已撤销</span>
                                        ) : (
                                            canManage && (
                                                <button
                                                    onClick={() =>
                                                        show({
                                                            kind: "disable",
                                                            path:
                                                                path +
                                                                "/nodes/" +
                                                                n.id +
                                                                "/disable",
                                                            name: nodeLabel(n),
                                                        })
                                                    }
                                                >
                                                    撤销凭据
                                                </button>
                                            )
                                        )}
                                    </div>
                                ))}
                            </div>
                            {sheet && (
                                <Dialog
                                    title={
                                        sheet.kind === "studio"
                                            ? "登记分镜能力"
                                            : sheet.kind === "capability"
                                              ? "登记新能力"
                                              : sheet.kind === "node"
                                                ? "登记执行身份"
                                                : "确认停用"
                                    }
                                    onClose={close}
                                >
                                    <Form
                                        submit={
                                            sheet.kind === "studio"
                                                ? "确认登记"
                                                : sheet.kind === "capability"
                                                  ? "登记能力"
                                                  : sheet.kind === "node"
                                                    ? "签发凭据"
                                                    : "确认停用"
                                        }
                                        danger={sheet.kind === "disable"}
                                        onSubmit={act}
                                    >
                                        {sheet.kind === "studio" ? (
                                            <>
                                                <strong>
                                                    {studioCapability.name} ·
                                                    studio.ffmpeg@1
                                                </strong>
                                                <p>
                                                    {studioCapability.prerequisites.join(
                                                        "。",
                                                    )}
                                                    。
                                                </p>
                                                <p>
                                                    读取事项附件、回写检查点与成片。费用上限
                                                    0，不自动重试。登记后需另行签发私有节点凭据。
                                                </p>
                                                <p className="meta">
                                                    {
                                                        studioCapability.verification
                                                    }
                                                </p>
                                            </>
                                        ) : sheet.kind === "disable" ? (
                                            <p>
                                                停用「{sheet.name}
                                                」将拒绝后续执行。已发送的材料无法收回。
                                            </p>
                                        ) : sheet.kind === "node" ? (
                                            <ExecutorFields
                                                workspace={workspace}
                                                directory={directory}
                                            />
                                        ) : (
                                            <>
                                                <CapabilityFields />
                                                {duplicate && (
                                                    <Notice>
                                                        该版本已登记或停用，请使用新版本。
                                                    </Notice>
                                                )}
                                            </>
                                        )}
                                    </Form>
                                </Dialog>
                            )}
                        </div>
                    );
                }}
            </ReadResult>
            {issued !== undefined && (
                <Dialog title="执行身份已登记" onClose={close}>
                    {issued ? (
                        <div className="stack">
                            <p>请立即安全保存。关闭后无法再次查看。</p>
                            <label>
                                一次性显示的凭据
                                <textarea
                                    autoComplete="off"
                                    rows={3}
                                    readOnly
                                    value={issued}
                                    onFocus={(e) => e.currentTarget.select()}
                                />
                            </label>
                            <button className="primary" onClick={close}>
                                已安全保存
                            </button>
                        </div>
                    ) : (
                        <Notice>
                            签发已成功，原凭据无法再次显示。若未保存，请撤销后重新登记。
                        </Notice>
                    )}
                </Dialog>
            )}
        </>
    );
}
export function ExecutorSettings({ workspace }: { workspace: Workspace }) {
    const [open, setOpen] = useState(false);
    return (
        <details
            className="section"
            onToggle={(e) => {
                if (e.target === e.currentTarget) setOpen(e.currentTarget.open);
            }}
        >
            <summary>执行能力与节点</summary>
            {open && (
                <Directory
                    key={planningScope(workspace)}
                    workspace={workspace}
                />
            )}
        </details>
    );
}
