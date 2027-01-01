create index concurrently project_queue on items(workspace_id,project_id,updated_at desc,id desc) where archived_at is null;
