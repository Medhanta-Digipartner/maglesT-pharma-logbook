-- D-95 (fix round 4 Dec 2026, RISE: MTTR of 500+ hours on items with a repair still open). A breakdown whose repair is
-- not finished (no repair end, not released) has no repair time yet: it is left out of MTTR, of downtime_hours and of
-- breakdowns until its repair ends; then it counts in full (to its QA release, D-25, or repair end, D-58). While open
-- the item is still not operating: its time is still taken off in_service_hours. Everything else as migration 0027:
--
--   downtime_hours   = merged downtime of the breakdowns whose repair has ended, cut to the window.
--   in_service_hours = window − downtime of all breakdowns (open ones too).
--   breakdowns       = breakdowns that occurred in the period and whose repair has ended.
--   MTBF = in_service_hours / breakdowns;  MTTR = downtime_hours / breakdowns. Months still add up as before.
--
-- Columns are only added at the end of the two internal views; reliability_v1 keeps its published columns.

create or replace view breakdown_downtime with (security_barrier) as
select e.id as version_id, e.entry_id, e.equipment_id, b.occurred_at, greatest(b.occurred_at, b.down_until) as down_until,
  (e.activity_end is null and b.released_at is null) as open
from entries e
cross join lateral (
  select coalesce((e.data->>'occurredAt')::timestamptz, e.activity_start) as occurred_at,
    (select g.signed_at from signatures g where g.object_type = 'entry' and g.object_id = e.id and g.meaning = 'released') as released_at
) a
cross join lateral (
  select a.occurred_at, a.released_at,
    case
      -- D-58: first recorded more than the late-entry time (LATE_MINUTES, 30) after its repair had ended.
      when e.activity_end is not null and coalesce((select x.entered_at > x.activity_end + interval '30 minutes' from entries x
        where x.entry_id = e.entry_id and x.version = 1), false) then e.activity_end
      else coalesce(a.released_at, now())
    end as down_until
) b
where e.logbook_type = 'maintenance' and e.data->>'kind' = 'breakdown'
  and not exists (select 1 from entries x where x.supersedes = e.id);

create or replace view equipment_in_service with (security_barrier) as
select q.id as equipment_id, q.code,
  least(coalesce((select (d.details->>'installationDate')::date::timestamp at time zone 'Asia/Kolkata' from equipment_details d
                  where d.equipment_id = q.id order by d.version desc limit 1), q.created_at),
        (select min(b.occurred_at) from breakdown_downtime b where b.equipment_id = q.id)) as in_service_from,
  coalesce((select range_agg(tstzrange(b.occurred_at, b.down_until)) from breakdown_downtime b where b.equipment_id = q.id),
           '{}'::tstzmultirange) as down,
  -- The same, only the breakdowns whose repair has ended (D-95): the repair time of MTTR.
  coalesce((select range_agg(tstzrange(b.occurred_at, b.down_until)) from breakdown_downtime b where b.equipment_id = q.id and not b.open),
           '{}'::tstzmultirange) as repaired_down
from equipment q;

do $$
declare
  base text := current_schema();
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, base), true);
end $$;

create or replace view reliability_v1 with (security_barrier) as
with months as (
  select m::date as month, m at time zone 'Asia/Kolkata' as starts, (m + interval '1 month') at time zone 'Asia/Kolkata' as ends
  from generate_series(date_trunc('month', now() at time zone 'Asia/Kolkata') - interval '23 months',
                       date_trunc('month', now() at time zone 'Asia/Kolkata'), interval '1 month') m
), figures as (
  select s.equipment_id, s.code, w.month,
    round((select coalesce(sum(extract(epoch from upper(r) - lower(r))), 0) from unnest(p.span) r) / 3600, 4) as span_hours,
    round((select coalesce(sum(extract(epoch from upper(r) - lower(r))), 0) from unnest(s.down * p.span) r) / 3600, 4) as down_hours,
    round((select coalesce(sum(extract(epoch from upper(r) - lower(r))), 0) from unnest(s.repaired_down * p.span) r) / 3600, 4) as downtime_hours,
    (select count(*) from breakdown_downtime b where b.equipment_id = s.equipment_id and not b.open
       and b.occurred_at >= w.starts and b.occurred_at < w.ends)::int as breakdowns
  from equipment_in_service s
  cross join months w
  cross join lateral (select greatest(w.starts, s.in_service_from) as starts, least(w.ends, now()) as ends) c
  cross join lateral (select tstzmultirange(case when c.starts < c.ends then tstzrange(c.starts, c.ends) else 'empty' end) as span) p
  where c.starts < c.ends
)
select f.equipment_id, f.code as equipment_code, f.month, f.span_hours - f.down_hours as in_service_hours, f.breakdowns,
  f.downtime_hours,
  round((f.span_hours - f.down_hours) / nullif(f.breakdowns, 0), 2) as mtbf_hours,
  round(f.downtime_hours / nullif(f.breakdowns, 0), 2) as mttr_hours,
  now() as data_as_of
from figures f;

reset search_path;
