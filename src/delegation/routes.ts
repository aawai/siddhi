import { Hono } from "hono";
import type { PoolClient } from "pg";
import {
    delegationChange,
    type DelegationChange,
    type DelegationScope,
} from "../../shared/delegation.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { projectAccess, workspaceAccess } from "../identity/access.ts";
import { getItem } from "../items/store.ts";
import { modelGate } from "../models/gate.ts";
import { applyOnce, forbidden, invalid, notFound } from "../write.ts";
import { readDelegation, requireCurrent, type Target } from "./policy.ts";
import { withdrawAbove } from "./withdraw.ts";

async function access(
    client: PoolClient,
    actorId: string,
    scope: DelegationScope,
    id: string,
    lock = false,
): Promise<{ target: Target; editable: boolean }> {
    if (scope === "item") {
        const item = await getItem(client, actorId, id, lock);
        return { target: item, editable: item.ownerId === actorId };
    }
    if (scope === "project") {
        const project = await projectAccess(client, id, actorId, lock);
        return {
            target: {
                workspaceId: project.workspaceId,
                projectId: id,
                id: null,
            },
            editable: project.ownerId === actorId,
        };
    }
    const space = await workspaceAccess(client, id, actorId, lock);
    return {
        target: { workspaceId: id, projectId: null, id: null },
        editable: space.role === "owner",
    };
}

async function save(
    client: PoolClient,
    actorId: string,
    scope: DelegationScope,
    id: string,
    workspaceId: string,
    data: DelegationChange,
) {
    const { target, editable } = await access(client, actorId, scope, id, true);
    if (!editable || workspaceId !== target.workspaceId) forbidden();
    const { ceiling, defaultMode, operationId } = data;
    return applyOnce(
        client,
        { workspaceId, actorId, operationId, command: "delegation." + scope },
        { id, ...data },
        async (resource) => {
            if (resource !== id) notFound();
        },
        async () => {
            const current = await readDelegation(client, target);
            requireCurrent(current, data.token);
            const parent =
                scope === "workspace"
                    ? 4
                    : Math.min(
                          current.workspaceCeiling,
                          scope === "item" ? (current.projectCeiling ?? 4) : 4,
                      );
            if (ceiling === null ? scope !== "item" : ceiling > parent)
                invalid("上限不能超过上级设置，只有事项可以改为继承");
            if (
                scope === "project"
                    ? defaultMode === undefined || defaultMode > ceiling!
                    : defaultMode !== undefined
            )
                invalid("只有项目需要默认模式，且不得超过项目上限");
            // Keep an explicit revision even when reverting to inheritance.
            const { rows } = await client.query<{ revision: number }>(
                `insert into delegation_policies as d
                    (workspace_id,project_id,item_id,revision,ceiling,default_mode)
                 values ($1,$2,$3,1,$4,$5)
                 on conflict (workspace_id,project_id,item_id) do update
                 set revision=d.revision+1,ceiling=excluded.ceiling,default_mode=excluded.default_mode
                 returning revision`,
                [
                    workspaceId,
                    scope === "project" ? id : null,
                    target.id,
                    ceiling,
                    defaultMode,
                ],
            );
            if (ceiling !== null && ceiling < current.effectiveCeiling)
                await withdrawAbove(client, target, ceiling);
            return {
                id,
                revision: rows[0].revision,
                details: { ceiling, defaultMode },
            };
        },
    );
}

export const delegationRoutes = new Hono<Environment>();
for (const scope of ["workspace", "project", "item"] as const) {
    const path = `/${scope}s/:id/delegation`;
    delegationRoutes.get(path, async (c) => {
        const id = pathId(c);
        return c.json(
            await authorized(c, async (client, actor) => {
                const { target, editable } = await access(
                    client,
                    actor.id,
                    scope,
                    id,
                );
                return { ...(await readDelegation(client, target)), editable };
            }),
        );
    });
    delegationRoutes.post(path, async (c) => {
        const id = pathId(c);
        const data = await input(c, delegationChange);
        // Never allocate a gate or wait for it while holding a DB connection.
        const workspaceId = await authorized(c, async (client, actor) => {
            const { target, editable } = await access(
                client,
                actor.id,
                scope,
                id,
            );
            if (!editable) forbidden();
            return target.workspaceId;
        });
        const gate = modelGate(c.get("db").pool, workspaceId);
        return c.json(
            await gate.decide(() =>
                authorized(c, (client, actor) =>
                    save(client, actor.id, scope, id, workspaceId, data),
                ),
            ),
        );
    });
}
