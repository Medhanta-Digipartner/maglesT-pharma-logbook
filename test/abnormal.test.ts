import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { abnormalReader, analyse, mergeSameEvents, HISTORIAN_SOURCE, type AbnormalRow } from '../server/abnormal.js';
import { call, freshApp, login, seedUser, TEST_DATABASE_URL, type TestApp } from './helpers.js';
import { connect, type Sql } from '../server/db.js';
import { explain } from '../web/src/pages/explain.js';

// D-105 (owner 15 Dec 2026): Home's "Open exceptions and abnormalities" from the TrueBatch products' and the Historian's
// published views (read only). Each product is a schema here, with only the views it publishes.
let t: TestApp;
let reader: Sql;
const c: Record<string, string> = {};
const TB = `ab_tb_${process.pid}`, PK = `ab_pk_${process.pid}`, H = `ab_h_${process.pid}`;

beforeAll(async () => {
  t = await freshApp();
  await t.owner.unsafe(`create schema ${TB}; create schema ${PK}; create schema ${H};
    create table ${TB}.reading_v1 (reading_id text, batch_number text, product_code text, step_name text, parameter text, field text, value numeric, unit text,
      limit_unit text, low_limit numeric, high_limit numeric, recorded_at timestamptz);
    insert into ${TB}.reading_v1 values
      ('r1', 'TB1', 'FG-A', 'Granulation › Dry', 'Loss on drying', 'lod', 2.6, '%', null, null, 2.0, now() - interval '2 hours'),
      ('r2', 'TB1', 'FG-A', 'Granulation › Dry', 'Loss on drying', 'lod', 1.4, '%', null, null, 2.0, now() - interval '3 hours'),
      ('r3', 'TB2', 'FG-A', 'Compression', 'Hardness', 'hardness', 4, 'kp', null, 6, 12, now() - interval '1 day'),
      ('r4', 'TB0', 'FG-A', 'Compression', 'Hardness', 'hardness', 3, 'kp', null, 6, 12, now() - interval '60 days');
    create table ${TB}.deviation_note_v1 (note_id bigint, batch_number text, product_code text, step text, note text, decision text, noted_at timestamptz);
    insert into ${TB}.deviation_note_v1 values (1, 'TB2', 'FG-A', 'Compression', 'Press stopped twice', null, now() - interval '5 days'),
      (2, 'TB1', 'FG-A', 'Blending', 'Blend time 2 min short', 'no_deviation', now() - interval '1 day'),
      (3, 'TB0', 'FG-A', 'Blending', 'Old, decided', 'no_deviation', now() - interval '90 days');
    create table ${PK}.line_check_v1 (batch_number text, product_code text, check_type text, step_name text, round int, checked_at timestamptz,
      out_of_limit_checks text, within_limits boolean);
    insert into ${PK}.line_check_v1 values ('TP1', 'PK-A', 'Leak test', 'Blistering', 1, now() - interval '1 hour', 'leak test 2 of 10 failed', false),
      ('TP1', 'PK-A', 'Leak test', 'Blistering', 2, now() - interval '30 minutes', null, true);
    create table ${H}.excursion_v1 (excursion_id bigint, equipment_id uuid, tag text, unit text, level text, direction text, limit_value float8, start_ts timestamptz,
      end_ts timestamptz, worst float8, acknowledged_at timestamptz, batch_number text);
    insert into ${H}.excursion_v1 values
      (10, '00000000-0000-0000-0000-000000000001', 'EQ-FBD-01.LOD', '%', 'action', 'hi', 2.0, now() - interval '150 minutes', now() - interval '140 minutes', 2.9, now(), 'TB1'),
      (11, '00000000-0000-0000-0000-000000000001', 'EQ-FBD-01.InletTemp', '°C', 'alert', 'hi', 70, now() - interval '20 minutes', null, 72, null, 'TB3');
    create table ${H}.cpv_parameter_v1 (parameter_row_id bigint, product_code text, batch_number text, equipment_id uuid, tag text, unit text, batch_start timestamptz,
      batch_end timestamptz, min float8, max float8, valid_lo float8, valid_hi float8, in_range boolean);
    insert into ${H}.cpv_parameter_v1 values (20, 'FG-A', 'TB2', '00000000-0000-0000-0000-000000000001', 'EQ-FBD-01.Airflow', 'm3/h', now() - interval '1 day', now() - interval '20 hours', 800, 1250, 900, 1200, false),
      (21, 'FG-A', 'TB1', '00000000-0000-0000-0000-000000000001', 'EQ-FBD-01.Airflow', 'm3/h', now() - interval '1 day', now() - interval '20 hours', 950, 1100, 900, 1200, true);
    grant usage on schema ${TB}, ${PK}, ${H} to logbook_app;
    grant select on all tables in schema ${TB} to logbook_app; grant select on all tables in schema ${PK} to logbook_app; grant select on all tables in schema ${H} to logbook_app;`);
  reader = connect(TEST_DATABASE_URL, { role: 'logbook_app' });
  for (const [u, roles] of [['op1', ['operator']]] as const) await seedUser(t.owner, u, [...roles]);
  c.op1 = (await login(t.app, 'op1')).cookie;
});
afterAll(async () => {
  await reader.end();
  await t.owner.unsafe(`drop schema if exists ${TB} cascade; drop schema if exists ${PK} cascade; drop schema if exists ${H} cascade`);
  await t.close();
});

describe('Home: open exceptions and abnormalities (D-105)', () => {
  it('LB-06: without a TrueBatch or Historian link the part says it is not linked', async () => {
    expect(abnormalReader([], null)).toBeNull();
    const r = await call(t.app, c.op1!, 'GET', '/api/dashboard/exceptions');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ linked: false });
  });

  it('LB-06: readings out of limits, failed checks and open deviation notes from each TrueBatch product, and the Historian\'s excursions and CPV signals; the same event once with both sources', async () => {
    t.app.abnormal = abnormalReader([{ name: 'TrueBatch', q: reader, schema: TB }, { name: 'TrueBatch Packing', q: reader, schema: PK }], reader, H);
    const r = await call(t.app, c.op1!, 'GET', '/api/dashboard/exceptions');
    expect(r.statusCode).toBe(200);
    const d = r.json() as { linked: boolean; sources: string[]; off: string[]; rows: AbnormalRow[]; analysis: ReturnType<typeof analyse> };
    expect(d.linked).toBe(true);
    expect(d.sources).toEqual(['TrueBatch', 'TrueBatch Packing', 'Historian']);
    expect(d.off).toEqual([]);
    const keys = d.rows.map((x) => `${x.kind}:${x.batch}:${x.what}`).sort();
    // r2 is within limits, r4 and note 3 are older than 30 days (and decided), the second line check passed, cpv 21 is in range.
    expect(keys).toEqual([
      'check:TP1:Leak test: leak test 2 of 10 failed', 'deviation:TB1:Blend time 2 min short', 'deviation:TB2:Press stopped twice',
      'excursion:TB3:EQ-FBD-01.InletTemp', 'reading:TB1:Loss on drying', 'reading:TB2:Hardness', 'spc:TB2:EQ-FBD-01.Airflow',
    ]);
    // The LOD reading of TB1 and the Historian's LOD excursion of TB1 just before it are one row, with both sources.
    const lod = d.rows.find((x) => x.what === 'Loss on drying')!;
    expect(lod.sources).toEqual(['TrueBatch', HISTORIAN_SOURCE]);
    expect(lod).toMatchObject({ value: 2.6, high: 2, low: null, unit: '%', where: 'Granulation › Dry' });
    const open = d.rows.filter((x) => x.open).map((x) => x.what).sort();
    expect(open).toEqual(['EQ-FBD-01.InletTemp', 'Press stopped twice']);
    expect(d.analysis.total).toBe(7);
    expect(d.analysis.both).toBe(1);
    expect(d.analysis.byKind.find((k) => k.key === 'deviation')!.n).toBe(2);
    expect(d.analysis.insights.some((i) => i.level === 'high' && /deviation note\(s\) without a decision, 1 older than 3 days/.test(i.text))).toBe(true);
    expect(d.analysis.insights.some((i) => /also seen live by the Historian/.test(i.text))).toBe(true);
  });

  it('LB-06: a product that does not publish a view is read without it; a different parameter or another batch is not merged', () => {
    const base = { severity: 'major' as const, open: false, product: null, where: null, value: null, unit: null, low: null, high: null, status: 'x' };
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const rows: AbnormalRow[] = [
      { ...base, key: 'a', kind: 'reading', batch: 'B1', what: 'Hardness', at, sources: ['TrueBatch'], match: 'hardness|Hardness' },
      { ...base, key: 'b', kind: 'excursion', batch: 'B1', what: 'EQ-1.LOD', at, sources: [HISTORIAN_SOURCE], match: `${at}|${at}` },
      { ...base, key: 'c', kind: 'reading', batch: 'B2', what: 'LOD', at, sources: ['TrueBatch'], match: 'lod|LOD' },
    ];
    const out = mergeSameEvents(rows);
    expect(out.map((r) => r.key)).toEqual(['a', 'b', 'c']);
    expect(out.every((r) => r.sources.length === 1)).toBe(true);
    expect(analyse([]).insights[0]!.level).toBe('info');
  });

  it('LB-06: a batch opens with its own problems, the deviations naming it and the Logbook entries for it (D-107)', async () => {
    const r = await call(t.app, c.op1!, 'GET', '/api/dashboard/batches/TB1');
    expect(r.statusCode).toBe(200);
    const d = r.json() as { number: string; rows: AbnormalRow[]; deviations: unknown; logbook: unknown[]; summary: { total: number; open: number } };
    expect(d.number).toBe('TB1');
    expect(d.rows.map((x) => x.what).sort()).toEqual(['Blend time 2 min short', 'Loss on drying']);
    expect(d.summary).toMatchObject({ total: 2, open: 0 });
    expect(d.deviations).toBeNull();   // Deviations not linked here
    expect(d.logbook).toEqual([]);
    const saved = t.app.abnormal; t.app.abnormal = null;
    expect((await call(t.app, c.op1!, 'GET', '/api/dashboard/batches/TB1')).statusCode).toBe(404);
    t.app.abnormal = saved;
  });

  it('LB-06: each row is explained in plain words: what happened, why it matters, what to do, and its own analysis (D-107)', () => {
    const at = new Date().toISOString();
    const row = (n: number, batch: string): AbnormalRow => ({ key: `k${n}`, kind: 'reading', severity: 'major', open: false, batch, product: 'FG-A', where: 'Granulation › Dry',
      what: 'Loss on drying', value: 2.6, unit: '%', low: null, high: 2, at, status: 'out of limits', sources: ['TrueBatch'] });
    const all = [row(1, 'B1'), row(2, 'B2'), row(3, 'B3')];
    const x = explain(all[0]!, all, () => 'today');
    expect(x.problem).toBe('Loss on drying out of limits');
    expect(x.happened).toContain('measured 2.6 %, above the upper limit 2 %');
    expect(x.happened).toContain('in batch B1 (FG-A)');
    expect(x.why).toMatch(/Moisture/);
    expect(x.todo).toMatch(/drying time/);
    expect(x.analysis[0]).toMatch(/^Repeat: "Loss on drying" 3 times in the last 30 days, in 3 batch/);
  });
});
