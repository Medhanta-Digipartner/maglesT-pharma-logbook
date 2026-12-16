import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { itemFromScan, orderItems } from '../web/src/pages/Entries.js';
import { cameraProblem, scanProblem } from '../web/src/components/QrScanner.js';
import { entryChoices } from '../web/src/pages/EquipmentPage.js';
import { Login } from '../web/src/pages/Login.js';
import { isEntriesPath } from '../web/src/App.js';
import type { LogbookTypeInfo, Settings } from '../web/src/api.js';
import { freshApp, seedUser, type TestApp } from './helpers.js';

// D-109 (owner 16 Dec 2026): "Entries", the toned-down phone screen of the Logbook (/entries): find the item by its QR
// label or a short list, see its status, record only what the person's role records, verify what waits for them. It
// reuses the Logbook's own parts (entry form, status, e-signature); these tests cover what is new around them.

const item = (id: number, code: string, over: Partial<{ name: string; location: string; active: boolean; qrUrl: string }> = {}) =>
  ({ id, code, name: `Item ${code}`, location: 'RM-101 Granulation', active: true, qrUrl: `https://lead.example.test/e/tok${String(id).padStart(14, '0')}`, ...over });

describe('Entries: finding the item (D-109)', () => {
  const items = [item(1, 'GRN-001'), item(2, 'BLN-002'), item(3, 'OLD-003', { active: false })];

  it('a scanned QR label (the D-91 link, any host, with or without a query) opens its item', () => {
    expect(itemFromScan('https://lead.example.test/e/tok00000000000002', items)).toBe(2);
    expect(itemFromScan('https://other.example.test/e/tok00000000000001?x=1', items)).toBe(1);
    expect(itemFromScan('  /e/tok00000000000001  ', items)).toBe(1);
  });

  it('a typed or hardware-scanned ID opens its item, any case; unknown, empty and retired items open nothing', () => {
    expect(itemFromScan('grn-001', items)).toBe(1);
    expect(itemFromScan('GRN-999', items)).toBeNull();
    expect(itemFromScan('', items)).toBeNull();
    expect(itemFromScan('OLD-003', items)).toBeNull();
    expect(itemFromScan('https://lead.example.test/e/tok00000000000003', items)).toBeNull();
    // A token that matches no label is not found (never matched by a part of it).
    expect(itemFromScan('https://lead.example.test/e/tok000000000000', items)).toBeNull();
  });

  it('the list shows the person\'s recent items first (newest first), then the rest by ID; search filters; retired items are left out', () => {
    const list = [item(1, 'C-1'), item(2, 'A-2'), item(3, 'B-3', { location: 'RM-205 Coating' }), item(4, 'D-4', { active: false })];
    expect(orderItems(list, [3, 1], '').map((i) => i.code)).toEqual(['B-3', 'C-1', 'A-2']);
    expect(orderItems(list, [], '').map((i) => i.code)).toEqual(['A-2', 'B-3', 'C-1']);
    expect(orderItems(list, [], 'coating').map((i) => i.code)).toEqual(['B-3']);
    expect(orderItems(list, [], 'd-4')).toEqual([]);
  });
});

describe('Entries: only the entries the person records, on that item (D-109, S11)', () => {
  const settings = { enabled: true } as Settings;
  const type = (key: string, mayRecord: boolean, inForce = true): LogbookTypeInfo => ({ key, label: key, sterile: false, alwaysVerified: false, mayRecord,
    versions: [{ id: 1, version: 1, settings, effectiveFrom: '2026-01-01', createdBy: 'x', approvedBy: 'y', approvedAt: '2026-01-01', status: inForce ? 'in force' : 'draft', contentHash: 'h' }] });

  it('an operator sees use, cleaning and breakdown on equipment, not calibration (not their right) nor types without settings in force', () => {
    const types = [type('equipment_use', true), type('equipment_cleaning', true), type('maintenance', true), type('calibration', false), type('general_log', true, false)];
    const { activities } = entryChoices({ kind: 'equipment', sterile: false }, types);
    expect(activities.map((a) => a.key)).toEqual(['operation', 'cleaning', 'breakdown', 'pm']);
  });

  it('a room offers room cleaning (never equipment cleaning); sterile types only on a sterile item', () => {
    const types = [type('equipment_cleaning', true), type('area_cleaning', true), type('steriliser_test', true)];
    expect(entryChoices({ kind: 'area', sterile: false }, types).activities.map((a) => a.type)).toEqual(['area_cleaning']);
    expect(entryChoices({ kind: 'equipment', sterile: false }, types).activities.map((a) => a.type)).toEqual(['equipment_cleaning']);
    expect(entryChoices({ kind: 'equipment', sterile: true }, types).activities.map((a) => a.type)).toEqual(['equipment_cleaning', 'steriliser_test']);
  });
});

describe('Entries: sign-in comes back to /entries, installable as a phone app (D-109)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await freshApp();
    await seedUser(t.owner, 'op9', ['operator']);
  });
  afterAll(() => t.close());

  it('the page is /entries (with or without a trailing slash), nothing else', () => {
    expect(isEntriesPath('/entries')).toBe(true);
    expect(isEntriesPath('/entries/')).toBe(true);
    for (const p of ['/', '/entries/x', '/entriesx', '/e/abc']) expect(isEntriesPath(p), p).toBe(false);
  });

  it('the sign-in button on /entries carries next=/entries', () => {
    expect(renderToStaticMarkup(createElement(Login, { next: '/entries' }))).toContain('href="/login?next=%2Fentries"');
    expect(renderToStaticMarkup(createElement(Login, {}))).toContain('href="/login"');
  });

  it('after the login the browser goes back to /entries; any other next is still refused (no open redirect)', async () => {
    const start = await t.app.inject({ method: 'GET', url: `/login?login_hint=op9&next=${encodeURIComponent('/entries')}` });
    const pending = start.cookies.find((k) => k.name === 'signon')!.value;
    const nextCookie = start.cookies.find((k) => k.name === 'signon_next');
    expect(nextCookie?.value).toBe('/entries');
    const cb = await t.app.inject({ method: 'GET', url: String(start.headers.location), headers: { cookie: `signon=${pending}; signon_next=/entries` } });
    expect(cb.headers.location).toBe('/entries');
    for (const bad of ['/entries/../settings', '//evil.example', 'https://evil.example/entries', '/entries?x=1']) {
      const r = await t.app.inject({ method: 'GET', url: `/login?login_hint=op9&next=${encodeURIComponent(bad)}` });
      expect(r.cookies.find((k) => k.name === 'signon_next'), bad).toBeUndefined();
    }
  });

  it('the Entries manifest starts at /entries, stands alone, and its icons are in the web folder', () => {
    const pub = fileURLToPath(new URL('../web/public', import.meta.url));
    const m = JSON.parse(readFileSync(path.join(pub, 'entries.webmanifest'), 'utf8')) as { start_url: string; display: string; icons: { src: string }[] };
    expect(m.start_url).toBe('/entries');
    expect(m.display).toBe('standalone');
    for (const i of m.icons) expect(existsSync(path.join(pub, i.src)), i.src).toBe(true);
  });
});

describe('Entries: when the camera cannot start, the scan screen says why and what to do (D-109)', () => {
  it('a refused camera points to the phone\'s Settings; busy, missing and other cameras say so; every case offers the list', () => {
    expect(cameraProblem('NotAllowedError')).toContain('Allow the camera in the phone\'s Settings');
    expect(cameraProblem('SecurityError')).toContain('not allowed');
    expect(cameraProblem('NotFoundError')).toContain('No camera found');
    expect(cameraProblem('NotReadableError')).toContain('busy');
    expect(cameraProblem('NoCamera')).toContain('cannot use the camera');
    expect(cameraProblem('TypeError', 'odd')).toContain('(TypeError: odd)');
    // The real error name is shown, so a phone test tells which case it is.
    expect(cameraProblem('NotAllowedError')).toContain('(NotAllowedError)');
    // After the camera started, nothing reads as "not allowed".
    for (const n of ['NotAllowedError', 'SecurityError', 'ended', undefined]) {
      expect(scanProblem(n, 'x').toLowerCase()).not.toContain('not allowed');
      expect(scanProblem(n).toLowerCase()).toContain('search or pick the item');
    }
    expect(scanProblem('SecurityError', 'tainted')).toContain('(SecurityError: tainted)');
    expect(scanProblem('ended')).toContain('camera stopped');
    for (const n of ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'NoCamera', 'TypeError']) expect(cameraProblem(n).toLowerCase()).toContain('search or pick the item');
  });
});
