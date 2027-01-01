import { useEffect, useState } from "react";
import {
    conditionReport,
    type ConditionReport,
} from "../../../shared/suggestions.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";

// Version is keyed by candidate, not item revision. Editing a sibling condition
// must not silently move an open verification form onto a newer dependency.
export function useVerification(
    itemId: string,
    revision: number,
    enabled: boolean,
) {
    const { api } = useLogin();
    const [report, setReport] = useState<ConditionReport>();
    const [failure, setFailure] = useState("");
    const [generation, setGeneration] = useState(0);
    const requestKey = revision + ":" + generation;
    const [completed, setCompleted] = useState("");
    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        setFailure("");
        api.get(
            `/items/${itemId}/condition-review`,
            conditionReport,
            AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        )
            .then((next) => {
                if (!controller.signal.aborted) {
                    setReport(next);
                    setCompleted(requestKey);
                }
            })
            .catch((e) => {
                if (controller.signal.aborted) return;
                if (e instanceof ApiError && [401, 403, 404].includes(e.status))
                    setReport(undefined);
                setFailure(message(e));
                setCompleted(requestKey);
            });
        const reload = () => setGeneration((n) => n + 1);
        window.addEventListener("focus", reload);
        return () => {
            controller.abort();
            window.removeEventListener("focus", reload);
        };
    }, [api, itemId, enabled, requestKey]);
    return {
        report,
        failure,
        refreshing: enabled && completed !== requestKey,
        reload: () => setGeneration((n) => n + 1),
    };
}
