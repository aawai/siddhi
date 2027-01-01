import type { PoolClient } from "pg";
import type { DelegationView } from "../../shared/delegation.ts";
import { mode } from "../../shared/execution.ts";
import { fingerprint, invalid, Rejection } from "../write.ts";

// The caller authorizes the resource and derives its parents from storage.
export type Target = {
    workspaceId: string;
    projectId: string | null;
    id: string | null;
};
export async function readDelegation(
    client: PoolClient,
    target: Target,
): Promise<DelegationView> {
    const { workspaceId, projectId, id } = target;
    const { rows } = await client.query<{
        enabled: boolean;
        generation: number;
        workspace: number;
        project: number;
        preferred: number;
        item: number | null;
        revisions: number[];
    }>(
        `select coalesce(c.enabled,false) as enabled,coalesce(c.generation,1) as generation,
            coalesce(w.ceiling,1) as workspace,coalesce(p.ceiling,1) as project,
            coalesce(p.default_mode,1) as preferred,i.ceiling as item,
            array[coalesce(w.revision,0),coalesce(p.revision,0),coalesce(i.revision,0)] as revisions
         from (select $1::uuid as workspace_id) s
         left join model_controls c using (workspace_id)
         left join delegation_policies w on w.workspace_id=s.workspace_id and w.project_id is null and w.item_id is null
         left join delegation_policies p on p.workspace_id=s.workspace_id and p.project_id=$2 and p.item_id is null
         left join delegation_policies i on i.workspace_id=s.workspace_id and i.item_id=$3 and i.project_id is null`,
        [workspaceId, projectId, id],
    );
    const row = rows[0];
    const projectCeiling = projectId ? row.project : null;
    const projectDefault = projectId ? row.preferred : null;
    const effectiveCeiling = row.enabled
        ? Math.min(row.workspace, projectCeiling ?? 4, row.item ?? 4)
        : 0;
    return {
        workspaceCeiling: row.workspace,
        projectCeiling,
        projectDefault,
        itemCeiling: row.item,
        aiEnabled: row.enabled,
        effectiveCeiling,
        effectiveDefault: Math.min(effectiveCeiling, projectDefault ?? 1),
        // Include inherited revisions and AI generation, even across ABA changes.
        token: fingerprint({ workspaceId, projectId, id, row }),
    };
}
export function requireCurrent(view: DelegationView, token: string) {
    if (view.token !== token)
        throw new Rejection(
            409,
            "MODE_CHANGED",
            "委托设置已变化，请刷新后重新核对",
        );
}

// Bind a fresh choice to its preview. A continuing lease only needs to stay
// within the current bounds: widening a cap does not revoke eligible work.
export async function requireMode(
    client: PoolClient,
    item: Target,
    requested: number,
    token?: string,
) {
    if (!mode.safeParse(requested).success)
        invalid("请选择 L0 至 L4 的委托模式");
    if (requested === 0 && token === undefined) return;
    const view = await readDelegation(client, item);
    if (token !== undefined) requireCurrent(view, token);
    if (requested > view.effectiveCeiling)
        throw new Rejection(
            409,
            "MODE_LIMIT",
            `当前最多可选 L${view.effectiveCeiling}，请降低委托模式`,
        );
}
