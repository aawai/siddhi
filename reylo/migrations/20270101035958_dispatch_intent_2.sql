create unique index concurrently model_dispatch_once_new on model_exits(workspace_id,operation_id,event) where event in ('permitted','dispatched');
