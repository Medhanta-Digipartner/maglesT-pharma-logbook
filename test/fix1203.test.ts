import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SOURCE_PREFIX, type Deviations } from '../server/overdue.js';
import type { Batch, BatchRecords } from '../server/batches.js';
import { buildApp } from '../server/app.js';
import { retiredRoute } from '../server/master.js';
import { addItem, addProduct, call, directory, fakeSignOn, freshApp, login, proofFor, seedUser, TEST_PROOF_KEY, type TestApp } from './helpers.js';
import { itemLine, lastBatch, UseCheck, woCount } from '../web/src/pages/EquipmentPage.js';
import { addDays, fromWorkOrder, pulled } from '../web/src/pages/EntryForm.js';
import { pendingRows } from '../web/src/App.js';
import type { Equipment, EquipmentStatus } from '../web/src/api.js';

// Fix round 3 Dec 2026 (other products, part 1: Logbook findings LB-1 to LB-19).

let t: TestApp;
const c: Record<string, string> = {};
const ids: Record<string, number> = {};
const sig = (u: string) => ({ proof: proofFor(u) });
const now = () => new Date().toISOString();
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const raised = new Map<string, { number: string; status: string }>();
const deviations: Deviations = { bySource: async () => new Map(raised) };
const batch = (n: string, productCode: string): Batch => ({ batchNumber: n, productCode, strength: null, status: 'IN_PRODUCTION', issuedAt: now(), completedAt: null,
  released: false, inProduction: true, source: 'TrueBatch' });
const batches: BatchRecords = {
  source: 'TrueBatch',
  list: async () => ({ batches: [batch('TB1', 'FG-A'), batch('TB2', 'FG-A')], down: [] }),
  get: async (n) => ({ batch: ['TB1', 'TB2'].includes(n) ? batch(n, 'FG-A') : null, down: [] }),
  usedOn: async () => new Set<string>(),
};
const get = async (who: string, url: string) => (await call(t.app, c[who]!, 'GET', url)).json();
const post = (who: string, url: string, body: object = {}) => call(t.app, c[who]!, 'POST', url, body);
async function approve(type: string) {
  const id = (await post('admin', '/api/settings', { logbookType: type, settings: { enabled: true, sopRef: '', checklist: [], verificationRequired: false }, effectiveFrom: now() })).json().id;
  const hash = (await get('qa1', '/api/logbook-types')).flatMap((x: { versions: { id: number; contentHash: string }[] }) => x.versions).find((v: { id: number }) => v.id === id).contentHash;
  expect((await post('qa1', `/api/settings/${id}/approve`, { ...sig('qa1'), contentHash: hash })).statusCode).toBe(200);
}
const latest = async (id: number) => (await get('qa1', `/api/entries/${id}/versions`)).at(-1);

beforeAll(async () => {
  t = await freshApp({ deviations, batches });
  for (const [u, roles] of [['admin', ['admin']], ['qa1', ['qa']], ['qa2', ['qa']], ['op1', ['operator']], ['sup1', ['supervisor']], ['eng1', ['engineering']], ['eng2', ['engineering']]] as const) {
    ids[u] = await seedUser(t.owner, u, [...roles]);
  }
  directory.get('qa1')!.permissions.push('logbook.exception.decide');
  directory.get('qa2')!.permissions.push('logbook.workorder.close');
  directory.get('sup1')!.permissions.push('logbook.workorder.raise');
  directory.get('eng1')!.permissions.push('logbook.workorder.do');
  for (const u of Object.keys(ids)) c[u] = (await login(t.app, u)).cookie;
  for (const type of ['calibration', 'maintenance', 'equipment_use', 'equipment_cleaning']) await approve(type);
  await addProduct(t, 'FG-A', 'Tablets A');
});
afterAll(() => t.close());

describe('checked before the password window, in plain words (LB-2, LB-9, LB-10)', () => {
  it('LB-2: a calibration without "Next due" is refused by the check, before any signature, in words; nothing is written', async () => {
    const id = await addItem(t, { code: 'FX-CAL', kind: 'instrument', calibrationFrequencyDays: 180 });
    const body = { logbookType: 'calibration', activityStart: now(), data: { result: 'pass', certificateRef: 'C-1', nextDue: '' } };
    const refused = await post('eng1', `/api/equipment/${id}/entries`, { ...body, check: true });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().problems).toEqual(['Fill Next due.']);
    expect((await post('eng1', `/api/equipment/${id}/entries`, { ...body, data: { ...body.data, nextDue: '2027-02-30' }, check: true })).json().problems).toEqual(['Next due: give a real date.']);
    const ok = await post('eng1', `/api/equipment/${id}/entries`, { ...body, data: { ...body.data, nextDue: '2099-01-01' }, check: true });
    expect(ok.json()).toEqual({ ok: true });
    expect(await get('qa1', `/api/equipment/${id}/entries`)).toEqual([]);
    // Without the check, a save still needs the signature.
    expect((await post('eng1', `/api/equipment/${id}/entries`, body)).json().error).toBe('signature_required');
  });

  it('LB-9: a release refused because the work order is open says so before the password (check), and before checking a proof', async () => {
    const id = await addItem(t, { code: 'FX-BD' });
    const e = (await post('eng2', `/api/equipment/${id}/entries`, { logbookType: 'maintenance', activityStart: ago(30), activityEnd: ago(5), lateReason: 'after the repair',
      data: { kind: 'breakdown', description: 'Motor trips', occurredAt: ago(60), reportedBy: 'Shift A', failureCategory: 'electrical', workDone: 'Replaced', partsNone: true, doneBy: 'in_house' },
      signature: sig('eng2') })).json();
    expect((await post('sup1', `/api/entries/${e.id}/verify`, { ...sig('sup1'), contentHash: (await latest(e.id)).contentHash })).statusCode).toBe(200);
    const wo = (await post('sup1', '/api/workorders', { equipmentId: id, kind: 'breakdown', title: 'Motor trips', entryId: e.entryId })).json();
    const check = await post('qa1', `/api/entries/${e.id}/release?check=1`);
    expect(check.statusCode).toBe(409);
    expect(check.json().problems).toEqual([`Work order ${wo.number} of this breakdown is not closed yet: close it first.`]);
    // A wrong proof is not even looked at: the work order is the reason.
    expect((await post('qa1', `/api/entries/${e.id}/release`, { proof: 'x', contentHash: (await latest(e.id)).contentHash })).json().error).toBe('work_order_open');
    // The verifier may not release: also said before the password.
    expect((await post('sup1', `/api/entries/${e.id}/release?check=1`)).statusCode).toBe(403);
    await post('eng1', `/api/workorders/${wo.id}/start`);
    await post('eng1', `/api/workorders/${wo.id}/work`, { workDone: 'Replaced contactor', timeMinutes: 30 });
    await post('eng1', `/api/workorders/${wo.id}/done`, { ...sig('eng1'), contentHash: (await get('eng1', `/api/workorders/${wo.id}`)).doneHash });
    expect((await post('qa2', `/api/workorders/${wo.id}/close`, { ...sig('qa2'), contentHash: (await get('qa2', `/api/workorders/${wo.id}`)).closeHash })).statusCode).toBe(200);
    expect((await post('qa1', `/api/entries/${e.id}/release?check=1`)).json()).toEqual({ ok: true });
    expect((await post('qa1', `/api/entries/${e.id}/release`, { ...sig('qa1'), contentHash: (await latest(e.id)).contentHash })).statusCode).toBe(200);
  });

  it('LB-10: a use with "type it by hand" ticked and no batch asks for the batch number', async () => {
    const id = await addItem(t, { code: 'FX-USE' });
    const clean = (await post('op1', `/api/equipment/${id}/entries`, { logbookType: 'equipment_cleaning', activityStart: now(), data: { cleaningType: 'major', checklist: {} }, signature: sig('op1') })).json();
    expect((await post('sup1', `/api/entries/${clean.id}/verify`, { ...sig('sup1'), contentHash: (await latest(clean.id)).contentHash })).statusCode).toBe(200);
    const r = await post('op1', `/api/equipment/${id}/entries`, { logbookType: 'equipment_use', activityStart: now(), batchTyped: true, data: { stage: 'S' } });
    expect(r.json().problems).toEqual(['Type the batch number.']);
  });
});

describe('pick lists (LB-11, LB-14, LB-15)', () => {
  it('LB-11: a batch used on the item in the Logbook counts as "using this item"', async () => {
    const id = await addItem(t, { code: 'FX-CO' });
    const before = await get('op1', `/api/equipment/${id}/batches`);
    expect(before.batches.every((b: { onThisItem: boolean }) => !b.onThisItem)).toBe(true);
    const clean = (await post('op1', `/api/equipment/${id}/entries`, { logbookType: 'equipment_cleaning', activityStart: now(), data: { cleaningType: 'major', checklist: {} }, signature: sig('op1') })).json();
    expect((await post('sup1', `/api/entries/${clean.id}/verify`, { ...sig('sup1'), contentHash: (await latest(clean.id)).contentHash })).statusCode).toBe(200);
    const use = await post('op1', `/api/equipment/${id}/entries`, { logbookType: 'equipment_use', activityStart: now(), batch: 'TB2', data: { stage: 'S' } });
    expect(use.statusCode, use.body).toBe(201);
    const after = await get('op1', `/api/equipment/${id}/batches`);
    expect(after.batches.filter((b: { onThisItem: boolean }) => b.onThisItem).map((b: { batchNumber: string }) => b.batchNumber)).toEqual(['TB2']);
  });

  it('LB-14: a product of the retired Batchwright demo route stays in the list but is not pickable, nor taken for a typed batch', async () => {
    await addProduct(t, 'RAB-GR-20', 'Rabeprazole 20 mg (Batchwright demo route)');
    const list = await get('op1', '/api/products');
    expect(list.find((p: { code: string }) => p.code === 'RAB-GR-20')).toMatchObject({ active: true, pickable: false });
    expect(list.find((p: { code: string }) => p.code === 'FG-A')).toMatchObject({ pickable: true });
    expect(retiredRoute('Tablets A')).toBe(false);
  });

  it('LB-15: "Assigned to" offers only the people who may do work orders', async () => {
    const people = (await get('op1', '/api/workorders/people')).map((p: { name: string }) => p.name);
    expect(people).toEqual(['ENG1']);
  });
});

describe('missed limits on Home and the history card (LB-4, LB-5, LB-16)', () => {
  it('LB-4: true counts, waiting oldest first, and pages instead of a cut at 200', async () => {
    const id = await addItem(t, { code: 'FX-EXC' });
    await t.owner`insert into overdue_events (equipment_id, kind, due_at, code, name, item_kind, title, description, immediate_action, impact_notes)
      select ${id}, 'pm', now() - make_interval(hours => g), 'FX-EXC', 'Item', 'equipment', 'PM overdue ' || g, 'd', 'a', 'i' from generate_series(1, 230) g`;
    const first = await get('qa1', '/api/overdue?limit=50');
    expect(first).toMatchObject({ waiting: 230, decided: 0, total: 230, offset: 0, limit: 50 });
    expect(first.events).toHaveLength(50);
    expect(first.events[0].title).toBe('PM overdue 230');
    const seen = new Set<number>();
    for (let offset = 0; offset < 230; offset += 200) for (const e of (await get('qa1', `/api/overdue?offset=${offset}&limit=200`)).events) seen.add(e.id);
    expect(seen.size).toBe(230);
  });

  it('LB-5, LB-16: a sent limit shows its deviation number; signatures read in words; "Until" with date and time', async () => {
    const id = (await get('qa1', '/api/overdue?limit=1')).events[0].id as number;
    const eq = (await get('qa1', '/api/overdue?limit=1')).events[0].equipmentId as number;
    expect((await post('qa1', `/api/overdue/${id}/send`)).statusCode).toBe(200);
    raised.set(`${SOURCE_PREFIX}${id}`, { number: 'DEV-2026-0165', status: 'classification' });
    const clean = (await post('op1', `/api/equipment/${eq}/entries`, { logbookType: 'equipment_cleaning', activityStart: ago(20), activityEnd: ago(10), data: { cleaningType: 'major', checklist: {} }, signature: sig('op1') })).json();
    expect((await post('sup1', `/api/entries/${clean.id}/verify`, { ...sig('sup1'), contentHash: (await latest(clean.id)).contentHash })).statusCode).toBe(200);
    const day = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
    const card = await get('qa1', `/api/equipment/${eq}/history?fromDay=${day(-60)}&toDay=${day(1)}`);
    expect(card.events.find((e: { kind: string; exception?: { id: number } }) => e.kind === 'exception' && e.exception!.id === id).exception.deviation).toEqual({ number: 'DEV-2026-0165', status: 'classification' });
    const csv = (await call(t.app, c.qa1!, 'GET', `/api/export/history.csv?equipmentId=${eq}&fromDay=${day(-60)}&toDay=${day(1)}`)).payload;
    expect(csv).toContain('Deviation DEV-2026-0165');
    expect(csv).toMatch(/Performed: OP1, \d+ \w{3} \d{4}, \d{2}:\d{2} IST; Verified: SUP1/);
    expect(csv).not.toMatch(/(^|[;"])performed:/);
    expect(csv).toMatch(/Until \d+ \w{3} \d{4}, \d{2}:\d{2} IST/);
  });
});

describe('LB-18: every item\'s status is worked out once for requests arriving together, and reused until a write', () => {
  it('shares and reuses the list; a write drops it', async () => {
    let reads = 0;
    const master = { ...t.master, items: async () => { reads++; return t.master.items(); } };
    const app = await buildApp({ sql: t.sql, signOn: fakeSignOn(), proofKey: TEST_PROOF_KEY, master, webRoot: '/nonexistent', statusCacheMs: 60_000 });
    try {
      const cookie = (await login(app, 'op1')).cookie;
      reads = 0;
      const [a, b] = await Promise.all([call(app, cookie, 'GET', '/api/equipment/status'), call(app, cookie, 'GET', '/api/equipment/status')]);
      expect(a.json()).toEqual(b.json());
      const once = reads;
      await call(app, cookie, 'GET', '/api/equipment/status');
      expect(reads).toBe(once);
      const item = await addItem(t, { code: 'FX-ST' });
      await call(app, cookie, 'POST', `/api/equipment/${item}/entries`, { logbookType: 'equipment_cleaning', activityStart: now(), data: { cleaningType: 'major', checklist: {} }, signature: sig('op1') });
      const after = (await call(app, cookie, 'GET', '/api/equipment/status')).json();
      expect(reads).toBeGreaterThan(once);
      expect(after.some((s: { equipmentId: number }) => s.equipmentId === item)).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('screens (LB-3, LB-6, LB-7, LB-8, LB-11, LB-12, LB-19)', () => {
  const eq = (over: Partial<Equipment> = {}) => ({ id: 1, code: 'X', name: 'X', kind: 'area', location: '', sterile: false, classified: false, active: true, ...over }) as Equipment;
  const st = (over: Partial<EquipmentStatus> = {}) => ({ equipmentId: 1, state: 'clean', blockers: [], warnings: [], inUse: null, lastTrueBatchUse: null, cleanUntil: null,
    calibrationDue: null, schedule: 'hold', dirtyUntil: null, deadline: null, dues: [], qualification: null, ...over }) as EquipmentStatus;

  it('LB-3: the breakdown line says "released", as whoever holds the release right signs it', () => {
    const html = renderToStaticMarkup(createElement(UseCheck, { status: st({ blockers: ['Out of service: breakdown'] }) }));
    expect(html).toContain('Breakdown (released)');
    expect(html).not.toContain('QA released');
  });

  it('LB-6: the banner counts cleaning deadlines due soon, as Home\'s Dues do', () => {
    const rows = pendingRows([
      st({ equipmentId: 1, deadline: { kind: 'clean_hold', at: '2030-01-01T10:00:00Z', overdue: false, soon: true } as EquipmentStatus['deadline'] }),
      st({ equipmentId: 2, dues: [{ kind: 'pm', due: '2020-01-01', frequency: 'every 30 days', soon: false, overdue: true }] }),
      st({ equipmentId: 3, state: 'retired', dues: [{ kind: 'pm', due: '2020-01-01', frequency: 'every 30 days', soon: false, overdue: true }] }),
    ], [eq({ id: 1, code: 'R1' }), eq({ id: 2, code: 'M2' }), eq({ id: 3, code: 'OLD' })]);
    expect(rows.map((r) => [r.text.split(' · ')[0], r.overdue])).toEqual([['M2', true], ['R1', false]]);
  });

  it('LB-7: next due from the calibration interval; reported by the signer; a room\'s agent and lot as last time', () => {
    expect(addDays('2026-12-03', 180)).toBe('2027-06-01');
    expect(pulled('maintenance', { kind: 'breakdown', reportedBy: '' }, { me: { fullName: 'Asha Rao' } })).toEqual({ reportedBy: 'Asha Rao' });
    expect(pulled('area_cleaning', { agent: '', disinfectantLot: '' }, { lastEntry: { data: { agent: 'IPA 70%', disinfectantLot: 'L-1' } } })).toEqual({ agent: 'IPA 70%', disinfectantLot: 'L-1' });
  });

  it('LB-8: completing a repair takes the work done and parts from its work order', () => {
    const wo = { status: 'closed' as const, workDone: 'Replaced 4 suction cups', parts: [{ name: 'Suction cup', partNumber: 'SC-4', quantity: 4 }] };
    expect(fromWorkOrder({ workDone: '', parts: [] }, wo)).toEqual({ workDone: 'Replaced 4 suction cups', parts: [{ name: 'Suction cup', partNumber: 'SC-4', quantity: '4', lotSerial: '' }], doneBy: 'in_house' });
    expect(fromWorkOrder({ workDone: 'Typed', parts: [] }, { ...wo, parts: [] })).toEqual({ partsNone: true, doneBy: 'in_house' });
  });

  it('LB-11: the last batch is the newest use, from TrueBatch or the Logbook', () => {
    const entries = [{ logbookType: 'equipment_use', batch: 'L1', data: {}, activityStart: '2026-12-01T00:00:00Z', activityEnd: '2026-12-01T05:00:00Z' }];
    expect(lastBatch(st({ lastTrueBatchUse: { batch: 'TP260029', step: 's', endedAt: '2026-12-03T01:00:00Z', source: 'TrueBatch Packing' } }), entries)).toBe('TP260029');
    expect(lastBatch(st(), entries)).toBe('L1');
    expect(lastBatch(null, [])).toBeNull();
  });

  it('LB-12, LB-19: no leading dot without a room; a done work order is "to close", not open', () => {
    expect(itemLine(eq())).toMatch(/^Cleaning: /);
    expect(itemLine(eq({ location: 'RM-1', sterile: true }))).toMatch(/^RM-1 · Sterile · Cleaning: /);
    expect(woCount([{ status: 'done' }])).toBe(' (1 to close)');
    expect(woCount([{ status: 'open' }, { status: 'in_progress' }, { status: 'closed' }])).toBe(' (2 open)');
    expect(woCount([])).toBe('');
  });
});
