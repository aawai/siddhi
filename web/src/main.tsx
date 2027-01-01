import { createRoot } from "react-dom/client";
import {
    createRootRoute,
    createRoute,
    createRouter,
    Outlet,
    RouterProvider,
} from "@tanstack/react-router";
import { SessionGate, useLogin } from "./identity/session.tsx";
import { NotFound, SpaceSettings, SpaceShell } from "./identity/workspace.tsx";
import { Overview } from "./dashboard.tsx";
import { ItemPage } from "./items/page.tsx";
import { lazy, Suspense } from "react";
import { z } from "zod";
import { id } from "../../shared/identity.ts";
import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/noto-sans-sc";
import "./style.css";
import "./pixel/style.css";

// Load the small local subset before a user goes offline in another theme.
// A missing asset must not block login: CSS still provides a readable fallback.
void document.fonts.load('16px "Siddhi Pixel SC"', "工作台").catch(() => {
    console.warn("本机像素字体不可用，已使用系统字形。");
});

const root = createRootRoute({
    component: () => (
        <SessionGate>
            <Outlet />
        </SessionGate>
    ),
    notFoundComponent: () => <NotFound />,
});
const home = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: Home,
});
function Home() {
    const { session } = useLogin();
    const personal = session.workspaces.find((w) => w.personal);
    return personal ? (
        <Overview workspace={personal} />
    ) : (
        <NotFound title="个人空间不可用" />
    );
}
const space = createRoute({
    getParentRoute: () => root,
    path: "/spaces/$spaceId",
    component: Space,
});
function Space() {
    const { spaceId } = space.useParams();
    const workspace = useLogin().session.workspaces.find(
        (w) => w.id === spaceId,
    );
    return workspace ? (
        <Overview key={spaceId} workspace={workspace} />
    ) : (
        <NotFound title="空间不可用" />
    );
}
const project = createRoute({
    getParentRoute: () => root,
    path: "/projects/$projectId",
    component: Project,
});
function Project() {
    const { projectId } = project.useParams();
    const workspace = useLogin().session.workspaces.find((w) =>
        w.projects.some((p) => p.id === projectId),
    );
    const active = workspace?.projects.find((p) => p.id === projectId);
    return workspace && active ? (
        <Overview key={projectId} workspace={workspace} project={active} />
    ) : (
        <NotFound title="项目不可用" />
    );
}
const ReviewDesk = lazy(async () => ({
    default: (await import("./reviews/desk.tsx")).ReviewDesk,
}));
const spaceReview = createRoute({
    getParentRoute: () => root,
    path: "/spaces/$spaceId/review",
    component: () => <ReviewRoute spaceId={spaceReview.useParams().spaceId} />,
});
const projectReview = createRoute({
    getParentRoute: () => root,
    path: "/projects/$projectId/review",
    component: () => (
        <ReviewRoute projectId={projectReview.useParams().projectId} />
    ),
});
function ReviewRoute({
    spaceId,
    projectId,
}: {
    spaceId?: string;
    projectId?: string;
}) {
    const { session } = useLogin();
    const workspace = session.workspaces.find((w) =>
        projectId
            ? w.projects.some((p) => p.id === projectId)
            : w.id === spaceId,
    );
    const current = workspace?.projects.find((p) => p.id === projectId);
    if (!workspace || (projectId && !current))
        return <NotFound title="队列不可用" />;
    return (
        <SpaceShell workspace={workspace} project={current}>
            <Suspense fallback={<p role="status">正在读取复核队列…</p>}>
                <ReviewDesk
                    key={projectId ?? spaceId}
                    workspace={workspace}
                    project={current}
                />
            </Suspense>
        </SpaceShell>
    );
}
const settings = createRoute({
    getParentRoute: () => root,
    path: "/spaces/$spaceId/settings",
    component: Settings,
});
function Settings() {
    const { spaceId } = settings.useParams();
    const workspace = useLogin().session.workspaces.find(
        (w) => w.id === spaceId,
    );
    return workspace ? (
        <SpaceSettings key={spaceId} workspace={workspace} />
    ) : (
        <NotFound title="空间不可用" />
    );
}
const item = createRoute({
    getParentRoute: () => root,
    path: "/items/$id",
    validateSearch: z.object({ queue: z.literal("workspace").optional() }),
    component: Item,
});
function Item() {
    const { id } = item.useParams();
    return <ItemPage key={id} id={id} />;
}
const DocumentPage = lazy(() => import("./documents/page.tsx"));
const write = createRoute({
    getParentRoute: () => root,
    path: "/spaces/$spaceId/write",
    validateSearch: z.object({ projectId: id.optional() }),
    component: Write,
});
const documentRoute = createRoute({
    getParentRoute: () => root,
    path: "/documents/$id",
    validateSearch: z.object({
        revision: z.int().positive().optional(),
        blockId: id.optional(),
        fromItem: id.optional(),
        reviewItemRevision: z.int().positive().optional(),
        queue: z.literal("workspace").optional(),
        start: z.int().nonnegative().optional(),
        end: z.int().positive().optional(),
    }),
    component: Document,
});
const reading = (
    <main className="standalone" role="status">
        正在打开文档…
    </main>
);
function Write() {
    const { spaceId } = write.useParams();
    const { projectId } = write.useSearch();
    return (
        <Suspense fallback={reading}>
            <DocumentPage
                key={projectId ?? spaceId}
                scope={{
                    workspaceId: spaceId,
                    projectId: projectId ?? null,
                    private: false,
                }}
            />
        </Suspense>
    );
}
function Document() {
    const { id } = documentRoute.useParams();
    const search = documentRoute.useSearch();
    return (
        <Suspense fallback={reading}>
            <DocumentPage
                key={id + JSON.stringify(search)}
                id={id}
                search={search}
            />
        </Suspense>
    );
}
const router = createRouter({
    routeTree: root.addChildren([
        home,
        space,
        project,
        spaceReview,
        projectReview,
        settings,
        item,
        write,
        documentRoute,
    ]),
    defaultPreload: "intent",
});
declare module "@tanstack/react-router" {
    interface Register {
        router: typeof router;
    }
}
createRoot(document.getElementById("root")!).render(
    <RouterProvider router={router} />,
);
