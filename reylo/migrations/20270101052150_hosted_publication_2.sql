create unique index concurrently git_events_publication on git_events ((payload->>'runId'),(payload->>'action')) where source='hosted';
