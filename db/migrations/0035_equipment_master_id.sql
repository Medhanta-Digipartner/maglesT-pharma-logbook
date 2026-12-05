-- D-98 (auditor views, round 2): every published equipment-keyed view gets the master-data item id of its item at the
-- END, as `equipment_master_id` (uuid; the same name as QLIMS instrument_use_v1), so a reader joins the Logbook with
-- master data (report.equipment_v1 / instrument_v1 / room_v1 id) and with other products on the id instead of assuming
-- equal codes. It is the id the Logbook already keeps for each item (equipment.item_id, migration 0015): nothing new is
-- stored. An item that has no master id (a Logbook still standalone, before its move to the platform, D-29) reads null.
-- Readers of the named columns read every view unchanged: no column is renamed, removed or retyped.
-- equipment_status_v1 (master_id) and work_order_v1 (equipment_id) already carried the id under another name; they
-- get the same column too, so one name works on every view.
do $$
declare
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, current_schema()), true);
end $$;

create or replace view equipment_v1 with (security_barrier) as
select q.id, q.code, q.name, q.kind, q.location, q.active, q.needs_calibration,
  array(select btrim(r.ref) from regexp_split_to_table(coalesce(d.details->>'sopRefs', ''), '[,;\n]') with ordinality r(ref, n)
        where btrim(r.ref) <> '' order by r.n)::text[] as sop_refs,
  now() as read_at,
  greatest(q.created_at, d.changed_at,
    (select max(a.at) from audit_log a where a.object_type = 'equipment' and a.object_id = q.id::text)) as data_as_of,
  q.item_id as equipment_master_id
from equipment q
left join lateral (
  select x.details, x.changed_at from equipment_details x where x.equipment_id = q.id order by x.version desc limit 1
) d on true;

create or replace view entry_v1 with (security_barrier) as
select e.entry_id, e.version, q.code as equipment_code, q.kind as equipment_kind, e.logbook_type as type, e.change,
  e.activity_start, e.activity_end, p.code as product_code, e.batch, e.data, u.full_name as entered_by, e.entered_at, e.late,
  coalesce(g.meanings, '{}')::text[] as signed,
  now() as read_at,
  greatest(e.entered_at, g.last_signed,
    (select max(a.at) from audit_log a where a.object_type = 'user' and a.object_id = e.entered_by::text and a.action = 'user.updated')) as data_as_of,
  q.item_id as equipment_master_id
from entries e
join equipment q on q.id = e.equipment_id
join users u on u.id = e.entered_by
left join products p on p.id = e.product_id
left join lateral (
  select array_agg(s.meaning order by s.signed_at, s.id) as meanings, max(s.signed_at) as last_signed
  from signatures s where s.object_type = 'entry' and s.object_id = e.id
) g on true
where not exists (select 1 from entries x where x.supersedes = e.id);

create or replace view calibration_v1 with (security_barrier) as
select v.equipment_code, coalesce(v.activity_end, v.activity_start) as performed_at, v.data->>'result' as result,
  d.next_due, nullif(btrim(v.data->>'certificateRef'), '') as certificate_ref,
  v.read_at, v.data_as_of, v.equipment_master_id
from entry_v1 v
cross join lateral (select v.data->>'nextDue' as raw) n
cross join lateral (select case when n.raw ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' and left(n.raw, 4) <> '0000' then
    case when substr(n.raw, 9, 2)::int <= extract(day from (left(n.raw, 7) || '-01')::date + interval '1 month' - interval '1 day')
      then n.raw::date end end as next_due) d
where v.type = 'calibration';

create or replace view overdue_v1 with (security_barrier) as
select o.id as event_id, o.code as equipment_code, o.name as equipment_name, o.item_kind as equipment_kind, o.location,
  o.kind, o.due_at, o.detected_at, o.title, o.description, o.immediate_action, o.impact_notes,
  now() as read_at, greatest(o.detected_at, d.decided_at) as data_as_of,
  coalesce(d.decision, 'open') as decision, case when d.decision = 'sent' then d.decided_at end as sent_at,
  q.item_id as equipment_master_id
from overdue_events o
join equipment q on q.id = o.equipment_id
left join overdue_decisions d on d.event_id = o.id;

create or replace view equipment_status_v1 with (security_barrier) as
select q.item_id as master_id, q.code, q.kind, s.state, s.fit_for_use, s.blockers, s.warnings, s.in_use_batch, s.cleaned_at,
  s.cleaned_by, s.clean_until, s.calibration_due, s.qualification, s.checked_at, now() as read_at, s.checked_at as data_as_of,
  s.last_decontamination, s.sterile_valid_until, s.last_glove_test, s.only_product,
  s.room_code, s.moved_at, s.reserved_from, s.reserved_until, s.reserved_for_batch, s.reserved_by, s.reserved_purpose,
  q.item_id as equipment_master_id
from item_status s
join equipment q on q.id = s.equipment_id
where q.item_id is not null;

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
  now() as data_as_of,
  q.item_id as equipment_master_id
from figures f
join equipment q on q.id = f.equipment_id;

create or replace view work_order_v1 with (security_barrier) as
select w.id as work_order_id, w.number, q.item_id as equipment_id, q.code as equipment_code, w.kind, w.title, w.status,
  w.target_date, w.assigned_to_name, w.raised_at, w.done_at, w.closed_at, w.source_ref,
  now() as read_at, greatest(w.raised_at, w.started_at, w.done_at, w.closed_at) as data_as_of,
  q.item_id as equipment_master_id
from work_orders w join equipment q on q.id = w.equipment_id;

reset search_path;
