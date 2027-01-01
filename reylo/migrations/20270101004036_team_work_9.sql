create index concurrently pending_events on outbox(generation,id) where dispatched_at is null;
