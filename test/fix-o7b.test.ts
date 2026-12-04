import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, directory, freshApp, login, seedUser, type TestApp } from './helpers.js';
import { adminAccount } from '../server/routes/workorders.js';

// Fix round 4 Dec 2026 (R10-3): the work-order "Assigned to" lists leave out admin accounts.

let t: TestApp;
const c: Record<string, string> = {};

beforeAll(async () => {
  t = await freshApp();
  for (const [u, roles] of [['op1', ['operator']], ['eng1', ['engineering']], ['boss', ['admin', 'qa']]] as const) await seedUser(t.owner, u, [...roles]);
  directory.get('eng1')!.permissions.push('logbook.workorder.do');
  directory.get('boss')!.permissions.push('logbook.workorder.do');
  for (const u of ['op1', 'eng1', 'boss']) c[u] = (await login(t.app, u)).cookie;
});
afterAll(() => t.close());

describe('work-order people (R10-3)', () => {
  it('an account holding both drafting and approving the settings is an admin account', () => {
    expect(adminAccount(['logbook.settings.draft', 'logbook.settings.approve', 'logbook.workorder.do'])).toBe(true);
    expect(adminAccount(['logbook.settings.draft', 'logbook.workorder.do'])).toBe(false);
  });

  it('"Assigned to" offers people with the right, not admin accounts', async () => {
    const people = (await call(t.app, c.op1!, 'GET', '/api/workorders/people')).json().map((p: { name: string }) => p.name);
    expect(people).toEqual(['ENG1']);
  });
});
