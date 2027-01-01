import { useEffect, useState } from "react";
import type { z } from "zod";
import { id } from "../../../shared/identity.ts";
import {
    publicationStopped,
    type publishTemplate,
} from "../../../shared/knowledge.ts";
import { receipt, type Receipt } from "../../../shared/items.ts";
import { ApiError, type ApiClient, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { uuid } from "../uuid.ts";
import { useKnowledgeDenial } from "./disclosure.tsx";

type Operation = z.infer<typeof publishTemplate>;
// Only an operation ID survives a reload. The frozen body is available for
// same-session retries in memory, never in local storage or another account.
const pending = new WeakMap<ApiClient, Map<string, Operation>>();
const lookup = receipt.or(publicationStopped).nullable();
const blocked =
    "无法读取或保存待核对操作号。请允许本站使用本机存储后重开文档。";
function markerValue(key: string) {
    try {
        const value = localStorage.getItem(key);
        return value === null ? null : id.safeParse(value).data;
    } catch {
        return undefined;
    }
}
export function usePublication(
    documentId: string,
    done: (result: Receipt, owned: boolean) => void,
) {
    const { api, session } = useLogin();
    const deny = useKnowledgeDenial();
    const path = `/documents/${documentId}/templates`;
    const key = `siddhi:knowledge:${session.epoch}:${session.user.id}:${documentId}`;
    const [operation, setOperation] = useState(() => markerValue(key));
    const [busy, setBusy] = useState(false);
    const [missing, setMissing] = useState<string>();
    const absent = !!operation && operation === missing;
    const [catalogGeneration, bumpCatalog] = useState(0);
    const [error, setError] = useState("");
    useEffect(() => {
        function changed(event: StorageEvent) {
            if (event.key !== key) return;
            // Another tab finishing a publication only invalidates its list.
            // Do not replace our own unresolved request with a foreign one.
            if (event.oldValue) bumpCatalog((generation) => generation + 1);
            const marker = markerValue(key);
            setOperation((current) =>
                current && pending.get(api)?.has(current) ? current : marker,
            );
            setMissing(undefined);
        }
        window.addEventListener("storage", changed);
        return () => window.removeEventListener("storage", changed);
    }, [key, api]);
    function clear(operationId: string) {
        pending.get(api)?.delete(operationId);
        try {
            if (localStorage.getItem(key) === operationId)
                localStorage.removeItem(key);
        } catch {
            setError(blocked);
        }
        setOperation(markerValue(key));
        setMissing(undefined);
    }
    async function run(
        operationId: string,
        action: "publish" | "check" | "stop",
        request?: Operation,
    ) {
        if (busy) return;
        const owned = pending.get(api)?.has(operationId) ?? false;
        setBusy(true);
        setError("");
        try {
            const result =
                action === "check"
                    ? await api.get(`${path}/receipts/${operationId}`, lookup)
                    : action === "stop"
                      ? await api.post(`${path}/stop`, { operationId }, lookup)
                      : await api.post(path, request, receipt);
            if (action === "check" && !result) {
                // A racing stop may have removed the marker after this read began.
                if (markerValue(key) === operationId) setMissing(operationId);
                return;
            }
            clear(operationId);
            if (result && !("state" in result)) done(result, owned);
            else
                setError(
                    "已确认未发布并停止原操作。其他未提交的编辑不受影响。",
                );
        } catch (e) {
            setMissing(undefined);
            setError(message(e));
            if (
                action === "publish" &&
                e instanceof ApiError &&
                e.status < 500 &&
                (!absent || e.status === 409 || e.status === 422)
            )
                clear(operationId);
            await deny(e);
        } finally {
            setBusy(false);
        }
    }
    const frozen = operation ? pending.get(api)?.get(operation) : undefined;
    return {
        error: operation === undefined ? blocked : error,
        busy,
        operation,
        retry: absent && !!frozen,
        owned: !!frozen,
        catalogGeneration,
        stop: absent && !frozen,
        async publish(data: Omit<Operation, "operationId">) {
            if (operation !== null || busy)
                throw new ApiError(409, {
                    code: "PUBLICATION_PENDING",
                    message: "本页草稿尚未提交，请先核对待处理的发布。",
                    details: {},
                });
            const existing = markerValue(key);
            if (existing !== null) {
                setOperation(existing);
                return;
            }
            const operationId = uuid();
            try {
                localStorage.setItem(key, operationId);
            } catch {
                setError(blocked);
                return;
            }
            const request = { ...data, operationId };
            if (!pending.has(api)) pending.set(api, new Map());
            pending.get(api)!.set(operationId, request);
            setOperation(operationId);
            await run(operationId, "publish", request);
        },
        async reconcile() {
            if (!operation) return;
            if (!absent || markerValue(key) !== operation)
                await run(operation, "check");
            else if (frozen) await run(operation, "publish", frozen);
            else await run(operation, "stop");
        },
    };
}
