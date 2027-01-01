import type { PoolClient } from "pg";
import type { Proposal } from "../../shared/items.ts";
import type { ProseNode } from "../../shared/documents.ts";
import type { AuthorId, ClauseImpact, Scope } from "../../shared/clauses.ts";
import type { Item } from "../items/store.ts";
import { resourceAccess } from "../identity/access.ts";
import { openDocument } from "../documents/head.ts";
import { invalid, notFound, Rejection } from "../write.ts";
import { difference } from "./difference.ts";

export function stale(): never {
    throw new Rejection(
        409,
        "CLAUSE_STALE",
        "条款依据已变化，请重新核对当前修订",
    );
}

export async function bindClauses(
    client: PoolClient,
    item: Item,
    agreementId: string,
    conditions: Proposal["conditions"],
): Promise<void> {
    const ids: string[] = [],
        ordinals: number[] = [];
    for (const [index, condition] of conditions.entries()) {
        const refs = condition.clauseIds;
        if (!refs?.length) continue;
        if (new Set(refs).size !== refs.length)
            invalid("同一条件不能重复关联条款");
        for (const id of refs) {
            ids.push(id);
            ordinals.push(index);
        }
    }
    if (!ids.length) return;
    const unique = [...new Set(ids)];
    const { rows } = await client.query<{
        documentId: string;
        revision: number;
        deciderId: string;
    }>(
        `select document_id as "documentId",revision,decider_id as "deciderId" from clauses where workspace_id=$1 and id=any($2::uuid[]) order by document_id,decider_id`,
        [item.workspaceId, unique],
    );
    if (rows.length !== unique.length) notFound();
    let documentId = "",
        deciderId = "";
    let head;
    for (const row of rows) {
        if (!head || row.documentId !== documentId) {
            documentId = row.documentId;
            head = await openDocument(client, item.ownerId, documentId, true);
            deciderId = item.ownerId;
        }
        if (row.revision !== head.revision) stale();
        if (row.deciderId !== deciderId) {
            deciderId = row.deciderId;
            await resourceAccess(client, head, deciderId, true);
        }
    }
    const bound = await client.query(
        `insert into condition_clauses(workspace_id,item_id,agreement_id,condition_id,clause_id)
        select $1,$2,c.agreement_id,c.id,b.id from unnest($4::uuid[],$5::integer[]) b(id,ordinal)
        join conditions c on c.agreement_id=$3 and c.ordinal=b.ordinal`,
        [item.workspaceId, item.id, agreementId, ids, ordinals],
    );
    if (bound.rowCount !== ids.length) invalid("约定条件与条款不匹配");
}

type Link = Scope & {
    documentId: string;
    revision: number;
    blockId: string;
    deciderId: string;
};
type Basis = Link & {
    title: string;
    body: string;
    after: string | null;
    newRevision: number;
    authorId: AuthorId;
    state: ClauseImpact["state"];
    pending: string | null;
};

// Obtain the head locks before reading revision data: a document save can have
// committed while waiting for the lock under READ COMMITTED.
export async function readBasis(
    client: PoolClient,
    actorId: string,
    scope: Partial<Scope> & { itemId: string },
    lock: boolean,
    onlyChanged = false,
    signers: string[] = [],
) {
    const { rows } = await client.query<Link>(
        `select b.item_id as "itemId", b.agreement_id as "agreementId",b.condition_id as "conditionId",
        c.id as "clauseId", c.document_id as "documentId",c.revision,c.block_id as "blockId",c.decider_id as "deciderId"
        from condition_clauses b join clauses c on c.id=b.clause_id
        where b.item_id=$1 and ($2::uuid is null or b.agreement_id=$2) and ($3::uuid is null or b.condition_id=$3)
        and ($4::uuid is null or b.clause_id=$4) order by c.document_id,b.agreement_id,b.condition_id,c.id`,
        [scope.itemId, scope.agreementId, scope.conditionId, scope.clauseId],
    );
    const links: Basis[] = [];
    let restricted = false;
    const groups = new Map<string, Link[]>();
    for (const row of rows) {
        const group = groups.get(row.documentId);
        if (group) group.push(row);
        else groups.set(row.documentId, [row]);
    }
    for (const [documentId, bindings] of groups) {
        let head;
        try {
            head = await openDocument(client, actorId, documentId, lock);
            for (const signer of signers)
                if (signer !== actorId)
                    await resourceAccess(client, head, signer, lock);
        } catch (error) {
            if (!(error instanceof Rejection && error.status === 404))
                throw error;
            restricted = true;
            continue;
        }
        if (
            onlyChanged &&
            bindings.every((binding) => binding.revision === head.revision)
        )
            continue;
        const data = await client.query<{
            clauseId: string;
            title: string;
            before: ProseNode;
            after: ProseNode | null;
            authorId: string;
        }>(
            `select c.id as "clauseId", r.title, r.body->'content'->b.ordinal as before,
                h.author_id as "authorId", h.body->'content'->n.ordinal as after
            from clauses c join document_blocks b using(document_id,revision,block_id)
            join document_revisions r using(document_id,revision)
            join document_revisions h on h.document_id=c.document_id and h.revision=$2
            left join document_blocks n on n.document_id=c.document_id and n.revision=$2 and n.block_id=c.block_id
            where c.id=any($1::uuid[])`,
            [bindings.map((b) => b.clauseId), head.revision],
        );
        const changes = new Map(
            data.rows.map((row) => [
                row.clauseId,
                {
                    title: row.title,
                    authorId: row.authorId,
                    ...difference(row.before, row.after),
                },
            ]),
        );
        const reviews = await client.query<{
            agreementId: string;
            conditionId: string;
            clauseId: string;
            approved: boolean | null;
            id: string;
        }>(
            `select agreement_id as "agreementId",condition_id as "conditionId",clause_id as "clauseId",approved,id
            from clause_assessments where item_id=$1 and document_id=$2 and new_revision=$3 and approved is distinct from false`,
            [scope.itemId, documentId, head.revision],
        );
        const key = (b: Omit<Scope, "itemId">) =>
            b.agreementId + ":" + b.conditionId + ":" + b.clauseId;
        const reviewed = new Map(reviews.rows.map((r) => [key(r), r]));
        for (const binding of bindings) {
            const change = changes.get(binding.clauseId) ?? notFound();
            const review = reviewed.get(key(binding));
            const state =
                binding.revision === head.revision
                    ? "current"
                    : change.state === "review" && review?.approved
                      ? "approved"
                      : change.state;
            links.push({
                ...binding,
                ...change,
                newRevision: head.revision,
                state,
                pending: review?.approved === null ? review.id : null,
            });
        }
    }
    return { links, restricted };
}

async function current(
    client: PoolClient,
    itemId: string,
    agreementId: string,
    actorId: string,
    lock: boolean,
    conditionId?: string,
    signers?: string[],
) {
    const { links, restricted } = await readBasis(
        client,
        actorId,
        { itemId, agreementId, conditionId },
        lock,
        true,
        signers,
    );
    return (
        !restricted &&
        links.every(
            (link) =>
                link.state === "current" ||
                link.state === "format" ||
                link.state === "approved",
        )
    );
}
export function clausesCurrent(
    client: PoolClient,
    item: Item,
    agreementId: string,
    actorId: string,
    signers?: string[],
): Promise<boolean> {
    return current(
        client,
        item.id,
        agreementId,
        actorId,
        true,
        undefined,
        signers,
    );
}
export function conditionClausesCurrent(
    client: PoolClient,
    item: Item,
    agreementId: string,
    actorId: string,
    conditionId: string,
): Promise<boolean> {
    return current(client, item.id, agreementId, actorId, true, conditionId);
}
export function acceptedClausesCurrent(
    client: PoolClient,
    itemId: string,
    agreementId: string,
    actorId: string,
    lock: boolean,
    signers: string[],
): Promise<boolean> {
    return current(
        client,
        itemId,
        agreementId,
        actorId,
        lock,
        undefined,
        signers,
    );
}
