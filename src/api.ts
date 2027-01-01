import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import type { PoolClient } from "pg";
import { id } from "../shared/identity.ts";
import type { Environment } from "./app.ts";
import { currentActor, type Principal } from "./identity/access.ts";
import { Rejection, notFound, sha256, transaction } from "./write.ts";

export type RequestContext = Context<Environment>;
export function pathId(c: RequestContext, name = "id") {
    const result = id.safeParse(c.req.param(name));
    return result.success ? result.data : notFound();
}
// PostgreSQL text/jsonb rejects NUL and unpaired surrogates. Bound the depth
// before invoking recursive validators on editor trees.
function validJson(data: unknown, depth: number): boolean {
    if (depth > 64) return false;
    if (typeof data === "string")
        return !data.includes("\0") && !/\p{Cs}/u.test(data);
    if (Array.isArray(data))
        return data.every((value) => validJson(value, depth + 1));
    if (data && typeof data === "object") {
        for (const [key, value] of Object.entries(data))
            if (!validJson(key, depth + 1) || !validJson(value, depth + 1))
                return false;
    }
    return true;
}
export async function input<T>(
    c: RequestContext,
    schema: z.ZodType<T>,
): Promise<T> {
    const invalid = new Rejection(
        400,
        "INVALID_INPUT",
        "提交内容不符合要求，请检查后重试",
    );
    if (
        c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !==
        "application/json"
    )
        throw invalid;
    let data: unknown;
    try {
        data = await c.req.json();
    } catch (error) {
        if (error instanceof SyntaxError) throw invalid;
        throw error;
    }
    if (!validJson(data, 0)) throw invalid;
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw invalid;
    if (
        parsed.data &&
        typeof parsed.data === "object" &&
        "operationId" in parsed.data &&
        typeof parsed.data.operationId === "string"
    )
        c.set("operationId", parsed.data.operationId);
    return parsed.data;
}
export function sessionCookie(c: RequestContext) {
    return c.get("policy").secure ? "__Host-siddhi" : "siddhi";
}
export function sessionHash(c: RequestContext) {
    const token = getCookie(c, sessionCookie(c));
    return token ? sha256(token) : undefined;
}
export function sessionEpoch(c: RequestContext) {
    const db = c.get("db");
    return `${db.id}:${db.generation}`;
}
export function requireExpectedSession(c: RequestContext) {
    if (
        !c.req.header("X-Expected-User-Id") ||
        !c.req.header("X-Expected-Epoch")
    )
        throw new Rejection(
            400,
            "EXPECTED_SESSION_REQUIRED",
            "请刷新页面后核对身份和安装代次",
        );
}
export function requireSession(c: RequestContext, actor: Principal | null) {
    if (!actor)
        throw new Rejection(401, "SIGN_IN_REQUIRED", "登录已失效，请重新登录");
    const expectedUser = c.req.header("X-Expected-User-Id");
    if (expectedUser !== undefined && expectedUser !== actor.id)
        throw new Rejection(
            401,
            "ACCOUNT_CHANGED",
            "登录账号已改变，请重新确认",
        );
    const expectedEpoch = c.req.header("X-Expected-Epoch");
    if (expectedEpoch !== undefined && expectedEpoch !== sessionEpoch(c))
        throw new Rejection(
            401,
            "EPOCH_CHANGED",
            "服务已切换或恢复，请重新确认",
        );
    return actor;
}
export function authorized<T>(
    c: RequestContext,
    run: (client: PoolClient, actor: Principal) => Promise<T>,
    mode: "write" | "logout" = "write",
) {
    const readOnly = c.req.method === "GET" || c.req.method === "HEAD";
    return transaction(
        c.get("db").pool,
        async (client) => {
            const actor = await currentActor(
                client,
                sessionHash(c),
                readOnly ? "read" : mode,
            );
            const principal = requireSession(c, actor);
            if (!readOnly) requireExpectedSession(c);
            return run(client, principal);
        },
        readOnly,
    );
}
