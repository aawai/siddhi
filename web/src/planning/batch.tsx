import { useLayoutEffect, useRef, useState } from "react";
import type {
    Milestones,
    QueueItem,
    PlanChange,
} from "../../../shared/planning.ts";
import { receipt, type Receipt } from "../../../shared/items.ts";
import { ApiError, message } from "../api.ts";
import { Form, Dialog } from "../ui.tsx";
import { useLogin } from "../identity/session.tsx";
import { uuid } from "../uuid.ts";
import { Fields, planValues } from "./fields.tsx";

export type PendingPlan = {
    readonly title: string;
    readonly projectId: string | null;
    readonly itemId: string;
    readonly denied?: boolean;
    readonly body: Readonly<PlanChange>;
};
type Result = { command: PendingPlan } & (
    | { receipt: Receipt }
    | { error: string; uncertain: boolean; denied?: boolean }
);
type Field =
    | keyof Exclude<PlanChange["change"], { archived: boolean }>
    | "archived";
export function Batch({
    items,
    milestones,
    projects,
    archived,
    pending,
    remember,
    close,
}: {
    items: QueueItem[];
    milestones: Milestones;
    projects: ReadonlyMap<string, string>;
    archived: boolean;
    pending?: PendingPlan[];
    remember: (command: PendingPlan, uncertain: boolean) => void;
    close: (changed: boolean) => void;
}) {
    const { api } = useLogin();
    const active = useRef(false);
    // A running loop keeps its original item revisions, not stale grants.
    const grants = useRef(projects);
    useLayoutEffect(() => {
        grants.current = projects;
    }, [projects]);
    useLayoutEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
        };
    }, [api]);
    const [field, setField] = useState<Field>(
        archived ? "archived" : "priority",
    );
    const [results, setResults] = useState<Result[] | undefined>(() =>
        pending?.map((command) => ({
            command,
            denied: command.denied,
            uncertain: true,
            error: "未收到保存回执。",
        })),
    );
    const [retrying, setRetrying] = useState(false);
    const [completed, setCompleted] = useState(0);
    const sameProject = items.every(
        (item) => item.projectId === items[0].projectId,
    );
    const action =
        field !== "archived" ? "应用更改" : archived ? "找回事项" : "归档事项";
    async function submit(
        command: PendingPlan,
        retryingUnknown = false,
    ): Promise<Result> {
        const { projectId, itemId, body } = command;
        if (projectId && !grants.current.has(projectId))
            return {
                command,
                error: "无项目权限，未提交。",
                denied: true,
                uncertain: retryingUnknown,
            };
        // Keep the exact request before dispatch, even if navigation interrupts the response.
        remember(command, true);
        try {
            const result = await api.post(
                "/items/" + itemId + "/planning",
                body,
                receipt,
            );
            remember(command, false);
            return { command, receipt: result };
        } catch (e) {
            if (!(e instanceof ApiError) || e.status >= 500 || e.status === 408)
                return {
                    command,
                    error: message(e),
                    uncertain: true,
                    denied: command.denied,
                };
            const denied = [401, 403, 404].includes(e.status);
            const uncertain = retryingUnknown && denied;
            // A denied retry says nothing about whether the earlier write committed.
            remember(
                uncertain ? { ...command, denied: true } : command,
                uncertain,
            );
            if (
                e.status === 401 ||
                e.code === "ACCOUNT_CHANGED" ||
                e.code === "EPOCH_CHANGED"
            )
                active.current = false;
            return {
                command,
                denied,
                uncertain,
                error: message(e),
            };
        }
    }
    async function retry(command: PendingPlan, index: number) {
        setRetrying(true);
        const result = await submit(command, true);
        if (!active.current) return;
        setResults((rows) => rows?.with(index, result));
        setRetrying(false);
    }
    async function apply(data: FormData) {
        const values = planValues(data);
        const change: PlanChange["change"] =
            field === "archived"
                ? { archived: !archived }
                : { [field]: values[field] };
        const rows: Result[] = [];
        for (const { id, title, revision, projectId } of items) {
            if (!active.current) return;
            rows.push(
                await submit({
                    title,
                    projectId,
                    itemId: id,
                    body: { revision, change, operationId: uuid() },
                }),
            );
            if (!active.current) return;
            setCompleted(rows.length);
        }
        setResults(rows);
    }
    return (
        <Dialog
            title={results ? "处理回执" : "批量操作"}
            onClose={() => {
                if (!retrying) close(Boolean(results));
            }}
        >
            {results ? (
                <div className="stack">
                    <p role="status">
                        已成功{" "}
                        {results.filter((row) => "receipt" in row).length} /{" "}
                        {results.length} 项
                    </p>
                    <ol className="plan-results">
                        {results.map((row, index) => {
                            const { command } = row;
                            const hidden =
                                (command.projectId &&
                                    !projects.has(command.projectId)) ||
                                ("denied" in row && row.denied);
                            if (hidden)
                                return (
                                    <li key={command.body.operationId}>
                                        受限事项 ·{" "}
                                        {"receipt" in row
                                            ? "已保存"
                                            : row.uncertain
                                              ? "结果未知"
                                              : "未保存"}
                                        {"denied" in row &&
                                            row.denied &&
                                            row.uncertain &&
                                            (!command.projectId ||
                                                projects.has(
                                                    command.projectId,
                                                )) && (
                                                <div>
                                                    <button
                                                        type="button"
                                                        disabled={retrying}
                                                        onClick={() =>
                                                            void retry(
                                                                {
                                                                    ...command,
                                                                    denied: true,
                                                                },
                                                                index,
                                                            )
                                                        }
                                                    >
                                                        核对权限并重试原操作
                                                    </button>
                                                </div>
                                            )}
                                    </li>
                                );
                            return (
                                <li key={command.body.operationId}>
                                    {command.title}
                                    {"receipt" in row ? (
                                        <details>
                                            <summary>
                                                已保存 · 修订{" "}
                                                {row.receipt.revision}
                                            </summary>
                                            <span className="meta">
                                                操作编号{" "}
                                                {row.receipt.operationId}
                                            </span>
                                        </details>
                                    ) : (
                                        <>
                                            <p className="notice">
                                                {row.uncertain && "结果未知。"}
                                                {row.error}
                                            </p>
                                            {row.uncertain && (
                                                <div className="stack">
                                                    <span className="meta">
                                                        操作编号{" "}
                                                        {
                                                            command.body
                                                                .operationId
                                                        }{" "}
                                                        · 依据修订{" "}
                                                        {command.body.revision}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        disabled={retrying}
                                                        onClick={() =>
                                                            retry(
                                                                command,
                                                                index,
                                                            )
                                                        }
                                                    >
                                                        按原操作重试
                                                    </button>
                                                </div>
                                            )}
                                        </>
                                    )}
                                </li>
                            );
                        })}
                    </ol>
                    <button
                        type="button"
                        disabled={retrying}
                        onClick={() => close(true)}
                    >
                        返回队列
                    </button>
                </div>
            ) : (
                <Form
                    submit={action}
                    danger={field === "archived" && !archived}
                    onSubmit={apply}
                >
                    <p>
                        已选择 {items.length} 项，逐项保存。
                        {field === "archived"
                            ? "原处理状态不变。"
                            : "将覆盖所选字段，其他计划不变。"}
                    </p>
                    {!archived && (
                        <label>
                            更改内容
                            <select
                                value={field}
                                onChange={(e) =>
                                    setField(e.target.value as Field)
                                }
                            >
                                <option value="priority">优先级</option>
                                <option value="tags">标签</option>
                                <option value="dueAt">截止日期</option>
                                <option value="plannedRelease">
                                    计划交付版本
                                </option>
                                {sameProject && (
                                    <option value="milestoneId">里程碑</option>
                                )}
                                <option value="archived">归档</option>
                            </select>
                        </label>
                    )}
                    <Fields
                        only={field}
                        milestones={milestones.filter(
                            (m) =>
                                m.projectId === items[0]?.projectId &&
                                (!m.projectId || projects.has(m.projectId)),
                        )}
                    />
                    {completed > 0 && (
                        <p role="status">
                            已处理 {completed}/{items.length}
                        </p>
                    )}
                </Form>
            )}
        </Dialog>
    );
}
