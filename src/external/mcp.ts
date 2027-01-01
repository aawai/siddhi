import type { PoolClient } from "pg";
import { z } from "zod";
import { executionSchemas, restrictedTools } from "../../shared/execution.ts";
import { input, type RequestContext } from "../api.ts";
import {
    cancelRun,
    claimAction,
    getReceipt,
    getRun,
    listActions,
    sendEvent,
    type ExecutionPrincipal,
} from "../execution/service.ts";
import { Rejection } from "../write.ts";
import { withExecutor } from "./access.ts";

export const schemas = executionSchemas();
// Do not let input() log an unvalidated top-level operationId.
export const jsonBody = z.unknown().transform((value) => ({ value }));
const tools = Object.keys(restrictedTools).map((name) => ({
    name,
    // MCP requires an object root, including for the event and receipt unions.
    inputSchema: { type: "object", ...schemas[name] },
}));

function bind<T, R>(
    schema: z.ZodType<T>,
    run: (
        client: PoolClient,
        principal: ExecutionPrincipal,
        data: T,
    ) => Promise<R>,
) {
    return (
        client: PoolClient,
        principal: ExecutionPrincipal,
        args: unknown,
    ) => {
        const parsed = schema.safeParse(args);
        if (!parsed.success)
            throw new Rejection(
                400,
                "INVALID_INPUT",
                "提交内容不符合要求，请检查后重试",
            );
        return run(client, principal, parsed.data);
    };
}
export const calls = {
    list_actions: bind(restrictedTools.list_actions, listActions),
    claim_action: bind(restrictedTools.claim_action, claimAction),
    get_run: bind(restrictedTools.get_run, getRun),
    send_event: bind(restrictedTools.send_event, sendEvent),
    cancel_run: bind(restrictedTools.cancel_run, cancelRun),
    get_receipt: bind(restrictedTools.get_receipt, getReceipt),
} satisfies Record<keyof typeof restrictedTools, unknown>;

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const envelope = z.strictObject({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.int()]).optional(),
    method: z.string(),
    params: z.unknown().optional(),
});
const metadata = z.looseObject({}).optional();
const empty = z.strictObject({ _meta: metadata });
const initialize = empty.extend({
    protocolVersion: z.string(),
    capabilities: z.looseObject({}),
    clientInfo: z.looseObject({ name: z.string(), version: z.string() }),
});
const toolCall = empty.extend({
    name: z.enum(
        Object.keys(restrictedTools) as (keyof typeof restrictedTools)[],
    ),
    arguments: z.unknown().optional(),
});

type Id = string | number;
function failure(id: Id | null, code: number, message: string) {
    return { jsonrpc: "2.0", id, error: { code, message } };
}
function content(value: unknown) {
    return [{ type: "text", text: JSON.stringify(value) }];
}

export async function mcp(c: RequestContext) {
    // Finish bounded HTTP reads before acquiring a database connection.
    const data = await input(c, jsonBody).catch((error: unknown) => {
        if (error instanceof Rejection && error.code === "INVALID_INPUT")
            return undefined;
        throw error;
    });
    let callId: Id | undefined;
    try {
        return await withExecutor(c, async (client, principal) => {
            const version = c.req.header("MCP-Protocol-Version");
            if (version !== undefined && !versions.includes(version))
                return c.json(
                    failure(null, -32600, "Unsupported protocol version"),
                    400,
                );
            if (data === undefined)
                return c.json(failure(null, -32700, "Parse error"), 400);
            const request = envelope.safeParse(data.value);
            if (!request.success)
                return c.json(failure(null, -32600, "Invalid Request"), 400);
            const { id, method, params = {} } = request.data;
            // Notifications never execute tools and have no JSON-RPC response.
            if (id === undefined) return c.body(null, 202);
            const invalid = () => c.json(failure(id, -32602, "Invalid params"));
            switch (method) {
                case "initialize": {
                    const init = initialize.safeParse(params);
                    if (!init.success) return invalid();
                    const requested = init.data.protocolVersion;
                    return c.json({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            protocolVersion: versions.includes(requested)
                                ? requested
                                : versions[0],
                            capabilities: { tools: {} },
                            serverInfo: {
                                name: "siddhi-execution",
                                version: "1.0.0",
                            },
                        },
                    });
                }
                case "ping":
                case "tools/list":
                    if (!empty.safeParse(params).success) return invalid();
                    return c.json({
                        jsonrpc: "2.0",
                        id,
                        result: method === "ping" ? {} : { tools },
                    });
                case "tools/call": {
                    const parsed = toolCall.safeParse(params);
                    if (!parsed.success) return invalid();
                    const { name, arguments: args = {} } = parsed.data;
                    callId = id;
                    const value = await calls[name](client, principal, args);
                    return c.json({
                        jsonrpc: "2.0",
                        id,
                        result: { content: content(value) },
                    });
                }
                default:
                    return c.json(failure(id, -32601, "Method not found"));
            }
        });
    } catch (error) {
        // Map tool errors only after rollback (or the committed lease revocation).
        if (callId === undefined) throw error;
        if (!(error instanceof Rejection))
            return c.json(failure(callId, -32603, "Internal error"));
        c.set("errorCode", error.code);
        if (error.code === "INVALID_INPUT")
            return c.json(failure(callId, -32602, "Invalid params"));
        return c.json({
            jsonrpc: "2.0",
            id: callId,
            result: {
                isError: true,
                content: content({
                    code: error.code,
                    message: error.message,
                    status: error.status,
                }),
            },
        });
    }
}
