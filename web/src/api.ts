import type { ZodType } from "zod";
import { apiError } from "../../shared/http.ts";

export class ApiError extends Error {
    readonly code: string;
    readonly details: Record<string, unknown>;
    readonly requestId: string;
    readonly status: number;
    constructor(
        status: number,
        info: {
            code: string;
            message: string;
            details: Record<string, unknown>;
            requestId: string;
        },
    ) {
        super(info.message);
        this.code = info.code;
        this.status = status;
        this.details = info.details;
        this.requestId = info.requestId;
    }
}
export function message(error: unknown) {
    if (error instanceof ApiError) return error.message;
    return "连接中断，请检查网络或服务状态后重试。";
}
async function request<T>(
    path: string,
    schema: ZodType<T>,
    options: RequestInit,
): Promise<T> {
    const response = await fetch("/api/v1" + path, {
        cache: "no-store",
        credentials: "same-origin",
        ...options,
        signal: options.signal ?? AbortSignal.timeout(15000),
    });
    const value = await response.json();
    if (!response.ok) {
        const { error } = apiError.parse(value);
        if (error.code === "SIGN_IN_REQUIRED")
            window.dispatchEvent(new Event("siddhi:expired"));
        throw new ApiError(response.status, error);
    }
    return schema.parse(value);
}
export function get<T>(path: string, schema: ZodType<T>, signal?: AbortSignal) {
    return request(path, schema, { signal });
}
export function post<T>(path: string, data: unknown, schema: ZodType<T>) {
    return request(path, schema, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
    });
}
