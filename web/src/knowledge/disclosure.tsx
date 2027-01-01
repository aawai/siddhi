import {
    createContext,
    useContext,
    useEffect,
    useMemo,
    useState,
    type ReactNode,
} from "react";
import type { ZodType } from "zod";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { Notice } from "../ui.tsx";
import "./knowledge.css";

const Opening = createContext(0);
export function Disclosure({
    title,
    keepMounted = false,
    children,
}: {
    title: string;
    keepMounted?: boolean;
    children: ReactNode;
}) {
    const [opening, setOpening] = useState(0);
    return (
        <details
            className="knowledge"
            onToggle={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.currentTarget.open) setOpening((n) => n + 1);
                else if (!keepMounted) setOpening(0);
            }}
        >
            <summary>{title}</summary>
            {opening > 0 && (
                <Opening value={opening}>
                    <div className="stack">{children}</div>
                </Opening>
            )}
        </details>
    );
}

// Re-read when session membership is refreshed, including a return from a
// different tab. Never keep showing old results following a denial.
export function Read<T>({
    path,
    schema,
    children,
}: {
    path: string;
    schema: ZodType<T>;
    children: (data: T, refresh: () => void) => ReactNode;
}) {
    const { api, session } = useLogin();
    // Drop the old disclosure before a network round trip when the set of
    // projects changes. A routine focus refresh should not remount forms.
    const audience = useMemo(
        () =>
            session.workspaces
                .map((w) => [w.id, ...w.projects.map((p) => p.id)].join(":"))
                .join("/"),
        [session],
    );
    const key = path + ":" + audience + ":" + useContext(Opening);
    const [sequence, setSequence] = useState(0);
    const [result, setResult] = useState<
        { path: string; value: T } | { path: string; error: string }
    >();
    const refresh = () => setSequence((n) => n + 1);
    useEffect(() => {
        function invalidate() {
            setResult(undefined);
            setSequence((n) => n + 1);
        }
        window.addEventListener("siddhi:knowledge-denied", invalidate);
        return () =>
            window.removeEventListener("siddhi:knowledge-denied", invalidate);
    }, []);
    useEffect(() => {
        const controller = new AbortController();
        api.get(
            path,
            schema,
            AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        ).then(
            (value) => {
                if (!controller.signal.aborted) setResult({ path: key, value });
            },
            (error) => {
                if (!controller.signal.aborted)
                    setResult({ path: key, error: message(error) });
            },
        );
        return () => controller.abort();
    }, [api, key, path, schema, sequence, session]);
    if (!result || result.path !== key) return <p role="status">正在读取…</p>;
    if ("error" in result)
        return (
            <>
                <Notice>{result.error}</Notice>
                <button type="button" onClick={refresh}>
                    重新读取
                </button>
            </>
        );
    return children(result.value, refresh);
}

// One denied source may be displayed simultaneously in the links, chooser
// and several historical agreements. Drop all of them before awaiting I/O.
export function useKnowledgeDenial() {
    const { refresh } = useLogin();
    return async (error: unknown) => {
        if (!(error instanceof ApiError && [403, 404].includes(error.status)))
            return false;
        window.dispatchEvent(new Event("siddhi:knowledge-denied"));
        await refresh();
        return true;
    };
}
