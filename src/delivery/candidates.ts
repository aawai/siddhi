import type { PoolClient } from "pg";
import { requireDependencies } from "../graph/edges.ts";
import type { AgreementSnapshot, ItemDetail } from "../../shared/items.ts";
import type { Item } from "../items/store.ts";
import { invalid } from "../write.ts";
import {
    prepareMaterials,
    bindMaterials,
    type Materials,
} from "./materials.ts";
import {
    beginReview,
    currentScope,
    invalidateRound,
    requireRevision,
} from "./review.ts";

export async function abandon(client: PoolClient, item: Item) {
    await invalidateRound(client, item);
    await client.query(
        "update candidates set status='abandoned' where id=$1 and status='submitted'",
        [item.candidateId],
    );
    item.candidateId = null;
    item.roundId = null;
}
export async function candidateSource(
    client: PoolClient,
    item: Item,
    candidateId: string,
) {
    const { rows } = await client.query<
        Pick<
            ItemDetail["candidates"][number],
            | "body"
            | "digest"
            | "status"
            | "implementations"
            | "attachmentIds"
            | "sources"
        > & { gitRevisionId: string | null }
    >(
        `select c.body,c.digest,c.status,c.implementations,c.git_revision_id as "gitRevisionId",
            array(select attachment_id from candidate_materials where candidate_id=c.id) as "attachmentIds",
            array(select case when s.document_id is null then
                json_build_object('kind','link','url',s.url,'version',s.version) else
                json_build_object('kind','document','documentId',s.document_id,'revision',s.revision,'digest',r.digest) end
                from candidate_sources s left join document_revisions r using(document_id,revision)
                where s.candidate_id=c.id order by s.ordinal) as sources
         from candidates c where c.item_id=$1 and c.agreement_id=$2 and c.id=$3`,
        [item.id, item.agreementId, candidateId],
    );
    return rows[0];
}

// Compare whole lines rather than trusting the editor's displayed range.
// FormData normalizes line endings; preserve the source separators byte for byte.
function restrictedBody(
    source: string,
    body: string,
    first: number,
    last: number,
) {
    const original = source.split(/(\r\n?|\n)/);
    const changes = body.split(/\r\n?|\n/);
    if (original.length !== changes.length * 2 - 1)
        invalid("局部修订不能增删行，请先扩大授权");
    let changed = false;
    for (let i = 0; i < changes.length; i++) {
        if (changes[i] === original[i * 2]) continue;
        if (i + 1 < first || i + 1 > last) invalid("正文超出授权修订范围");
        original[i * 2] = changes[i];
        changed = true;
    }
    if (!changed) invalid("请修改授权范围内的正文");
    return original.join("");
}
export async function addCandidate(
    client: PoolClient,
    item: Item,
    actorId: string,
    body: string,
    implementations: ItemDetail["candidates"][number]["implementations"],
    materials: Materials = {},
    {
        adoptionRunId,
        revisionScopeId,
        restoredFrom,
    }: {
        adoptionRunId?: string;
        revisionScopeId?: string;
        restoredFrom?: string;
    } = {},
) {
    if (item.kind === "standard") {
        const scope = await currentScope(client, item);
        if (scope?.id !== revisionScopeId)
            invalid("修订授权已变化，请重新核对修订范围");
        if (scope) {
            if (
                materials.attachmentIds?.length ||
                materials.sources?.length ||
                materials.gitRevisionId ||
                adoptionRunId
            )
                invalid("局部修订不能替换材料，请先扩大授权");
            const source = await candidateSource(client, item, scope.source_id);
            body = restrictedBody(
                source.body,
                body,
                scope.first_line,
                scope.last_line,
            );
            materials = {
                attachmentIds: source.attachmentIds,
                sources: source.sources,
                gitRevisionId: source.gitRevisionId ?? undefined,
            };
        }
    }
    const prepared = await prepareMaterials(
        client,
        item,
        body,
        materials,
        adoptionRunId,
    );
    await abandon(client, item);
    const { rows } = await client.query<{ id: string }>(
        `insert into candidates(workspace_id,item_id,agreement_id,version,parent_id,author_id,body,digest,status,implementations,git_revision_id,revision_scope_id,restored_from)
        select $1,$2,$3,coalesce(previous.version,0)+1,previous.id,$4,$5,$6,'submitted',$7,$8,$9,$10
        from (values(1)) seed(n) left join lateral (
            select id,version from candidates where item_id=$2 order by version desc limit 1
        ) previous on true returning id`,
        [
            item.workspaceId,
            item.id,
            item.agreementId,
            actorId,
            body,
            prepared.digest,
            JSON.stringify(implementations),
            prepared.gitRevisionId,
            revisionScopeId ?? null,
            restoredFrom ?? null,
        ],
    );
    item.candidateId = rows[0].id;
    await bindMaterials(client, item, prepared);
    item.status = "working";
    // Quick submissions run the same check in beginReview in this transaction.
    if (item.kind === "standard") await requireRevision(client, item);
}
export async function quickResult(
    client: PoolClient,
    item: Item,
    body: string,
) {
    if (!item.agreementId) {
        const snapshot: AgreementSnapshot = {
            goal: item.title,
            description: item.description,
            scope: "",
            exclusions: "",
            preserve: "",
            sourceRevision: null,
            decisionIds: [],
            endpoint: "candidate",
            assigneeId: item.ownerId,
        };
        const { rows } = await client.query<{ id: string }>(
            `insert into agreements(workspace_id,item_id,version,status,snapshot,author_id,acceptor_id)
            values($1,$2,1,'active',$3,$4,$4) returning id`,
            [item.workspaceId, item.id, snapshot, item.ownerId],
        );
        item.agreementId = rows[0].id;
        item.assigneeId = item.ownerId;
        await client.query(
            "insert into conditions(agreement_id,ordinal,body) values($1,0,$2)",
            [item.agreementId, item.title],
        );
    }
    await addCandidate(client, item, item.ownerId, body, []);
    const snapshot = JSON.stringify(
        await requireDependencies(client, item, item.ownerId),
    );
    await client.query(
        `insert into evidence(workspace_id,item_id,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body,item_revision,dependency_snapshot)
        select $1,$2,agreement_id,$4,id,revision,$5,'pass',$6,$7,$8 from conditions where agreement_id=$3`,
        [
            item.workspaceId,
            item.id,
            item.agreementId,
            item.candidateId,
            item.ownerId,
            body,
            item.revision + 1,
            snapshot,
        ],
    );
    await beginReview(client, item, snapshot);
}
