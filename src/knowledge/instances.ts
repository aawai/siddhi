import type { PoolClient } from "pg";
import type { Proposal } from "../../shared/items.ts";
import { templateRules } from "../../shared/knowledge.ts";
import { openDocument } from "../documents/head.ts";
import { requireIndependent } from "./excerpts.ts";
import type { Item } from "../items/store.ts";
import { invalid, notFound } from "../write.ts";

// Source information is deliberately not part of the item snapshot, search
// index, history or receipt: those have a different audience than the source.
export async function bindTemplate(
    client: PoolClient,
    item: Item,
    agreementId: string,
    proposal: Proposal & { operationId: string },
    ref: NonNullable<Proposal["template"]>,
) {
    const { rows } = await client.query<{
        document_id: string;
        revision: number;
        rules: unknown;
    }>(
        `select v.document_id,v.revision,v.rules from knowledge_versions v join knowledge_templates t on t.id=v.template_id
 where t.workspace_id=$1 and v.template_id=$2 and v.version=$3`,
        [item.workspaceId, ref.templateId, ref.version],
    );
    const version = rows[0] ?? notFound();
    await openDocument(client, item.ownerId, version.document_id, true);
    const rules = templateRules.parse(version.rules);
    // A citation is never an approval. Keep the published minimum intact while
    // allowing supplementary terms, evidence and stricter local checks.
    if (
        proposal.scope !== rules.scope ||
        proposal.exclusions !== rules.exclusions ||
        proposal.preserve !== rules.preserve ||
        rules.checks.some(
            (check) =>
                !proposal.conditions.some(
                    (c) => c.required && !c.riskOwnerId && c.body === check,
                ),
        )
    )
        invalid(
            "请保留模板范围、保护项及每条不可豁免的必需检查；补充要求可另加条件",
        );
    await requireIndependent(client, version.document_id, version.revision, [
        rules.scope,
        rules.exclusions,
        rules.preserve,
        ...proposal.conditions.map((condition) => condition.body),
    ]);
    await client.query(
        "insert into knowledge_instances(agreement_id,operation_id,template_id,version) values($1,$2,$3,$4)",
        [agreementId, proposal.operationId, ref.templateId, ref.version],
    );
}

export async function authorizeInstance(
    client: PoolClient,
    actorId: string,
    itemId: string,
    operationId: string,
    lock = false,
) {
    const { rows } = await client.query<{ document_id: string }>(
        `select t.document_id from agreements a join knowledge_instances k on k.agreement_id=a.id join knowledge_templates t on t.id=k.template_id
 where a.item_id=$1 and a.author_id=$2 and k.operation_id=$3`,
        [itemId, actorId, operationId],
    );
    if (rows[0]) await openDocument(client, actorId, rows[0].document_id, lock);
}
