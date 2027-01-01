import { useLayoutEffect, useRef } from "react";
import type { ZodType } from "zod";
import type { CreateDocument, SaveDocument } from "../../shared/documents.ts";
import { receipt } from "../../shared/items.ts";
import {
    reconciliation,
    type DocumentCommand,
} from "../../shared/reconciliation.ts";
import { ApiError, type ApiClient } from "./api.ts";
import { useLogin } from "./identity/session.tsx";
import { uuid } from "./uuid.ts";

type DocumentOperation = {
    command: DocumentCommand;
    target: string | null;
    operationId: string;
    snapshot: CreateDocument | SaveDocument | null;
};
export async function checkSave(
    api: ApiClient,
    workspaceId: string,
    operation: DocumentOperation,
    signal: AbortSignal,
) {
    const { command, target, operationId, snapshot } = operation;
    const path =
        "/workspaces/" +
        workspaceId +
        "/receipts/" +
        command +
        "/" +
        operationId +
        "/check?target=" +
        (target ?? "workspace");
    // A rejected frozen payload (e.g. too many blocks) cannot be retried.
    // Still fence this exact operation before letting the user save a correction.
    let payload = snapshot;
    // Poll only the check endpoint. No timer may reissue the business command.
    for (let n = 0; n < 6; n++) {
        signal.throwIfAborted();
        let result;
        try {
            result = await api.post(path, payload, reconciliation);
        } catch (error) {
            if (
                !payload ||
                !(
                    error instanceof ApiError &&
                    error.status === 400 &&
                    error.code === "INVALID_INPUT"
                )
            )
                throw error;
            signal.throwIfAborted();
            payload = null;
            result = await api.post(path, null, reconciliation);
        }
        signal.throwIfAborted();
        if (result.state !== "processing") return result;
        if (n < 5)
            await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
    return { state: "unknown" } as const;
}

export function useOperation(workspaceId: string) {
    const submit = useIntent();
    return (path: string, command: string, data: object) =>
        submit(path, data, receipt, { workspaceId, command });
}

// A node credential can only be returned by the issuing request. Commands
// without a generic receipt endpoint retain the same intent for explicit retry.
export function useIntent(recheckAccess?: () => Promise<void>) {
    const { api } = useLogin();
    const active = useRef(false);
    useLayoutEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
        };
    }, []);
    function checkActive() {
        if (!active.current) throw new DOMException("页面已关闭", "AbortError");
    }
    const prior = useRef<{ key: string; operationId: string } | null>(null);
    return async <T>(
        path: string,
        data: object,
        schema: ZodType<T>,
        recovery?: { workspaceId: string; command: string },
    ) => {
        const key = JSON.stringify([path, recovery, data]);
        if (prior.current?.key !== key)
            prior.current = { key, operationId: uuid() };
        const { operationId } = prior.current;
        let result;
        try {
            result = await api.post(path, { ...data, operationId }, schema);
        } catch (error) {
            checkActive();
            if (
                recheckAccess &&
                error instanceof ApiError &&
                [403, 404].includes(error.status)
            )
                await recheckAccess();
            if (!recovery || (error instanceof ApiError && error.status < 500))
                throw error;
            const { workspaceId, command } = recovery;
            // Preserve a receipt 404: the feature must recheck access to its
            // document or item before continuing to display the old content.
            result = await api.get(
                "/workspaces/" +
                    workspaceId +
                    "/receipts/" +
                    command +
                    "/" +
                    operationId,
                schema,
            );
        }
        checkActive();
        if (prior.current?.operationId === operationId) prior.current = null;
        return result;
    };
}
