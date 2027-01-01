// Membership departure and archival are durable fences even after re-entry.
// Private grants additionally invalidate their channels by FK on deletion.
export const currentChannel = `not exists(select from audit x
    where x.workspace_id=s.workspace_id and x.id>s.refreshed_id and (
        (x.resource_id=s.workspace_id and x.actor_id=s.user_id and x.command='identity.leaveTeam') or
        (x.resource_id=s.project_id and x.command='project.archive')))`;

// Bind even a first write (no channel yet) to the last change to this
// recipient's access, without exposing audit identifiers or other grants.
// Callers lock the workspace and project before checking the write fence.
export const grantTag = `encode(sha256(convert_to(concat_ws(':',$1::uuid,$2::uuid,p.id,
    (select x.id from audit x where x.workspace_id=$1 and (
        (x.resource_id=p.id and (x.command='project.archive' or
            (x.command in ('identity.revokeProject','identity.grantProject') and x.details->>'userId'=$2::uuid::text))) or
        (x.resource_id=$1 and x.command='identity.leaveTeam' and x.actor_id=$2))
    order by x.id desc limit 1)), 'UTF8')), 'hex')`;

export const childAssignment = `(a.command='item.create' and a.details->>'assigneeId' is not null)`;

// Only the existing item notification source feeds a user subscription.
// In particular transferAnswer remains exclusive to the new respondent.
export const eventTopic = `case
    when (a.command='item.create' and q.id is not null) or a.command in ('item.ask','item.answer','item.decide','item.review') then 'decision'
    when ${childAssignment} or a.command in ('item.assign','item.handoff','item.transferOwner') then 'handoff'
    when a.command in ('item.submit','item.verify','item.requestReview','item.accept','item.return',
        'item.restoreCandidate','item.approveException','item.approvePublish','item.recordPublish') then 'delivery'
    end`;
