-- D-108 (pull, don't type): a work order raised from an ERP maintenance order keeps the order as source_ref 'erp:<order>'
-- (the form the ERP Connector reads today), one work order per ERP order (the unique index of 0033). The check of 0033
-- allowed only '<product>:<kind>:<id>'; the ERP's form is added beside it.
alter table work_orders drop constraint work_orders_source_ref_check;
alter table work_orders add constraint work_orders_source_ref_check check (source_ref is null
  or source_ref ~ '^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*:[0-9A-Za-z_-]+$'
  or source_ref ~ '^erp:[0-9A-Za-z_-]+$');

-- work_order_v1 ends with (columns only added at the END, PL-08):
--   erp_order         the ERP maintenance order the work order was raised from (the part after 'erp:' of source_ref);
--                     null for every other work order. The ERP Connector confirms that order in the ERP once the work
--                     order is done.
do $$
declare
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, current_schema()), true);
end $$;

create or replace view work_order_v1 with (security_barrier) as
select w.id as work_order_id, w.number, q.item_id as equipment_id, q.code as equipment_code, w.kind, w.title, w.status,
  w.target_date, w.assigned_to_name, w.raised_at, w.done_at, w.closed_at, w.source_ref,
  now() as read_at, greatest(w.raised_at, w.started_at, w.done_at, w.closed_at, r.signed_at) as data_as_of,
  q.item_id as equipment_master_id,
  w.entry_id,
  w.closed_by_name, cu.employee_id as closed_by_employee_id,
  r.printed_name as released_by_name, r.employee_id as released_by_employee_id, r.signed_at as released_at,
  case when w.source_ref ~ '^erp:[0-9A-Za-z_-]+$' then substr(w.source_ref, 5) end as erp_order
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
