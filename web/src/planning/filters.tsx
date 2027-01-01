import { useState } from "react";
import {
    queueQuery,
    type Milestones,
    type QueueQuery,
} from "../../../shared/planning.ts";
import { Dialog, Form, Notice } from "../ui.tsx";
import type { Place } from "../resource.tsx";
import { priorities, usePlanningWrite } from "./fields.tsx";

type Scope = { place: Place; milestones: Milestones };
export function Filters({
    place: { workspace, project },
    milestones,
    query,
    apply,
}: { query: QueueQuery; apply: (query: QueueQuery) => void } & Scope) {
    const [invalid, setInvalid] = useState(false);
    const [scope, setScope] = useState(project?.id ?? query.projectId ?? "");
    const titles = new Map(workspace.projects.map((p) => [p.id, p.name]));
    const options = workspace.members
        .filter((member) => !project || project.memberIds.includes(member.id))
        .map((member) => (
            <option key={member.id} value={member.id}>
                {member.handle}
            </option>
        ));
    return (
        <Form
            submit="应用筛选"
            onSubmit={async (data) => {
                const result = queueQuery.safeParse({
                    ...Object.fromEntries(
                        [...data].filter(([, v]) => v !== ""),
                    ),
                    status: query.status,
                });
                if (!result.success) {
                    setInvalid(true);
                    return;
                }
                apply(result.data);
            }}
        >
            <div className="plan-grid">
                <label>
                    排序
                    <select name="sort" defaultValue={query.sort ?? "updated"}>
                        <option value="updated">最近更新</option>
                        <option value="oldest">最早更新</option>
                        <option value="priority">优先级从高到低</option>
                        <option value="due">截止日期从近到远</option>
                        <option value="title">标题</option>
                    </select>
                </label>
                {!project && (
                    <label>
                        项目
                        <select
                            name="projectId"
                            value={scope}
                            onChange={(e) => setScope(e.target.value)}
                        >
                            <option value="">全部项目与空间</option>
                            <option value="none">直属空间</option>
                            {workspace.projects.map((p) => (
                                <option key={p.id} value={p.id}>
                                    {p.name}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
                <label>
                    负责人
                    <select name="ownerId" defaultValue={query.ownerId}>
                        <option value="">不限</option>
                        {options}
                    </select>
                </label>
                <label>
                    执行者
                    <select name="assigneeId" defaultValue={query.assigneeId}>
                        <option value="">不限</option>
                        <option value="none">未指派</option>
                        {options}
                    </select>
                </label>
                <label>
                    优先级
                    <select name="priority" defaultValue={query.priority}>
                        <option value="">不限</option>
                        {priorities.map((name, index) => (
                            <option key={name} value={index}>
                                {name}
                            </option>
                        ))}
                    </select>
                </label>
                <label>
                    标签
                    <input
                        name="tag"
                        maxLength={120}
                        defaultValue={query.tag}
                    />
                </label>
                <label>
                    截止日期起
                    <input
                        type="date"
                        name="dueFrom"
                        defaultValue={query.dueFrom}
                    />
                </label>
                <label>
                    截止日期止
                    <input
                        type="date"
                        name="dueTo"
                        defaultValue={query.dueTo}
                    />
                </label>
                <label>
                    计划交付版本
                    <input
                        name="plannedRelease"
                        maxLength={120}
                        defaultValue={query.plannedRelease}
                    />
                </label>
                <label>
                    里程碑
                    <select
                        name="milestoneId"
                        key={scope}
                        defaultValue={query.milestoneId}
                    >
                        <option value="">不限</option>
                        {milestones
                            .filter(
                                (m) =>
                                    !scope || (m.projectId ?? "none") === scope,
                            )
                            .map((m) => (
                                <option key={m.id} value={m.id}>
                                    {!scope && m.projectId
                                        ? titles.get(m.projectId) + " · "
                                        : ""}
                                    {m.name}
                                </option>
                            ))}
                    </select>
                </label>
                <label>
                    阻塞
                    <select name="blocked" defaultValue={query.blocked}>
                        <option value="">不限</option>
                        <option value="yes">仅受阻</option>
                        <option value="no">未受阻</option>
                    </select>
                </label>
                <label>
                    归档
                    <select name="archived" defaultValue={query.archived}>
                        <option value="">未归档</option>
                        <option value="yes">我负责的已归档事项</option>
                    </select>
                </label>
            </div>
            <label className="check">
                <input
                    type="checkbox"
                    name="following"
                    value="yes"
                    defaultChecked={Boolean(query.following)}
                />
                只看我关注的
            </label>
            {invalid && <Notice>请检查标签和截止日期范围。</Notice>}
            <button type="button" onClick={() => apply({})}>
                清除全部筛选
            </button>
        </Form>
    );
}

export function MilestoneMenu({
    place: { workspace, project },
    milestones,
    close,
    refresh,
    show,
}: {
    close: () => void;
    refresh: () => void;
    show: (id: string) => void;
} & Scope) {
    const write = usePlanningWrite();
    const labels = new Map(workspace.projects.map((p) => [p.id, p.name]));
    const entries = project
        ? milestones.filter((m) => m.projectId === project.id)
        : milestones;
    return (
        <Dialog title="里程碑" onClose={close}>
            <div className="stack">
                <Form
                    submit="创建里程碑"
                    onSubmit={async (data) => {
                        await write(
                            "/workspaces/" + workspace.id + "/milestones",
                            {
                                name: data.get("name"),
                                dueAt: data.get("dueAt") || null,
                                projectId:
                                    project?.id ??
                                    (data.get("projectId") || null),
                            },
                        );
                        refresh();
                    }}
                >
                    <label>
                        里程碑名称
                        <input
                            name="name"
                            required
                            maxLength={120}
                            pattern=".*\S.*"
                        />
                    </label>
                    {!project && (
                        <label>
                            所属项目
                            <select name="projectId">
                                <option value="">直属空间</option>
                                {workspace.projects.map((p) => (
                                    <option key={p.id} value={p.id}>
                                        {p.name}
                                    </option>
                                ))}
                            </select>
                        </label>
                    )}
                    <label>
                        目标日期
                        <input type="date" name="dueAt" />
                    </label>
                </Form>
                <p className="meta">进度只统计当前可见、未归档的事项。</p>
                {entries.map((m) => (
                    <div key={m.id} className="line">
                        <div>
                            <h3>{m.name}</h3>
                            <p className="meta">
                                {m.projectId && !project
                                    ? labels.get(m.projectId) + " · "
                                    : ""}
                                {m.dueAt && m.dueAt + " · "}已完成 {m.done}/
                                {m.total}
                            </p>
                        </div>
                        <button type="button" onClick={() => show(m.id)}>
                            查看事项
                        </button>
                    </div>
                ))}
            </div>
        </Dialog>
    );
}
