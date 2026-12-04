-- D-96: a work order planned from another product's recommendation keeps where it came from, e.g.
-- 'historian:rec:<id>' for a Historian maintenance recommendation. One work order per source: planning it twice is refused.
alter table work_orders add column source_ref text check (source_ref is null or source_ref ~ '^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*:[0-9A-Za-z_-]+$');
create unique index work_orders_source_ref on work_orders (source_ref) where source_ref is not null;
