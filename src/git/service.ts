import type { PoolClient } from "pg";
import {
    gitCheckout,
    gitRevision,
    gitCI,
    gitRequest,
    type GitCheckout,
    type GitOverview,
    type GitPaths,
    type GitRevision,
} from "../../shared/git.ts";
import { getItem, authorizeItem, type Item } from "../items/store.ts";
import { notFound, Rejection } from "../write.ts";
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
    return gitCheckout.parse({
        ...row,
        github: githubSlug(row.repository) !== null,
    });
}
export async function resolveGitInput(
    client: PoolClient,
    actorId: string,
    itemId: string,
    checkoutId: string,
    lock: boolean,
): Promise<GitCheckout> {
    await authorizeItem(client, actorId, itemId, lock);
    const { rows } = await client.query<Omit<GitCheckout, "github">>(
        `select ${checkoutFields} from git_checkouts where item_id=$1 and id=$2 ${lock ? "for share" : ""}`,
        [itemId, checkoutId],
    );
    const checkout = parseCheckout(rows[0] ?? notFound());
    requireRemote(checkout.repository);
    return checkout;
}
export async function validateGitRevision(
    client: PoolClient,
    actorId: string,
    itemId: string,
    revisionId: string,
    paths: GitPaths,
): Promise<GitRevision> {
    await authorizeItem(client, actorId, itemId, true);
    const { rows } = await client.query<GitRevision>(
        `select ${revisionFields} from git_revisions where item_id=$1 and id=$2 for share`,
        [itemId, revisionId],
    );
    const revision = gitRevision.parse(rows[0] ?? notFound());
    const checkout = await resolveGitInput(
        client,
        actorId,
        itemId,
        revision.checkoutId,
        true,
    );
    if (checkout.baseline !== revision.baseline)
        throw new Rejection(409, "GIT_BASELINE", "提交基线不一致");
    checkFiles(revision.files, checkout.paths);
    checkFiles(revision.files, paths);
    return revision;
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
        source: "manual" | "github";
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
        requests: [],
    };
    for (const { payload, ...event } of events.rows) {
        if ("kind" in payload)
            // readGitHub persists a PR only after matching the upstream head
            // to commit_sha. A manually pasted URL never makes this claim.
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
