import { useState } from "react";
import { accountView, type OrderView } from "../../../shared/accounts.ts";
import { id, type Workspace } from "../../../shared/identity.ts";
import { receipt } from "../../../shared/items.ts";
import { useIntent } from "../operations.ts";
import { planningScope, ReadResult, useRead } from "../planning/read.tsx";
import { Form, Notice } from "../ui.tsx";

const states = {
    reserved: "已预留，尚未发出",
    sent: "已交给出口",
    unknown: "结果未知 · 冻结中",
    released: "已释放",
    settled: "已结算",
};
const cost = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });
function Resolve({
    order,
    root,
    refresh,
}: {
    order: OrderView;
    root: string;
    refresh: () => void;
}) {
    const submit = useIntent();
    const reserved = order.state === "reserved";
    const [noCharge, setNoCharge] = useState(false);
    const release = reserved || noCharge;
    return (
        <details>
            <summary>{reserved ? "释放未发出的预留" : "登记原单结果"}</summary>
            <p className="meta">
                {reserved
                    ? "确认原操作尚未发出且未收费。释放后此订单不能再发出。"
                    : "先向上游核对原操作编号。请勿再次下单。"}
                只记录核对依据，不填密钥或原始内容。
            </p>
            <Form
                submit={reserved ? "确认释放预留" : "确认核对结果"}
                onSubmit={async (data) => {
                    await submit(
                        root + "/resolutions",
                        {
                            orderId: order.id,
                            revision: order.revision,
                            resolution: release ? "released" : "settled",
                            actualMicros: release
                                ? 0
                                : Number(data.get("actual")),
                            proof: String(data.get("proof")),
                        },
                        receipt,
                    );
                    refresh();
                }}
            >
                {!reserved && (
                    <label>
                        上游答复
                        <select
                            value={release ? "no" : "yes"}
                            onChange={(e) =>
                                setNoCharge(e.target.value === "no")
                            }
                        >
                            <option value="yes">已结算</option>
                            <option value="no">确认未收费</option>
                        </select>
                    </label>
                )}
                {!release && (
                    <label>
                        实收（微美元）
                        <input
                            type="number"
                            required
                            min={0}
                            max={order.reservedMicros}
                            name="actual"
                        />
                    </label>
                )}
                <label>
                    核对依据
                    <input
                        required
                        maxLength={4096}
                        name="proof"
                        autoComplete="off"
                    />
                </label>
            </Form>
        </details>
    );
}
function Account({
    workspace,
    projectId,
}: {
    workspace: Workspace;
    projectId: string | null;
}) {
    const root = `/workspaces/${workspace.id}/metering`;
    const [operation, setOperation] = useState("");
    const [notice, say] = useState("");
    const submit = useIntent();
    const query = new URLSearchParams();
    if (projectId) query.set("projectId", projectId);
    if (operation) query.set("operationId", operation);
    const load = useRead(
        root + (query.size ? "?" + query : ""),
        accountView,
        planningScope(workspace),
    );
    return (
        <div className="stack">
            <ReadResult load={load}>
                {(account) => (
                    <>
                        {account.blocked && (
                            <Notice>
                                付费通道已冻结。请由实例管理员核对旧库和独立流水。人工工作不受影响。
                            </Notice>
                        )}
                        {account.needsConfirmation && (
                            <Notice>
                                恢复前的上限已失效，请核对历史费用后重新设定。
                            </Notice>
                        )}
                        <div className="row wrap">
                            <strong>
                                剩余 {cost.format(account.remainingMicros)}{" "}
                                微美元
                            </strong>
                            <button
                                type="button"
                                className="quiet"
                                onClick={load.reload}
                            >
                                刷新账目
                            </button>
                        </div>
                        <p className="meta">
                            已用 {cost.format(account.settledMicros)} · 预留{" "}
                            {cost.format(account.reservedMicros)} · 冻结{" "}
                            {cost.format(account.frozenMicros)}
                        </p>
                        <Form
                            submit="保存支出上限"
                            onSubmit={async (data) => {
                                await submit(
                                    root + "/budgets",
                                    {
                                        projectId,
                                        revision: account.revision,
                                        limitMicros: Number(data.get("limit")),
                                    },
                                    receipt,
                                );
                                say("已保存。此上限不会批准任何调用。");
                                load.reload();
                            }}
                        >
                            <label>
                                累计支出上限（微美元）
                                <input
                                    name="limit"
                                    type="number"
                                    required
                                    min={0}
                                    max={1e12}
                                    step={1}
                                    defaultValue={account.limitMicros}
                                />
                            </label>
                        </Form>
                        {notice && <p role="status">{notice}</p>}
                        <h3>{projectId ? "项目订单" : "空间直属订单"}</h3>
                        <Form
                            submit="核对原单"
                            onSubmit={async (data) => {
                                const value = String(
                                    data.get("operation"),
                                ).trim();
                                if (value && !id.safeParse(value).success)
                                    throw new Error("请输入完整的操作编号");
                                setOperation(value);
                                load.reload();
                            }}
                        >
                            <label>
                                原操作编号
                                <input
                                    name="operation"
                                    defaultValue={operation}
                                    placeholder="留空查看最近 50 笔"
                                    autoComplete="off"
                                />
                            </label>
                        </Form>
                        {!account.orders.length && (
                            <p className="meta">
                                {operation
                                    ? "未找到可查看的原单，请核对范围，勿重复提交。"
                                    : "暂无可查看的订单。"}
                            </p>
                        )}
                        {account.orders.map((order) => (
                            <section key={order.id} className="stack section">
                                <div className="row wrap">
                                    <strong>
                                        {order.kind === "model"
                                            ? "模型"
                                            : "工具"}{" "}
                                        · {states[order.state]}
                                    </strong>
                                    <span>
                                        {cost.format(
                                            order.actualMicros ??
                                                order.reservedMicros,
                                        )}{" "}
                                        微美元
                                    </span>
                                </div>
                                <p className="meta">
                                    {order.recovered ? "旧库核对 · " : ""}
                                    {new Date(order.updatedAt).toLocaleString(
                                        "zh-CN",
                                    )}
                                </p>
                                {order.usage && (
                                    <p className="meta">
                                        输入{" "}
                                        {cost.format(order.usage.inputTokens)} ·
                                        输出{" "}
                                        {cost.format(order.usage.outputTokens)}{" "}
                                        词元
                                    </p>
                                )}
                                <p className="exec-text">
                                    原操作 {order.operationId}
                                </p>
                                {(order.state === "unknown" ||
                                    order.state === "reserved") && (
                                    <Resolve
                                        key={order.revision}
                                        order={order}
                                        root={root}
                                        refresh={load.reload}
                                    />
                                )}
                            </section>
                        ))}
                    </>
                )}
            </ReadResult>
        </div>
    );
}
export function BudgetSettings({ workspace }: { workspace: Workspace }) {
    const [open, setOpen] = useState(false);
    const [scope, select] = useState("");
    const projectId =
        workspace.projects.find((p) => p.id === scope)?.id ?? null;
    return (
        <details
            className="section"
            onToggle={(e) => {
                if (e.currentTarget === e.target) setOpen(e.currentTarget.open);
            }}
        >
            <summary>预算与订单</summary>
            {open && (
                <div className="stack">
                    <p className="meta">
                        1 美元 = 1,000,000
                        微美元。空间总额包含全部项目；项目、空间和行动同时受限，零表示不允许付费。
                    </p>
                    <label>
                        预算范围
                        <select
                            value={projectId ?? ""}
                            onChange={(e) => select(e.target.value)}
                        >
                            <option value="">空间总额</option>
                            {workspace.projects.map((p) => (
                                <option value={p.id} key={p.id}>
                                    {p.name}
                                </option>
                            ))}
                        </select>
                    </label>
                    <Account
                        key={planningScope(workspace) + ":" + projectId}
                        workspace={workspace}
                        projectId={projectId}
                    />
                </div>
            )}
        </details>
    );
}
