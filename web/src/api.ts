import type { ZodType } from "zod";
import { apiError, maxRequestBytes, tooLarge } from "../../shared/http.ts";

export class ApiError extends Error {
    readonly code: string;
    readonly details: Record<string, unknown>;
    readonly requestId?: string;
    readonly status: number;
    constructor(
        status: number,
        info: {
            code: string;
            message: string;
            details: Record<string, unknown>;
            requestId?: string;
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
export type ApiClient = {
    get<T>(path: string, schema: ZodType<T>, signal?: AbortSignal): Promise<T>;
    post<T>(
        path: string,
        data: unknown,
        schema: ZodType<T>,
        headers?: Record<string, string>,
        signal?: AbortSignal,
    ): Promise<T>;
};

async function request<T>(
    path: string,
    schema: ZodType<T>,
    options: RequestInit,
    onExpired?: () => void,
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
        if (
            error.code === "SIGN_IN_REQUIRED" ||
            error.code === "ACCOUNT_CHANGED" ||
            error.code === "EPOCH_CHANGED"
        )
            onExpired?.();
        throw new ApiError(response.status, error);
    }
    return schema.parse(value);
}
export function createApiClient(expected?: {
    userId: string;
    epoch: string;
    onExpired: () => void;
}): ApiClient {
    const { userId, epoch, onExpired } = expected ?? {};
    function headers(extra?: Record<string, string>) {
        const result = new Headers(extra);
        if (userId !== undefined && epoch !== undefined) {
            result.set("X-Expected-User-Id", userId);
            result.set("X-Expected-Epoch", epoch);
        }
        return result;
    }
    return {
        get(path, schema, signal) {
            return request(
                path,
                schema,
                { signal, headers: headers() },
                onExpired,
            );
        },
        post(path, data, schema, extra, signal) {
            if (data instanceof Blob) {
                const values = headers(extra);
                values.set("Content-Type", "application/octet-stream");
                return request(
                    path,
                    schema,
                    { method: "POST", headers: values, body: data, signal },
                    onExpired,
                );
            }
            const body = JSON.stringify(data);
            // UTF-8 uses at most three bytes per UTF-16 unit. Only measure
            // the boundary cases. A rejected body must never enter polling.
            if (
                body.length > maxRequestBytes ||
                (body.length > maxRequestBytes / 3 &&
                    new Blob([body]).size > maxRequestBytes)
            )
                return Promise.reject(
                    new ApiError(413, {
                        code: "TOO_LARGE",
                        message: tooLarge,
                        details: {},
                    }),
                );
            const values = headers(extra);
            values.set("Content-Type", "application/json");
            return request(
                path,
                schema,
                {
                    method: "POST",
                    headers: values,
                    signal,
                    body,
                },
                onExpired,
            );
        },
    };
}
