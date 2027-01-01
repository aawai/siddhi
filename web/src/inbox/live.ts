import { useEffect, useState } from "react";
import {
    inboxSnapshot,
    type InboxSnapshot,
    type InboxView,
} from "../../../shared/inbox.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";

// The bounded server stream closes on the first invalidation. EOF (including
// lost or truncated frames) always goes through a fresh snapshot, never a merge.
async function listen(
    path: string,
    { epoch, cursor, stamp }: InboxSnapshot,
    userId: string,
    signal: AbortSignal,
) {
    const query = new URLSearchParams({ epoch, cursor, stamp });
    const response = await fetch(`/api/v1${path}/events?${query}`, {
        cache: "no-store",
        credentials: "same-origin",
        signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]),
        headers: {
            Accept: "text/event-stream",
            "X-Expected-User-Id": userId,
            "X-Expected-Epoch": epoch,
        },
    });
    if (
        !response.ok ||
        !response.headers
            .get("content-type")
            ?.startsWith("text/event-stream") ||
        !response.body
    ) {
        await response.body?.cancel();
        throw new Error("INBOX_STREAM_FAILED");
    }
    const reader = response.body.getReader();
    while (!(await reader.read()).done) {
        // SSE is invalidation-only. No message can introduce private content.
    }
}

type State = { data?: InboxSnapshot; error?: string };
export function useInbox(path: string, view: InboxView, page: number) {
    const { api, session } = useLogin();
    const userId = session.user.id;
    const [version, bump] = useState(0);
    const [state, setState] = useState<State>({});
    function reload() {
        setState({});
        bump((n) => n + 1);
    }
    useEffect(() => {
        const abort = new AbortController();
        const { signal } = abort;
        let retry: ReturnType<typeof setTimeout>;
        async function connect(): Promise<void> {
            try {
                while (!signal.aborted) {
                    const data = await api.get(
                        `${path}?view=${view}&page=${page}`,
                        inboxSnapshot,
                        AbortSignal.any([signal, AbortSignal.timeout(15000)]),
                    );
                    if (signal.aborted) return;
                    setState({ data });
                    await listen(path, data, userId, signal);
                }
            } catch (error) {
                if (signal.aborted) return;
                setState({ error: message(error) });
                if (error instanceof ApiError && error.status < 500) return;
                retry = setTimeout(() => void connect(), 1500);
            }
        }
        void connect();
        return () => {
            abort.abort();
            clearTimeout(retry);
        };
    }, [path, view, page, version, userId, api]);
    return { ...state, reload };
}
