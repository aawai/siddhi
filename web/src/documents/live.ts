import { useEffect, useEffectEvent, useState } from "react";
import { documentSignal } from "../../../shared/collaboration.ts";
import {
    documentDetail,
    type DocumentDetail,
} from "../../../shared/documents.ts";
import { ApiError, type ApiClient } from "../api.ts";

export function useLiveDocument(
    api: ApiClient,
    doc: DocumentDetail | undefined,
    paused: boolean,
    receive: (doc: DocumentDetail) => void,
    deny: () => void,
    reconnect: () => void,
) {
    const id = doc?.id,
        revision = doc?.revision;
    const [offline, setOffline] = useState(false);
    const [observed, observe] = useState(0);
    const [retry, retryRead] = useState(0);
    const accept = useEffectEvent((value: DocumentDetail) => {
        if (!paused && value.id === id && revision && value.revision > revision)
            receive(value);
    });
    const connected = useEffectEvent(reconnect);
    const rejected = useEffectEvent((error: unknown) => {
        if (
            error instanceof ApiError &&
            [401, 403, 404].includes(error.status)
        ) {
            deny();
            return true;
        }
        return false;
    });
    useEffect(() => {
        if (!id || !revision) return;
        let cursor = revision;
        let request: AbortController;
        let timer: ReturnType<typeof setTimeout>;
        let failed = false;
        async function watch() {
            const controller = new AbortController();
            request = controller;
            const { signal } = controller;
            try {
                const result = await api.get(
                    "/documents/" + id + "/live?revision=" + cursor,
                    documentSignal,
                    AbortSignal.any([signal, AbortSignal.timeout(15000)]),
                );
                if (signal.aborted) return;
                if (failed) connected();
                failed = false;
                setOffline(false);
                if (result.revision > cursor) {
                    cursor = result.revision;
                    observe(cursor);
                }
                timer = setTimeout(watch, 0);
            } catch (error) {
                if (signal.aborted || rejected(error)) return;
                failed = true;
                setOffline(true);
                timer = setTimeout(watch, 2000);
            }
        }
        function refresh(event: Event) {
            if (
                event.type === "siddhi:document-updated" &&
                (event as CustomEvent<unknown>).detail !== id
            )
                return;
            if (event.type === "visibilitychange" && document.hidden) return;
            clearTimeout(timer);
            request.abort();
            connected();
            void watch();
        }
        void watch();
        window.addEventListener("online", refresh);
        window.addEventListener("focus", refresh);
        window.addEventListener("pageshow", refresh);
        window.addEventListener("siddhi:document-updated", refresh);
        document.addEventListener("visibilitychange", refresh);
        return () => {
            clearTimeout(timer);
            request.abort();
            window.removeEventListener("online", refresh);
            window.removeEventListener("focus", refresh);
            window.removeEventListener("pageshow", refresh);
            window.removeEventListener("siddhi:document-updated", refresh);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, [api, id, revision]);
    // Keep checking authorization while a question, source dialog, composition,
    // save, or draft decision owns the editor. Fetch just the latest head after it.
    useEffect(() => {
        if (!id || !revision || observed <= revision || paused) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        void api
            .get(
                "/documents/" + id,
                documentDetail,
                AbortSignal.any([
                    controller.signal,
                    AbortSignal.timeout(15000),
                ]),
            )
            .then(
                (value) => {
                    if (controller.signal.aborted) return;
                    setOffline(false);
                    accept(value);
                },
                (error) => {
                    if (controller.signal.aborted || rejected(error)) return;
                    setOffline(true);
                    timer = setTimeout(() => retryRead((n) => n + 1), 2000);
                },
            );
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [api, id, revision, observed, paused, retry]);
    return offline;
}
