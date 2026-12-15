-- D-102 (owner 15 Dec 2026): predictive calibration. Calibration entries keep the as-found and as-left error and the
-- tolerance pulled from the item's details; per instrument the drift rate, the predicted out-of-tolerance date and a
-- suggested interval (a suggestion only: QA approves or rejects it with an e-signature, the interval itself stays in
-- master data). Alerts (as found out of tolerance, predicted drift, redundant sensors disagreeing, a transmitter's own
-- status, a slow process shift) go into the same recommendation list as maintenance (D-101), as suggestions.
-- D-103 (owner 15 Dec 2026): a breakdown keeps a frozen copy of the machine's readings of the 30 minutes before it.

-- The interval suggestion of an instrument: one open per item; QA decides with an e-signature (object type cal_interval).
create table cal_interval_proposals (
  id bigint generated always as identity primary key,
  equipment_id bigint not null references equipment(id),
  current_days integer not null check (current_days > 0),
  suggested_days integer not null check (suggested_days > 0),
  direction text not null check (direction in ('shorten', 'extend')),
  reasons jsonb not null default '[]',
  basis jsonb not null default '{}',             -- the calibrations and the drift worked out from them
  status text not null default 'open' check (status in ('open', 'approved', 'rejected', 'withdrawn')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  decided_at timestamptz, decided_by_name text, decision_note text
);
create unique index cal_interval_one_open on cal_interval_proposals (equipment_id) where status = 'open';

-- Calibration watches on machine data (Historian linked, or LEAD's own collector): kind pair (two sensors measuring the
-- same thing, tag_b the second), device (a transmitter's own status tag: not 0 = a problem), shift (the same reading of
-- the same machine rising or falling week after week). source: 'historian' (tag ids of the Historian's tag_v1) or 'own'
-- (md_tags). limit_value: the largest allowed difference / shift, in the tag's unit (not used for device).
create table cal_watches (
  id bigint generated always as identity primary key,
  equipment_id bigint not null references equipment(id),
  kind text not null check (kind in ('pair', 'device', 'shift')),
  source text not null check (source in ('historian', 'own')),
  tag_a bigint not null, tag_a_name text not null,
  tag_b bigint, tag_b_name text,
  unit text not null default '',
  limit_value double precision check (limit_value is null or limit_value > 0),
  created_by bigint not null references users(id),
  created_by_name text not null,
  created_at timestamptz not null default now(),
  last_result jsonb, analysed_at timestamptz,
  retired_at timestamptz, retired_by_name text, retire_reason text,
  check ((kind = 'pair') = (tag_b is not null)),
  check (kind = 'device' or limit_value is not null)
);

alter table pdm_recommendations drop constraint pdm_recommendations_source_check;
alter table pdm_recommendations add constraint pdm_recommendations_source_check check (source in ('sensor', 'history', 'calibration'));
alter table pdm_recommendations drop constraint pdm_recommendations_rule_check;
alter table pdm_recommendations add constraint pdm_recommendations_rule_check
  check (rule in ('wear', 'repeat', 'calibration', 'cal_oot', 'cal_drift', 'cal_pair', 'cal_device', 'cal_shift'));

-- D-103: the machine's readings of the 30 minutes before a breakdown, taken when it is recorded and never changed
-- (sha256 of the stored copy). One per breakdown entry (entry_id: all its versions).
create table breakdown_snapshots (
  entry_id bigint primary key,
  equipment_id bigint not null references equipment(id),
  window_from timestamptz not null,
  window_to timestamptz not null,
  source text not null check (source in ('historian', 'own', 'none')),
  snapshot jsonb not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  taken_at timestamptz not null default now()
);

alter table signatures drop constraint signatures_object_type_check;
alter table signatures add constraint signatures_object_type_check
  check (object_type in ('entry', 'settings', 'review', 'voice_note', 'exception', 'work_order', 'wear_watch', 'cal_interval'));

revoke all on cal_interval_proposals, cal_watches, breakdown_snapshots from logbook_app;
grant select, insert, update on cal_interval_proposals, cal_watches to logbook_app;
-- A snapshot is part of the breakdown record: insert-only.
grant select, insert on breakdown_snapshots to logbook_app;
revoke all on sequence cal_interval_proposals_id_seq, cal_watches_id_seq from logbook_app;
