-- D-101 (owner 15 Dec 2026): predictive maintenance in LEAD, for LEAD sold alone (no Historian). Advice only: nothing
-- here changes an item's status, a due date or a maintenance interval.
--
-- Machine data: LEAD speaks the Medhanta Historian's collector protocol, so the Historian's own collector image
-- (OPC UA, Modbus TCP, MQTT/Sparkplug B; read only; disk buffer) sends its values here, and the Historian's own ML worker
-- image works out the wear trend and remaining life. Used only while the Historian is not linked (linked: LEAD reads the
-- Historian's recommendations, D-96). The values are not GMP records: plain tables, raw values kept 14 days, 10-minute
-- means kept 400 days (the app deletes older ones).

create table md_collectors (
  id bigint generated always as identity primary key,
  name text not null unique check (name ~ '^[A-Za-z0-9._-]{2,40}$'),
  key_hash text not null,                       -- sha256 of the key; the key itself only goes to the collector's share
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table md_collector_status (
  collector_id bigint primary key references md_collectors(id),
  seen_at timestamptz not null, version text not null, buffer_rows integer not null, buffer_oldest timestamptz
);
create table md_connections (
  id bigint generated always as identity primary key,
  collector_id bigint not null references md_collectors(id),
  name text not null check (length(trim(name)) between 1 and 60),
  kind text not null check (kind in ('opcua', 'modbus', 'mqtt')),
  endpoint text not null check (length(endpoint) between 3 and 300),
  settings jsonb not null default '{}',
  active boolean not null default true,
  created_by bigint not null references users(id),
  created_at timestamptz not null default now(),
  version integer not null default 1
);
create table md_connection_status (
  connection_id bigint primary key references md_connections(id),
  state text not null, since timestamptz not null, last_error text, last_value_at timestamptz, detail jsonb not null default '{}'
);
-- Browse: the collector (near the machines) lists a connection's tags; the screen picks from that list.
create table md_browse_jobs (
  id bigint generated always as identity primary key,
  connection_id bigint not null references md_connections(id),
  requested_by bigint not null references users(id),
  requested_at timestamptz not null default now(),
  done_at timestamptz, error text, result jsonb
);
-- A machine's tag, picked from a browse result (never typed). role: 'signal' (a value to watch) or 'run' (running flag).
create table md_tags (
  id bigint generated always as identity primary key,
  connection_id bigint not null references md_connections(id),
  equipment_id bigint not null references equipment(id),
  source_ref text not null check (length(source_ref) between 1 and 300),
  name text not null check (length(trim(name)) between 1 and 200),
  unit text not null default '',
  data_type text not null default 'number' check (data_type in ('number', 'bool', 'text')),
  role text not null default 'signal' check (role in ('signal', 'run')),
  scan_ms integer not null default 5000 check (scan_ms between 250 and 3600000),
  deadband double precision not null default 0,
  deadband_pct boolean not null default false,
  active boolean not null default true,
  created_by bigint not null references users(id),
  created_at timestamptz not null default now(),
  unique (connection_id, source_ref)
);
create table md_samples (
  tag_id bigint not null references md_tags(id),
  ts timestamptz not null,
  value double precision,
  text_value text,
  quality smallint not null check (quality in (0, 1, 2)),
  primary key (tag_id, ts)
);
create index md_samples_ts on md_samples (ts);
create table md_rollup_10m (
  tag_id bigint not null references md_tags(id),
  bucket timestamptz not null,
  n integer not null, avg double precision, min double precision, max double precision,
  primary key (tag_id, bucket)
);
create table md_rollup_dirty (tag_id bigint not null, bucket timestamptz not null, primary key (tag_id, bucket));

-- A wear watch: a machine's signal, its failure mode (library key) and failure threshold. It makes recommendations only
-- once a second person has approved it with an e-signature (object type wear_watch, meaning approved).
create table md_watches (
  id bigint generated always as identity primary key,
  equipment_id bigint not null references equipment(id),
  tag_id bigint not null references md_tags(id),
  covariate_tag_id bigint references md_tags(id),
  mode_key text not null check (mode_key ~ '^[a-z][a-z0-9_]{1,30}$'),
  threshold double precision,
  threshold_rel double precision check (threshold_rel is null or threshold_rel > 0),
  direction text not null default 'up' check (direction in ('up', 'down')),
  stat text not null default 'median' check (stat in ('median', 'cv')),
  warn_days double precision not null default 7 check (warn_days between 0.5 and 60),
  alarm_days double precision not null default 2 check (alarm_days between 0.1 and 30),
  created_by bigint not null references users(id),
  created_by_name text not null,
  created_at timestamptz not null default now(),
  retired_at timestamptz, retired_by_name text, retire_reason text,
  check ((threshold is null) <> (threshold_rel is null))
);
create table md_watch_results (watch_id bigint primary key references md_watches(id), analysed_at timestamptz not null, result jsonb not null);
-- Where a wear trend starts again (a repair closed on a work order planned from the watch's recommendation).
create table md_part_changes (
  id bigint generated always as identity primary key,
  watch_id bigint not null references md_watches(id),
  at timestamptz not null, note text not null, by_name text not null, created_at timestamptz not null default now()
);

-- Recommendations from LEAD itself. source: 'sensor' (a wear watch on machine data) or 'history' (logbook history: a
-- repeat failure). Historian recommendations are read live (D-96) and never copied here; when the Historian (or LEAD's
-- own sensor watch) covers the same machine and failure mode, the weaker one is marked superseded.
create table pdm_recommendations (
  id bigint generated always as identity primary key,
  equipment_id bigint not null references equipment(id),
  source text not null check (source in ('sensor', 'history')),
  rule text not null check (rule in ('wear', 'repeat', 'calibration')),
  mode_key text not null check (mode_key ~ '^[a-z][a-z0-9_]{1,30}$'),
  watch_id bigint references md_watches(id),
  status text not null default 'open' check (status in ('open', 'planned', 'done', 'dismissed', 'resolved', 'superseded')),
  priority text not null check (priority in ('low', 'medium', 'high', 'urgent')),
  due_date date not null,
  confidence text not null check (confidence in ('low', 'medium', 'high')),
  reasons jsonb not null default '[]',          -- top reasons in plain words
  evidence jsonb not null default '{}',         -- signal, value, baseline, threshold, %, remaining days, entries
  work_order_id bigint references work_orders(id),
  superseded_by text,                           -- e.g. 'historian:rec:12'
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz, closed_by_name text, close_note text
);
create unique index pdm_one_open on pdm_recommendations (equipment_id, rule, mode_key, coalesce(watch_id, 0))
  where status in ('open', 'planned', 'superseded');
create index pdm_recommendations_equipment on pdm_recommendations (equipment_id, status);

alter table signatures drop constraint signatures_object_type_check;
alter table signatures add constraint signatures_object_type_check
  check (object_type in ('entry', 'settings', 'review', 'voice_note', 'exception', 'work_order', 'wear_watch'));

revoke all on md_collectors, md_collector_status, md_connections, md_connection_status, md_browse_jobs, md_tags, md_samples,
  md_rollup_10m, md_rollup_dirty, md_watches, md_watch_results, md_part_changes, pdm_recommendations from logbook_app;
grant select, insert, update on md_collectors, md_collector_status, md_connections, md_connection_status, md_browse_jobs, md_tags,
  md_watches, md_watch_results, pdm_recommendations to logbook_app;
grant select, insert on md_part_changes to logbook_app;
-- Machine values are not GMP records: the app thins them out (raw 14 days, 10-minute means 400 days).
grant select, insert, update, delete on md_samples, md_rollup_10m, md_rollup_dirty to logbook_app;
-- identity columns need no sequence right (as 0029, 0030): same rights on the platform as standalone
revoke all on sequence md_collectors_id_seq, md_connections_id_seq, md_browse_jobs_id_seq, md_tags_id_seq, md_watches_id_seq,
  md_part_changes_id_seq, pdm_recommendations_id_seq from logbook_app;

-- Published to linked products (same rules as migration 0013): LEAD's own recommendations, with the Historian's column
-- names (its maintenance_recommendation_v1, migration 0010 there), so a reader can read either the same way.
do $$
declare
  base text := current_schema();
  rep text := case when current_schema() = 'public' then 'report' else current_schema() || '_report' end;
begin
  perform set_config('search_path', format('%I, %I', rep, base), true);
end $$;
create view maintenance_recommendation_v1 with (security_barrier) as
select r.id as recommendation_id, q.item_id as equipment_id, r.evidence->>'mode_name' as failure_mode, r.evidence->>'action' as action,
  r.evidence->>'checks' as checks, r.priority, r.due_date, r.status,
  w.target_date as planned_for, w.assigned_to_name as assignee, r.evidence->>'signal' as signal,
  (r.evidence->>'rul_days')::double precision as remaining_days, r.created_at, r.closed_at, r.close_note,
  false as part_changed, now() as read_at, r.updated_at as data_as_of,
  'logbook:rec:' || r.id as source_ref, r.mode_key as failure_mode_key, r.evidence->>'effect' as effect,
  (r.evidence->>'repair_hours')::double precision as repair_hours,
  (r.evidence->>'value')::double precision as signal_value, (r.evidence->>'baseline')::double precision as signal_baseline,
  (r.evidence->>'threshold')::double precision as signal_threshold, (r.evidence->>'progress_pct')::double precision as progress_pct,
  (r.evidence->'rul_range_days'->>0)::double precision as remaining_days_low, (r.evidence->'rul_range_days'->>1)::double precision as remaining_days_high,
  q.code as equipment_code, r.source, r.rule, r.confidence, w.number as work_order_number, r.superseded_by
from pdm_recommendations r join equipment q on q.id = r.equipment_id left join work_orders w on w.id = r.work_order_id;
revoke all on maintenance_recommendation_v1 from public;
do $$ begin
  if exists (select from pg_roles where rolname = 'logbook_report') then grant select on maintenance_recommendation_v1 to logbook_report; end if;
end $$;
reset search_path;
