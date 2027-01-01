import { documentSummary } from "../../../shared/documents.ts";
import { receipt, type ItemDetail } from "../../../shared/items.ts";
import type {
    ActionView,
    ExecutionDirectory,
} from "../../../shared/execution.ts";
import { methodChannel, type Method } from "../../../shared/methods.ts";
import { useIntent } from "../operations.ts";
import { Dialog, Form } from "../ui.tsx";
import { useRead, ReadResult } from "../planning/read.tsx";

const summaries = documentSummary.array();
type Operation = {
    path: string;
    recheck: () => Promise<void>;
    done: (message: string) => void;
};
export function MethodDraft({
    item,
    directory,
    members,
    path,
    previous,
    methods,
    close,
    done,
    recheck,
}: Operation & {
    item: ItemDetail;
    directory: ExecutionDirectory;
    members: Method["contributors"];
    previous?: Method;
    methods: Method[];
    close: () => void;
}) {
    const submit = useIntent(recheck);
    const docs = useRead(
        "/workspaces/" + item.workspaceId + "/documents",
        summaries,
        item.id,
    );
    const version = (previous?.version ?? 0) + 1;
    const options = directory.capabilities.filter(
        (c) => !c.disabled && methodChannel(c.definition),
    );
    return (
        <Dialog title={"提交方法 v" + version} onClose={close}>
            <ReadResult load={docs}>
                {(rows) => {
                    const sources = rows.filter(
                        (d) =>
                            !d.private &&
                            d.projectId === item.projectId &&
                            (previous
                                ? previous.documentId === d.id
                                : !methods.some((m) => m.documentId === d.id)),
                    );
                    if (!sources.length)
                        return (
                            <p>
                                每份团队文档对应一套方法。请先在同一范围创建文档，或选择已有方法提交新版。
                            </p>
                        );
                    if (!options.length)
                        return (
                            <p>
                                请先在空间设置的“执行能力与节点”登记可交付的能力。
                            </p>
                        );
                    return (
                        <Form
                            submit="提交核准"
                            onSubmit={async (data) => {
                                const source = sources.find(
                                    (s) => s.id === data.get("source"),
                                )!;
                                await submit(
                                    path,
                                    {
                                        documentId: source.id,
                                        sourceRevision: source.revision,
                                        version,
                                        capabilityId: data.get("capability"),
                                        contributorIds:
                                            data.getAll("contributors"),
                                        scope: data.get("scope"),
                                        instructions: data.get("instructions"),
                                    },
                                    receipt,
                                );
                                done(
                                    "已提交方法 v" +
                                        version +
                                        "，等待空间负责人核准。",
                                );
                            }}
                        >
                            <p>
                                你将作为此版本的维护人。方法对同一范围的团队成员可见；只填写可交给执行者的步骤。
                            </p>
                            <label>
                                方法来源
                                <select
                                    name="source"
                                    required
                                    defaultValue={previous?.documentId ?? ""}
                                >
                                    <option value="">选择团队文档</option>
                                    {sources.map((d) => (
                                        <option key={d.id} value={d.id}>
                                            {d.title} · 修订 {d.revision}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <label>
                                绑定能力
                                <select
                                    required
                                    name="capability"
                                    defaultValue={
                                        options.some(
                                            (c) =>
                                                c.id === previous?.capabilityId,
                                        )
                                            ? previous?.capabilityId
                                            : ""
                                    }
                                >
                                    <option value="">选择具体版本</option>
                                    {options.map((c) => (
                                        <option key={c.id} value={c.id}>
                                            {c.definition.name} ·{" "}
                                            {c.definition.key} v
                                            {c.definition.version}
                                            {methodChannel(c.definition) ===
                                                "model" &&
                                                " · 仅供维护，不可派发"}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <label>
                                适用范围
                                <input
                                    name="scope"
                                    required
                                    maxLength={500}
                                    defaultValue={previous?.scope}
                                />
                            </label>
                            <label>
                                方法步骤
                                <textarea
                                    name="instructions"
                                    required
                                    maxLength={6000}
                                    defaultValue={previous?.instructions}
                                    rows={5}
                                />
                            </label>
                            <fieldset>
                                <legend>贡献者（可多选）</legend>
                                {members.map((m) => (
                                    <label key={m.id} className="check">
                                        <input
                                            name="contributors"
                                            type="checkbox"
                                            value={m.id}
                                            defaultChecked={previous?.contributors.some(
                                                (c) => c.id === m.id,
                                            )}
                                        />
                                        {m.handle}
                                    </label>
                                ))}
                            </fieldset>
                        </Form>
                    );
                }}
            </ReadResult>
        </Dialog>
    );
}
export function MethodFeedback({
    method,
    actions,
    path,
    recheck,
    done,
}: Operation & { method: Method; actions: ActionView[] }) {
    const submit = useIntent(recheck);
    return (
        <>
            {actions.map((action) => {
                const plan = action.plan;
                if (!plan || plan.shadow || plan.method?.id !== method.id)
                    return null;
                return action.runs.map((run) => {
                    if (
                        !["submitted", "failed"].includes(run.state) ||
                        method.feedback.some((f) => f.runId === run.id)
                    )
                        return null;
                    return (
                        <details key={run.id}>
                            <summary>
                                记录反馈 · {plan.title} · 尝试 {run.generation}
                            </summary>
                            <Form
                                submit="保存质量反馈"
                                onSubmit={async (data) => {
                                    await submit(
                                        path + "/feedback",
                                        {
                                            runId: run.id,
                                            revision: run.revision,
                                            verdict: data.get("verdict"),
                                            evidence: data.get("evidence"),
                                        },
                                        receipt,
                                    );
                                    done(
                                        "已记录此尝试的质量反馈，不替代验收。",
                                    );
                                }}
                            >
                                <label>
                                    实际结果
                                    <select
                                        required
                                        name="verdict"
                                        defaultValue=""
                                    >
                                        <option value="">选择判断</option>
                                        {run.state === "submitted" && (
                                            <option value="useful">有用</option>
                                        )}
                                        <option value="rework">需要返工</option>
                                    </select>
                                </label>
                                <label>
                                    核对依据
                                    <textarea
                                        name="evidence"
                                        required
                                        maxLength={2000}
                                    />
                                </label>
                                <p className="meta">
                                    记录后不能改写，同一范围的团队成员可见，不会签署或采纳成果。
                                </p>
                            </Form>
                        </details>
                    );
                });
            })}
        </>
    );
}
