import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp } from '../server/app.js';
import type { Historian } from '../server/historian.js';
import type { MlClient } from '../server/ml.js';
import { analyseDevice, analyseDrift, analysePair, analyseShift, lastOot, runCalWatches, type CalPoint } from '../server/calibration.js';
import { hashSnapshot, snapshotText, summarise, type Snapshot } from '../server/snapshot.js';
import { addItem, call, directory, fakeMaster, fakeSignOn, freshDb, login, proofFor, seedUser, TEST_PROOF_KEY, type TestApp } from './helpers.js';

// D-102 (owner 15 Dec 2026): predictive calibration in LEAD: as found / as left against the item's tolerance, drift,
// predicted out-of-tolerance date, an interval proposal QA decides with an e-signature, the batch impact list after an
// out-of-tolerance finding, and calibration watches on machine data (redundant pair, transmitter status, slow shift).
// D-103: a breakdown keeps a frozen copy (sha256) of the machine's readings of the 30 minutes before it.

const DAY = 864e5;
const sig = (u: string) => ({ proof: proofFor(u) });
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
const dayOf = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const cal = (daysAgo: number, asFound: number | null, asLeft: number | null, tol = 0.5): CalPoint => ({
  entryId: daysAgo, at: new Date(Date.now() - daysAgo * DAY), day: dayOf(daysAgo), result: 'pass', asFound, asLeft, tolerance: tol, unit: '°C',
  asFoundOot: asFound !== null && Math.abs(asFound) > tol, nextDue: dayOf(daysAgo - 90), certificateRef: '' });
const hourly = (days: number, f: (h: number) => number) => Array.from({ length: days * 24 }, (_, h) => {
  const v = f(h);
  return { t: (Date.now() - (days * 24 - h) * 3600_000) / 1000, avg: v, min: v, max: v };
});

describe('drift, predicted out-of-tolerance date and interval suggestion (D-102)', () => {
  it('drift from one calibration\'s as left to the next one\'s as found; shorter interval when it would go out before the next calibration', () => {
    // Adjusted to 0 each time; found +0.4, +0.45, +0.5 after 90 days each: 0.005 °C a day; tolerance 0.5 reached 100 days after the last one.
    const d = analyseDrift([cal(300, 0.1, 0), cal(210, 0.4, 0), cal(120, 0.45, 0), cal(30, 0.5, 0)], 90);
    expect(d).toMatchObject({ pairs: 3, tolerance: 0.5, currentDays: 90, daysToOot: 100, ootDate: dayOf(-70), errorToday: 0.15, pctOfTolerance: 30,
      direction: 'shorten', suggestedDays: 80, confidence: 'medium', ratePer30: 0.15 });
  });
  it('a slow drift well inside the tolerance suggests a longer interval (at most 1.5 times); one interval gives no proposal', () => {
    const d = analyseDrift([cal(300, 0.02, 0), cal(210, 0.05, 0), cal(120, 0.06, 0), cal(30, 0.04, 0)], 90);
    expect(d).toMatchObject({ direction: 'extend', suggestedDays: 135 });
    expect(analyseDrift([cal(120, 0.3, 0), cal(30, 0.45, 0)], 90)).toMatchObject({ pairs: 1, suggestedDays: null, confidence: 'low' });
    expect(analyseDrift([cal(30, null, null, 0.5)], 90).reasons[0]).toMatch(/Two calibrations/);
  });
  it('the last as found out of tolerance and the last good calibration before it', () => {
    const o = lastOot([cal(300, 0.1, 0), cal(210, 0.3, 0), cal(120, 0.7, 0), cal(30, 0.2, 0)]);
    expect(o?.oot.entryId).toBe(120);
    expect(o?.lastGood?.entryId).toBe(210);
  });
});

describe('calibration watches on machine data (D-102)', () => {
  it('redundant pair: the gap between two sensors against the limit, and its trend', () => {
    expect(analysePair(hourly(10, () => 121.1), hourly(10, () => 121.0), 0.5, '°C')).toMatchObject({ status: 'ok', value: 0.1 });
    const drifting = analysePair(hourly(20, (h) => 121 + h * 0.0008), hourly(20, () => 121), 0.5, '°C');
    expect(drifting.status).toBe('watch');
    expect(drifting.daysToLimit).toBeGreaterThan(0);
    expect(analysePair(hourly(20, (h) => 121 + h * 0.0015), hourly(20, () => 121), 0.5, '°C').status).toBe('alert');
  });
  it('transmitter status: anything but 0 in the last 2 days is an alert; earlier ones are a watch', () => {
    expect(analyseDevice(hourly(10, () => 0)).status).toBe('ok');
    expect(analyseDevice(hourly(10, (h) => (h === 30 ? 4 : 0))).status).toBe('watch');
    expect(analyseDevice(hourly(10, (h) => (h > 230 ? 4 : 0)))).toMatchObject({ status: 'alert', value: 4 });
  });
  it('slow shift: the last week against the first one', () => {
    expect(analyseShift(hourly(20, () => 45), 1, '°C').status).toBe('ok');
    expect(analyseShift(hourly(42, (h) => 45 + h * 0.0015), 1, '°C')).toMatchObject({ status: 'alert' });
    expect(analyseShift(hourly(5, () => 45), 1, '°C').status).toBe('no_data');
  });
});

describe('breakdown snapshot (D-103)', () => {
  it('min, max, last and at most 60 points per tag; the hash changes with any value; text for the suggestion', () => {
    const tag = summarise('Motor current', 'A', hourly(5, (h) => 10 + (h % 7)).map((p) => ({ ...p })));
    expect(tag).toMatchObject({ min: 10, max: 16 });
    expect(tag.points.length).toBeLessThanOrEqual(61);
    const s: Snapshot = { source: 'own', resolution: 'x', from: iso(0.02), to: iso(0), tags: [tag], alarms: null, note: '' };
    const h = hashSnapshot(s);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSnapshot({ ...s, tags: [{ ...tag, last: 99 }] })).not.toBe(h);
    expect(snapshotText(s)).toMatch(/Motor current \(A\): min 10, max 16/);
    expect(snapshotText({ ...s, tags: [] })).toBe('');
  });
});

// ---------------------------------------------------------------- the app
let t: TestApp;
let h: TestApp;
let share: string;
const cookies = new Map<TestApp, Record<string, string>>();
const fakeMl: MlClient = { call: async <T>() => ({ status: 'normal' }) as T, health: async () => true };
let rtd: number;
let mixer: number;
const ck = (app: TestApp, who: string) => cookies.get(app)![who]!;
const nm = (app: TestApp, who: string) => (app === h ? `h${who}` : who);
const get = async (who: string, url: string, app = t) => (await call(app.app, ck(app, who), 'GET', url)).json();
const post = (who: string, url: string, body: object = {}, app = t) => call(app.app, ck(app, who), 'POST', url, body);
const now = () => new Date().toISOString();
async function approveSettings(app: TestApp, type: string, extra: object = {}) {
  const id = (await call(app.app, ck(app, 'admin'), 'POST', '/api/settings', { logbookType: type, settings: { enabled: true, sopRef: '', checklist: [], verificationRequired: false, ...extra }, effectiveFrom: now() })).json().id;
  const versions = (await call(app.app, ck(app, 'qa1'), 'GET', '/api/logbook-types')).json().flatMap((x: { versions: { id: number; contentHash: string }[] }) => x.versions);
  expect((await call(app.app, ck(app, 'qa1'), 'POST', `/api/settings/${id}/approve`, { ...sig(nm(app, 'qa1')), contentHash: versions.find((v: { id: number }) => v.id === id).contentHash })).statusCode).toBe(200);
}
const calibrate = (id: number, daysAgo: number, data: object, app = t) => post('eng1', `/api/equipment/${id}/entries`, {
  logbookType: 'calibration', activityStart: iso(daysAgo), activityEnd: iso(daysAgo - 0.01), lateReason: daysAgo > 0.1 ? 'Recorded from the certificate' : undefined,
  data: { result: 'pass', certificateRef: `C-${daysAgo}`, nextDue: dayOf(daysAgo - 90), ...data }, signature: sig('eng1') }, app);

// The Historian, as LEAD reads it (its published views), for the snapshot and the watches.
const hTags = [{ tagId: 11, name: 'MIX-01.MotorCurrent', equipmentId: '', unit: 'A', dataType: 'number', description: '', active: true },
  { tagId: 12, name: 'MIX-01.ChamberTempA', equipmentId: '', unit: '°C', dataType: 'number', description: '', active: true },
  { tagId: 13, name: 'MIX-01.ChamberTempB', equipmentId: '', unit: '°C', dataType: 'number', description: '', active: true },
  { tagId: 14, name: 'MIX-01.TT101.Status', equipmentId: '', unit: '', dataType: 'number', description: '', active: true }];
const fakeHistorian: Historian = {
  openFor: async () => [], one: async () => undefined,
  tags: async (ids) => hTags.map((x) => ({ ...x, equipmentId: ids[0]! })),
  hourly: async (ids, from, to) => {
    const out = [];
    for (let s = Math.floor(from.getTime() / 3600_000) * 3600; s <= to.getTime() / 1000; s += 3600) {
      const k = (s * 1000 - from.getTime()) / 3600_000;
      for (const id of ids) {
        const v = id === 11 ? 12 + (k % 3) : id === 12 ? 121 + k * 0.002 : id === 13 ? 121 : 0;
        out.push({ tagId: id, hour: new Date(s * 1000), avg: v, min: v - 0.1, max: id === 14 && to.getTime() - s * 1000 < DAY ? 2 : v + 0.1, n: 60 });
      }
    }
    return out;
  },
  excursions: async (_ids, from) => [{ tag: 'MIX-01.MotorCurrent', unit: 'A', level: 'action', direction: 'high', limitValue: 14, start: new Date(from.getTime() + 600_000), end: null, worst: 14.6 }],
  batchRuns: async () => [],
};

beforeAll(async () => {
  share = mkdtempSync(path.join(tmpdir(), 'lead-cal-'));
  const make = async (historian: Historian | null) => {
    const db = await freshDb();
    const master = fakeMaster();
    const app = await buildApp({ sql: db.sql, signOn: fakeSignOn(), proofKey: TEST_PROOF_KEY, master, webRoot: '/nonexistent', ml: historian ? null : fakeMl, historian,
      machineData: { share: historian ? null : share, collectorName: 'plant-edge', demo: false } });
    return { ...db, app, master, close: async () => { await app.close(); await db.close(); } } as TestApp;
  };
  t = await make(null);
  h = await make(fakeHistorian);
  for (const app of [t, h]) {
    for (const [u, roles] of [['admin', ['admin']], ['qa1', ['qa']], ['eng1', ['engineering']], ['eng2', ['engineering']]] as const) await seedUser(app.owner, nm(app, u), [...roles]);
    for (const u of ['eng1', 'eng2']) directory.get(nm(app, u))!.permissions.push('logbook.maintenance.decide', 'logbook.site.manage');
  }
  for (const app of [t, h]) {
    const c: Record<string, string> = {};
    for (const u of ['admin', 'qa1', 'eng1', 'eng2']) c[u] = (await login(app.app, nm(app, u))).cookie;
    cookies.set(app, c);
    for (const type of ['calibration', 'maintenance', 'predictive_maintenance']) await approveSettings(app, type);
  }
  rtd = await addItem(t, { code: 'CAL-TT-01', name: 'Temperature transmitter', kind: 'instrument', calibrationFrequencyDays: 90 });
  await t.owner`update equipment set created_at = now() - interval '400 days' where id = ${rtd}`;
});
afterAll(async () => { await t.close(); await h.close(); rmSync(share, { recursive: true, force: true }); });

describe('LEAD: as found / as left on calibration entries, drift and QA\'s interval decision (D-102)', () => {
  it('LB-11: copies the item\'s tolerance into the entry; as found out of tolerance needs a comment and a deviation; as left must be within it for a pass', async () => {
    expect((await calibrate(rtd, 300, { asFound: 0.1, asLeft: 0 })).json().problems[0]).toMatch(/tolerance in the item's details/);
    expect((await call(t.app, ck(t, 'admin'), 'PUT', `/api/equipment/${rtd}/details`, { details: { calTolerance: 0.5, calUnit: '°C' }, reason: 'tolerance from the URS', expectedVersion: 0 })).statusCode).toBe(200);
    expect((await calibrate(rtd, 300, { asFound: 0.1, asLeft: 0 })).statusCode).toBe(201);
    expect((await calibrate(rtd, 210, { asFound: 0.4, asLeft: 0.6 })).json().problems[0]).toMatch(/cannot be pass/);
    expect((await calibrate(rtd, 210, { asLeft: 0.1 })).json().problems[0]).toMatch(/as-found/);
    expect((await calibrate(rtd, 210, { asFound: 0.4, asLeft: 0 })).statusCode).toBe(201);
    expect((await calibrate(rtd, 120, { asFound: 0.45, asLeft: 0 })).statusCode).toBe(201);
    expect((await calibrate(rtd, 30, { asFound: 0.55, asLeft: 0 })).json().problems[0]).toMatch(/outside the tolerance.*deviation/);
    expect((await calibrate(rtd, 30, { asFound: 0.55, asLeft: 0, comment: 'Found high, adjusted', deviationRef: 'DEV-26-001' })).statusCode).toBe(201);
    const [e] = await t.owner`select data from entries where equipment_id = ${rtd} and data->>'certificateRef' = 'C-30'`;
    expect(e!.data).toMatchObject({ asFound: 0.55, asLeft: 0, tolerance: 0.5, unit: '°C', asFoundOot: true });
  });

  it('LB-20: drift, prediction, impact list and an interval proposal (QA approves with an e-signature); recommendations to the calibration owner; status unchanged', async () => {
    const before = (await get('eng1', `/api/equipment/${rtd}/status`)).state;
    const list = await get('eng1', '/api/maintenance');
    const cals = list.items.filter((x: { source: string }) => x.source === 'calibration');
    expect(cals.map((x: { rule: string }) => x.rule)).toContain('cal_oot');
    expect(cals.find((x: { rule: string }) => x.rule === 'cal_oot')).toMatchObject({ sourceLabel: 'LEAD calibration', priority: 'high', modeName: 'Out of tolerance found' });
    const d = await get('eng1', `/api/calibration/${rtd}`);
    expect(d.drift).toMatchObject({ pairs: 3, tolerance: 0.5, direction: 'shorten', suggestedDays: 76 });
    expect(d.impact).toMatchObject({ asFound: 0.55, lastGood: dayOf(120), uses: [] });
    const [p] = d.proposals;
    expect(p).toMatchObject({ status: 'open', currentDays: 90, suggestedDays: 76, direction: 'shorten' });
    // Engineering may not approve; QA approves with an e-signature on what was shown.
    expect((await post('eng1', `/api/calibration/proposals/${p.id}/approve`, { ...sig('eng1'), contentHash: p.contentHash })).statusCode).toBe(403);
    expect((await post('qa1', `/api/calibration/proposals/${p.id}/approve`, { ...sig('qa1'), contentHash: 'f'.repeat(64) })).statusCode).toBe(409);
    expect((await post('qa1', `/api/calibration/proposals/${p.id}/approve`, { ...sig('qa1'), contentHash: p.contentHash })).statusCode).toBe(200);
    const after = await get('qa1', `/api/calibration/${rtd}`);
    expect(after.proposals[0]).toMatchObject({ status: 'approved', decidedBy: 'QA1' });
    expect(after.proposals[0].note).toMatch(/master data to 76 days/);
    const [s] = await t.owner`select meaning from signatures where object_type = 'cal_interval' and object_id = ${p.id}`;
    expect(s!.meaning).toBe('approved');
    // A plan makes a work order of the right kind.
    const oot = cals.find((x: { rule: string }) => x.rule === 'cal_oot');
    const wo = (await post('eng1', `/api/maintenance/${oot.id}/plan`)).json();
    expect((await get('eng1', `/api/workorders/${wo.id}`))).toMatchObject({ kind: 'other', title: 'Out of tolerance found: batch impact check' });
    expect((await get('eng1', `/api/equipment/${rtd}/status`)).state).toBe(before);
    expect((await get('eng1', '/api/calibration')).items.find((x: { id: number }) => x.id === rtd)).toMatchObject({ ootFound: dayOf(30) });
  });
});

describe('Historian linked: calibration watches and the breakdown snapshot (D-102, D-103)', () => {
  beforeAll(async () => {
    mixer = await addItem(h, { code: 'MIX-01', name: 'Mixer', kind: 'equipment' });
  });

  it('LB-21: watches are set up from the machine\'s tags (never typed) and raise suggestions', async () => {
    expect((await post('eng1', '/api/calibration/watches', { equipmentId: mixer, kind: 'pair', tagA: 12, tagB: 99, limit: 0.5 }, h)).json().problems[0]).toMatch(/second, different tag/);
    expect((await post('eng1', '/api/calibration/watches', { equipmentId: mixer, kind: 'pair', tagA: 12, tagB: 13, limit: 0.5 }, h)).statusCode).toBe(201);
    expect((await post('eng1', '/api/calibration/watches', { equipmentId: mixer, kind: 'device', tagA: 14 }, h)).statusCode).toBe(201);
    await runCalWatches(h.app, h.sql);
    const d = await get('eng1', `/api/calibration/${mixer}`, h);
    expect(d.tags.map((x: { name: string }) => x.name)).toContain('MIX-01.ChamberTempB');
    expect(d.watches.map((w: { kind: string; result: { status: string } }) => [w.kind, w.result.status])).toEqual([['pair', 'alert'], ['device', 'alert']]);
    const rules = (await get('eng1', '/api/maintenance', h)).items.filter((x: { source: string }) => x.source === 'calibration').map((x: { rule: string }) => x.rule).sort();
    expect(rules).toEqual(['cal_device', 'cal_pair']);
  });

  it('LB-23: a breakdown keeps the readings of the 30 minutes before it and the alarms, frozen with a hash; the suggestion gets them', async () => {
    const occurred = iso(0.01);
    const r = await post('eng1', `/api/equipment/${mixer}/entries`, { logbookType: 'maintenance', activityStart: iso(0.005),
      data: { kind: 'breakdown', description: 'Mixer tripped on overload', occurredAt: occurred, failureCategory: 'electrical' }, signature: sig('heng1') }, h);
    expect(r.statusCode, r.body).toBe(201);
    const s = await get('eng1', `/api/entries/${r.json().id}/snapshot`, h);
    expect(s).toMatchObject({ source: 'historian', intact: true });
    expect(s.tags.map((x: { name: string }) => x.name)).toContain('MIX-01.MotorCurrent');
    expect(s.alarms[0]).toMatchObject({ tag: 'MIX-01.MotorCurrent', level: 'action', worst: 14.6 });
    expect(Date.parse(s.to) - Date.parse(s.from)).toBe(30 * 60_000);
    // Insert-only: the app cannot change it.
    await expect(h.sql`update breakdown_snapshots set sha256 = ${'0'.repeat(64)}`).rejects.toThrow(/permission/);
    // Changed behind the app's back (owner): shown as not intact.
    await h.owner`update breakdown_snapshots set snapshot = jsonb_set(snapshot, '{note}', '"x"')`;
    expect((await get('eng1', `/api/entries/${r.json().id}/snapshot`, h)).intact).toBe(false);
  });

  it('LB-06: LEAD alone without tags on the machine: an empty snapshot that says so', async () => {
    const eq = await addItem(t, { code: 'SNAP-EQ', name: 'Granulator', kind: 'equipment' });
    const r = await post('eng1', `/api/equipment/${eq}/entries`, { logbookType: 'maintenance', activityStart: iso(0.005),
      data: { kind: 'breakdown', description: 'Chopper does not start', occurredAt: iso(0.01), failureCategory: 'electrical' }, signature: sig('eng1') });
    expect(r.statusCode, r.body).toBe(201);
    expect(await get('eng1', `/api/entries/${r.json().id}/snapshot`)).toMatchObject({ source: 'own', tags: [], note: 'This machine has no linked tags.', intact: true });
  });
});
