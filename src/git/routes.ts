import { Hono } from "hono";
import { gitReferences } from "../../shared/git-reference.ts";
import type { PoolClient } from "pg";
import type { z } from "zod";
import {
    checkout,
    ciEvent,
    gitSync,
    mergeRequest,
    sourceRevision,
    type Checkout,
    type SourceRevision,
} from "../../shared/git.ts";
import { authorized, input, pathId, type RequestContext } from "../api.ts";
import type { Environment } from "../app.ts";
import { authorizeItem, getItem } from "../items/store.ts";
import {
    applyOnce,
    fingerprint,
    invalid,
    notFound,
    replay,
    Rejection,
} from "../write.ts";
import { checkPullUrl, readGitHub, type GitEvent } from "./github.ts";
import {
    inspectRevision,
    requireRemote,
    resolveBaseline,
} from "./repository.ts";
import {
    canWriteGit,
    deliveryRevisions,
    overview,
    resolveGitInput,
    validatedRevision,
} from "./service.ts";

export const gitRoutes = new Hono<Environment>();
const prefix = "/items/:id/git";
gitRoutes.get(prefix, async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            overview(client, actor.id, pathId(c)),
        ),
    ),
);
gitRoutes.get(prefix + "/revisions", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const itemId = pathId(c);
            await authorizeItem(client, actor.id, itemId);
            return gitReferences.parse(await deliveryRevisions(client, itemId));
        }),
    ),
);
gitRoutes.get(prefix + "/revisions/:revisionId", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const itemId = pathId(c);
            await authorizeItem(client, actor.id, itemId);
            return validatedRevision(client, itemId, pathId(c, "revisionId"), {
                lock: false,
            });
        }),
    ),
);
gitRoutes.get(prefix + "/revisions/:revisionId/patch", async (c) => {
    const revisionId = pathId(c, "revisionId");
    const patch = await authorized(c, async (client, actor) => {
        const itemId = pathId(c);
        await authorizeItem(client, actor.id, itemId);
        const { rows } = await client.query<{ patch: string }>(
            "select patch from git_revisions where item_id=$1 and id=$2",
            [itemId, revisionId],
        );
        return rows[0]?.patch ?? notFound();
    });
    return c.body(patch, 200, {
        "Content-Type": "text/x-patch; charset=utf-8",
        "Content-Disposition": `attachment; filename="${revisionId}.patch"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    });
});

type Command =
    | { kind: "checkout"; data: Checkout }
    | { kind: "revision"; data: SourceRevision }
    | {
          kind: "event";
          data: z.infer<typeof ciEvent> | z.infer<typeof mergeRequest>;
      }
    | { kind: "sync"; data: z.infer<typeof gitSync> };
type Persist = (
    client: PoolClient,
) => Promise<{ id: string; details: Record<string, unknown> }>;
type Prepare = () => Promise<Persist>;

// Bind all remote work to an authorized, immutable input. The I/O phase has
// no open transaction. Re-check session, role, item version and allowlist at
// commit; competing operations can only win a single audit/receipt.
async function prepare(
    client: PoolClient,
    actorId: string,
    itemId: string,
    command: Command,
): Promise<Prepare> {
    if (command.kind === "checkout") {
        const { repository, revision, paths } = command.data;
        requireRemote(repository);
        return async () => {
            const { baseline, ref } = await resolveBaseline(
                repository,
                command.data.ref,
            );
            const digest = fingerprint({ repository, ref, baseline, paths });
            return async (db) => {
                requireRemote(repository);
                const { rows } = await db.query<{ id: string }>(
                    `insert into git_checkouts(item_id,actor_id,revision,repository,ref,baseline,paths,digest)
                    values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
                    [
                        itemId,
                        actorId,
                        revision,
                        repository,
                        ref,
                        baseline,
                        paths,
                        digest,
                    ],
                );
                return { id: rows[0].id, details: { baseline, digest } };
            };
        };
    }
    if (command.kind === "revision") {
        const { data } = command;
        const { checkoutId, baseline, revision } = data;
        const source = await resolveGitInput(
            client,
            actorId,
            itemId,
            checkoutId,
            true,
        );
        return async () => {
            const { files, patch, digest } = await inspectRevision(
                source,
                data,
            );
            const commit = "commit" in data ? data.commit : null;
            return async (db) => {
                requireRemote(source.repository);
                const { rows } = await db.query<{ id: string }>(
                    `insert into git_revisions(item_id,actor_id,revision,checkout_id,baseline,commit_sha,patch,files,digest)
                    values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
                    [
                        itemId,
                        actorId,
                        revision,
                        checkoutId,
                        baseline,
                        commit,
                        patch,
                        JSON.stringify(files),
                        digest,
                    ],
                );
                return {
                    id: rows[0].id,
                    details: {
                        checkoutId,
                        baseline,
                        commit,
                        digest,
                        filesDigest: fingerprint(files),
                    },
                };
            };
        };
    }
    const { revisionId } = command.data;
    const { rows } = await client.query<{
        repository: string;
        commit: string | null;
    }>(
        `select c.repository,r.commit_sha as "commit" from git_revisions r join git_checkouts c on r.checkout_id=c.id where r.item_id=$1 and r.id=$2`,
        [itemId, revisionId],
    );
    const { repository, commit } = rows[0] ?? notFound();
    if (!commit) invalid("仅可为已冻结的提交关联 PR 或 CI");
    if (command.kind === "event" && command.data.commit !== commit)
        throw new Rejection(409, "GIT_COMMIT", "提交与所选版本不匹配");
    return async () => {
        const source = command.kind === "sync" ? "github" : "manual";
        let events: GitEvent[];
        if (command.kind === "sync")
            events = await readGitHub(repository, commit);
        else {
            const {
                operationId: _operation,
                revisionId: _revision,
                commit: _commit,
                ...event
            } = command.data;
            if ("kind" in event && event.kind === "github")
                checkPullUrl(repository, event.url);
            events = [event];
        }
        return async (db) => {
            if (source === "github") requireRemote(repository);
            const inserted = await db.query<{ id: string }>(
                `insert into git_events(item_id,actor_id,revision_id,commit_sha,source,payload)
                select $1,$2,$3,$4,$5,value from jsonb_array_elements($6::jsonb) with ordinality order by ordinality desc returning id`,
                [
                    itemId,
                    actorId,
                    revisionId,
                    commit,
                    source,
                    JSON.stringify(events),
                ],
            );
            return {
                id: source === "manual" ? inserted.rows[0].id : revisionId,
                details: { revisionId, commit, source, count: events.length },
            };
        };
    };
}
function stale(): never {
    throw new Rejection(409, "GIT_STALE", "事项已更新，请刷新后重新核对");
}
async function write(c: RequestContext, command: Command) {
    const itemId = pathId(c);
    const payload = { itemId, ...command };
    const plan = await authorized(c, async (client, actor) => {
        const item = await getItem(client, actor.id, itemId, true);
        const action = {
            actorId: actor.id,
            workspaceId: item.workspaceId,
            command: "git.write",
            operationId: command.data.operationId,
        };
        const prior = await replay(
            client,
            action,
            () => authorizeItem(client, actor.id, itemId, true),
            fingerprint(payload),
        );
        if (prior) return { prior };
        if (!canWriteGit(item, actor.id)) notFound();
        if (
            "revision" in command.data &&
            command.data.revision !== item.revision
        )
            stale();
        return {
            prior: null,
            action,
            revision: item.revision,
            run: await prepare(client, actor.id, itemId, command),
        };
    });
    if (plan.prior) return c.json({ id: plan.prior.id });
    const persist = await plan.run();
    const result = await authorized(c, async (client, actor) => {
        const item = await getItem(client, actor.id, itemId, true);
        if (
            actor.id !== plan.action.actorId ||
            item.workspaceId !== plan.action.workspaceId
        )
            notFound();
        return applyOnce(
            client,
            plan.action,
            payload,
            () => authorizeItem(client, actor.id, itemId, true),
            async () => {
                if (!canWriteGit(item, actor.id)) notFound();
                if (plan.revision !== item.revision) stale();
                const { id, details } = await persist(client);
                return {
                    id,
                    revision: item.revision,
                    details: { ...details, itemId, kind: command.kind },
                };
            },
        );
    });
    return c.json({ id: result.id });
}
gitRoutes.post(prefix + "/checkouts", async (c) =>
    write(c, { kind: "checkout", data: await input(c, checkout) }),
);
gitRoutes.post(prefix + "/revisions", async (c) =>
    write(c, { kind: "revision", data: await input(c, sourceRevision) }),
);
gitRoutes.post(prefix + "/ci", async (c) =>
    write(c, { kind: "event", data: await input(c, ciEvent) }),
);
gitRoutes.post(prefix + "/requests", async (c) =>
    write(c, { kind: "event", data: await input(c, mergeRequest) }),
);
gitRoutes.post(prefix + "/sync", async (c) =>
    write(c, { kind: "sync", data: await input(c, gitSync) }),
);
