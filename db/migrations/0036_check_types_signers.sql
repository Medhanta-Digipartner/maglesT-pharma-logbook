-- D-99 (auditor views, round 3, "logbook check types"): an auditor finds coded check entries and who signed them without
-- opening the entry data blob. Only what the Logbook already stores; columns only added at the END (no column renamed,
-- removed or retyped, so every reader of the named columns reads both views unchanged).
--
-- entry_v1 ends with:
--   subtype           the coded kind inside the logbook type, as the entry form stores it: cleaningType of equipment and
--                     area cleaning (batch_to_batch, product_change, major / daily, weekly, ...), kind of maintenance
--                     (preventive, breakdown, repair), cycleType of a sterilisation cycle (steam, dry_heat, sip, vhp),
--                     test of a steriliser test (leak, air_removal); null for the other types.
--   result            pass / fail of calibration, steriliser cycle, steriliser test and glove integrity entries; the
--                     outcome of a requalification (pass, pass_conditions, fail); null otherwise.
--   check_point       the glove port of a glove integrity test, the point of a pressure reading; null otherwise.
--   cleaning_agent, sporicidal, disinfectant_lot
--                     area cleaning only (the only form that asks for them): agent, sporicidal yes/no, disinfectant lot.
--   entered_by_employee_id, performed_by, performed_by_employee_id, performed_at, verified_by, verified_by_employee_id,
--   verified_at, released_by, released_by_employee_id, released_at
--                     the e-signatures on the entry ("performed", "verified" = the checker, "released" = QA return to use
--                     after a breakdown): printed name, core employee id, time. The latest of each meaning; null if none.
--
-- work_order_v1 ends with:
--   entry_id          the breakdown / maintenance entry the work order was raised from (entry_v1.entry_id); null if none.
--   closed_by_name, closed_by_employee_id
--   released_by_name, released_by_employee_id, released_at
--                     QA return to use: the "released" signature on that breakdown entry (the Logbook allows it only
--                     after its work order is closed).
-- data_as_of of work_order_v1 also moves with the release.
do $$
declare
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, current_schema()), true);
end $$;

create or replace view entry_v1 with (security_barrier) as
select e.entry_id, e.version, q.code as equipment_code, q.kind as equipment_kind, e.logbook_type as type, e.change,
  e.activity_start, e.activity_end, p.code as product_code, e.batch, e.data, u.full_name as entered_by, e.entered_at, e.late,
  coalesce(g.meanings, '{}')::text[] as signed,
  now() as read_at,
  greatest(e.entered_at, g.last_signed,
    (select max(a.at) from audit_log a where a.object_type = 'user' and a.object_id = e.entered_by::text and a.action = 'user.updated')) as data_as_of,
  q.item_id as equipment_master_id,
  nullif(btrim(case e.logbook_type
    when 'equipment_cleaning' then e.data->>'cleaningType'
    when 'area_cleaning' then e.data->>'cleaningType'
    when 'maintenance' then e.data->>'kind'
    when 'steriliser_cycle' then e.data->>'cycleType'
    when 'steriliser_test' then e.data->>'test'
  end), '') as subtype,
  nullif(btrim(case
    when e.logbook_type in ('calibration', 'steriliser_cycle', 'steriliser_test', 'glove_integrity') then e.data->>'result'
    when e.logbook_type = 'requalification' then e.data->>'outcome'
  end), '') as result,
  nullif(btrim(case e.logbook_type
    when 'glove_integrity' then e.data->>'port'
    when 'pressure_reading' then e.data->>'point'
  end), '') as check_point,
  case when e.logbook_type = 'area_cleaning' then nullif(btrim(e.data->>'agent'), '') end as cleaning_agent,
  case when e.logbook_type = 'area_cleaning' and jsonb_typeof(e.data->'sporicidal') = 'boolean' then (e.data->>'sporicidal')::boolean end as sporicidal,
  case when e.logbook_type = 'area_cleaning' then nullif(btrim(e.data->>'disinfectantLot'), '') end as disinfectant_lot,
  u.employee_id as entered_by_employee_id,
  sp.printed_name as performed_by, sp.employee_id as performed_by_employee_id, sp.signed_at as performed_at,
  sv.printed_name as verified_by, sv.employee_id as verified_by_employee_id, sv.signed_at as verified_at,
  sr.printed_name as released_by, sr.employee_id as released_by_employee_id, sr.signed_at as released_at
from entries e
join equipment q on q.id = e.equipment_id
join users u on u.id = e.entered_by
left join products p on p.id = e.product_id
left join lateral (
  select array_agg(s.meaning order by s.signed_at, s.id) as meanings, max(s.signed_at) as last_signed
  from signatures s where s.object_type = 'entry' and s.object_id = e.id
) g on true
left join lateral (
  select s.printed_name, x.employee_id, s.signed_at from signatures s left join users x on x.id = s.user_id
  where s.object_type = 'entry' and s.object_id = e.id and s.meaning = 'performed' order by s.signed_at desc, s.id desc limit 1
) sp on true
left join lateral (
  select s.printed_name, x.employee_id, s.signed_at from signatures s left join users x on x.id = s.user_id
  where s.object_type = 'entry' and s.object_id = e.id and s.meaning = 'verified' order by s.signed_at desc, s.id desc limit 1
) sv on true
left join lateral (
  select s.printed_name, x.employee_id, s.signed_at from signatures s left join users x on x.id = s.user_id
  where s.object_type = 'entry' and s.object_id = e.id and s.meaning = 'released' order by s.signed_at desc, s.id desc limit 1
) sr on true
where not exists (select 1 from entries x where x.supersedes = e.id);

create or replace view work_order_v1 with (security_barrier) as
select w.id as work_order_id, w.number, q.item_id as equipment_id, q.code as equipment_code, w.kind, w.title, w.status,
  w.target_date, w.assigned_to_name, w.raised_at, w.done_at, w.closed_at, w.source_ref,
  now() as read_at, greatest(w.raised_at, w.started_at, w.done_at, w.closed_at, r.signed_at) as data_as_of,
  q.item_id as equipment_master_id,
  w.entry_id,
  w.closed_by_name, cu.employee_id as closed_by_employee_id,
  r.printed_name as released_by_name, r.employee_id as released_by_employee_id, r.signed_at as released_at
from work_orders w
join equipment q on q.id = w.equipment_id
left join users cu on cu.id = w.closed_by
left join lateral (
  select s.printed_name, x.employee_id, s.signed_at
  from entries b
  join signatures s on s.object_type = 'entry' and s.object_id = b.id and s.meaning = 'released'
  left join users x on x.id = s.user_id
  where w.entry_id is not null and b.entry_id = w.entry_id
  order by s.signed_at desc, s.id desc limit 1
) r on true;

reset search_path;
