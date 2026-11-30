-- Deploy before the grader that removes the legacy application-side insert.
-- Existing duplicate GRADE events must be reconciled before this index can
-- be installed. Do not discard historical events during a schema migration.
begin;

create unique index trust_ledger_one_grade_per_pick_idx
  on public.trust_ledger_events ((coalesce(pick_id, parlay_id)))
  where event_type = 'GRADE' and coalesce(pick_id, parlay_id) is not null;

-- The ledger's foreign keys use ON DELETE SET NULL. Validate references at
-- insert time so privacy deletion can still clear them from existing events.
create function public.require_trust_ledger_pick_reference()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.event_type in ('COMMIT', 'LOCK', 'GRADE')
    and new.pick_id is null and new.parlay_id is null then
    raise exception 'Trust ledger event requires a pick or parlay reference'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger trust_ledger_require_pick_reference
  before insert on public.trust_ledger_events
  for each row execute function public.require_trust_ledger_pick_reference();

alter table public.trust_ledger_events
  drop constraint trust_ledger_events_check;

create function public.record_pick_grade_in_ledger()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  insert into public.trust_ledger_events (
    user_id, event_type, pick_id, parlay_id, trust_delta, metadata
  ) values (
    new.user_id,
    'GRADE',
    new.id,
    case when new.leg_type = 'parlay' then new.id end,
    case new.status when 'won' then 25 when 'lost' then -15 else 0 end,
    jsonb_build_object(
      'status', new.status,
      'outcome', new.status,
      'settled_units', new.settled_units
    )
  );
  return new;
end;
$$;

-- Fires for both the single-pick update and the parlay settlement RPC.
-- A ledger or projection failure aborts the enclosing settlement transaction.
-- Legacy quarantine marks picks void without settling units.
create trigger picks_record_grade_in_ledger
  after update of status on public.picks
  for each row
  when (
    old.status in ('pending', 'grading')
    and new.status in ('won', 'lost', 'push', 'void')
    and (new.status <> 'void' or new.settled_units is not null)
    and new.user_id is not null
  )
  execute function public.record_pick_grade_in_ledger();

commit;
