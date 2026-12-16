import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp } from '../server/app.js';
import { connect, type Sql } from '../server/db.js';
import { sqlHistorian } from '../server/historian.js';
import type { MlClient } from '../server/ml.js';
import { historyChart, restartOf, signalChart, tagForSignal, thin, type HistoryChart, type SignalChart } from '../server/pdm-charts.js';
import { addItem, call, directory, fakeMaster, fakeSignOn, freshDb, login, proofFor, seedUser, TEST_DATABASE_URL, TEST_PROOF_KEY, type TestApp } from './helpers.js';

// D-108 (owner 16 Dec 2026): every recommendation on the item's Predictive maintenance tab has a chart. A Historian one:
// the signal's hourly readings (the Historian's published tag_hourly_v1) from the last part change, its normal level and
// limit, the expected rise and its range from the Historian's remaining-life figures (no readings: its own figures, said
// so). A LEAD repeat failure: the item's breakdowns and work on a timeline, the average gap and the next one expected.

const DAY = 86400_000;
const HOUR = 3600_000;

/** Plant-like filter dP: an old filter rising to 216, changed (step to 180), the new one rising slowly from 180. */
function filterDp(end: number, days = 40, changeDaysAgo = 11) {
  const out: { hour: Date; avg: number | null }[] = [];
  const start = end - days * DAY;
  const change = end - changeDaysAgo * DAY;
  for (let t = start; t <= end; t += HOUR) {
    const wobble = Math.sin(t / (5 * HOUR)) * 1.2;
    const v = t < change ? 200 + (16 * (t - start)) / (change - start) : 180 + (4.4 * (t - change)) / (end - change);
    out.push({ hour: new Date(t), avg: t % (17 * HOUR) === 0 ? null : v + wobble });
  }
  return out;
}

describe('the chart numbers (pure)', () => {
  const end = Date.UTC(2030, 0, 20, 6);
  const rec = { signal: 'FilterDP', signalValue: 184.4, signalBaseline: 180.2, signalThreshold: 200, remainingDays: 39.3, remainingDaysLow: 27.3,
    remainingDaysHigh: 99.9, dueDate: '2030-02-17', wearOnsetAt: new Date(end - 9 * DAY) };

  it('finds the part change: the last step back against the wear by more than half the way from normal to the limit', () => {
    const rs = filterDp(end).filter((h) => h.avg !== null).map((h) => ({ at: h.hour.getTime(), value: h.avg! }));
    const at = restartOf(rs, 180.2, 200)!;
    expect(Math.abs(at - (end - 11 * DAY))).toBeLessThanOrEqual(HOUR);
    // No step: none. Unknown limit: none. A falling signal (wear = down) stepping up is a part change too.
    expect(restartOf(rs.filter((r) => r.at > end - 10 * DAY), 180.2, 200)).toBeNull();
    expect(restartOf(rs, null, 200)).toBeNull();
    const down = rs.map((r) => ({ at: r.at, value: 400 - r.value }));
    expect(Math.abs(restartOf(down, 400 - 180.2, 200)! - (end - 11 * DAY))).toBeLessThanOrEqual(HOUR);
  });

  it('a Historian recommendation: readings from the part change, the forecast from the last reading to the limit with its range', () => {
    const c: SignalChart = signalChart(rec, 'Pa', filterDp(end), end + 2 * DAY);
    expect(c).toMatchObject({ kind: 'signal', drawnFrom: 'readings', unit: 'Pa', signal: 'FilterDP', baseline: 180.2, threshold: 200, current: 184.4, due: '2030-02-17' });
    expect(Math.abs(c.restartedAt! - (end - 11 * DAY))).toBeLessThanOrEqual(HOUR);
    // Nothing of the old filter is drawn: every point is after the change and below the limit.
    expect(c.points.every((p) => p[0] >= c.restartedAt! && p[1] < 190)).toBe(true);
    expect(c.points.length).toBeGreaterThan(100);
    expect(c.points.length).toBeLessThanOrEqual(240);
    // The forecast line starts at the last reading.
    const lastHour = filterDp(end).filter((r) => r.avg !== null).at(-1)!.hour.getTime();
    expect(c.at).toBe(lastHour + HOUR / 2);
    // The remaining days count from now, as the Historian counts them (and its due date): its hourly values may end earlier.
    expect((c.reachAt! - (end + 2 * DAY)) / DAY).toBeCloseTo(39.3);
    expect((c.reachLow! - (end + 2 * DAY)) / DAY).toBeCloseTo(27.3);
    expect((c.reachHigh! - (end + 2 * DAY)) / DAY).toBeCloseTo(99.9);
    expect(c.onsetAt).toBe(end - 9 * DAY);
  });

  it('without a part change the chart starts a week before the wear started (normal level shown), at most 45 days back', () => {
    const hourly = filterDp(end, 60, 70);
    const c = signalChart({ ...rec, wearOnsetAt: new Date(end - 3 * DAY) }, 'Pa', hourly, end);
    expect(c.restartedAt).toBeNull();
    expect((c.at - c.points[0]![0]) / DAY).toBeGreaterThan(9.5);   // 7 days before the wear started 3 days ago
    expect((c.at - c.points[0]![0]) / DAY).toBeLessThan(10.5);
    const old = signalChart({ ...rec, wearOnsetAt: new Date(end - 200 * DAY) }, 'Pa', hourly, end);
    expect((old.at - old.points[0]![0]) / DAY).toBeLessThanOrEqual(45);
  });

  it('no readings: drawn from the recommendation\'s own figures (normal when the wear started, the value now), and said so', () => {
    const now = end + DAY;
    const c = signalChart(rec, '', [], now);
    expect(c).toMatchObject({ drawnFrom: 'figures', at: now, current: 184.4, restartedAt: null });
    expect(c.points).toEqual([[end - 9 * DAY, 180.2], [now, 184.4]]);
    expect((c.reachAt! - now) / DAY).toBeCloseTo(39.3);
    // At or past the limit: no forecast.
    expect(signalChart({ ...rec, remainingDays: 0 }, '', [], now).reachAt).toBeNull();
  });

  it('many hours are grouped into longer means (at most 240 points)', () => {
    const rs = Array.from({ length: 1000 }, (_, i) => ({ at: Date.UTC(2030, 0, 1) + i * HOUR, value: i }));
    const t = thin(rs);
    expect(t.hours).toBe(5);
    expect(t.points.length).toBeLessThanOrEqual(240);
    expect(t.points[0]![1]).toBeLessThanOrEqual(2);
    expect(t.points.at(-1)![1]).toBeGreaterThanOrEqual(997);
  });

  it('the Historian tag of a signal: its own name or the item-prefixed one; numbers only', () => {
    const tags = [{ name: 'UT-AHU-01.FilterDP', dataType: 'number', tagId: 1 }, { name: 'UT-AHU-01.State', dataType: 'text', tagId: 2 }, { name: 'FanSpeed', dataType: 'number', tagId: 3 }];
    expect(tagForSignal(tags, 'FilterDP')?.tagId).toBe(1);
    expect(tagForSignal(tags, 'filterdp')?.tagId).toBe(1);
    expect(tagForSignal(tags, 'UT-AHU-01.FanSpeed')?.tagId).toBe(3);
    expect(tagForSignal(tags, 'State')).toBeNull();
    expect(tagForSignal(tags, null)).toBeNull();
  });

  it('a repeat failure: the item\'s breakdowns (same kind marked) and work done on a timeline, the average gap and the next one expected', () => {
    const d = (s: string) => new Date(s);
    const c: HistoryChart = historyChart('sensor', [11, 13], [
      { entryId: 11, occurredAt: d('2030-01-10T07:00:00Z'), text: 'Inlet RTD reading stuck', description: 'Inlet RTD reading stuck' },
      { entryId: 12, occurredAt: d('2030-02-01T07:00:00Z'), text: 'Drive belt slipping', description: 'Drive belt slipping' },
      { entryId: 13, occurredAt: d('2030-04-05T07:00:00Z'), text: 'Inlet RTD reading stuck again', description: 'Inlet RTD reading stuck again' },
    ], [{ id: 5, number: 'WO-30-0005', doneAt: d('2030-03-01T10:00:00Z'), title: 'Preventive maintenance' }], '2030-04-12');
    expect(c.events.map((e) => e.kind)).toEqual(['same', 'other', 'work', 'same']);
    expect(c.events[1]!.label).toMatch(/^Other breakdown \(drive belt/);
    expect(c.gapDays).toBe(85);
    expect(new Date(c.nextAt!).toISOString()).toBe('2030-06-29T07:00:00.000Z');
    expect(c).toMatchObject({ kind: 'history', modeName: 'Sensor or transmitter fault', due: '2030-04-12' });
    // One breakdown of the kind: no gap, no guess.
    const one = historyChart('sensor', [11], [{ entryId: 11, occurredAt: d('2030-01-10T07:00:00Z'), text: 'x', description: 'x' }], [], '2030-04-12');
    expect([one.gapDays, one.nextAt]).toEqual([null, null]);
  });
});

// ---------------------------------------------------------------- through the item's tab (API)
const c: Record<string, string> = {};
const sig = (u: string) => ({ proof: proofFor(u) });
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const fakeMl: MlClient = { call: async <T>() => ({ status: 'normal' }) as T, health: async () => true };
let h: TestApp;
let reader: Sql;
let share: string;
const H = `histchart_${process.pid}`;
const get = async (who: string, url: string) => (await call(h.app, c[who]!, 'GET', url)).json();
const post = (who: string, url: string, body: object = {}) => call(h.app, c[who]!, 'POST', url, body);

beforeAll(async () => {
  reader = connect(TEST_DATABASE_URL, { role: 'logbook_app' });
  share = mkdtempSync(path.join(tmpdir(), 'lead-edge-c-'));
  const db = await freshDb();
  const master = fakeMaster();
  const app = await buildApp({ sql: db.sql, signOn: fakeSignOn(), proofKey: TEST_PROOF_KEY, master, webRoot: '/nonexistent', ml: fakeMl,
    historian: sqlHistorian(reader, H), machineData: { share, collectorName: 'plant-edge', demo: false } });
  h = { ...db, app, master, close: async () => { await app.close(); await db.close(); } };
  await h.owner.unsafe(`create schema ${H};
    create table ${H}.maintenance_recommendation_v1 (recommendation_id bigint, equipment_id uuid, failure_mode text, action text, checks text, priority text,
      due_date date, status text, planned_for date, assignee text, signal text, remaining_days double precision, created_at timestamptz default now(),
      source_ref text, failure_mode_key text, effect text, repair_hours double precision, signal_value double precision, signal_baseline double precision,
      signal_threshold double precision, progress_pct double precision, remaining_days_low double precision, remaining_days_high double precision, machine_url text,
      wear_onset_at timestamptz);
    create table ${H}.tag_v1 (tag_id int, name text, equipment_id uuid, unit text, data_type text, description text, active boolean);
    create table ${H}.tag_hourly_v1 (tag_id int, name text, equipment_id uuid, hour timestamptz, avg double precision, min double precision, max double precision, n int);
    grant usage on schema ${H} to logbook_app; grant select on all tables in schema ${H} to logbook_app;`);
  for (const [u, roles] of [['cadmin', ['admin']], ['cqa', ['qa']], ['ceng', ['engineering']], ['cop', ['operator']]] as const) await seedUser(h.owner, u, [...roles]);
  directory.get('ceng')!.permissions.push('logbook.maintenance.decide', 'logbook.workorder.raise');
  for (const u of ['cadmin', 'cqa', 'ceng', 'cop']) c[u] = (await login(h.app, u)).cookie;
  for (const type of ['maintenance', 'predictive_maintenance']) {
    const id = (await post('cadmin', '/api/settings', { logbookType: type, settings: { enabled: true, sopRef: '', checklist: [], verificationRequired: false }, effectiveFrom: new Date().toISOString() })).json().id;
    const versions = (await get('cqa', '/api/logbook-types')).flatMap((x: { versions: { id: number; contentHash: string }[] }) => x.versions);
    expect((await post('cqa', `/api/settings/${id}/approve`, { ...sig('cqa'), contentHash: versions.find((v: { id: number }) => v.id === id).contentHash })).statusCode).toBe(200);
  }
});
afterAll(async () => { await h.owner.unsafe(`drop schema if exists ${H} cascade`).catch(() => {}); await h.close(); await reader.end(); rmSync(share, { recursive: true, force: true }); });

describe('the item\'s Predictive maintenance tab gives each recommendation its chart (D-108)', () => {
  it('a Historian recommendation: the signal\'s hourly readings from its published view, with the limit and the forecast', async () => {
    const eq = await addItem(h, { code: 'HC-AHU', name: 'Air handling unit', kind: 'equipment' });
    const item = h.master.items_.get('HC-AHU')!.itemId;
    const end = Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR;
    await h.owner.unsafe(`insert into ${H}.tag_v1 values (7, 'HC-AHU.FilterDP', '${item}', 'Pa', 'number', '', true), (8, 'HC-AHU.RoomRH', '${item}', '%', 'number', '', true)`);
    const rows = filterDp(end).filter((r) => r.avg !== null);
    await h.owner`insert into ${h.owner(H)}.tag_hourly_v1 ${h.owner(rows.map((r) => ({ tag_id: 7, name: 'HC-AHU.FilterDP', equipment_id: item, hour: r.hour, avg: r.avg, min: r.avg, max: r.avg, n: 6 })))}`;
    await h.owner.unsafe(`insert into ${H}.maintenance_recommendation_v1 (recommendation_id, equipment_id, failure_mode, action, checks, priority, due_date, status, signal,
      remaining_days, source_ref, failure_mode_key, effect, signal_value, signal_baseline, signal_threshold, progress_pct, remaining_days_low, remaining_days_high, wear_onset_at) values
      (71, '${item}', 'Filter loading (AHU)', 'Replace the pre-filter', '', 'low', '2030-01-13', 'open', 'FilterDP', 39.3, 'historian:rec:71', 'filter', 'Airflow falls',
       184.4, 180.2, 200, 21, 27.3, 99.9, '${new Date(end - 9 * DAY).toISOString()}')`);
    const r = await get('cop', `/api/maintenance/machine/${eq}`);
    expect(r.items).toHaveLength(1);
    const ch = r.items[0].chart as SignalChart;
    expect(ch).toMatchObject({ kind: 'signal', drawnFrom: 'readings', unit: 'Pa', baseline: 180.2, threshold: 200, current: 184.4, due: '2030-01-13', onsetAt: end - 9 * DAY });
    expect(ch.points.every((p) => p[1] < 190)).toBe(true);
    expect(Math.abs(ch.restartedAt! - (end - 11 * DAY))).toBeLessThanOrEqual(HOUR);
    expect((ch.reachAt! - Date.now()) / DAY).toBeCloseTo(39.3, 0);
    // The list page is unchanged (no chart work there).
    expect((await get('cop', `/api/maintenance?equipmentId=${eq}`)).items[0].chart).toBeUndefined();
  });

  it('a Historian recommendation whose signal has no tag: drawn from its own figures', async () => {
    const eq = await addItem(h, { code: 'HC-PUMP', name: 'Pump', kind: 'equipment' });
    const item = h.master.items_.get('HC-PUMP')!.itemId;
    await h.owner.unsafe(`insert into ${H}.maintenance_recommendation_v1 (recommendation_id, equipment_id, failure_mode, action, checks, priority, due_date, status, signal,
      remaining_days, source_ref, failure_mode_key, effect, signal_value, signal_baseline, signal_threshold) values
      (72, '${item}', 'Pump / motor bearing wear', 'Replace the bearing', '', 'medium', '2030-01-20', 'open', 'Vibration', 12, 'historian:rec:72', 'bearing', '', 5.1, 2, 7.1)`);
    const ch = (await get('cop', `/api/maintenance/machine/${eq}`)).items[0].chart as SignalChart;
    expect(ch).toMatchObject({ kind: 'signal', drawnFrom: 'figures', current: 5.1, baseline: 2, threshold: 7.1, onsetAt: null });
    expect(ch.points.map((p) => p[1])).toEqual([2, 5.1]);
  });

  it('a LEAD repeat failure: the machine\'s breakdowns on a timeline, the gap between them and the next one expected', async () => {
    const eq = await addItem(h, { code: 'HC-FBD', name: 'Fluid bed dryer', kind: 'equipment' });
    for (const d of [90, 5]) {
      expect((await post('ceng', `/api/equipment/${eq}/entries`, { logbookType: 'maintenance', activityStart: ago(d * 1440 - 30), activityEnd: ago(d * 1440 - 90),
        lateReason: 'Back-entered (test)', signature: sig('ceng'), data: { kind: 'breakdown', description: 'Inlet air temperature reading stuck at 38 °C', occurredAt: ago(d * 1440),
          reportedBy: 'Shift A', failureCategory: 'instrumentation', rootCause: 'RTD open', workDone: 'RTD replaced', partsNone: true, doneBy: 'in_house', postRepairChecks: 'OK' } })).statusCode).toBe(201);
    }
    await h.app.pdmRefresh();
    const r = await get('cop', `/api/maintenance/machine/${eq}`);
    const x = r.items.find((i: { rule: string }) => i.rule === 'repeat');
    const ch = x.chart as HistoryChart;
    expect(ch).toMatchObject({ kind: 'history', modeName: 'Sensor or transmitter fault', due: x.dueDate });
    expect(ch.events.filter((e) => e.kind === 'same')).toHaveLength(2);
    expect(ch.gapDays).toBeCloseTo(85, 0);
    expect((ch.nextAt! - Date.now()) / DAY).toBeCloseTo(80, 0);
  });
});
