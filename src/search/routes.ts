import { Hono } from "hono";
import {
    searchQuery,
    searchResponse,
    type SearchResponse,
} from "../../shared/search.ts";
import { authorized, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { workspaceAccess } from "../identity/access.ts";
import { Rejection } from "../write.ts";
import { queryTerms } from "./terms.ts";

// The index only nominates candidates. Check against the actual head, not
// the stored snippet, before counting or paginating. Item revision is read
// live (e.g. an assignment change does not rewrite the search index).
const search = `with candidates as (
    select document_id,item_id,revision,block_id,decision_id,bool_or(terms @@ $4::tsquery) as whole
    from search_entries where workspace_id=$1 and terms @@ $3::tsquery
    group by document_id,item_id,revision,block_id,decision_id
), projects_allowed as (
    select p.id from projects p where p.workspace_id=$1 and p.archived_at is null
    and (not p.private or exists (select from project_members pm where pm.project_id=p.id and pm.user_id=$2))
), visible as (
    select 'document' as kind,d.id,d.revision,c.block_id,c.decision_id,r.title,
        case when c.block_id is null then r.title else b.plain_text end as body,
        c.whole,d.updated_at,b.ordinal
    from candidates c join documents d on d.id=c.document_id and d.revision=c.revision
    join document_revisions r on r.document_id=d.id and r.revision=d.revision
    left join document_blocks b on b.document_id=d.id and b.revision=d.revision and b.block_id=c.block_id
    where d.workspace_id=$1 and (not d.private or d.author_id=$2)
        and (d.project_id is null or d.project_id in (select id from projects_allowed))
    union all
    select case when c.decision_id is null then 'item' else 'decision' end,
        i.id,i.revision,c.block_id,c.decision_id,i.title,
        case when c.decision_id is null then i.title || chr(10) || i.description else d.body end,
        c.whole,i.updated_at,null
    from candidates c join items i on i.id=c.item_id
    left join decisions d on d.id=c.decision_id
    left join questions q on q.id=d.question_id
    where i.workspace_id=$1 and i.archived_at is null and (not i.private or i.owner_id=$2)
        and (i.project_id is null or i.project_id in (select id from projects_allowed))
        and (c.decision_id is null or (q.item_id=i.id and not exists (
            select from decisions n where n.question_id=q.id and n.predecessor_id=d.id)))
), located as (
    select *,strpos(lower(body collate "C"),lower($5::text collate "C")) as pos from visible
), matches as (
    select *,row_number() over (order by
        case when block_id is null and decision_id is null and pos<=length(title) then 0 else 1 end,
        whole desc,pos,updated_at desc,id,ordinal,decision_id) as rank
    from located where pos>0
), page as (
    select * from matches order by rank limit $6 offset $7
), excerpts as (
    select kind,id,revision,block_id as "blockId",decision_id as "decisionId",title,rank,
        case when pos>37 then '…' else '' end ||
        substr(body,greatest(pos-36,1),least(pos-1,36)+length($5)+60) ||
        case when length(body)>=pos+length($5)+60 then '…' else '' end as excerpt,
        case when block_id is not null then
            length(regexp_replace(left(body,pos-1) collate "C",'[\\U00010000-\\U0010FFFF]','xx','g'))
        end as "start"
    from page
)
select (select count(*)::int from matches) as count,
    coalesce(jsonb_agg((to_jsonb(e)-'rank') || jsonb_build_object('end',e."start"+$8::int) order by rank),'[]') as hits
from excerpts e`;

export const searchRoutes = new Hono<Environment>();
searchRoutes.get("/workspaces/:id/search", async (c) => {
    const workspaceId = pathId(c);
    const parsed = searchQuery.safeParse(c.req.query());
    if (!parsed.success)
        throw new Rejection(
            400,
            "INVALID_INPUT",
            "请输入有效的搜索词和分页范围",
        );
    const { q, limit, offset } = parsed.data;
    const result = await authorized(c, async (client, actor) => {
        await workspaceAccess(client, workspaceId, actor.id);
        const { required, boost } = queryTerms(q);
        // PG indexes Unicode code points, ProseMirror measures UTF-16 units.
        const { rows } = await client.query<SearchResponse>(search, [
            workspaceId,
            actor.id,
            required,
            boost,
            q,
            limit,
            offset,
            q.length,
        ]);
        return searchResponse.parse(rows[0]);
    });
    return c.json(result);
});
