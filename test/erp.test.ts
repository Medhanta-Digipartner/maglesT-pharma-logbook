import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ERP_OFF, erpNumber, erpOrderOpen, sqlErp } from '../server/erp.js';
import { connect, type Sql } from '../server/db.js';
import { addItem, asReport, call, directory, freshApp, login, seedUser, TEST_DATABASE_URL, type TestApp } from './helpers.js';

// D-108 (pull, don't type): the ERP's open maintenance orders (the ERP Connector's report.erp_pm_order_v1, system 'erp'
// only) show on the machine's Work orders tab, matched on master data's erp_code; "Raise work order from this" makes the
// work order with everything pulled from the ERP, once per order (source_ref 'erp:<order>'), published in work_order_v1
// as erp_order for the Connector. Without the link nothing is shown.

let t: TestApp;
let standalone: TestApp;
let reader: Sql;
const E = `erp_${process.pid}`;
const c: Record<string, string> = {};
const ids: Record<string, number> = {};
let press: number;
let rmg: number;
let nocode: number;
const get = async (who: string, url: string, app = t) => (await call(app.app, c[who]!, 'GET', url)).json();
const post = (who: string, url: string, body: object = {}) => call(t.app, c[who]!, 'POST', url, body);

// One order row as the ERP Connector publishes it (columns of its migration 0003).
const order = (n: string, equipment: string, x: Record<string, unknown> = {}) => {
  const r: Record<string, unknown> = { system: 'erp', system_label: 'SAP S/4HANA (simulated)', simulated: true, order_number: n, order_type: 'PM02',
    equipment_number: equipment, description: 'Preventive maintenance, tablet press 1 (quarterly)', plant: '1000', planned_start: '2030-03-02',
    planned_end: '2030-03-03', priority: '3', status: 'REL', notification_number: null, maintenance_plan: '9000101', activity_type: 'PM2', version: 1, ...x };
  const cols = Object.keys(r);
  return t.owner.unsafe(`insert into ${E}.erp_pm_order_v1 (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map((k) => r[k] as never));
};

beforeAll(async () => {
  reader = connect(TEST_DATABASE_URL, { role: 'logbook_app' });
  t = await freshApp({ erp: sqlErp(reader, E) });
  standalone = await freshApp();
  // The Connector's view is stood in for by a table of the same name and columns.
  await t.owner.unsafe(`create schema ${E};
    create table ${E}.erp_pm_order_v1 (system text, system_label text, simulated boolean, order_number text, order_type text, equipment_number text,
      description text, plant text, planned_start date, planned_end date, priority text, status text, notification_number text, maintenance_plan text,
      activity_type text, version integer, read_at timestamptz default now(), data_as_of timestamptz default now());
    grant usage on schema ${E} to logbook_app; grant select on all tables in schema ${E} to logbook_app;`);
  for (const [u, roles] of [['sup1', ['supervisor']], ['eng1', ['engineering']], ['op1', ['operator']]] as const) ids[u] = await seedUser(t.owner, u, [...roles]);
  directory.get('sup1')!.permissions.push('logbook.workorder.raise');
  directory.get('eng1')!.permissions.push('logbook.workorder.do');
  for (const u of ['sup1', 'eng1', 'op1']) c[u] = (await login(t.app, u)).cookie;
  press = await addItem(t, { code: 'EP-PRESS', name: 'Tablet press', kind: 'equipment' });
  rmg = await addItem(t, { code: 'EP-RMG', name: 'Rapid mixer granulator', kind: 'equipment' });
  nocode = await addItem(t, { code: 'EP-NOCODE', name: 'Blender', kind: 'equipment' });
  // master data's erp_code (SAP keeps equipment numbers with leading zeros: the same number).
  for (const [code, erp] of [['EP-PRESS', '10000104'], ['EP-RMG', '000000000010000102']] as const) t.master.items_.set(code, { ...t.master.items_.get(code)!, erpCode: erp });
  await order('4000101', '10000104', { planned_start: '2030-03-10', planned_end: '2030-03-11' });
  await order('4000105', '000000000010000104', { order_type: 'PM01', maintenance_plan: null, description: 'Feeder noise', priority: '2', status: 'CRTD',
    notification_number: '10000500', planned_start: '2030-03-01', planned_end: '2030-03-01' });
  await order('4000099', '10000104', { status: 'TECO' });
  await order('4000098', '10000104', { status: 'completed' });
  await order('4000102', '10000102', { description: 'Preventive maintenance, RMG 1 (monthly)' });
  // The SAP sandbox's sample rows of the same equipment number are never shown or raised.
  await order('4000000', '10000104', { system: 'sandbox', system_label: 'SAP API sandbox' });
  await seedUser(standalone.owner, 'sta1', ['supervisor']);
  c.sta1 = (await login(standalone.app, 'sta1')).cookie;
});
afterAll(async () => {
  await t.owner.unsafe(`drop schema if exists ${E} cascade`).catch(() => {});
  await t.close();
  await standalone.close();
  await reader?.end();
});

describe('ERP maintenance orders (D-108)', () => {
  it('the ERP numbers and statuses are read as the ERP keeps them', () => {
    expect(erpNumber(' 000000000010000104 ')).toBe('10000104');
    expect(erpNumber('0')).toBe('0');
    expect(['REL', 'CRTD', 'released', 'created'].map(erpOrderOpen)).toEqual([true, true, true, true]);
    expect(['TECO', 'CLSD', 'completed', 'closed'].map(erpOrderOpen)).toEqual([false, false, false, false]);
  });

  it('lists the machine\'s open orders of the plant\'s ERP, earliest planned first, matched on master data\'s erp_code', async () => {
    const r = await get('op1', `/api/workorders/erp?equipmentId=${press}`);
    expect(r).toMatchObject({ linked: true, erpCode: '10000104', mayRaise: false });
    expect(r.items.map((x: { orderNumber: string }) => x.orderNumber)).toEqual(['4000105', '4000101']);
    expect(r.items[1]).toMatchObject({ orderType: 'PM02', kind: 'preventive', description: 'Preventive maintenance, tablet press 1 (quarterly)', status: 'REL',
      plannedStart: '2030-03-10', plannedEnd: '2030-03-11', targetDate: '2030-03-11', priority: '3', priorityLabel: 'Medium', workOrder: null });
    expect(r.items[0]).toMatchObject({ kind: 'other', priorityLabel: 'High', notificationNumber: '10000500' });
    expect((await get('op1', `/api/workorders/erp?equipmentId=${rmg}`)).items.map((x: { orderNumber: string }) => x.orderNumber)).toEqual(['4000102']);
    // No ERP equipment number in master data: said so, nothing listed.
    expect(await get('op1', `/api/workorders/erp?equipmentId=${nocode}`)).toEqual({ linked: true, erpCode: null, items: [] });
  });

  it('LB-21: "Raise work order from this" needs logbook.workorder.raise; one work order per order, everything pulled from the ERP, published as erp_order', async () => {
    expect((await post('op1', '/api/workorders/erp/4000101', { equipmentId: press })).statusCode).toBe(403);
    const res = await post('sup1', '/api/workorders/erp/4000101', { equipmentId: press, assignedTo: ids.eng1 });
    expect(res.statusCode).toBe(201);
    const wo = await get('sup1', `/api/workorders/${res.json().id}`);
    expect(wo).toMatchObject({ kind: 'preventive', title: 'Preventive maintenance, tablet press 1 (quarterly)', targetDate: '2030-03-11', assignedTo: ids.eng1,
      sourceRef: 'erp:4000101', equipmentId: press, status: 'open' });
    expect(wo.description).toBe('SAP S/4HANA (simulated) maintenance order 4000101 (type PM02, activity PM2), '
      + 'equipment 10000104.\nPlanned in the ERP: 2030-03-10 to 2030-03-11.\nMaintenance plan 9000101.');
    const again = await post('sup1', '/api/workorders/erp/4000101', { equipmentId: press });
    expect(again.statusCode).toBe(409);
    expect(again.json().problems).toEqual([`ERP order 4000101 has work order ${wo.number} already.`]);
    const list = await get('sup1', `/api/workorders/erp?equipmentId=${press}`);
    expect(list.items.find((x: { orderNumber: string }) => x.orderNumber === '4000101').workOrder).toMatchObject({ id: wo.id, number: wo.number, status: 'open' });
    // The ERP Connector reads the order back from work_order_v1 (erp_order, the last column).
    const r = await asReport(t.owner, `select * from ${t.reportSchema}.work_order_v1 where number = '${wo.number}'`);
    expect(r.error).toBeUndefined();
    expect(r.rows![0]).toMatchObject({ source_ref: 'erp:4000101', erp_order: '4000101', kind: 'preventive', equipment_code: 'EP-PRESS' });
    expect(Object.keys(r.rows![0]!).at(-1)).toBe('erp_order');
  });

  it('the date may be changed; a corrective order is "other"; wrong machine, closed, sandbox and unknown orders are refused', async () => {
    const res = await post('sup1', '/api/workorders/erp/4000105', { equipmentId: press, targetDate: '2030-02-20' });
    expect(res.statusCode).toBe(201);
    expect(await get('sup1', `/api/workorders/${res.json().id}`)).toMatchObject({ kind: 'other', title: 'Feeder noise', targetDate: '2030-02-20', assignedTo: null });
    expect((await post('sup1', '/api/workorders/erp/4000102', { equipmentId: press })).json().problems).toEqual(['ERP order 4000102 is for equipment 10000102, not EP-PRESS.']);
    expect((await post('sup1', '/api/workorders/erp/4000102', { equipmentId: rmg, assignedTo: ids.op1 })).json().problems).toEqual(['Pick a person from the list.']);
    expect((await post('sup1', '/api/workorders/erp/4000099', { equipmentId: press })).json().problems).toEqual(['ERP order 4000099 is TECO: only open orders are raised.']);
    expect((await post('sup1', '/api/workorders/erp/4000000', { equipmentId: press })).statusCode).toBe(404);
    expect((await post('sup1', '/api/workorders/erp/4000999', { equipmentId: press })).statusCode).toBe(404);
    expect((await post('sup1', '/api/workorders/erp/4000102', {})).statusCode).toBe(400);
  });

  it('a cut link shows one message; without the ERP link nothing is shown and nothing can be raised', async () => {
    await t.owner.unsafe(`revoke select on ${E}.erp_pm_order_v1 from logbook_app`);
    try {
      expect(await get('op1', `/api/workorders/erp?equipmentId=${rmg}`)).toEqual({ linked: true, erpCode: '000000000010000102', off: ERP_OFF, items: [] });
      expect((await post('sup1', '/api/workorders/erp/4000102', { equipmentId: rmg })).statusCode).toBe(503);
    } finally {
      await t.owner.unsafe(`grant select on ${E}.erp_pm_order_v1 to logbook_app`);
    }
    const eq = await addItem(standalone, { code: 'EP-S', name: 'Press', kind: 'equipment' });
    expect(await get('sta1', `/api/workorders/erp?equipmentId=${eq}`, standalone)).toEqual({ linked: false, items: [] });
    directory.get('sta1')!.permissions.push('logbook.workorder.raise');
    c.sta1 = (await login(standalone.app, 'sta1')).cookie;
    expect((await call(standalone.app, c.sta1!, 'POST', '/api/workorders/erp/4000102', { equipmentId: eq })).statusCode).toBe(409);
  });
});
