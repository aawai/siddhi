import { useRef } from "react";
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
    // Poll only the check endpoint. No timer may reissue the business command.
    for (let n = 0; n < 6; n++) {
        signal.throwIfAborted();
        const result = await api.post(path, snapshot, reconciliation);
        signal.throwIfAborted();
        if (result.state !== "processing") return result;
        if (n < 5)
            await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
    return { state: "unknown" } as const;
}

export function useOperation(workspaceId: string) {
    const { api } = useLogin();
    const prior = useRef<{ key: string; operationId: string } | null>(null);
    return async (path: string, command: string, data: object) => {
        const key = JSON.stringify([path, command, data]);
        if (prior.current?.key !== key)
            prior.current = { key, operationId: uuid() };
        const { operationId } = prior.current;
        let result;
        try {
            result = await api.post(path, { ...data, operationId }, receipt);
        } catch (error) {
            if (error instanceof ApiError && error.status < 500) throw error;
            try {
                result = await api.get(
                    "/workspaces/" +
                        workspaceId +
                        "/receipts/" +
                        command +
                        "/" +
                        operationId,
                    receipt,
                );
            } catch (checkError) {
                if (checkError instanceof ApiError && checkError.status === 404)
                    throw error;
                throw checkError;
            }
        }
        if (prior.current?.operationId === operationId) prior.current = null;
        return result;
    };
}
