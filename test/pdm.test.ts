import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp } from '../server/app.js';
import { connect, type Sql } from '../server/db.js';
import { sqlHistorian } from '../server/historian.js';
import type { MlClient } from '../server/ml.js';
import { ensureCollector, holdLast, ingest, parseRegisterMap, rollup, retention, type PdmResult } from '../server/machine-data.js';
import { coveredBy, dueOf, priorityOf, remainingDays, repeatFailures, wearPlan } from '../server/pdm.js';
import { guessMode } from '../shared/failure-modes.js';
import { runWatches } from '../server/pdm-jobs.js';
import { addItem, call, directory, fakeMaster, fakeSignOn, freshDb, login, proofFor, seedUser, TEST_DATABASE_URL, TEST_PROOF_KEY, type TestApp } from './helpers.js';

// D-101 (owner 15 Dec 2026): predictive maintenance in LEAD. LEAD alone: its own machine data (the Historian's collector
// protocol and the Historian's ML worker), wear watches approved by a second person, recommendations with the Historian's
// rules; repeat failures from the breakdown text; Historian linked: its recommendations in the same list, the weaker
// duplicate superseded, LEAD's own collection off. Advice only: never a status, due date or interval change.

const DAY = 86400_000;
const sig = (u: string) => ({ proof: proofFor(u) });
const now = () => new Date().toISOString();
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describe('the Historian\'s planning rules, pinned to its numbers (D-101)', () => {
  it('priority, remaining days and due date as the Historian works them out', () => {
    expect([priorityOf('alarm', 30), priorityOf('watch', 2), priorityOf('warn', 30), priorityOf('watch', 6), priorityOf('watch', 10), priorityOf('watch', 20), priorityOf('watch', null)])
      .toEqual(['urgent', 'urgent', 'high', 'high', 'medium', 'low', 'low']);
    expect(remainingDays(12, 100)).toBe(0);
    expect(remainingDays(12, 60)).toBe(12);
    const t0 = Date.UTC(2030, 0, 1);
    expect((dueOf(10, t0).getTime() - t0) / DAY).toBeCloseTo(7);      // 70 % of 10 days
    expect((dueOf(4, t0).getTime() - t0) / DAY).toBeCloseTo(2);       // at least 2 days of margin
    expect((dueOf(null, t0).getTime() - t0) / DAY).toBeCloseTo(14);
    expect((dueOf(1, t0).getTime() - t0) / DAY).toBe(0);
  });
  it('early wear: 30 % of the time at the current rate, medium (high within 2 days); a value past the threshold is due now', () => {
    const t0 = Date.UTC(2030, 0, 1);
    const early = wearPlan({ status: 'watch', onset: 1, rul_days: null, rate_days: 20, baseline: { median: 2 }, threshold: 4.5, current: 3 }, t0);
    expect(early).toMatchObject({ degrading: true, rul: null, priority: 'medium', progress: 40 });
    expect((early.due.getTime() - t0) / DAY).toBeCloseTo(6);
    expect(wearPlan({ status: 'watch', onset: 1, rate_days: 5 }, t0).priority).toBe('high');
    const past = wearPlan({ status: 'warn', rul_days: 3, baseline: { median: 2 }, threshold: 4.5, current: 4.75 }, t0);
    expect(past).toMatchObject({ rul: 0, priority: 'urgent', progress: 110 });
    expect(wearPlan({ status: 'normal' }, t0).degrading).toBe(false);
    expect(wearPlan({ status: 'watch', onset: null }, t0).degrading).toBe(false);
  });
});

describe('M3 failure modes from breakdown text, M4 repeat failures (D-101)', () => {
  it('tags breakdown text with the library\'s modes (same keys as the Historian)', () => {
    expect(guessMode('Inlet air temperature reading stuck at 38 °C while the heater was on.').key).toBe('sensor');
    expect(guessMode('Blender stopped during the empty test run: drive belt slipping, drum not turning at set speed.').key).toBe('belt');
    expect(guessMode('Feeder frame motor tripped on overload during the set-up.').key).toBe('motor');
    expect(guessMode('Capsule filling machine stopped with a segment jam alarm during the empty run.').key).toBe('jam');
    expect(guessMode('Loud grinding noise and high vibration at the pump drive end').key).toBe('bearing');
    expect(guessMode('Final filter differential pressure high, airflow low').key).toBe('filter');
    expect(guessMode('Operator reported something odd').key).toBe('generic');
    // A confirmed text helps a similar text with no library word.
    expect(guessMode('Zxq unit fault code 41', [{ text: 'Zxq unit fault code 40', key: 'motor' }]).key).toBe('motor');
  });
  it('two breakdowns of the same mode on the same machine within 180 days are a repeat failure; other machines or older ones are not', () => {
    const t = Date.UTC(2030, 5, 1);
    const b = (entryId: number, equipmentId: number, daysAgo: number, text: string) => ({ entryId, equipmentId, occurredAt: new Date(t - daysAgo * DAY), text, description: text, rootCause: '' });
    const found = repeatFailures([
      b(1, 7, 90, 'Inlet RTD reading stuck at 38 °C'), b(2, 7, 5, 'Inlet air temperature reading stuck, RTD replaced'),
      b(3, 8, 20, 'Inlet RTD reading stuck'), b(4, 9, 400, 'Motor tripped'), b(5, 9, 10, 'Motor tripped on overload'),
    ], t);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ equipmentId: 7, mode: 'sensor', priority: 'high', days: 85 });
    expect(found[0]!.breakdowns.map((x) => x.entryId)).toEqual([1, 2]);
  });
  it('dedupe: same machine and mode, the Historian wins, then LEAD machine data, then history', () => {
    const m = coveredBy([
      { ref: 'historian:rec:5', lrId: null, source: 'historian', itemId: 'A', modeKey: 'bearing' },
      { ref: 'logbook:rec:1', lrId: 1, source: 'sensor', itemId: 'A', modeKey: 'bearing' },
      { ref: 'logbook:rec:2', lrId: 2, source: 'history', itemId: 'A', modeKey: 'bearing' },
      { ref: 'logbook:rec:3', lrId: 3, source: 'history', itemId: 'A', modeKey: 'sensor' },
      { ref: 'logbook:rec:4', lrId: 4, source: 'history', itemId: 'B', modeKey: 'belt' },
      { ref: 'logbook:rec:6', lrId: 6, source: 'sensor', itemId: 'B', modeKey: 'belt' },
    ]);
    expect([...m.entries()].sort()).toEqual([[1, 'historian:rec:5'], [2, 'historian:rec:5'], [4, 'logbook:rec:6']]);
  });
  it('helpers: an on/off flag holds its last value up to 6 hours; a Modbus map with read functions only', () => {
    expect(holdLast([0, 3600, 7200, 30000], [1, null, null, null])).toEqual([1, 1, 1, null]);
    expect(parseRegisterMap('address,name,type,scale,unit,function,description\n8,FilterDP,uint16,1,Pa,3,Final filter dP')[0]).toMatchObject({ address: 8, name: 'FilterDP', function: 3 });
    expect(() => parseRegisterMap('address,name,type,function\n1,X,int16,6')).toThrow(/read functions/);
    expect(() => parseRegisterMap('address,name,type\n1,X,double')).toThrow(/type/);
  });
});

// ---------------------------------------------------------------- the app, LEAD alone
let t: TestApp;
let share: string;
const c: Record<string, string> = {};
const ml = { result: { status: 'normal' } as PdmResult, calls: [] as Record<string, unknown>[] };
const fakeMl: MlClient = { call: async <T>(_p: string, body: unknown) => { ml.calls.push(body as Record<string, unknown>); return ml.result as T; }, health: async () => true };
let press: number;
let fbd: number;
let collectorKey = '';
const edge = (method: 'GET' | 'POST', url: string, payload?: object, key = collectorKey) =>
  t.app.inject({ method, url, headers: { authorization: `Bearer plant-edge:${key}` }, ...(payload ? { payload } : {}) });
const get = async (who: string, url: string, app = t) => (await call(app.app, c[who]!, 'GET', url)).json();
const post = (who: string, url: string, body: object = {}, app = t) => call(app.app, c[who]!, 'POST', url, body);
async function approveSettings(app: TestApp, type: string, admin: string, qa: string, qaUser: string, extra: object = {}) {
  const id = (await call(app.app, c[admin]!, 'POST', '/api/settings', { logbookType: type, settings: { enabled: true, sopRef: '', checklist: [], verificationRequired: false, ...extra }, effectiveFrom: now() })).json().id;
  const versions = (await call(app.app, c[qa]!, 'GET', '/api/logbook-types')).json().flatMap((x: { versions: { id: number; contentHash: string }[] }) => x.versions);
  expect((await call(app.app, c[qa]!, 'POST', `/api/settings/${id}/approve`, { ...sig(qaUser), contentHash: versions.find((v: { id: number }) => v.id === id).contentHash })).statusCode).toBe(200);
}
const statusOf = async (id: number) => { const { checkedAt: _c, ...s } = await get('op1', `/api/equipment/${id}/status`); return s; };

beforeAll(async () => {
  share = mkdtempSync(path.join(tmpdir(), 'lead-edge-'));
  const db = await freshDb();
  const master = fakeMaster();
  const app = await buildApp({ sql: db.sql, signOn: fakeSignOn(), proofKey: TEST_PROOF_KEY, master, webRoot: '/nonexistent', ml: fakeMl,
    machineData: { share, collectorName: 'plant-edge', demo: true } });
  t = { ...db, app, master, close: async () => { await app.close(); await db.close(); } };
  for (const [u, roles] of [['admin', ['admin']], ['qa1', ['qa']], ['op1', ['operator']], ['eng1', ['engineering']], ['eng2', ['engineering']]] as const) await seedUser(t.owner, u, [...roles]);
  for (const u of ['eng1', 'eng2']) directory.get(u)!.permissions.push('logbook.maintenance.decide', 'logbook.site.manage', 'logbook.workorder.do', 'logbook.workorder.close');
  for (const u of ['admin', 'qa1', 'op1', 'eng1', 'eng2']) c[u] = (await login(t.app, u)).cookie;
  for (const type of ['equipment_cleaning', 'maintenance']) await approveSettings(t, type, 'admin', 'qa1', 'qa1');
  press = await addItem(t, { code: 'PM-PUMP', name: 'Purified water pump', kind: 'equipment', pmFrequencyDays: 90 });
  fbd = await addItem(t, { code: 'PM-FBD', name: 'Fluid bed dryer', kind: 'equipment' });
});
afterAll(async () => { await t.close(); rmSync(share, { recursive: true, force: true }); });

describe('LEAD alone: machine data through the Historian\'s collector protocol (D-101)', () => {
  it('writes the bundled collector\'s key to its share (hash only stored) and answers its config; a wrong key is refused', async () => {
    expect(await ensureCollector(t.sql, t.app.machineData, 'own')).toBeGreaterThan(0);
    const file = JSON.parse(readFileSync(path.join(share, 'edge.json'), 'utf8'));
    expect(file).toMatchObject({ name: 'plant-edge', demo: true });
    collectorKey = file.key;
    const [row] = await t.owner`select key_hash from md_collectors where name = 'plant-edge'`;
    expect(row!.key_hash).not.toContain(collectorKey);
    // A second start keeps the key.
    await ensureCollector(t.sql, t.app.machineData, 'own');
    expect(JSON.parse(readFileSync(path.join(share, 'edge.json'), 'utf8')).key).toBe(collectorKey);
    expect((await edge('GET', '/edge/v1/config', undefined, 'x'.repeat(32))).statusCode).toBe(401);
    expect((await edge('GET', '/edge/v1/config')).json()).toMatchObject({ connections: [], seedUntil: null });
  });

  it('LB-21: a connection, the collector\'s browse, and tags picked from it (never typed); live values with quality; 10-minute means', async () => {
    expect((await post('op1', '/api/machine-data/connections', { name: 'x', kind: 'opcua', endpoint: 'opc.tcp://h:4840' })).statusCode).toBe(403);
    expect((await post('eng1', '/api/machine-data/connections', { name: 'AHU PLC', kind: 'modbus', endpoint: '127.0.0.1:15020', settings: { register_csv: 'address,name,type\n1,X,double' } })).json().problems[0]).toMatch(/type/);
    const conn = (await post('eng1', '/api/machine-data/connections', { name: 'Pump node', kind: 'mqtt', endpoint: '127.0.0.1:1883', settings: { topic: 'spBv1.0/#' } })).json().id;
    // Picking before a browse is refused.
    expect((await post('eng1', '/api/machine-data/tags', { connectionId: conn, equipmentId: press, refs: ['Utilities/EDGE-UT1/PUMP-07/VibRMS'] })).json().problems[0]).toMatch(/Browse/);
    const { jobId } = (await post('eng1', `/api/machine-data/connections/${conn}/browse`)).json();
    const jobs = (await edge('GET', '/edge/v1/jobs')).json();
    expect(jobs).toEqual([{ id: jobId, connectionId: conn }]);
    const items = [{ ref: 'Utilities/EDGE-UT1/PUMP-07/VibRMS', name: 'VibRMS', unit: 'mm/s', dataType: 'number', sample: 2.1 },
      { ref: 'Utilities/EDGE-UT1/PUMP-07/Running', name: 'Running', dataType: 'bool', sample: true },
      { ref: 'Utilities/EDGE-UT1/PUMP-07/Flow', name: 'Flow', unit: 'm3/h', dataType: 'number', sample: 12 }];
    expect((await edge('POST', `/edge/v1/jobs/${jobId}`, { error: null, items })).json()).toEqual({ ok: true });
    expect((await get('eng1', `/api/machine-data/browse/${jobId}`)).items).toHaveLength(3);
    expect((await post('eng1', '/api/machine-data/tags', { connectionId: conn, equipmentId: press, refs: ['typed/by/hand'] })).json().problems[0]).toMatch(/Not in the connection/);
    expect((await post('eng1', '/api/machine-data/tags', { connectionId: conn, equipmentId: press, refs: [items[0]!.ref, items[2]!.ref] })).json()).toMatchObject({ created: 2 });
    expect((await post('eng1', '/api/machine-data/tags', { connectionId: conn, equipmentId: press, role: 'run', refs: [items[1]!.ref] })).json()).toMatchObject({ created: 1 });
    const cfg = (await edge('GET', '/edge/v1/config')).json();
    expect(cfg.connections[0]).toMatchObject({ kind: 'mqtt', endpoint: '127.0.0.1:1883', settings: { topic: 'spBv1.0/#', format: 'sparkplug' } });
    expect(cfg.connections[0].tags.map((x: { source_ref: string }) => x.source_ref).sort()).toEqual(items.map((i) => i.ref).sort());
    // Demo: every connection has its tags and nothing is stored yet: the collector back-fills history.
    expect(cfg.seedUntil).toBeGreaterThan(Date.now() - 60_000);
    const tag = (name: string) => cfg.connections[0].tags.find((x: { source_ref: string }) => x.source_ref.endsWith(name)).id as number;
    const t0 = Math.floor((Date.now() - 7 * 3600_000) / 600_000) * 600_000 + 60_000;   // a minute into a 10-minute bucket
    const rows = [[tag('VibRMS'), t0, 2.0, null, 0, null], [tag('VibRMS'), t0 + 60_000, 2.2, null, 0, null], [tag('VibRMS'), t0 + 120_000, 9.9, null, 2, 0x80000000],
      [tag('Running'), t0, 1, null, 0, null]];
    expect((await edge('POST', '/edge/v1/samples', { samples: rows })).json()).toEqual({ accepted: 4 });
    // Six more hours of values, one every 10 minutes (the wear analysis needs at least 4 hours).
    const more = Array.from({ length: 36 }, (_, i) => [tag('VibRMS'), t0 + (i + 1) * 600_000, 2.1 + i * 0.01, null, 0, null]);
    expect((await edge('POST', '/edge/v1/samples', { samples: more })).json()).toEqual({ accepted: 36 });
    expect((await edge('POST', '/edge/v1/samples', { samples: rows })).json()).toEqual({ accepted: 0 });   // a replayed buffer adds nothing
    expect((await edge('POST', '/edge/v1/samples', { samples: [[999999, t0, 1, null, 0, null]] })).json()).toEqual({ accepted: 0 });   // not its tag
    expect((await edge('POST', '/edge/v1/status', { version: '0.1.0', bufferRows: 0, bufferOldest: null,
      connections: [{ id: conn, state: 'connected', since: t0, lastError: null, lastValueAt: t0 + 120_000, detail: {} }] })).json()).toEqual({ ok: true });
    expect(await rollup(t.sql)).toBeGreaterThan(0);
    const [mean] = await t.owner`select n, avg from md_rollup_10m where tag_id = ${tag('VibRMS')} order by bucket limit 1`;
    expect(mean).toMatchObject({ n: 2 });          // the bad-quality value is left out
    expect(Number(mean!.avg)).toBeCloseTo(2.1);
    const live = await get('op1', `/api/maintenance/machine/${press}`);
    expect(live.tags.find((x: { name: string }) => x.name === 'VibRMS')).toMatchObject({ lastQuality: 0 });
    expect(live.tags.find((x: { name: string }) => x.name === 'Running')).toMatchObject({ lastValue: 1, lastQuality: 0 });
    const md = await get('op1', '/api/machine-data');
    expect(md.connections[0]).toMatchObject({ state: 'connected', tags: 3 });
    expect(md.collectors[0].seenAt).toBeTruthy();
    expect(await retention(t.sql)).toMatchObject({ raw: 0 });
  });

  it('LB-20: a wear watch needs a second person\'s e-signature; only then, and with the site setting on, does it recommend', async () => {
    const vib = (await get('eng1', '/api/machine-data')).tags.find((x: { name: string }) => x.name === 'VibRMS').id;
    expect((await post('eng1', '/api/machine-data/watches', { tagId: vib, modeKey: 'bearing' })).statusCode).toBe(400);
    const w = (await post('eng1', '/api/machine-data/watches', { tagId: vib, modeKey: 'bearing', threshold: 4.5 })).json().id;
    const hashOf = async () => (await get('eng2', '/api/machine-data')).watches.find((x: { id: number }) => x.id === w).contentHash;
    // The person who set it up may not approve it.
    expect((await post('eng1', `/api/machine-data/watches/${w}/approve`, { ...sig('eng1'), contentHash: await hashOf() })).json().problems[0]).toMatch(/second person/);
    // Not approved: analysed on request but no recommendation.
    ml.result = { status: 'watch', onset: Date.now() / 1000 - 5 * 86400, rul_days: 10, rul_range_days: [8, 13], baseline: { median: 2 }, threshold: 4.5, current: 3.7,
      series: { t: [1, 2], value: [2, 3.7] } };
    expect((await post('eng1', `/api/machine-data/watches/${w}/analyse`)).statusCode).toBe(200);
    expect(ml.calls.at(-1)).toMatchObject({ signal: 'VibRMS', threshold: 4.5, direction: 'up', series_days: 30 });
    expect((ml.calls.at(-1)!.running as number[]).every((v) => v === 1)).toBe(true);   // the running flag, held
    expect((await get('op1', '/api/maintenance')).items).toHaveLength(0);
    expect((await post('eng2', `/api/machine-data/watches/${w}/approve`, { ...sig('eng2'), contentHash: await hashOf() })).statusCode).toBe(200);
    // Approved, but the site setting is off: still no recommendation.
    await runWatches(t.app, t.sql);
    expect((await get('op1', '/api/maintenance')).items).toHaveLength(0);
    await approveSettings(t, 'predictive_maintenance', 'admin', 'qa1', 'qa1');
    const before = await statusOf(press);
    expect(await runWatches(t.app, t.sql)).toBe(1);
    const list = await get('op1', '/api/maintenance');
    expect(list).toMatchObject({ enabled: true, mode: 'own', mayDecide: false });
    const [rec] = list.items;
    expect(rec).toMatchObject({ source: 'sensor', modeKey: 'bearing', modeName: 'Pump / motor bearing wear', action: 'Replace the drive-end bearing.', priority: 'medium',
      confidence: 'high', status: 'open', code: 'PM-PUMP' });
    expect(rec.reasons[0]).toMatch(/about 10 days left \(8 days to 13 days\)/);
    expect(rec.dueDate).toBe(new Date(Date.now() + 7 * DAY).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }));
    // Advice only: the item's status and dues are exactly as before.
    expect(await statusOf(press)).toEqual(before);
    // The machine page shows the trend and the recommendation.
    const m = await get('op1', `/api/maintenance/machine/${press}`);
    expect(m.watches[0]).toMatchObject({ approvedBy: 'ENG2', result: { status: 'watch', rul_days: 10 } });
    expect(m.items).toHaveLength(1);
    // A second run updates the same recommendation (one per watch).
    ml.result = { ...ml.result, rul_days: 4, rul_range_days: [3, 6] };
    await runWatches(t.app, t.sql);
    const again = (await get('op1', '/api/maintenance')).items;
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ id: rec.id, priority: 'high' });
  });

  it('plan as a work order in one click (everything pulled), done when the work order is closed; the wear trend restarts there', async () => {
    const [rec] = (await get('op1', '/api/maintenance')).items;
    expect((await post('op1', `/api/maintenance/${rec.id}/plan`)).statusCode).toBe(403);
    const before = await statusOf(press);
    const r = await post('eng1', `/api/maintenance/${rec.id}/plan`, {});
    expect(r.statusCode).toBe(201);
    expect((await post('eng1', `/api/maintenance/${rec.id}/plan`, {})).json().problems[0]).toMatch(/planned already/);
    const wo = await get('eng1', `/api/workorders/${r.json().id}`);
    expect(wo).toMatchObject({ kind: 'preventive', title: 'Pump / motor bearing wear', sourceRef: `logbook:rec:${rec.id}`, targetDate: rec.dueDate, status: 'open' });
    expect(wo.description).toMatch(/^Action: Replace the drive-end bearing\.\nChecks: .*\nWhy: .*\nIf not done: .*\nLEAD recommendation \d+ \(machine data, high priority, high confidence\)\. Advice only\.$/s);
    expect((await get('op1', '/api/maintenance')).items[0]).toMatchObject({ status: 'planned', workOrder: { number: wo.number } });
    // Do and close the work order (two people).
    const id = wo.id;
    await post('eng1', `/api/workorders/${id}/start`);
    await post('eng1', `/api/workorders/${id}/work`, { workDone: 'Drive-end bearing replaced', parts: [], timeMinutes: 90 });
    const d1 = await get('eng1', `/api/workorders/${id}`);
    expect((await post('eng1', `/api/workorders/${id}/done`, { ...sig('eng1'), contentHash: d1.doneHash })).statusCode).toBe(200);
    const d2 = await get('eng2', `/api/workorders/${id}`);
    expect((await post('eng2', `/api/workorders/${id}/close`, { ...sig('eng2'), contentHash: d2.closeHash })).statusCode).toBe(200);
    await t.app.pdmRefresh();
    const list = await get('op1', '/api/maintenance');
    expect(list.items).toHaveLength(0);
    expect(list.closed[0]).toMatchObject({ id: rec.id, status: 'done', closeNote: `Work order ${wo.number} closed.` });
    const [pc] = await t.owner`select note from md_part_changes where watch_id = ${(await get('op1', `/api/maintenance/machine/${press}`)).watches[0].id}`;
    expect(pc!.note).toMatch(/Drive-end bearing replaced/);
    // The next analysis tells the worker the trend starts at the repair (the new bearing is normal).
    ml.result = { status: 'normal', reset_at: Date.now() / 1000 - 60 };
    await runWatches(t.app, t.sql);
    expect(ml.calls.at(-1)!.reset_after).toBeGreaterThan(Date.now() / 1000 - 3600);
    expect(await statusOf(press)).toEqual(before);
  });

  it('LB-18: M4: a repeat failure from the logbook history, dismissed with a reason (and not raised again for the same breakdowns)', async () => {
    const rep = (occurred: number, text: string) => post('eng1', `/api/equipment/${fbd}/entries`, { logbookType: 'maintenance', activityStart: ago(occurred - 30), activityEnd: ago(occurred - 90),
      lateReason: 'Back-entered from the paper logbook (test)', signature: sig('eng1'),
      data: { kind: 'breakdown', description: text, occurredAt: ago(occurred), reportedBy: 'Shift B', failureCategory: 'instrumentation', rootCause: 'RTD element open',
        workDone: 'RTD replaced and loop calibrated', partsNone: true, doneBy: 'in_house', postRepairChecks: 'Reading checked against a reference' } });
    expect((await rep(80 * 24 * 60, 'Inlet air temperature reading stuck at 38 °C while the heater was on.')).statusCode).toBe(201);
    expect((await rep(3 * 24 * 60, 'Inlet air temperature reading stuck at 38 °C again.')).statusCode).toBe(201);
    const before = await statusOf(fbd);
    await t.app.pdmRefresh();
    const [rec] = (await get('op1', '/api/maintenance')).items;
    expect(rec).toMatchObject({ source: 'history', rule: 'repeat', modeKey: 'sensor', code: 'PM-FBD', priority: 'high' });
    expect(rec.reasons[0]).toMatch(/^2 breakdowns of the same kind \(sensor or transmitter fault\) in 77 days/);
    expect((await post('eng1', `/api/maintenance/${rec.id}/dismiss`, { reason: '' })).statusCode).toBe(400);
    expect((await post('eng1', `/api/maintenance/${rec.id}/dismiss`, { reason: 'RTD type changed plant-wide under CC-26-014' })).statusCode).toBe(200);
    await t.app.pdmRefresh();
    const list = await get('op1', '/api/maintenance');
    expect(list.items).toHaveLength(0);
    expect(list.closed.find((x: { id: number }) => x.id === rec.id)).toMatchObject({ status: 'dismissed', closedBy: 'ENG1' });
    expect(await statusOf(fbd)).toEqual(before);
    // Audited.
    const [a] = await t.owner`select reason from audit_log where object_type = 'maintenance' and action = 'maintenance.dismissed'`;
    expect(a!.reason).toBe('RTD type changed plant-wide under CC-26-014');
  });

  it('LB-06: advice only: no recommendation path changes an item\'s status, due dates, details or settings rows', async () => {
    const [counts] = await t.owner`select (select count(*) from equipment_details)::int as details, (select count(*) from entries)::int as entries,
      (select count(*) from item_status)::int as status`;
    await runWatches(t.app, t.sql);
    await t.app.pdmRefresh();
    const [after] = await t.owner`select (select count(*) from equipment_details)::int as details, (select count(*) from entries)::int as entries,
      (select count(*) from item_status)::int as status`;
    expect(after).toEqual(counts);
    // The app role cannot touch the entries either (LB-18 as before).
    await expect(t.sql`update entries set data = data`).rejects.toThrow();
  });
});

// ---------------------------------------------------------------- Historian linked
describe('Historian linked: its recommendations in the same list, the weaker duplicate covered, LEAD\'s collection off (D-101)', () => {
  let h: TestApp;
  let reader: Sql;
  const H = `histpdm_${process.pid}`;
  let item: string;
  let eq: number;
  beforeAll(async () => {
    reader = connect(TEST_DATABASE_URL, { role: 'logbook_app' });
    const db = await freshDb();
    const master = fakeMaster();
    const hs = mkdtempSync(path.join(tmpdir(), 'lead-edge-h-'));
    const app = await buildApp({ sql: db.sql, signOn: fakeSignOn(), proofKey: TEST_PROOF_KEY, master, webRoot: '/nonexistent', ml: fakeMl,
      historian: sqlHistorian(reader, H), machineData: { share: hs, collectorName: 'plant-edge', demo: false } });
    h = { ...db, app, master, close: async () => { await app.close(); await db.close(); rmSync(hs, { recursive: true, force: true }); } };
    await h.owner.unsafe(`create schema ${H};
      create table ${H}.maintenance_recommendation_v1 (recommendation_id bigint, equipment_id uuid, failure_mode text, action text, checks text, priority text,
        due_date date, status text, planned_for date, assignee text, signal text, remaining_days double precision, created_at timestamptz default now(),
        source_ref text, failure_mode_key text, effect text, repair_hours double precision, signal_value double precision, signal_baseline double precision,
        signal_threshold double precision, progress_pct double precision, remaining_days_low double precision, remaining_days_high double precision, machine_url text);
      grant usage on schema ${H} to logbook_app; grant select on all tables in schema ${H} to logbook_app;`);
    for (const [u, roles] of [['hadmin', ['admin']], ['hqa', ['qa']], ['heng', ['engineering']], ['hop', ['operator']]] as const) await seedUser(h.owner, u, [...roles]);
    directory.get('heng')!.permissions.push('logbook.maintenance.decide', 'logbook.site.manage', 'logbook.workorder.raise');
    for (const u of ['hadmin', 'hqa', 'heng', 'hop']) c[u] = (await login(h.app, u)).cookie;
    for (const type of ['maintenance', 'predictive_maintenance']) await approveSettings(h, type, 'hadmin', 'hqa', 'hqa');
    eq = await addItem(h, { code: 'HX-FBD', name: 'Fluid bed dryer', kind: 'equipment' });
    item = h.master.items_.get('HX-FBD')!.itemId;
  });
  afterAll(async () => { await h.owner.unsafe(`drop schema if exists ${H} cascade`).catch(() => {}); await h.close(); await reader.end(); });

  it('no collector key is written and the collector protocol is refused; the machine-data set-up says to use the Historian', async () => {
    expect(await ensureCollector(h.sql, h.app.machineData, 'historian')).toBeNull();
    expect((await post('heng', '/api/machine-data/connections', { name: 'x', kind: 'opcua', endpoint: 'opc.tcp://h:4840' }, h)).json().problems[0]).toMatch(/Historian is linked/);
    expect((await h.app.inject({ method: 'GET', url: '/edge/v1/config', headers: { authorization: `Bearer plant-edge:${'k'.repeat(32)}` } })).statusCode).toBe(401);
    expect((await get('hop', '/api/maintenance', h)).mode).toBe('historian');
  });

  it('the Historian\'s recommendation is listed with LEAD\'s; same machine and failure mode: LEAD\'s history one is covered, and freed when the Historian\'s goes', async () => {
    // Two RTD breakdowns: a LEAD repeat-failure recommendation (mode 'sensor').
    for (const d of [60, 2]) {
      expect((await post('heng', `/api/equipment/${eq}/entries`, { logbookType: 'maintenance', activityStart: ago(d * 1440 - 30), activityEnd: ago(d * 1440 - 90),
        lateReason: 'Back-entered (test)', signature: sig('heng'), data: { kind: 'breakdown', description: 'Inlet RTD reading stuck at 38 °C', occurredAt: ago(d * 1440),
          reportedBy: 'Shift A', failureCategory: 'instrumentation', rootCause: 'RTD open', workDone: 'RTD replaced', partsNone: true, doneBy: 'in_house', postRepairChecks: 'OK' } }, h)).statusCode).toBe(201);
    }
    await h.app.pdmRefresh();
    let list = await get('hop', '/api/maintenance', h);
    expect(list.items.map((x: { source: string; modeKey: string }) => `${x.source}:${x.modeKey}`)).toEqual(['history:sensor']);
    // The Historian publishes a sensor-fault recommendation for the same machine (its key), plus a bearing one.
    await h.owner.unsafe(`insert into ${H}.maintenance_recommendation_v1 (recommendation_id, equipment_id, failure_mode, action, checks, priority, due_date, status, signal,
      remaining_days, source_ref, failure_mode_key, effect, signal_value, signal_baseline, signal_threshold, progress_pct, remaining_days_low, remaining_days_high, machine_url) values
      (41, '${item}', 'Sensor or transmitter fault', 'Replace the inlet RTD', '', 'high', '2030-01-10', 'open', 'Inlet temperature spread', 6, 'historian:rec:41', 'sensor', 'Wrong reading',
       3.1, 0.5, 4, 70, 4, 9, 'https://historian.example.test/#/m/${item}'),
      (42, '${item}', 'Fan bearing wear', 'Replace the fan bearing', 'Check alignment', 'medium', '2030-01-20', 'open', 'Fan vibration', 20, 'historian:rec:42', 'bearing', 'Fan seizure',
       5, 2, 7, 60, 15, 28, null)`);
    await h.app.pdmRefresh();
    list = await get('hop', '/api/maintenance', h);
    expect(list.items.map((x: { ref: string }) => x.ref)).toEqual(['historian:rec:41', 'historian:rec:42']);
    expect(list.items[0]).toMatchObject({ source: 'historian', modeKey: 'sensor', confidence: 'high', equipmentId: eq, code: 'HX-FBD', machineUrl: `https://historian.example.test/#/m/${item}` });
    expect(list.covered).toHaveLength(1);
    expect(list.covered[0]).toMatchObject({ source: 'history', supersededBy: 'historian:rec:41', status: 'superseded' });
    // The published view gives LEAD's own recommendation with the Historian's column names.
    const [v] = await h.owner.unsafe(`select source_ref, failure_mode_key, status, superseded_by, source, equipment_code from ${(h as TestApp).reportSchema}.maintenance_recommendation_v1`);
    expect(v).toMatchObject({ failure_mode_key: 'sensor', status: 'superseded', superseded_by: 'historian:rec:41', source: 'history', equipment_code: 'HX-FBD' });
    // Plan the Historian's one from the same page (D-96 route): one work order per recommendation.
    expect((await post('heng', '/api/workorders/historian/41', {}, h)).statusCode).toBe(201);
    expect((await get('hop', '/api/maintenance', h)).items[0].workOrder).toBeTruthy();
    // The Historian closes it: LEAD's own is open again.
    await h.owner.unsafe(`update ${H}.maintenance_recommendation_v1 set status = 'done' where recommendation_id = 41`);
    await h.app.pdmRefresh();
    list = await get('hop', '/api/maintenance', h);
    expect(list.covered).toHaveLength(0);
    expect(list.items.map((x: { ref: string }) => x.ref)).toContain(v!.source_ref);
  });
});
