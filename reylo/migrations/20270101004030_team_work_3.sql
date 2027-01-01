create index concurrently assignment_queue on items(workspace_id,assignee_id,status,updated_at desc,id desc) where archived_at is null;
