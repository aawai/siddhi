import { createRoot } from "react-dom/client";
import {
    createRootRoute,
    createRoute,
    createRouter,
    Outlet,
    RouterProvider,
} from "@tanstack/react-router";
import { SessionGate, useLogin } from "./identity/session.tsx";
import { NotFound, Overview, SpaceSettings } from "./identity/workspace.tsx";
import "@fontsource-variable/noto-sans-sc";
import "./style.css";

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
        <Overview workspace={workspace} />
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
        <Overview workspace={workspace} project={active} />
    ) : (
        <NotFound title="项目不可用" />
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
    component: () => <NotFound title="事项详情" />,
});
const router = createRouter({
    routeTree: root.addChildren([home, space, project, settings, item]),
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
