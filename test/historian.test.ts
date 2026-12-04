import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HISTORIAN_OFF, sqlHistorian } from '../server/historian.js';
import { connect, type Sql } from '../server/db.js';
import { addItem, call, directory, freshApp, login, seedUser, TEST_DATABASE_URL, type TestApp } from './helpers.js';

// D-96 (owner, 4 Dec 2026): the Historian's open and planned maintenance recommendations
// (report.maintenance_recommendation_v1) show on the machine's Work orders tab; "Plan in LEAD" makes a preventive work order
// with everything pulled from the Historian, once per recommendation (source_ref 'historian:rec:<id>'). The item's status
// is not changed by it. Without the link nothing is shown.

let t: TestApp;
let standalone: TestApp;
let reader: Sql;
const H = `hist_${process.pid}`;
const c: Record<string, string> = {};
const ids: Record<string, number> = {};
let press: number;
let pressItem: string;
let other: number;
const get = async (who: string, url: string, app = t) => (await call(app.app, c[who]!, 'GET', url)).json();
const status = async (id: number) => { const { checkedAt: _, ...s } = await get('op1', `/api/equipment/${id}/status`); return s; };
const post = (who: string, url: string, body: object = {}) => call(t.app, c[who]!, 'POST', url, body);

// One recommendation row as the Historian publishes it (columns of migration 0010 of the Historian).
const rec = (id: number, itemId: string, x: Record<string, unknown> = {}) => {
  const r: Record<string, unknown> = { recommendation_id: id, equipment_id: itemId, failure_mode: 'Punch tip wear', action: 'Replace the upper punches of station 1-8',
    checks: 'Check the cam track for scoring', priority: 'high', due_date: '2030-02-10', status: 'open', planned_for: null, assignee: null,
    signal: 'Ejection force (N)', remaining_days: 12.4, source_ref: `historian:rec:${id}`, failure_mode_key: 'punch_wear', effect: 'Capping and weight drift',
    repair_hours: 6, signal_value: 412.5, signal_baseline: 300, signal_threshold: 450, progress_pct: 75, remaining_days_low: 8, remaining_days_high: 15,
    machine_url: `https://historian.example.test/#/m/${itemId}`, ...x };
  const cols = Object.keys(r);
  return t.owner.unsafe(`insert into ${H}.maintenance_recommendation_v1 (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map((k) => r[k] as never));
};

beforeAll(async () => {
  reader = connect(TEST_DATABASE_URL, { role: 'logbook_app' });
  t = await freshApp({ historian: sqlHistorian(reader, H) });
  standalone = await freshApp();
  // The Historian's view is stood in for by a table of the same name and columns.
  await t.owner.unsafe(`create schema ${H};
    create table ${H}.maintenance_recommendation_v1 (recommendation_id bigint, equipment_id uuid, failure_mode text, action text, checks text, priority text,
      due_date date, status text, planned_for date, assignee text, signal text, remaining_days double precision, created_at timestamptz default now(),
      closed_at timestamptz, close_note text, part_changed boolean default false, read_at timestamptz default now(), data_as_of timestamptz default now(),
      source_ref text, failure_mode_key text, effect text, repair_hours double precision, signal_value double precision, signal_baseline double precision,
      signal_threshold double precision, progress_pct double precision, remaining_days_low double precision, remaining_days_high double precision,
      wear_onset_at timestamptz, planned_stop_at timestamptz, effect_estimate text, machine_url text);
    grant usage on schema ${H} to logbook_app; grant select on all tables in schema ${H} to logbook_app;`);
  for (const [u, roles] of [['sup1', ['supervisor']], ['eng1', ['engineering']], ['op1', ['operator']]] as const) ids[u] = await seedUser(t.owner, u, [...roles]);
  directory.get('sup1')!.permissions.push('logbook.workorder.raise');
  directory.get('eng1')!.permissions.push('logbook.workorder.do');
  for (const u of ['sup1', 'eng1', 'op1']) c[u] = (await login(t.app, u)).cookie;
  press = await addItem(t, { code: 'HP-PRESS', name: 'Tablet press', kind: 'equipment' });
  other = await addItem(t, { code: 'HP-OTHER', name: 'Blender', kind: 'equipment' });
  pressItem = t.master.items_.get('HP-PRESS')!.itemId;
  await rec(101, pressItem, { assignee: 'eng1', planned_for: '2030-02-05', status: 'planned', priority: 'medium' });
  await rec(102, pressItem);
  await rec(103, pressItem, { status: 'done' });
  await rec(104, t.master.items_.get('HP-OTHER')!.itemId, { machine_url: 'javascript:alert(1)' });
  // Standalone: a person to ask.
  await seedUser(standalone.owner, 'sta1', ['supervisor']);
  c.sta1 = (await login(standalone.app, 'sta1')).cookie;
});
afterAll(async () => {
  await t.owner.unsafe(`drop schema if exists ${H} cascade`).catch(() => {});
  await t.close();
  await standalone.close();
  await reader?.end();
});

describe('Historian maintenance recommendations (D-96)', () => {
  it('lists the machine\'s open and planned recommendations, most urgent first, with the signal, remaining days and link', async () => {
    const r = await get('op1', `/api/workorders/historian?equipmentId=${press}`);
    expect(r).toMatchObject({ linked: true, mayPlan: false });
    expect(r.items.map((x: { recommendationId: number }) => x.recommendationId)).toEqual([102, 101]);
    const [high, planned] = r.items;
    expect(high).toMatchObject({ failureMode: 'Punch tip wear', priority: 'high', dueDate: '2030-02-10', targetDate: '2030-02-10', workOrder: null,
      signalText: 'Ejection force (N) 412.5 (threshold 450, baseline 300)', remainingText: 'about 12 days (8 to 15)', machineUrl: `https://historian.example.test/#/m/${pressItem}` });
    // The Historian's assignee is matched to a person of the work-order list by name.
    expect(planned).toMatchObject({ status: 'planned', plannedFor: '2030-02-05', targetDate: '2030-02-05', assignee: 'eng1', assigneeId: ids.eng1 });
    // Only web links are passed on.
    expect((await get('op1', `/api/workorders/historian?equipmentId=${other}`)).items[0].machineUrl).toBeNull();
  });

  it('LB-21: "Plan in LEAD" needs logbook.workorder.raise and makes one preventive work order, everything pulled from the Historian', async () => {
    const before = await status(press);
    expect((await post('op1', '/api/workorders/historian/101')).statusCode).toBe(403);
    const res = await post('sup1', '/api/workorders/historian/101');
    expect(res.statusCode).toBe(201);
    const wo = await get('sup1', `/api/workorders/${res.json().id}`);
    expect(wo).toMatchObject({ kind: 'preventive', title: 'Punch tip wear', targetDate: '2030-02-05', assignedTo: ids.eng1, assignedToName: 'ENG1',
      sourceRef: 'historian:rec:101', equipmentId: press, status: 'open' });
    expect(wo.description).toMatch(/^Action: Replace the upper punches of station 1-8\nChecks: Check the cam track for scoring\nHistorian signal: Ejection force \(N\) 412\.5 \(threshold 450, baseline 300\); remaining about 12 days \(8 to 15\)\./);
    // Once only.
    const again = await post('sup1', '/api/workorders/historian/101');
    expect(again.statusCode).toBe(409);
    expect(again.json().problems[0]).toBe(`This recommendation is planned already: work order ${wo.number}.`);
    const list = await get('sup1', `/api/workorders/historian?equipmentId=${press}`);
    expect(list.items.find((x: { recommendationId: number }) => x.recommendationId === 101).workOrder).toMatchObject({ id: wo.id, number: wo.number, status: 'open' });
    // The item's status is the Logbook's own: planning does not change it.
    expect(await status(press)).toEqual(before);
  });

  it('the person and the date may be changed; not a person of the list, a closed recommendation or an unknown one is refused', async () => {
    expect((await post('sup1', '/api/workorders/historian/102', { assignedTo: ids.op1 })).json().problems).toEqual(['Pick a person from the list.']);
    const res = await post('sup1', '/api/workorders/historian/102', { targetDate: '2030-01-20', assignedTo: null });
    expect(res.statusCode).toBe(201);
    expect(await get('sup1', `/api/workorders/${res.json().id}`)).toMatchObject({ targetDate: '2030-01-20', assignedTo: null, sourceRef: 'historian:rec:102' });
    expect((await post('sup1', '/api/workorders/historian/103')).json().problems[0]).toMatch(/is done: only open or planned/);
    expect((await post('sup1', '/api/workorders/historian/999')).statusCode).toBe(404);
  });

  it('a recommendation for a machine not in the Logbook is refused; a cut link shows one message', async () => {
    await rec(105, '00000000-0000-4000-8000-000000000001');
    expect((await post('sup1', '/api/workorders/historian/105')).json().problems).toEqual(['The machine of this recommendation is not in the Logbook.']);
    await t.owner.unsafe(`revoke select on ${H}.maintenance_recommendation_v1 from logbook_app`);
    try {
      expect(await get('op1', `/api/workorders/historian?equipmentId=${press}`)).toEqual({ linked: true, off: HISTORIAN_OFF, items: [] });
      expect((await post('sup1', '/api/workorders/historian/102')).statusCode).toBe(503);
    } finally {
      await t.owner.unsafe(`grant select on ${H}.maintenance_recommendation_v1 to logbook_app`);
    }
  });

  it('without the Historian link nothing is shown and nothing can be planned', async () => {
    const eq = await addItem(standalone, { code: 'HP-S', name: 'Press', kind: 'equipment' });
    expect(await get('sta1', `/api/workorders/historian?equipmentId=${eq}`, standalone)).toEqual({ linked: false, items: [] });
    directory.get('sta1')!.permissions.push('logbook.workorder.raise');
    c.sta1 = (await login(standalone.app, 'sta1')).cookie;
    expect((await call(standalone.app, c.sta1!, 'POST', '/api/workorders/historian/101', {})).statusCode).toBe(409);
  });
});
