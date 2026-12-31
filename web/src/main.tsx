import { createRoot } from "react-dom/client";
import {
    createRootRoute,
    createRoute,
    createRouter,
    Link,
    Outlet,
    RouterProvider,
} from "@tanstack/react-router";
import { readiness } from "../../shared/http.ts";
import "./style.css";

const root = createRootRoute({
    component: () => (
        <main>
            <header>
                悉地 <span lang="en">Siddhi</span>
            </header>
            <Outlet />
        </main>
    ),
    notFoundComponent: () => (
        <>
            <h1>页面不存在</h1>
            <Link to="/">返回工作台</Link>
        </>
    ),
});
const home = createRoute({
    getParentRoute: () => root,
    path: "/",
    loader: async ({ abortController }) => {
        try {
            const res = await fetch("/api/ready", {
                signal: AbortSignal.any([
                    abortController.signal,
                    AbortSignal.timeout(5000),
                ]),
                cache: "no-store",
            });
            return (
                res.ok && readiness.parse(await res.json()).status === "ready"
            );
        } catch {
            return false;
        }
    },
    component: Home,
});
function Home() {
    const connected = home.useLoaderData();
    return (
        <>
            <h1>工作台</h1>
            <p role="status">
                {connected ? (
                    "服务已就绪"
                ) : (
                    <>
                        服务暂不可用。<a href="/">重试</a>
                    </>
                )}
            </p>
        </>
    );
}
const item = createRoute({
    getParentRoute: () => root,
    path: "/items/$id",
    component: Item,
});
function Item() {
    const { id } = item.useParams();
    return (
        <>
            <h1>事项详情</h1>
            <p>找不到事项「{id}」。</p>
            <Link to="/">返回工作台</Link>
        </>
    );
}
const router = createRouter({
    routeTree: root.addChildren([home, item]),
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
