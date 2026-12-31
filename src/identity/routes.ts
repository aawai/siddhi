import { Hono } from "hono";
import { setCookie, deleteCookie } from "hono/cookie";
import {
    credentials,
    createTeam,
    createProject,
    disable,
    grant,
    invite,
    project,
    redeemInvite,
    session,
    invitation,
} from "../../shared/identity.ts";
import type { Environment } from "../app.ts";
import {
    authorized,
    input,
    pathId,
    requireSession,
    sessionCookie,
    sessionEpoch,
    sessionHash,
    type RequestContext,
} from "../api.ts";
import { forbidden, transaction } from "../write.ts";
import { currentActor } from "./access.ts";
import * as accounts from "./accounts.ts";
import * as spaces from "./workspaces.ts";

function cookieOptions(c: RequestContext) {
    return {
        path: "/",
        secure: c.get("policy").secure,
        httpOnly: true,
        sameSite: "Lax" as const,
    };
}
function signedIn(c: RequestContext, token: string) {
    setCookie(c, sessionCookie(c), token, {
        ...cookieOptions(c),
        maxAge: 7 * 24 * 60 * 60,
    });
    return c.json({ ok: true });
}
export const identityRoutes = new Hono<Environment>();
identityRoutes.get("/session", async (c) => {
    const { localSetup, insecure } = c.get("policy");
    const data = await transaction(
        c.get("db").pool,
        async (client) => {
            const actor = await currentActor(client, sessionHash(c));
            if (
                c.req.header("X-Expected-User-Id") !== undefined ||
                c.req.header("X-Expected-Epoch") !== undefined
            )
                requireSession(c, actor);
            const initialized =
                !!actor ||
                !!(await client.query("select from accounts where local_owner"))
                    .rowCount;
            return session.parse({
                initialized,
                localSetup,
                insecure,
                localOwner: actor?.localOwner ?? false,
                user: actor ? { id: actor.id, handle: actor.handle } : null,
                epoch: actor ? sessionEpoch(c) : null,
                workspaces: actor
                    ? await spaces.listWorkspaces(client, actor)
                    : [],
            });
        },
        true,
    );
    return c.json(data);
});
identityRoutes.post("/setup", async (c) => {
    if (!c.get("policy").localSetup) forbidden();
    const user = await input(c, credentials);
    return signedIn(
        c,
        await transaction(c.get("db").pool, (client) =>
            accounts.createOwner(client, user),
        ),
    );
});
identityRoutes.post("/login", async (c) => {
    const user = await input(c, credentials);
    return signedIn(
        c,
        await transaction(c.get("db").pool, (client) =>
            accounts.login(client, user),
        ),
    );
});
identityRoutes.post("/redeem", async (c) => {
    const user = await input(c, redeemInvite);
    return signedIn(
        c,
        await transaction(c.get("db").pool, (client) =>
            accounts.redeem(client, user),
        ),
    );
});
identityRoutes.post("/logout", async (c) => {
    await authorized(
        c,
        (client, actor) => accounts.logout(client, actor, sessionHash(c)!),
        "logout",
    );
    deleteCookie(c, sessionCookie(c), cookieOptions(c));
    return c.json({ ok: true });
});
identityRoutes.post("/teams", async (c) => {
    const { name } = await input(c, createTeam);
    return c.json(
        await authorized(c, (client, actor) =>
            spaces.createTeam(client, actor, name),
        ),
        201,
    );
});
identityRoutes.post("/workspaces/:id/projects", async (c) => {
    const data = await input(c, createProject);
    return c.json(
        await authorized(c, (client, actor) =>
            spaces.createProject(client, actor, pathId(c), data),
        ),
        201,
    );
});
identityRoutes.get("/projects/:id", async (c) =>
    c.json(
        project.parse(
            await authorized(c, (client, actor) =>
                spaces.getProject(client, actor, pathId(c)),
            ),
        ),
    ),
);
identityRoutes.post("/workspaces/:id/invitations", async (c) => {
    const { projectId } = await input(c, invite);
    return c.json(
        invitation.parse(
            await authorized(c, (client, actor) =>
                spaces.issueInvite(client, actor, pathId(c), projectId),
            ),
        ),
        201,
    );
});
identityRoutes.post("/projects/:id/access", async (c) => {
    const data = await input(c, grant);
    await authorized(c, (client, actor) =>
        spaces.setGrant(client, actor, pathId(c), data.userId, data.grant),
    );
    return c.json({ ok: true });
});
identityRoutes.post("/workspaces/:id/disable", async (c) => {
    const { userId } = await input(c, disable);
    await authorized(c, (client, actor) =>
        spaces.disableAccount(client, actor, pathId(c), userId),
    );
    return c.json({ ok: true });
});
