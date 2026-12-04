-- D-97: work orders as other products read them (Historian: a recommendation planned here shows its work order, R10-6).
do $$
declare
  base text := current_schema();
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, base), true);
end $$;
create view work_order_v1 with (security_barrier) as
select w.id as work_order_id, w.number, q.item_id as equipment_id, q.code as equipment_code, w.kind, w.title, w.status,
  w.target_date, w.assigned_to_name, w.raised_at, w.done_at, w.closed_at, w.source_ref,
  now() as read_at, greatest(w.raised_at, w.started_at, w.done_at, w.closed_at) as data_as_of
from work_orders w join equipment q on q.id = w.equipment_id;
revoke all on work_order_v1 from public;
do $$ begin
  if exists (select from pg_roles where rolname = 'logbook_report') then grant select on work_order_v1 to logbook_report; end if;
end $$;
reset search_path;
