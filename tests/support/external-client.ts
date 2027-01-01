import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
export const prefix = "/api/execution/v1";
export const protocolVersion = "2025-06-18";

export function executor(origin: string, token: string) {
    const send = (
        path: string,
        body?: unknown,
        headers?: Record<string, string>,
    ) =>
        fetch(origin + prefix + path, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
                ...headers,
            },
            body: JSON.stringify(body),
        });
    async function json<T>(path: string, body?: unknown) {
        const response = await send(path, body);
        assert.equal(response.status, 200, path);
        return (await response.json()) as T;
    }
    async function rpc(method: string, params: unknown = {}) {
        const requestId = id();
        const response = await send(
            "/mcp",
            { jsonrpc: "2.0", method, params, id: requestId },
            {
                Accept: "application/json, text/event-stream",
                "MCP-Protocol-Version": protocolVersion,
            },
        );
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("Mcp-Session-Id"), null);
        const message = (await response.json()) as {
            jsonrpc: string;
            id: string;
            error?: { code: number };
            result: unknown;
        };
        assert.equal(message.jsonrpc, "2.0");
        assert.equal(message.id, requestId);
        return message;
    }
    async function call<T>(name: string, args: unknown, isError = false) {
        const message = await rpc("tools/call", { name, arguments: args });
        assert.equal(message.error, undefined);
        const result = message.result as {
            content: { type: string; text: string }[];
            isError?: boolean;
        };
        assert.equal(result.isError ?? false, isError);
        assert.equal(result.content[0].type, "text");
        return JSON.parse(result.content[0].text) as T;
    }
    return { send, json, rpc, call };
}
