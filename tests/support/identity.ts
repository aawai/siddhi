import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Database } from "../../src/database/instance.ts";
import { session } from "../../shared/identity.ts";
import { apiError } from "../../shared/http.ts";

export const samplePassword = "only-for-this-ephemeral-installation";
export const account = (handle: string) => ({
    handle,
    password: samplePassword,
});
export function browserClient(origin: string) {
    let cookie = "";
    let expected: Record<string, string> = {};
    async function send(path: string, init: RequestInit = {}, bound = true) {
        const headers = new Headers(init.headers);
        if (bound && init.method === "POST")
            for (const [key, value] of Object.entries(expected))
                if (!headers.has(key)) headers.set(key, value);
        if (cookie) headers.set("Cookie", cookie);
        const response = await fetch(origin + "/api/v1" + path, {
            ...init,
            headers,
        });
        const next = response.headers.get("set-cookie");
        if (next) {
            cookie = next.split(";")[0];
            expected = {};
            if (response.ok && path !== "/logout") {
                const { user, epoch } = await who();
                if (user && epoch)
                    expected = {
                        "X-Expected-User-Id": user.id,
                        "X-Expected-Epoch": epoch,
                    };
            }
        }
        return response;
    }
    function post(
        path: string,
        body: unknown = {},
        headers?: Record<string, string>,
        bound = true,
    ) {
        return send(
            path,
            {
                method: "POST",
                headers: {
                    ...headers,
                    Origin: origin,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
            },
            bound,
        );
    }
    async function json<T>(response: Response) {
        if (!response.ok) {
            const { error } = apiError.parse(await response.json());
            assert.fail(
                response.status + " " + error.code + " " + error.message,
            );
        }
        return (await response.json()) as T;
    }
    async function write<T = { id: string }>(path: string, body: unknown = {}) {
        return json<T>(await post(path, body));
    }
    async function read<T>(path: string) {
        return json<T>(await send(path));
    }
    async function who() {
        return session.parse(await read("/session"));
    }
    function invite(workspaceId: string, projectId: string | null = null) {
        return write<{ token: string; expiresAt: string }>(
            "/workspaces/" + workspaceId + "/invitations",
            { projectId },
        );
    }
    return { send, post, json, write, read, who, invite };
}
export async function startApi(
    db: Database,
    log: (record: Record<string, unknown>) => void = () => {},
) {
    const { listen } = await import("../../src/server.ts");
    const server = await listen({
        port: 0,
        apiOnly: true,
        database: () => db,
        ready: db.ready,
        log,
    });
    const origin = "http://127.0.0.1:" + server.port;
    return { origin, client: () => browserClient(origin), stop: server.stop };
}
export async function threePeople(t: TestContext, db: Database) {
    const api = await startApi(db);
    t.after(api.stop);
    return { api, ...(await peopleAt(api.origin)) };
}
export async function peopleAt(origin: string) {
    const a = browserClient(origin),
        b = browserClient(origin),
        c = browserClient(origin);
    await a.write("/setup", account("甲"));
    const { id: workspaceId } = await a.write("/teams", { name: "编辑团队" });
    const { id: projectId } = await a.write(
        "/workspaces/" + workspaceId + "/projects",
        { name: "私有规范", private: true },
    );
    const first = await a.invite(workspaceId, projectId);
    await b.write("/redeem", { ...account("乙"), token: first.token });
    const second = await a.invite(workspaceId);
    await c.write("/redeem", { ...account("丙"), token: second.token });
    const [owner, editor, outsider] = await Promise.all([
        a.who(),
        b.who(),
        c.who(),
    ]);
    return {
        a,
        b,
        c,
        owner,
        editor,
        outsider,
        workspaceId,
        projectId,
        scope: { workspaceId, projectId, private: false },
        actorId: owner.user!.id,
        executorId: editor.user!.id,
        outsiderId: outsider.user!.id,
    };
}
export async function rejected(
    response: Response,
    status: number,
    code: string,
) {
    assert.equal(response.status, status);
    const { error } = apiError.parse(await response.json());
    assert.equal(error.code, code);
    assert.equal(error.requestId, response.headers.get("x-request-id"));
    return { message: error.message, details: error.details };
}
