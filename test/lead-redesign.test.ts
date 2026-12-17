import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { entrySteps, entryTitle, groupOf, healthCards, heroState, Timeline, dayHeading } from '../web/src/pages/MachineView.js';
import { deadlineWords, dueWords, DUE_SHARE } from '../web/src/pages/Home.js';
import type { Entry, Equipment, EquipmentStatus } from '../web/src/api.js';

// LEAD redesign (owner, 17 Dec 2026): the item page's hero, health cards and timeline, and the plain words of the dues.
const H = 3_600_000;
const NOW = Date.parse('2026-12-17T10:00:00Z');
const status = (over: Partial<EquipmentStatus> = {}): EquipmentStatus => ({
  equipmentId: 1, state: 'clean', blockers: [], warnings: [], inUse: null, lastTrueBatchUse: null, cleanUntil: null, calibrationDue: null,
  schedule: 'hold', dirtyUntil: null, deadline: null, dues: [], qualification: null, ...over,
});
const eq = (over: Partial<Equipment> = {}): Equipment => ({
  id: 1, code: 'EQ-1', name: 'Tablet press 1', kind: 'equipment', location: 'A-105 Compression', sterile: false, classified: false, needsCalibration: false,
  active: true, make: null, model: null, serial: null, type: null, paths: [], facilities: [], grade: null, qrUrl: '', cleanHoldHours: 72, dirtyHoldHours: 24,
  cleaningBasis: null, cleaningFrequencyHours: null, pmFrequencyDays: 90, calibrationFrequencyDays: null, requalificationFrequencyMonths: null, ...over,
});
let nextId = 1;
const entry = (over: Partial<Entry> = {}): Entry => ({
  id: nextId, entryId: nextId++, version: 1, change: 'created', equipmentId: 1, logbookType: 'general_log', activityStart: '2026-12-17T08:00:00Z', activityEnd: null,
  productId: null, batch: null, data: {}, late: false, lateReason: null, correctionReason: null, enteredBy: 'OP1', enteredAt: '2026-12-17T08:00:00Z', contentHash: 'x',
  signatures: [], ...over,
});
const sig = (meaning: string, printedName: string) => ({ meaning, printedName, signedAt: '2026-12-17T09:00:00Z', valid: true });

describe('LEAD redesign: item page', () => {
  it('the big status keeps the status chip words and adds a plain hint', () => {
    expect(heroState(status({ cleanUntil: '2026-12-19T11:17:00Z' }))).toMatchObject({ text: 'Clean · ready to use', tone: 'ok' });
    expect(heroState(status({ cleanUntil: '2026-12-19T11:17:00Z' })).until).toMatch(/^Stays clean until 19 Dec 2026, 16:47 IST$/);
    expect(heroState(status({ state: 'dirty' }))).toMatchObject({ text: 'Needs cleaning · before the next use', tone: 'warn' });
    expect(heroState(status({ state: 'out_of_service', blockers: ['Out of service'] }))).toMatchObject({ text: 'Out of service · breakdown', tone: 'bad' });
    const inUse = heroState(status({ state: 'in_use', inUse: { entryId: 1, productId: null, batch: 'B-1', stage: 'Blending', since: '2026-12-17T08:00:00Z', source: 'Logbook' } }));
    expect(inUse.text).toBe('In use');
    expect(inUse.until).toContain('Batch B-1 · Blending since');
  });

  it('health cards: plain words, "Not needed" without a schedule, the cleaning bar from the hold', () => {
    const cards = healthCards(eq(), status({
      deadline: { kind: 'clean_hold', at: new Date(NOW + 18 * H).toISOString(), hours: 72, soon: false, overdue: false },
      dues: [{ kind: 'pm', due: '2027-02-02', frequency: 'every 90 days', soon: false, overdue: false }],
    }), [entry({ logbookType: 'equipment_cleaning', activityStart: '2026-12-17T07:00:00Z', activityEnd: '2026-12-17T07:40:00Z', signatures: [sig('performed', 'Priya'), sig('verified', 'Rahul')] })], NOW);
    const by = Object.fromEntries(cards.map((c) => [c.key, c]));
    expect(cards.map((c) => c.label)).toEqual(['Cleaning', 'Maintenance', 'Requalification', 'Breakdowns', 'Calibration']);
    expect(by.cleaning).toMatchObject({ pill: 'OK', value: 'Clean', sub: 'Cleaned 17 Dec 2026 by Priya · verified' });
    expect(by.cleaning!.progress).toBeCloseTo(0.75, 2);
    expect(by.pm).toMatchObject({ pill: 'OK', value: 'Next 2 Feb 2027' });
    expect(by.pm!.sub).toContain('every 90 days');
    expect(by.requalification).toMatchObject({ pill: 'Not needed', value: '—' });
    expect(by.calibration).toMatchObject({ pill: 'Not needed' });
    expect(by.breakdowns).toMatchObject({ pill: 'None open', value: '0 this year', sub: 'No breakdown recorded' });
  });

  it('health cards say what is wrong: an overdue PM, an open breakdown, a missing calibration', () => {
    const cards = healthCards(eq({ needsCalibration: true, calibrationFrequencyDays: 180 }), status({
      state: 'out_of_service', blockers: ['Out of service: a breakdown is not released yet.', 'Calibration overdue since 1 Dec 2026.'],
      dues: [{ kind: 'pm', due: '2026-12-10', frequency: 'every 90 days', soon: false, overdue: true }],
    }), [entry({ logbookType: 'maintenance', data: { kind: 'breakdown', description: 'Main drive trips' }, activityStart: '2026-12-16T08:00:00Z', inProgress: true })], NOW);
    const by = Object.fromEntries(cards.map((c) => [c.key, c]));
    expect(by.pm).toMatchObject({ pill: 'Overdue', tone: 'bad', value: 'Was due 10 Dec 2026' });
    expect(by.breakdowns).toMatchObject({ pill: 'Open', tone: 'bad', value: '1 this year', sub: 'Last: 16 Dec 2026, repair in progress' });
    expect(by.calibration).toMatchObject({ pill: 'Not OK', tone: 'bad', sub: 'Calibration overdue since 1 Dec 2026.' });
  });

  it('entries get a plain title, a group for the filter chips and their way through verification', () => {
    expect(entryTitle(entry({ logbookType: 'equipment_cleaning', data: { cleaningType: 'batch_to_batch' } }))).toBe('Batch to batch cleaning');
    expect(entryTitle(entry({ logbookType: 'equipment_use', batch: 'TB1', inProgress: true }))).toBe('In use for batch TB1');
    expect(entryTitle(entry({ logbookType: 'maintenance', data: { kind: 'breakdown', description: 'Main drive trips' } }))).toBe('Breakdown: Main drive trips');
    expect(entryTitle(entry({ data: { notes: 'Gauge reads 2.4 bar' } }))).toBe('Gauge reads 2.4 bar');
    expect(groupOf(entry({ logbookType: 'change_over' }))).toBe('use');
    expect(groupOf(entry({ logbookType: 'maintenance', data: { kind: 'preventive' } }))).toBe('maintenance');
    expect(groupOf(entry({ logbookType: 'maintenance', data: { kind: 'breakdown' } }))).toBe('breakdown');
    expect(entrySteps(entry({ awaitingVerification: true })).map((s) => [s.text, s.state])).toEqual([['Recorded', 'done'], ['Waiting for a senior to verify', 'now']]);
    const done = entrySteps(entry({ logbookType: 'maintenance', data: { kind: 'breakdown' }, signatures: [sig('performed', 'ENG1'), sig('verified', 'SUP1')] }));
    expect(done.map((s) => s.text)).toEqual(['Recorded and signed by ENG1', expect.stringMatching(/^Verified by SUP1, /), 'Waiting for release to service']);
  });

  it('the timeline groups by day, pages 20 at a time and keeps every detail and action reachable', () => {
    const entries = Array.from({ length: 23 }, (_, i) => entry({ activityStart: new Date(NOW - i * 5 * H).toISOString(), data: { notes: `Note ${i}` } }));
    const html = renderToStaticMarkup(createElement(Timeline, { entries, productName: () => '',
      actions: (e: Entry) => createElement('button', null, `Act ${e.id}`), details: (e: Entry) => createElement('span', null, `Detail ${e.id}`) }));
    expect(html.match(/class="tl-card"/g)).toHaveLength(20);
    expect(html).toContain('Show older entries (3)');
    expect(html).toContain(`Detail ${entries[0]!.id}`);
    expect(html).toContain(`Act ${entries[0]!.id}`);
    expect(html).toContain('Details and signatures');
    expect(dayHeading('2026-12-17', NOW)).toBe('Today · 17 Dec 2026');
    expect(dayHeading('2026-12-15', NOW)).toBe('Tue · 15 Dec 2026');
  });
});

describe('LEAD redesign: Logbook analytics dues in plain words', () => {
  it('says what to do, not the field name', () => {
    expect(DUE_SHARE).toBe(85);
    expect(deadlineWords({ kind: 'clean_hold', at: new Date(NOW - 44 * H).toISOString(), overdue: true }, NOW)).toBe('Clean status ran out 44\u00a0h ago: clean before use');
    expect(deadlineWords({ kind: 'dirty_hold', at: new Date(NOW + 3 * H).toISOString(), overdue: false }, NOW)).toBe('Must be cleaned within 3\u00a0h');
    expect(dueWords({ due: '2020-01-01', overdue: true })).toMatch(/^Was due 1 Jan 2020: \d+\u00a0days overdue$/);
  });
});

describe('LEAD redesign: figures and diagrams', () => {
  it('picks the figure from the name and type, with fallbacks by kind', async () => {
    const { figureFor } = await import('../web/src/assets/figures/Figure.js');
    const f = (name: string, kind: Equipment['kind'] = 'equipment', type: string | null = null) => figureFor({ name, kind, type, code: 'X' });
    expect(f('Tablet press 1 (45 station)')).toBe('tablet-press');
    expect(f('Rapid mixer granulator 1')).toBe('blender');
    expect(f('Octagonal blender 2')).toBe('blender');
    expect(f('Fluid bed dryer 1')).toBe('fluid-bed-dryer');
    expect(f('Steam steriliser 1')).toBe('steriliser');
    expect(f('Autoclave 2')).toBe('steriliser');
    expect(f('Platform balance', 'instrument')).toBe('balance');
    expect(f('pH meter, QC', 'instrument')).toBe('ph-meter');
    expect(f('AHU-01 compression suite')).toBe('ahu');
    expect(f('Compression room 1', 'area')).toBe('room');
    expect(f('Metal detector 2')).toBe('machine');
    expect(f('Vernier caliper', 'instrument')).toBe('balance');
  });

  it('gives each figure instance its own gradient ids', async () => {
    const { Figure } = await import('../web/src/assets/figures/Figure.js');
    const html = renderToStaticMarkup(createElement('div', null, createElement(Figure, { figure: 'ahu' }), createElement(Figure, { figure: 'ahu' })));
    const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(10);
    expect(new Set(ids).size).toBe(ids.length);
    expect(html).toContain('role="img"');
    expect(html).not.toContain('@@');
  });

  it('places the item in its cleaning cycle', async () => {
    const { cycleStep, hasCleaningCycle } = await import('../web/src/components/Diagrams.js');
    expect(cycleStep(eq(), status({ state: 'dirty' }), []).at).toBe('dirty');
    expect(cycleStep(eq(), status({ state: 'clean' }), []).at).toBe('clean');
    expect(cycleStep(eq(), status({ state: 'out_of_service' }), []).at).toBeNull();
    expect(cycleStep(eq({ kind: 'area', cleaningBasis: 'frequency' }), status({ state: 'clean' }), []).steps).not.toContain('use');
    expect(hasCleaningCycle(eq({ cleanHoldHours: null, dirtyHoldHours: null }))).toBe(false);
  });
});

describe('LEAD redesign: Exception register words', () => {
  it('shows plain words for the hold labels and keeps the others', async () => {
    const { plainLimit, excType } = await import('../web/src/components/Exceptions.js');
    expect(plainLimit('Clean hold expired')).toBe('Clean status ran out');
    expect(plainLimit('Dirty hold expired')).toBe('Not cleaned in time after use');
    expect(plainLimit('Calibration overdue')).toBe('Calibration overdue');
    expect(excType('Dirty hold expired')).toBe('cln');
    expect(excType('Calibration overdue')).toBe('cal');
  });
});
