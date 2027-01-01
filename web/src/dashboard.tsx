import { useState, type KeyboardEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
    ChevronRight,
    FileText,
    Files,
    LockKeyhole,
    PenLine,
    Plus,
} from "lucide-react";

import {
    documentSummary,
    type DocumentSummary,
} from "../../shared/documents.ts";

import { SpaceShell } from "./identity/workspace.tsx";
import { useLogin } from "./identity/session.tsx";
import { Dialog, Form } from "./ui.tsx";
import { when, type Place, participants } from "./resource.tsx";
import { useOperation } from "./operations.ts";
import { ImportPanel } from "./imports/panel.tsx";
import { ExportPanel } from "./exports/panel.tsx";
import { Queue } from "./planning/queue.tsx";
import { planningScope, useRead, ReadResult } from "./planning/read.tsx";
import "./dashboard.css";

function move(event: KeyboardEvent<HTMLElement>) {
    if (
        !(event.target instanceof HTMLAnchorElement) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
    )
        return;
    const offset =
        event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!offset) return;
    const rows = Array.from(
        event.currentTarget.querySelectorAll<HTMLAnchorElement>(".record"),
    );
    const next = rows[rows.indexOf(event.target) + offset];
    if (next) {
        event.preventDefault();
        next.focus();
    }
}
const documents = documentSummary.array();
function Recent(place: Place) {
    const { workspace, project } = place;
    const docs = useRead(
        "/workspaces/" + workspace.id + "/documents",
        documents,
        planningScope(workspace),
    );
    const labels = new Map(workspace.projects.map((p) => [p.id, p.name]));
    return (
        <Queue
            place={place}
            onMove={move}
            documentsReady={Boolean(docs.value)}
            renderDocuments={(position) => (
                <section aria-labelledby="document-list">
                    <div className="collection-title row between">
                        <h2 className="row" id="document-list">
                            <Files />
                            文档
                        </h2>
                        <span className="meta">最近更新</span>
                    </div>
                    <ReadResult load={docs}>
                        {(values) => {
                            const entries = values.filter(
                                ({ projectId }: DocumentSummary) =>
                                    project
                                        ? project.id === projectId
                                        : !projectId || labels.has(projectId),
                            );
                            return entries.length === 0 ? (
                                <div className="empty">
                                    <FileText />
                                    <p>保存文档后，可从原文选区提问。</p>
                                </div>
                            ) : (
                                entries.map((entry) => (
                                    <Link
                                        {...position(entry.id)}
                                        key={entry.id}
                                        className="record"
                                        to="/documents/$id"
                                        params={{ id: entry.id }}
                                        search={
                                            !project && entry.projectId
                                                ? { queue: "workspace" }
                                                : {}
                                        }
                                    >
                                        <span className="row">
                                            <FileText />
                                            <span>
                                                {entry.title}
                                                <span className="meta row wrap">
                                                    {entry.private && (
                                                        <LockKeyhole aria-label="仅自己可见" />
                                                    )}
                                                    {!project &&
                                                        entry.projectId && (
                                                            <span>
                                                                {labels.get(
                                                                    entry.projectId,
                                                                )}
                                                            </span>
                                                        )}
                                                    <time
                                                        dateTime={
                                                            entry.updatedAt
                                                        }
                                                    >
                                                        {when(entry.updatedAt)}
                                                    </time>
                                                </span>
                                            </span>
                                        </span>
                                        <span className="meta">
                                            修订 {entry.revision}
                                        </span>
                                    </Link>
                                ))
                            );
                        }}
                    </ReadResult>
                </section>
            )}
        />
    );
}
function QuickCreate({
    workspace,
    project,
    close,
}: Place & { close: () => void }) {
    const navigate = useNavigate();
    const create = useOperation(workspace.id);
    return (
        <Dialog title="记一件事" onClose={close}>
            <Form
                submit="创建事项"
                onSubmit={async (data) => {
                    const { id } = await create("/items", "item.create", {
                        workspaceId: workspace.id,
                        projectId: project?.id ?? null,
                        private: data.has("private"),
                        title: data.get("title"),
                        description: data.get("description") ?? "",
                    });
                    await navigate({ to: "/items/$id", params: { id } });
                }}
            >
                <label>
                    事项标题
                    <input
                        name="title"
                        required
                        maxLength={300}
                        pattern=".*\S.*"
                        placeholder="例如：修正文档里的错字"
                    />
                </label>
                <details className="extra">
                    <summary>补充说明</summary>
                    <label>
                        事项说明
                        <textarea
                            name="description"
                            rows={3}
                            maxLength={100000}
                        />
                    </label>
                </details>
                {!workspace.personal && (
                    <label className="check">
                        <input type="checkbox" name="private" />
                        仅自己可见
                    </label>
                )}
            </Form>
        </Dialog>
    );
}
export function Overview({ workspace, project }: Place) {
    const { session } = useLogin();
    const members = participants(
        { workspace, project },
        false,
        session.user.id,
    );
    const [creating, setCreating] = useState(false);
    return (
        <SpaceShell workspace={workspace} project={project}>
            <div className="row between wrap overview-title">
                <div>
                    <h1>{project?.name ?? "工作台"}</h1>
                    <p className="muted">
                        {project
                            ? project.private
                                ? "仅授权成员可见"
                                : "空间成员共享"
                            : workspace.personal
                              ? "个人空间仅你可见。"
                              : "团队成员共享此空间，私有项目需单独授权。"}
                    </p>
                </div>
                <div className="row wrap">
                    <button
                        type="button"
                        className="primary"
                        onClick={() => setCreating(true)}
                    >
                        <Plus />
                        记一件事
                    </button>
                    <Link
                        className="button"
                        to="/spaces/$spaceId/write"
                        params={{ spaceId: workspace.id }}
                        search={project ? { projectId: project.id } : {}}
                    >
                        <PenLine />
                        写文档
                    </Link>
                </div>
            </div>
            {creating && (
                <QuickCreate
                    workspace={workspace}
                    project={project}
                    close={() => setCreating(false)}
                />
            )}
            <Recent workspace={workspace} project={project} />
            <section className="section resource-tools" aria-label="资料迁移">
                <ImportPanel workspace={workspace} project={project} />
                <ExportPanel workspace={workspace} project={project} />
            </section>
            {!workspace.personal && (
                <section className="section members">
                    <h2>{project ? "项目成员" : "空间成员"}</h2>
                    <div className="row wrap">
                        {members.map((m) => (
                            <span key={m.id} className="row">
                                <span className="avatar">
                                    {Array.from(m.handle)[0]}
                                </span>
                                {m.handle}
                                {m.role === "owner" && (
                                    <span className="meta">所有者</span>
                                )}
                            </span>
                        ))}
                    </div>
                    <Link
                        className="subtle-link"
                        to="/spaces/$spaceId/settings"
                        params={{ spaceId: workspace.id }}
                    >
                        空间设置
                        <ChevronRight />
                    </Link>
                </section>
            )}
        </SpaceShell>
    );
}
