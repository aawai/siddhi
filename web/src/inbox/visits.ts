import { useEffect, useRef } from "react";
import { success } from "../../../shared/identity.ts";
import type { ApiClient } from "../api.ts";
import { useLogin } from "../identity/session.tsx";

export const visitProblems = new WeakMap<ApiClient, string>();

export function useVisit(
    workspaceId: string,
    itemId?: string,
    documentId?: string,
): void {
    const { api } = useLogin();
    const last = useRef<{ api: ApiClient; target: string } | null>(null);
    useEffect(() => {
        if (!itemId && !documentId) {
            last.current = null;
            return;
        }
        const target = `${workspaceId}:${itemId}:${documentId}`;
        if (last.current?.api === api && last.current.target === target) return;
        last.current = { api, target };
        void api
            .post(
                `/workspaces/${workspaceId}/inbox/visits`,
                itemId ? { itemId } : { documentId },
                success,
            )
            .then(
                () => visitProblems.delete(api),
                () => visitProblems.set(api, workspaceId),
            );
    }, [api, workspaceId, itemId, documentId]);
}
