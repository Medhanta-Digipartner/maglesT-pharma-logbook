import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Deviations } from '../server/overdue.js';
import type { BatchChoice } from '../server/routes/batches.js';
import { ROLE_PERMISSIONS } from '../server/auth.js';
import { itemName, placeOf } from '../server/master.js';
import { plainIssues } from '../server/problems.js';
import { addItem, call, directory, freshApp, login, proofFor, seedUser, type TestApp } from './helpers.js';
import { batchGroups } from '../web/src/pages/EntryForm.js';
import { firstShow } from '../web/src/components/Exceptions.js';

// Fix round 4 Dec 2026 (fix-o1a): what was still open of LB-2, LB-3, LB-4/17, LB-7, LB-11 and LB-13 after D-92.

let t: TestApp;
const c: Record<string, string> = {};
const now = () => new Date().toISOString();
const deviations: Deviations = {
  bySource: async () => new Map(),
  recent: async () => [{ number: 'DEV-2026-0170', title: 'Oven door seal', status: 'investigation' }],
};
const get = async (who: string, url: string) => (await call(t.app, c[who]!, 'GET', url)).json();
const post = (who: string, url: string, body: object = {}) => call(t.app, c[who]!, 'POST', url, body);

beforeAll(async () => {
  t = await freshApp({ deviations });
  for (const [u, roles] of [['admin', ['admin']], ['qa1', ['qa']], ['op1', ['operator']]] as const) await seedUser(t.owner, u, [...roles]);
  directory.get('qa1')!.permissions.push('logbook.exception.decide');
  for (const u of ['admin', 'qa1', 'op1']) c[u] = (await login(t.app, u)).cookie;
  const id = (await post('admin', '/api/settings', { logbookType: 'area_cleaning', settings: { enabled: true, sopRef: '', checklist: [], verificationRequired: false }, effectiveFrom: now() })).json().id;
  const hash = (await get('qa1', '/api/logbook-types')).flatMap((x: { versions: { id: number; contentHash: string }[] }) => x.versions).find((v: { id: number }) => v.id === id).contentHash;
  expect((await post('qa1', `/api/settings/${id}/approve`, { proof: proofFor('qa1'), contentHash: hash })).statusCode).toBe(200);
});
afterAll(() => t.close());

describe('LB-2, LB-9, LB-10: no raw schema error anywhere', () => {
  it('plain words by the form label, for a field, a list line and a signature', () => {
    const schema = z.object({ nextDue: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), comment: z.string().min(1), parts: z.array(z.object({ quantity: z.number() })), proof: z.string() });
    const raw = { nextDue: '3 Jan', comment: '', parts: [{ quantity: 1 }, { quantity: 'x' }] };
    const r = schema.safeParse(raw);
    expect(r.success).toBe(false);
    const words = plainIssues(r.error!.issues, raw);
    expect(words).toEqual(['Next due: give a real date.', 'Fill Comment.', 'Parts used, line 2, Quantity: not valid.', 'Sign again: confirm your password in the sign window.']);
    expect(words.join(' ')).not.toMatch(/Invalid|pattern|expected|Too small/);
  });

  it('closing a missed limit without a reason says "Fill Reason.", not the zod message', async () => {
    const id = await addItem(t, { code: 'O1-EXC' });
    await t.owner`insert into overdue_events (equipment_id, kind, due_at, code, name, item_kind, title, description, immediate_action, impact_notes)
      select ${id}, 'pm', now() - make_interval(hours => g), 'O1-EXC', 'Item', 'equipment', 'PM overdue ' || g, 'd', 'a', 'i' from generate_series(1, 3) g`;
    const e = (await get('qa1', '/api/overdue?limit=1')).events[0];
    const r = await post('qa1', `/api/overdue/${e.id}/close`, { proof: proofFor('qa1'), contentHash: e.contentHash, reason: '' });
    expect(r.statusCode).toBe(400);
    expect(r.json().problems).toEqual(['Fill Reason.']);
  });
});

describe('LB-4, LB-17: "Waiting" and "Decided" each list their own group', () => {
  it('show=decided gives the decided ones at once, with their own total', async () => {
    const first = await get('qa1', '/api/overdue?show=waiting&limit=1');
    expect(first).toMatchObject({ show: 'waiting', waiting: 3, decided: 0, total: 3 });
    const e = first.events[0];
    expect((await post('qa1', `/api/overdue/${e.id}/close`, { proof: proofFor('qa1'), contentHash: e.contentHash, reason: 'Done late, checked' })).statusCode).toBe(200);
    const decided = await get('qa1', '/api/overdue?show=decided&limit=25');
    expect(decided).toMatchObject({ show: 'decided', waiting: 2, decided: 1, total: 1 });
    expect(decided.events.map((x: { id: number }) => x.id)).toEqual([e.id]);
    expect((await get('qa1', '/api/overdue?show=waiting&limit=25')).events.every((x: { decision: unknown }) => x.decision === null)).toBe(true);
    expect(firstShow({ waiting: 0 })).toBe('decided');
    expect(firstShow({ waiting: 4, show: 'all' })).toBe('waiting');
  });
});

describe('LB-3: QA releases a breakdown by default', () => {
  it('the qa role holds the release; a supervisor or production does not', () => {
    expect(ROLE_PERMISSIONS.qa).toContain('logbook.breakdown.release');
    expect(ROLE_PERMISSIONS.supervisor).not.toContain('logbook.breakdown.release');
    expect(ROLE_PERMISSIONS.operator).not.toContain('logbook.breakdown.release');
  });
});

describe('LB-7: pick, don\'t type', () => {
  it('offers the deviations of DIVE and the agents and lots recorded before', async () => {
    const room = await addItem(t, { code: 'O1-RM', kind: 'area' });
    const r = await post('op1', `/api/equipment/${room}/entries`, { logbookType: 'area_cleaning', activityStart: now(),
      data: { cleaningType: 'daily', agent: 'IPA 70%', sporicidal: false, disinfectantLot: 'L-26-09', checklist: {} }, signature: { proof: proofFor('op1') } });
    expect(r.statusCode, r.body).toBe(201);
    const lists = await get('op1', '/api/pick-lists');
    expect(lists.deviationsLinked).toBe(true);
    expect(lists.deviationRef).toEqual([{ value: 'DEV-2026-0170', label: 'DEV-2026-0170 · Oven door seal · investigation' }]);
    expect(lists.agent).toEqual([{ value: 'IPA 70%', label: 'IPA 70%' }]);
    expect(lists.disinfectantLot).toEqual([{ value: 'L-26-09', label: 'L-26-09' }]);
  });
});

describe('LB-11: change over batch lists', () => {
  const b = (n: string, productCode: string, issuedAt: string, onThisItem: boolean): BatchChoice => ({ batchNumber: n, productCode, strength: null, status: 'IN_PRODUCTION',
    issuedAt, completedAt: null, released: false, inProduction: true, source: 'TrueBatch', productId: 1, productName: 'P', onThisItem });
  const list = [b('A1', 'FG-A', '2026-11-01', false), b('B1', 'FG-B', '2026-12-01', true), b('A2', 'FG-A', '2026-12-02', false), b('C1', 'FG-C', '2026-12-03', false), b('B0', 'FG-B', '2026-10-01', true)];

  it('From batch: the last batch first, then the others that used the item, newest first', () => {
    const g = batchGroups(list, { usedOnly: true, last: 'B0' });
    expect(g.groups.map((x) => [x.title, x.list.map((y) => y.batchNumber)])).toEqual([['Last batch on this item', ['B0']], ['Batches using this item', ['B1']]]);
  });

  it('a last batch older than the list stays choosable', () => {
    expect(batchGroups(list, { usedOnly: true, last: 'TP260029', value: 'TP260029' }).extra).toBe('TP260029');
  });

  it('To batch: the item\'s batches, then the same product, then the rest', () => {
    const g = batchGroups(list, { inProductionOnly: true, product: 'FG-A' });
    expect(g.groups.map((x) => [x.title, x.list.map((y) => y.batchNumber)])).toEqual([
      ['Batches using this item', ['B1', 'B0']], ['Other batches of FG-A', ['A2', 'A1']], ['Other batches in production', ['C1']]]);
  });
});

describe('LB-13: generated master-data names', () => {
  it('"Balance of BL-BLEND" reads "Balance BL-BLEND"; real names stay', () => {
    expect(itemName('Balance of BL-BLEND')).toBe('Balance BL-BLEND');
    expect(itemName('Room INSP-1')).toBe('Room INSP-1');
    expect(itemName('Bin of granules')).toBe('Bin of granules');
    expect(itemName('Hot air oven')).toBe('Hot air oven');
  });
});

describe('EQ-3: the location is the room code and its master-data name', () => {
  it('placeOf joins code and name; the code alone when the room is unknown', () => {
    const rooms = new Map([['rm-604', 'Wet chemistry']]);
    expect(placeOf('RM-604', rooms)).toBe('RM-604 Wet chemistry');
    expect(placeOf('RM-999', rooms)).toBe('RM-999');
    expect(placeOf(null, rooms)).toBe('');
  });

  it('the item list, the item page and the search show "RM-604 Wet chemistry"', async () => {
    await addItem(t, { code: 'RM-604', name: 'Wet chemistry', kind: 'area' });
    const id = await addItem(t, { code: 'EQ3-OVN', name: 'Oven', location: 'RM-604' });
    const list = await get('admin', '/api/equipment');
    const row = (list.items ?? list).find((x: { id: number }) => x.id === id);
    expect(row).toMatchObject({ location: 'RM-604 Wet chemistry', room: 'RM-604' });
    const card = await get('admin', `/api/equipment/${id}/details`);
    expect(card.equipment).toMatchObject({ location: 'RM-604 Wet chemistry', room: 'RM-604' });
  });
});
