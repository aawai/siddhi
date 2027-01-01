alter table execution_orders add column dispatched_at timestamp with time zone;
alter table execution_recovery add column authority jsonb;

-- A previously restored installation can predate the entire ordering ledger.
-- Establish its empty starting point only here, under the migration lock.
-- Startup still verifies the separate physical journal before serving work.
insert into execution_recovery(epoch,verified,outcome,reviewed_at,review)
select generation,true,jsonb_build_object('legacy',true,'added',0,'changed',0,
    'disabledNodes','[]'::jsonb,'disabledCapabilities','[]'::jsonb,'revokedUsers','[]'::jsonb,
    'previousGeneration',generation,'previousSystemId',null,'withheld',0),clock_timestamp(),'计量启用前无历史订单'
from installation where generation>1 and not safe_mode
and not exists (select from execution_orders) and not exists (select from metering_journal)
on conflict (epoch) do nothing;
