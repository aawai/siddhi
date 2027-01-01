import type { PoolClient } from "pg";
import {
    gitCheckout,
    gitRevision,
    gitCI,
    gitPush,
    gitRequest,
    type GitCheckout,
    type GitOverview,
    type GitPaths,
    type GitRevision,
} from "../../shared/git.ts";
import { getItem, authorizeItem, type Item } from "../items/store.ts";
import { fingerprint, notFound, Rejection, sha256 } from "../write.ts";
import { githubSlug } from "./github.ts";
import { checkFiles, repositories, requireRemote } from "./repository.ts";

const attribution = `id, actor_id as "actorId", to_json(created_at) as "createdAt"`;
const checkoutFields = `${attribution}, revision, repository, ref, baseline, paths, digest`;
const revisionFields = `${attribution}, revision, checkout_id as "checkoutId", baseline, commit_sha as "commit", patch, files, digest`;

export function canWriteGit(item: Item, actorId: string) {
    return (
        (actorId === item.ownerId || actorId === item.assigneeId) &&
        item.status !== "cancelled" &&
        item.status !== "done"
    );
}
function parseCheckout(row: Omit<GitCheckout, "github">) {
    const parsed = gitCheckout.safeParse({
        ...row,
        github: githubSlug(row.repository) !== null,
    });
    if (!parsed.success) corrupt();
    const { repository, ref, baseline, paths, digest } = parsed.data;
    if (fingerprint({ repository, ref, baseline, paths }) !== digest) corrupt();
    return parsed.data;
}
function corrupt(): never {
    throw new Rejection(409, "GIT_INTEGRITY", "Git 版本与冻结记录不一致");
}
export async function resolveGitInput(
    client: PoolClient,
    actorId: string,
    itemId: string,
    checkoutId: string,
    lock: boolean,
): Promise<GitCheckout> {
    await authorizeItem(client, actorId, itemId, lock);
    const checkout = await loadCheckout(client, itemId, checkoutId, lock);
    requireRemote(checkout.repository);
    return checkout;
}
async function loadCheckout(
    client: PoolClient,
    itemId: string,
    checkoutId: string,
    lock: boolean,
) {
    const { rows } = await client.query<Omit<GitCheckout, "github">>(
        `select ${checkoutFields} from git_checkouts where item_id=$1 and id=$2 ${lock ? "for share" : ""}`,
        [itemId, checkoutId],
    );
    const checkout = parseCheckout(rows[0] ?? notFound());
    const proof = await client.query(
        `select from audit
         where workspace_id=(select workspace_id from items where id=$1)
           and resource_id=$2 and actor_id=$3 and command='git.write'
           and details @> $4::jsonb`,
        [
            itemId,
            checkoutId,
            checkout.actorId,
            {
                kind: "checkout",
                itemId,
                baseline: checkout.baseline,
                revision: checkout.revision,
                digest: checkout.digest,
            },
        ],
    );
    if (proof.rowCount !== 1) corrupt();
    return checkout;
}
// A staged revision remains in Git history. Only a successful adoption of
// this exact run and revision releases it for later manual submissions.
const deliveryProof = `(source.command='git.write' or exists (
    select from audit adopted
    where adopted.workspace_id=source.workspace_id and adopted.resource_id=$1
      and adopted.command='execution.adopt'
      and adopted.details->>'runId'=source.details->>'runId'
      and adopted.details->>'gitRevisionId'=source.resource_id::text
))`;

export async function deliveryRevisions(client: PoolClient, itemId: string) {
    const { rows } = await client.query(
        `select r.id,r.baseline,r.commit_sha as "commit",r.digest
         from git_revisions r where r.item_id=$1 and exists (
             select from audit source
             where source.resource_id=r.id and source.actor_id=r.actor_id
               and source.command in ('git.write','execution.git')
               and source.details->>'kind'='revision'
               and source.details->>'itemId'=r.item_id::text
               and ${deliveryProof}
         ) order by r.id desc`,
        [itemId],
    );
    return rows;
}

// Caller already holds item authority. Verify immutable audit metadata as
// well as the body hash: a plausible but substituted file list is not proof.
export async function validatedRevision(
    client: PoolClient,
    itemId: string,
    revisionId: string,
    {
        runId,
        paths,
        lock = true,
    }: { runId?: string; paths?: GitPaths; lock?: boolean } = {},
): Promise<GitRevision> {
    const { rows } = await client.query<GitRevision>(
        `select ${revisionFields} from git_revisions where item_id=$1 and id=$2 ${lock ? "for share" : ""}`,
        [itemId, revisionId],
    );
    const parsed = gitRevision.safeParse(rows[0] ?? notFound());
    if (!parsed.success) corrupt();
    const revision = parsed.data;
    const { checkoutId, baseline, commit, digest, patch, files, actorId } =
        revision;
    if (sha256(patch) !== digest) corrupt();
    const checkout = await loadCheckout(client, itemId, checkoutId, lock);
    if (paths) requireRemote(checkout.repository);
    if (checkout.baseline !== baseline) corrupt();
    const proof = await client.query<{ allowed: boolean }>(
        `select case when $5::text is null then ${deliveryProof}
                     else source.command='git.write' or source.details->>'runId'=$5 end as allowed
         from audit source
         where workspace_id=(select workspace_id from items where id=$1)
           and resource_id=$2 and actor_id=$3 and command in ('git.write','execution.git')
           and details @> $4::jsonb ${lock ? "for share" : ""}`,
        [
            itemId,
            revisionId,
            actorId,
            {
                kind: "revision",
                itemId,
                checkoutId,
                baseline,
                commit,
                digest,
                revision: revision.revision,
                filesDigest: fingerprint(files),
            },
            runId ?? null,
        ],
    );
    if (proof.rowCount !== 1) corrupt();
    if (!proof.rows[0].allowed) notFound();
    checkFiles(files, checkout.paths);
    if (paths) checkFiles(files, paths);
    return revision;
}
export async function validateGitRevision(
    client: PoolClient,
    actorId: string,
    itemId: string,
    revisionId: string,
    paths: GitPaths,
    runId?: string,
): Promise<GitRevision> {
    await authorizeItem(client, actorId, itemId, true);
    return validatedRevision(client, itemId, revisionId, { runId, paths });
}
export async function overview(
    client: PoolClient,
    actorId: string,
    itemId: string,
): Promise<GitOverview> {
    const item = await getItem(client, actorId, itemId);
    const canWrite = canWriteGit(item, actorId);
    const checkouts = await client.query<Omit<GitCheckout, "github">>(
        `select ${checkoutFields} from git_checkouts where item_id=$1 order by id desc`,
        [itemId],
    );
    const revisions = await client.query<GitRevision>(
        `select ${revisionFields} from git_revisions where item_id=$1 order by id desc`,
        [itemId],
    );
    const events = await client.query<{
        payload: Record<string, unknown>;
        source: "manual" | "github" | "hosted";
        commit: string;
    }>(
        `select ${attribution}, revision_id as "revisionId", commit_sha as "commit", source, payload from git_events where item_id=$1 order by id desc`,
        [itemId],
    );
    const result: GitOverview = {
        repositories: canWrite ? repositories() : [],
        canWrite,
        currentRevisionId: revisions.rows[0]?.id ?? null,
        checkouts: checkouts.rows.map(parseCheckout),
        revisions: revisions.rows.map((row) => gitRevision.parse(row)),
        ci: [],
        pushes: [],
        requests: [],
    };
    for (const { payload, ...event } of events.rows) {
        if (event.source === "hosted") {
            const receipt = { ...payload, ...event };
            if (payload.action === "push")
                result.pushes.push(gitPush.parse(receipt));
            else result.requests.push(gitRequest.parse(receipt));
        } else if ("kind" in payload)
            result.requests.push(
                gitRequest.parse({
                    ...payload,
                    ...event,
                    headSha: event.source === "github" ? event.commit : null,
                }),
            );
        else result.ci.push(gitCI.parse({ ...payload, ...event }));
    }
    return result;
}
