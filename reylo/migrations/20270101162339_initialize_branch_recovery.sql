-- An already reviewed, verified pre-branch recovery has no dispatch ledger.
-- Do not reinterpret a missing verification, blocked journal, active hold,
-- prior dispatch, or an explicit freeze as an empty history.
update execution_recovery r
set outcome = r.outcome || '{"branchesFrozen":false,"heldBranches":0}'::jsonb
from installation i join recoveries h on h.installation_id=i.id and h.generation=i.generation
where r.epoch=i.generation and r.verified and not i.safe_mode and h.completed_at is not null
    and not (r.outcome ? 'branchesFrozen') and not (r.outcome ? 'heldBranches')
    and exists (select from metering_journal where blocked is null)
    and not exists (select from git_branch_approvals)
    and not exists (select from recovered_git_branches)
    and not exists (select from audit where command='git.branch.confirm');

-- Before metering existed, the dispatch_and_recovery_basis migration
-- explicitly attested an empty, already reviewed starting generation.
update execution_recovery r
set outcome=r.outcome || '{"branchesFrozen":false,"heldBranches":0}'::jsonb
from installation i
where i.generation=r.epoch and i.generation>1 and not i.safe_mode and r.verified and r.reviewed_at is not null
    and r.outcome @> jsonb_build_object('legacy',true,'added',0,'changed',0,'withheld',0,'previousGeneration',r.epoch,'previousSystemId',null)
    and not (r.outcome ? 'branchesFrozen') and not (r.outcome ? 'heldBranches')
    and not exists (select from recoveries where generation=r.epoch and completed_at is null)
    -- A pre-metering restore can accrue normal orders on a later version.
    and (exists (select from metering_journal where blocked is null)
        or (not exists (select from execution_orders) and not exists (select from metering_journal)))
    and not exists (select from git_branch_approvals)
    and not exists (select from recovered_git_branches)
    and not exists (select from audit where command='git.branch.confirm');
