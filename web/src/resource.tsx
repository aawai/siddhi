import { useEffect, useState, type ReactNode } from "react";
import {
    Link,
    useSearch,
    useParams,
    useRouterState,
} from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { ZodType } from "zod";
import type { Workspace } from "../../shared/identity.ts";
import { ApiError, message } from "./api.ts";
import { useLogin } from "./identity/session.tsx";
import { NotFound, SpaceShell } from "./identity/workspace.tsx";
import { useVisit } from "./inbox/visits.ts";
import { Notice } from "./ui.tsx";

export type Place = {
    workspace: Workspace;
    project?: Workspace["projects"][number];
};
export type Scope = {
    workspaceId: string;
    projectId: string | null;
    private: boolean;
};
export function participants(
    { workspace, project }: Place,
    personal: boolean,
    userId: string,
) {
    if (personal) return workspace.members.filter((m) => m.id === userId);
    if (!project) return workspace.members;
    const ids = new Set(project.memberIds);
    return workspace.members.filter((m) => ids.has(m.id));
}
export function ResourceShell({
    scope,
    children,
    creating = false,
}: {
    scope: Scope;
    creating?: boolean;
    children: (place: Place) => ReactNode;
}) {
    const { session } = useLogin();
    const { fromItem, queue } = useSearch({ strict: false });
    const { id } = useParams({ strict: false });
    const path = useRouterState({ select: (s) => s.location.pathname });
    useVisit(
        scope.workspaceId,
        !creating && path.startsWith("/items/") ? id : undefined,
        !creating && path.startsWith("/documents/") ? id : undefined,
    );
    const workspace = session.workspaces.find(
        (w) => w.id === scope.workspaceId,
    );
    const project = workspace?.projects.find((p) => p.id === scope.projectId);
    if (!workspace || (scope.projectId && !project))
        return <NotFound title="内容不可用" />;
    return (
        <SpaceShell workspace={workspace} project={project}>
            <div className="crumb row wrap between">
                {fromItem ? (
                    <Link
                        to="/items/$id"
                        params={{ id: fromItem }}
                        search={{ queue }}
                        hash="source"
                    >
                        <ArrowLeft />
                        返回事项
                    </Link>
                ) : project && queue !== "workspace" ? (
                    <Link
                        to="/projects/$projectId"
                        params={{ projectId: project.id }}
                    >
                        <ArrowLeft />
                        返回{project.name}
                    </Link>
                ) : (
                    <Link
                        to="/spaces/$spaceId"
                        params={{ spaceId: workspace.id }}
                    >
                        <ArrowLeft />
                        返回工作台
                    </Link>
                )}
                {!creating && (
                    <span className="meta">
                        {workspace.personal || scope.private
                            ? "仅自己可见"
                            : project?.private
                              ? "仅项目成员可见"
                              : "团队成员共享"}
                    </span>
                )}
            </div>
            {children({ workspace, project })}
        </SpaceShell>
    );
}
// The parent keys resources by path. Never swap in a new revision while the user
// is editing or reviewing an earlier basis.
export function Resource<T>({
    path,
    schema,
    title,
    children,
}: {
    path: string;
    schema: ZodType<T>;
    title: string;
    children: (value: T) => ReactNode;
}) {
    const { api } = useLogin();
    const [load, setLoad] = useState<{ value: T } | { error: unknown }>();
    useEffect(() => {
        const abort = new AbortController();
        void api
            .get(
                path,
                schema,
                AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
            )
            .then(
                (value) => {
                    if (!abort.signal.aborted) setLoad({ value });
                },
                (error) => {
                    if (!abort.signal.aborted) setLoad({ error });
                },
            );
        return () => abort.abort();
    }, [api, path, schema]);
    if (!load)
        return (
            <main className="standalone" role="status">
                正在读取…
            </main>
        );
    if ("error" in load) {
        if (load.error instanceof ApiError && load.error.status === 404)
            return <NotFound title={title} />;
        return (
            <main className="standalone stack">
                <Notice>{message(load.error)}</Notice>
                <a href={location.href}>重试</a>
            </main>
        );
    }
    return children(load.value);
}
const date = new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
});
export function when(value: string) {
    return date.format(new Date(value));
}
