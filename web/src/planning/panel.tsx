import { useState } from "react";
import type { Workspace } from "../../../shared/identity.ts";
import type { ItemDetail } from "../../../shared/items.ts";
import {
    queuePage,
    milestoneList,
    projectList,
    type ArchiveProjects,
    type QueueItem,
    type Milestones,
} from "../../../shared/planning.ts";
import { ApiError } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import type { Place } from "../resource.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";
import { Fields, planValues, priorities, usePlanningWrite } from "./fields.tsx";
import { Compare } from "../compare.tsx";
import { planningScope, useRead, ReadResult } from "./read.tsx";
import "./planning.css";

type ItemProps = {
    item: ItemDetail;
    place: Place;
    onChanged: () => Promise<void>;
};
function summary(item: QueueItem, milestones: Milestones) {
    return [
        "优先级：" + priorities[item.priority],
        "标签：" + (item.tags.join("、") || "无"),
        "截止日期：" + (item.dueAt || "未设置"),
        "计划交付版本：" + (item.plannedRelease || "未设置"),
        "里程碑：" +
            (item.milestoneId
                ? (milestones.find((m) => m.id === item.milestoneId)?.name ??
                  item.milestoneId)
                : "未设置"),
    ].join("\n");
}
export function ItemPlanning(props: ItemProps) {
    return <PlanningEditor key={props.item.id} {...props} />;
}
function PlanningEditor({ item, place, onChanged }: ItemProps) {
    const { session } = useLogin();
    const write = usePlanningWrite();
    const base = "/workspaces/" + place.workspace.id;
    const scope = planningScope(place.workspace);
    const plan = useRead(
        base + "/queue?itemId=" + item.id,
        queuePage,
        scope + ":" + item.revision,
    );
    const milestones = useRead(base + "/milestones", milestoneList, scope);
    const [editor, setEditor] = useState<{
        draft: QueueItem;
        conflict: boolean;
    }>();
    const path = "/items/" + item.id;
    async function update(action: string, values: object, draft?: QueueItem) {
        try {
            await write(path + action, values);
        } catch (e) {
            if (draft && e instanceof ApiError && e.status === 409) {
                setEditor({ draft, conflict: true });
                plan.reload();
                milestones.reload();
                await onChanged();
                return;
            }
            if (e instanceof ApiError && [403, 404].includes(e.status)) {
                setEditor(undefined);
                plan.reload();
                await onChanged();
            }
            throw e;
        }
        setEditor(undefined);
        plan.reload();
        if (draft) {
            milestones.reload();
            await onChanged();
        }
    }
    return (
        <div
            className="plan-summary"
            data-plan-editor={editor ? "" : undefined}
        >
            <ReadResult load={plan}>
                {(page) => {
                    const entry = page.items[0];
                    if (!entry)
                        return (
                            <Notice>
                                事项已归档或无访问权限，请检查更新。
                            </Notice>
                        );
                    if (entry.revision !== item.revision)
                        return <Notice>计划依据已变化，请检查更新。</Notice>;
                    const milestone = milestones.value?.find(
                        (m) => m.id === entry.milestoneId,
                    );
                    return (
                        <>
                            <div className="row wrap meta">
                                {entry.priority > 0 && (
                                    <strong>
                                        {priorities[entry.priority]}优先级
                                    </strong>
                                )}
                                {entry.blocked && <span>受阻</span>}
                                {entry.dueAt && <span>{entry.dueAt} 截止</span>}
                                {entry.tags.length > 0 && (
                                    <span>{entry.tags.join("、")}</span>
                                )}
                                {entry.plannedRelease && (
                                    <span>计划交付 {entry.plannedRelease}</span>
                                )}
                                {milestone && (
                                    <span>
                                        {milestone.name} · {milestone.done}/
                                        {milestone.total}
                                    </span>
                                )}
                                {entry.ownerId === session.user.id && (
                                    <button
                                        type="button"
                                        className="quiet"
                                        onClick={() =>
                                            setEditor({
                                                draft: entry,
                                                conflict: false,
                                            })
                                        }
                                    >
                                        编辑计划
                                    </button>
                                )}
                                <Form
                                    submit={
                                        entry.following
                                            ? "取消关注"
                                            : "关注事项"
                                    }
                                    onSubmit={() =>
                                        update("/follow", {
                                            following: !entry.following,
                                        })
                                    }
                                />
                            </div>
                        </>
                    );
                }}
            </ReadResult>
            {editor && (
                <Dialog title="编辑计划" onClose={() => setEditor(undefined)}>
                    <ReadResult load={milestones}>
                        {(values) =>
                            editor.conflict ? (
                                <div className="stack">
                                    <Notice>
                                        计划依据已有变化。已保留本地草稿，请核对后再保存。
                                    </Notice>
                                    <ReadResult load={plan}>
                                        {(page) => {
                                            const latest = page.items[0];
                                            if (
                                                !latest ||
                                                latest.ownerId !==
                                                    session.user.id
                                            )
                                                return (
                                                    <Notice>
                                                        事项已归档或不再由你负责，无法继续编辑。
                                                    </Notice>
                                                );
                                            return (
                                                <>
                                                    <Compare
                                                        before={{
                                                            label:
                                                                "本地草稿 · 依据修订 " +
                                                                editor.draft
                                                                    .revision,
                                                            text: summary(
                                                                editor.draft,
                                                                values,
                                                            ),
                                                        }}
                                                        after={{
                                                            label:
                                                                "最新计划 · 修订 " +
                                                                latest.revision,
                                                            text: summary(
                                                                latest,
                                                                values,
                                                            ),
                                                        }}
                                                    />
                                                    <p>
                                                        继续编辑将保留本地填写的全部字段，保存时会覆盖上方最新计划。
                                                    </p>
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            setEditor({
                                                                draft: {
                                                                    ...editor.draft,
                                                                    revision:
                                                                        latest.revision,
                                                                },
                                                                conflict: false,
                                                            })
                                                        }
                                                    >
                                                        按最新修订继续编辑草稿
                                                    </button>
                                                </>
                                            );
                                        }}
                                    </ReadResult>
                                </div>
                            ) : (
                                <Form
                                    submit="保存计划"
                                    onSubmit={(data) => {
                                        const change = planValues(data);
                                        return update(
                                            "/planning",
                                            {
                                                revision: editor.draft.revision,
                                                change,
                                            },
                                            { ...editor.draft, ...change },
                                        );
                                    }}
                                >
                                    <Fields
                                        item={editor.draft}
                                        milestones={values.filter(
                                            (m) =>
                                                m.projectId ===
                                                editor.draft.projectId,
                                        )}
                                    />
                                </Form>
                            )
                        }
                    </ReadResult>
                </Dialog>
            )}
        </div>
    );
}

export function ProjectArchive({ workspace }: { workspace: Workspace }) {
    return workspace.role === "owner" ? (
        <OwnedProjects workspace={workspace} />
    ) : null;
}
function OwnedProjects({ workspace }: { workspace: Workspace }) {
    const { refresh } = useLogin();
    const write = usePlanningWrite();
    const projects = useRead(
        "/workspaces/" + workspace.id + "/project-archive",
        projectList,
        planningScope(workspace),
    );
    const [target, setTarget] = useState<ArchiveProjects[number]>();
    const action = target?.archived ? "找回项目" : "归档项目";
    return (
        <section className="section">
            <h2>项目归档与找回</h2>
            <ReadResult load={projects}>
                {(values) =>
                    values.length ? (
                        values.map((project) => (
                            <div key={project.id} className="line">
                                <span>
                                    {project.name}
                                    {project.archived ? " · 已归档" : ""}
                                </span>
                                <button
                                    type="button"
                                    onClick={() => setTarget(project)}
                                >
                                    {project.archived ? "找回项目" : "归档项目"}
                                </button>
                            </div>
                        ))
                    ) : (
                        <p className="meta">没有可管理的项目。</p>
                    )
                }
            </ReadResult>
            {target && (
                <Dialog title={action} onClose={() => setTarget(undefined)}>
                    <Form
                        submit={"确认" + action}
                        danger={!target.archived}
                        onSubmit={async () => {
                            try {
                                await write(
                                    "/projects/" + target.id + "/archive",
                                    {
                                        revision: target.revision,
                                        archived: !target.archived,
                                    },
                                );
                            } catch (e) {
                                if (e instanceof ApiError) projects.reload();
                                throw e;
                            }
                            setTarget(undefined);
                            projects.reload();
                            await refresh();
                        }}
                    >
                        <p>
                            {target.name}：
                            {target.archived
                                ? "找回后，原有成员按当前授权访问项目。"
                                : "归档后将隐藏项目及其内容，原链接也将不可用。可在这里找回。"}
                        </p>
                    </Form>
                </Dialog>
            )}
        </section>
    );
}
