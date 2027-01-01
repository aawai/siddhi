import { Hono } from "hono";
import type { PoolClient } from "pg";
import {
    catalogRequest,
    controlChange,
    modelChange,
    originGrant,
    providerChange,
} from "../../shared/providers.ts";
import { authorized, input, pathId, type RequestContext } from "../api.ts";
import type { Environment } from "../app.ts";
import { workspaceAccess, type Principal } from "../identity/access.ts";
import { forbidden } from "../write.ts";
import { catalog } from "./refresh.ts";
import {
    changeControl,
    exits,
    grantOrigin,
    lockHosted,
    origins,
    withdraw,
} from "./control.ts";
import { modelGate } from "./gate.ts";
import { readDirectory, saveModel, saveProvider } from "./settings.ts";

const prefix = "/workspaces/:id/ai";
export const modelRoutes = new Hono<Environment>();
function owner<T>(
    c: RequestContext,
    run: (client: PoolClient, actor: Principal, space: string) => Promise<T>,
    local = false,
) {
    const space = pathId(c);
    return authorized(c, async (client, actor) => {
        const { role } = await workspaceAccess(
            client,
            space,
            actor.id,
            c.req.method === "POST",
        );
        if (role !== "owner" || (local && !actor.localOwner)) forbidden();
        return run(client, actor, space);
    });
}
modelRoutes.get(prefix, async (c) =>
    c.json(
        await owner(c, (client, _, space) =>
            readDirectory(client, c.get("db"), space),
        ),
    ),
);
modelRoutes.get(prefix + "/exits", async (c) => {
    const gate = await interlock(c);
    return c.json(
        await gate.decide(() =>
            owner(c, (client, _, space) => exits(client, space)),
        ),
    );
});
modelRoutes.get(prefix + "/origins", async (c) =>
    c.json(await owner(c, (client, _, space) => origins(client, space), true)),
);

// Authenticate before allocating a per-workspace queue. The actual command
// rechecks the session and management role in the committing transaction.
async function interlock(c: RequestContext, local = false) {
    const space = await owner(c, async (_c, _actor, space) => space, local);
    return modelGate(c.get("db").pool, space);
}
modelRoutes.post(prefix + "/control", async (c) => {
    const data = await input(c, controlChange);
    const gate = await interlock(c);
    return c.json(
        await gate.decide(async () => {
            const { changed, receipt } = await owner(
                c,
                (client, actor, space) =>
                    changeControl(client, space, actor.id, data),
            );
            if (changed && !data.enabled) gate.close();
            return receipt;
        }),
    );
});
modelRoutes.post(prefix + "/origins", async (c) => {
    const data = await input(c, originGrant);
    const gate = await interlock(c, true);
    return c.json(
        await gate.decide(async () => {
            const { receipt, changed } = await owner(
                c,
                async (client, actor, space) => {
                    const result = await grantOrigin(
                        client,
                        space,
                        actor.id,
                        data,
                    );
                    if (
                        result.changed &&
                        !data.allow &&
                        data.purpose === "generation"
                    ) {
                        const runs = gate.runsFor(data);
                        if (runs.length) {
                            await lockHosted(client, space);
                            await withdraw(client, space, "settings", runs);
                        }
                    }
                    return result;
                },
                true,
            );
            // An unresolved destination has no trusted class yet. Its final
            // decision will read the new policy instead of trusting the URL.
            if (changed && !data.allow) gate.stopFlights(data);
            return receipt;
        }),
    );
});
async function changeSettings(c: RequestContext, provider: boolean) {
    const data = provider
        ? await input(c, providerChange)
        : await input(c, modelChange);
    const gate = await interlock(c);
    return gate.decide(async () => {
        const { receipt, replaced } = await owner(
            c,
            async (client, actor, space) => {
                await lockHosted(client, space);
                let replaced = false;
                if ("baseUrl" in data && data.providerId)
                    replaced = !!(
                        await client.query(
                            "select from model_providers where workspace_id=$1 and id=$2 and revision=$3",
                            [space, data.providerId, data.revision],
                        )
                    ).rowCount;
                const receipt =
                    "baseUrl" in data
                        ? await saveProvider(
                              client,
                              c.get("db"),
                              actor.id,
                              space,
                              data,
                          )
                        : await saveModel(
                              client,
                              c.get("db"),
                              actor.id,
                              space,
                              data,
                          );
                await withdraw(client, space, "settings");
                return { receipt, replaced };
            },
        );
        if (replaced) gate.stopFlights(receipt.id);
        return receipt;
    });
}
modelRoutes.post(prefix + "/providers", async (c) =>
    c.json(await changeSettings(c, true)),
);
modelRoutes.post(prefix + "/models", async (c) =>
    c.json(await changeSettings(c, false)),
);
modelRoutes.post(prefix + "/catalog", async (c) => {
    const data = await input(c, catalogRequest);
    const actorId = await owner(c, async (_, actor) => actor.id);
    return c.json(await catalog(c, actorId, pathId(c), data));
});
