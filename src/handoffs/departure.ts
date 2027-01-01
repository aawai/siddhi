import type { PoolClient } from "pg";
import { invalid, Rejection } from "../write.ts";
import { reviewJoins } from "../reviews/state.ts";
import { outstanding } from "./answers.ts";

// Ownership changes are rare and account disable spans workspaces. Each
// request already holds its own session/account; never queue here behind
// another change that may need to revoke exactly that account.
export async function lockMembershipChange(client: PoolClient) {
    const { rows } = await client.query<{ held: boolean }>(
        "select pg_try_advisory_xact_lock(hashtextextended('siddhi:membership',0)) as held",
    );
    if (!rows[0].held)
        throw new Rejection(
            409,
            "MEMBERSHIP_BUSY",
            "正在变更成员，请刷新后重试",
        );
}

// Hold the departing account against new writes first. These must be fresh
// statements after the lock (including any wait for assignment or issuance).
export async function requireTransferred(
    client: PoolClient,
    userId: string,
    workspaceId: string | null,
) {
    const { rows } = await client.query<{
        last: boolean;
        projects: boolean;
        items: boolean;
        answers: boolean;
    }>(
        `with teams as (
            select m.workspace_id,m.role from members m join workspaces w on w.id=m.workspace_id
            where m.user_id=$1 and m.active and w.personal_owner is null
              and ($2::uuid is null or m.workspace_id=$2)
        ) select
          exists(select from teams t where t.role='owner' and not exists (
            select from members m join accounts a on a.id=m.user_id
            where m.workspace_id=t.workspace_id and m.role='owner' and m.active
              and m.user_id<>$1 and a.disabled_at is null)) as last,
          exists(select from projects p join teams t using(workspace_id) where p.owner_id=$1) as projects,
          exists(select from items i join teams t using(workspace_id)
            where not i.private and (i.owner_id=$1 or
              (i.status not in ('done','cancelled') and i.assignee_id=$1))) as items,
          exists(select from items i join teams t using(workspace_id)
            join questions q on q.item_id=i.id ${reviewJoins}
            where not i.private and q.respondent_id=$1 and ${outstanding}) as answers`,
        [userId, workspaceId],
    );
    const { last, projects, items, answers } = rows[0];
    if (workspaceId === null && (last || projects || items || answers))
        invalid(
            "请先完成该成员的团队、项目、事项和待答问题交接。已归档事项需先找回，已结束事项也要移交负责人",
        );
    if (last) invalid("最后一名所有者退出前，请先添加其他团队所有者");
    if (projects) invalid("请先移交名下的项目，包括已归档项目");
    if (items)
        invalid(
            "请移交所有负责的共享事项（包括已完成和已取消）及未完的执行工作。已归档事项请先找回再交接",
        );
    if (answers)
        invalid(
            "请先答复待处理的问题，或请事项负责人改派答复人。已归档事项请先找回",
        );
}
