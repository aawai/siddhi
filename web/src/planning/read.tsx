import { useState, useEffect, useEffectEvent, type ReactNode } from "react";
import type { Workspace } from "../../../shared/identity.ts";
import type { ZodType } from "zod";
import { useLogin } from "../identity/session.tsx";
import { message } from "../api.ts";
import { Notice } from "../ui.tsx";

// The client is bound to a user and installation epoch. Session refreshes
// re-create the workspace object even when its grants are unchanged.
export function planningScope(workspace: Workspace) {
    return [
        workspace.id,
        workspace.role,
        ...workspace.projects.map((p) => p.id).sort(),
    ].join(":");
}
type Load<T> = { value?: T; error?: string; reload: () => void };
export function useRead<T>(
    path: string,
    schema: ZodType<T>,
    scope: object | string,
    onError?: (reason: unknown) => void,
): Load<T> {
    const { api } = useLogin();
    const report = useEffectEvent((reason: unknown) => onError?.(reason));
    const [request, setRequest] = useState(0);
    const [result, setResult] = useState<{
        path: string;
        request: number;
        scope: object | string;
        value?: T;
        error?: string;
    }>();
    useEffect(() => {
        const ctrl = new AbortController();
        void api
            .get(
                path,
                schema,
                AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)]),
            )
            .then(
                (value) => {
                    if (!ctrl.signal.aborted)
                        setResult({ path, request, scope, value });
                },
                (reason) => {
                    if (ctrl.signal.aborted) return;
                    report(reason);
                    setResult({
                        path,
                        request,
                        scope,
                        error: message(reason),
                    });
                },
            );
        return () => ctrl.abort();
    }, [api, path, schema, scope, request]);
    const current =
        result?.path === path &&
        result.request === request &&
        result.scope === scope
            ? result
            : undefined;
    return {
        value: current?.value,
        error: current?.error,
        reload: () => setRequest((n) => n + 1),
    };
}
export function ReadResult<T>({
    load,
    children,
}: {
    load: Load<T>;
    children: (value: T) => ReactNode;
}) {
    if (load.error)
        return (
            <div className="stack">
                <Notice>{load.error}</Notice>
                <button type="button" onClick={load.reload}>
                    重新读取
                </button>
            </div>
        );
    if (load.value === undefined)
        return (
            <p className="meta" role="status">
                正在读取…
            </p>
        );
    return children(load.value);
}
