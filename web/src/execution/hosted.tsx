import { useRef, useState } from "react";
import { approvalRequest } from "../../../shared/approvals.ts";
import type {
    CapabilityView,
    ExecutionDirectory,
} from "../../../shared/execution.ts";
import { gitOverview, type GitCheckout } from "../../../shared/git.ts";
import {
    canHostPatch,
    hostedOptions,
    hostedPlan,
    type HostedOptions,
    type HostedPlan,
} from "../../../shared/hosted.ts";
import { receipt, type ItemDetail } from "../../../shared/items.ts";
import { useIntent } from "../operations.ts";
import { useRead } from "../planning/read.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";
import { lines, PathFields } from "./plan.tsx";

type Props = {
    item: ItemDetail;
    done: () => void;
    recheck: () => Promise<void>;
};
const endpoint = (id: string) => "/items/" + id + "/execution/hosted";
const draft = hostedPlan.omit({ operationId: true });
const prTitle = approvalRequest.shape.parameters.options[1].shape.title;
type Plan = Omit<HostedPlan, "operationId">;

export function HostedAction({
    directory,
    ...props
}: Props & { directory: ExecutionDirectory }) {
    const capabilities = directory.capabilities.filter(
        ({ definition, disabled }) => !disabled && canHostPatch(definition),
    );
    return capabilities.length ? (
        <Availability {...props} capabilities={capabilities} />
    ) : null;
}
function Availability({
    capabilities,
    ...props
}: Props & { capabilities: CapabilityView[] }) {
    const { item } = props;
    const { value } = useRead(
        endpoint(item.id),
        hostedOptions,
        String(item.revision),
    );
    if (!value?.enabled || !value.models.length) return null;
    const available = capabilities.filter(({ definition }) =>
        value.executors.some((k) => definition.executors.includes(k)),
    );
    return available.length ? (
        <CheckoutAction {...props} capabilities={available} options={value} />
    ) : null;
}
type Available = Props & {
    capabilities: CapabilityView[];
    options: HostedOptions;
};
function CheckoutAction(props: Available) {
    const { item } = props;
    const { value } = useRead(
        "/items/" + item.id + "/git",
        gitOverview,
        String(item.revision),
    );
    const [open, show] = useState(false);
    const checkouts = value?.checkouts.filter((c) => c.paths.allow.length);
    if (!checkouts?.length) return null;
    return (
        <>
            <button type="button" onClick={() => show(true)}>
                托管代码修订
            </button>
            {open && (
                <HostedDialog
                    {...props}
                    checkouts={checkouts}
                    close={() => show(false)}
                />
            )}
        </>
    );
}
function ModelInfo({ model }: { model: HostedOptions["models"][number] }) {
    return (
        <>
            <p className="exec-text">
                {model.displayName}（{model.name}） · {model.contextTokens}{" "}
                Token 上下文
                <br />
                服务商：{model.provider}
                <br />
                来源：<bdi>{model.origin}</bdi>
            </p>
            {/^http:/i.test(model.origin) && (
                <Notice>
                    HTTP 明文传输，模型请求中的任务、代码和凭据可能泄露。
                </Notice>
            )}
        </>
    );
}
function HostedDialog({
    item,
    options,
    capabilities,
    checkouts,
    close,
    done,
    recheck,
}: Available & { checkouts: GitCheckout[]; close: () => void }) {
    const submit = useIntent(recheck);
    const [capId, choose] = useState(capabilities[0].id);
    const cap = capabilities.find((c) => c.id === capId)!.definition;
    const [checkoutId, selectCheckout] = useState("");
    const checkout = checkouts.find((c) => c.id === checkoutId);
    const [modelId, selectModel] = useState("");
    const model = options.models.find((m) => m.reference.modelId === modelId);
    const title = useRef<HTMLInputElement>(null);
    const [stage, review] = useState<Plan>();
    const [error, setError] = useState("");
    const maxCalls = Math.min(16, cap.limits.maxCalls);
    const maxSeconds = Math.min(900, cap.limits.maxSeconds);
    async function preview(data: FormData) {
        if (!checkout || !model) return;
        const allow = lines(data, "allow"),
            deny = lines(data, "deny"),
            readOnly = lines(data, "readOnly");
        const covered = (path: string, rules: string[]) =>
            rules.some(
                (r) => r === path || (r.endsWith("/") && path.startsWith(r)),
            );
        for (const path of checkout.paths.deny) {
            if (!covered(path, deny)) deny.push(path);
        }
        if (
            !allow.length ||
            allow.some((path) => !covered(path, checkout.paths.allow)) ||
            !allow.some((path) => !covered(path, deny))
        ) {
            setError("请在检出授权内指定至少一条可修改的路径。");
            return;
        }
        if (
            readOnly.some(
                (path) =>
                    path.endsWith("/") ||
                    covered(path, allow) ||
                    covered(path, deny),
            ) ||
            new Set(readOnly).size !== readOnly.length
        ) {
            setError(
                "额外只读文件必须逐个填写，不能重复，也不能位于可改或禁止路径内。",
            );
            return;
        }
        const delivery = data.get("delivery");
        if (delivery === "pull_request") {
            if (!options.writable.includes(checkout.id)) {
                setError("创建 PR 需要已授权的可写仓库和有效的目标分支。");
                return;
            }
            if (!prTitle.safeParse(data.get("title")).success) {
                setError(
                    "行动名称将用作 PR 标题，须为 1 至 250 个字符，不能含控制字符或格式字符。",
                );
                return;
            }
        }
        const result = draft.safeParse({
            revision: item.revision,
            agreementId: item.agreementId,
            capability: { key: cap.key, version: cap.version },
            title: data.get("title"),
            task: data.get("task"),
            stop: data.get("stop"),
            dependsOn: [],
            materials: [
                { type: "git", id: checkout.id, digest: checkout.digest },
            ],
            executor: data.get("executor"),
            nodeId: null,
            mode: 1,
            control: "strict",
            shadow: false,
            model: model.reference,
            limits: {
                budgetMicros: 0,
                maxSeconds: Number(data.get("duration")),
                maxCalls: Number(data.get("calls")),
                maxParallel: 1,
                retries: 0,
            },
            paths: { allow, deny },
            hosted: {
                generation: options.generation,
                readOnly,
                maxOutputTokens: Number(data.get("output")),
                delivery,
            },
        });
        if (!result.success) {
            setError(
                "名称、任务和停止条件不能为空。请核对相对路径，每组最多 100 条，不含通配符或上级目录。",
            );
            return;
        }
        setError("");
        review(result.data);
    }
    return (
        <Dialog title={stage ? "核对委托范围" : "托管代码修订"} onClose={close}>
            <div hidden={!!stage}>
                <Form submit="核对委托范围" onSubmit={preview}>
                    <label>
                        行动名称
                        <input
                            ref={title}
                            name="title"
                            required
                            maxLength={300}
                        />
                    </label>
                    <label>
                        任务说明
                        <textarea
                            name="task"
                            required
                            maxLength={10000}
                            placeholder="只填写可发送给模型的内容"
                        />
                    </label>
                    <label>
                        停止条件
                        <textarea
                            name="stop"
                            required
                            maxLength={10000}
                            defaultValue="完成所选交付即停止；遇到歧义或需要扩大范围先提问。"
                        />
                    </label>
                    <label>
                        登记能力
                        <select
                            value={capId}
                            onChange={(e) => choose(e.target.value)}
                        >
                            {capabilities.map(({ id, definition: c }) => (
                                <option value={id} key={id}>
                                    {c.name} · {c.key} v{c.version}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label>
                        执行器
                        <select
                            key={capId}
                            required
                            name="executor"
                            defaultValue=""
                        >
                            <option value="">请选择执行器</option>
                            {options.executors
                                .filter((k) => cap.executors.includes(k))
                                .map((k) => (
                                    <option value={k} key={k}>
                                        {k === "codex" ? "Codex" : "omp"}
                                    </option>
                                ))}
                        </select>
                    </label>
                    <label>
                        免费模型
                        <select
                            required
                            value={modelId}
                            onChange={(e) => selectModel(e.target.value)}
                        >
                            <option value="">请选择模型与服务商</option>
                            {options.models.map((m) => (
                                <option
                                    key={m.reference.modelId}
                                    value={m.reference.modelId}
                                >
                                    {m.provider} · {m.displayName}（{m.name}）
                                    {m.isDefault ? " · 默认" : ""}
                                </option>
                            ))}
                        </select>
                    </label>
                    {model && <ModelInfo model={model} />}
                    <label>
                        已检出的 Git 基线
                        <select
                            required
                            value={checkoutId}
                            onChange={(e) => selectCheckout(e.target.value)}
                        >
                            <option value="">请选择检出记录</option>
                            {checkouts.map((c) => (
                                <option key={c.id} value={c.id}>
                                    {c.repository} · {c.ref} ·{" "}
                                    {c.baseline.slice(0, 12)}
                                </option>
                            ))}
                        </select>
                    </label>
                    {checkout && (
                        <div className="stack" key={checkout.id}>
                            <p className="exec-text">
                                {checkout.repository} · {checkout.ref} ·{" "}
                                {checkout.baseline}
                            </p>
                            <PathFields paths={checkout.paths} />
                            <label>
                                额外只读文件
                                <textarea
                                    name="readOnly"
                                    placeholder="每行一个确切的相对文件路径"
                                />
                            </label>
                            <p className="meta">
                                只发送可改范围内的文件和列出的只读文件。检出时的禁止路径始终生效。不要包含密钥。
                            </p>
                            <label>
                                交付方式
                                <select name="delivery" defaultValue="patch">
                                    <option value="patch">只交补丁</option>
                                    {options.writable.includes(checkout.id) && (
                                        <option value="pull_request">
                                            申请推送分支并创建 PR
                                        </option>
                                    )}
                                </select>
                            </label>
                        </div>
                    )}
                    <div key={capId} className="exec-pair">
                        <label>
                            最长用时（秒）
                            <input
                                type="number"
                                name="duration"
                                required
                                min={30}
                                max={maxSeconds}
                                defaultValue={maxSeconds}
                            />
                        </label>
                        <label>
                            最多调用次数
                            <input
                                type="number"
                                name="calls"
                                required
                                min={1}
                                max={maxCalls}
                                defaultValue={maxCalls}
                            />
                        </label>
                    </div>
                    <label>
                        单次输出上限（Token）
                        <input
                            key={modelId}
                            name="output"
                            required
                            type="number"
                            min={1}
                            max={Math.min(32768, model?.contextTokens ?? 32768)}
                            defaultValue={Math.min(
                                4096,
                                Math.max(
                                    1,
                                    Math.floor(
                                        (model?.contextTokens ?? 8192) / 2,
                                    ),
                                ),
                            )}
                        />
                    </label>
                    {error && <Notice>{error}</Notice>}
                </Form>
            </div>
            {stage && checkout && model && (
                <Form
                    submit="确认委托"
                    onSubmit={async () => {
                        await submit(endpoint(item.id), stage, receipt);
                        done();
                    }}
                >
                    <strong
                        className="exec-text"
                        tabIndex={-1}
                        ref={(element) => element?.focus()}
                    >
                        {stage.title} · {cap.key} v{cap.version} ·{" "}
                        {stage.executor}
                    </strong>
                    <p>
                        交付约定 A
                        {
                            item.agreements.find(
                                (a) => a.id === stage.agreementId,
                            )?.version
                        }{" "}
                        · {cap.verification}
                    </p>
                    <p className="exec-text">{stage.task}</p>
                    <p className="exec-text">停止条件：{stage.stop}</p>
                    <ModelInfo model={model} />
                    <p>
                        最长 {stage.limits.maxSeconds} 秒 · 最多{" "}
                        {stage.limits.maxCalls} 次调用 · 每次最多{" "}
                        {stage.hosted.maxOutputTokens} Token · 不允许付费
                    </p>
                    <p className="exec-text">
                        {checkout.repository} · {checkout.ref} ·{" "}
                        {checkout.baseline}
                    </p>
                    <p className="exec-text">
                        可改：{stage.paths.allow.join("、")}；禁止：
                        {stage.paths.deny.join("、") || "其余路径"}；额外只读：
                        {stage.hosted.readOnly.join("、") || "无"}
                    </p>
                    <strong>
                        {stage.hosted.delivery === "patch"
                            ? "只交补丁"
                            : "申请推送分支并创建 PR"}
                    </strong>
                    <Notice>
                        委托不是批准。在「动作审批」中批准一次后，本次运行最多可调用免费模型{" "}
                        {stage.limits.maxCalls}{" "}
                        次，不再逐次询问。每个文件的写入都需确认。推送分支和创建
                        PR 须分别审批。已发送的材料无法收回。
                    </Notice>
                    <button
                        type="button"
                        onClick={() => {
                            review(undefined);
                            requestAnimationFrame(() => title.current?.focus());
                        }}
                    >
                        返回修改
                    </button>
                </Form>
            )}
        </Dialog>
    );
}
