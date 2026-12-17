import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { STATE_LABEL, type EquipmentStatus } from '../web/src/api.js';
import { Help, InfoTip } from '../web/src/components/Help.js';
import { StatusChip, holdHours } from '../web/src/components/StatusChip.js';
import * as HELP from '../web/src/help.js';

// Hover help (owner 17 Dec 2026): one glossary of plain help texts, one accessible component, plain status words.

const status = (p: Partial<EquipmentStatus>): EquipmentStatus => ({
  equipmentId: 1, state: 'clean', blockers: [], warnings: [], inUse: null, lastTrueBatchUse: null, cleanUntil: null, calibrationDue: null, schedule: null,
  dirtyUntil: null, deadline: null, dues: [], qualification: null, ...p,
});

const texts = (o: unknown): string[] => (typeof o === 'string' ? [o] : typeof o === 'function' ? [] : o && typeof o === 'object' ? Object.values(o).flatMap(texts) : []);

describe('hover help: the glossary', () => {
  it('has a short plain text for every menu item, tile and tab', () => {
    for (const k of ['home', 'exceptions', 'equipment', 'breakdowns', 'workorders', 'masterdata', 'settings']) expect(HELP.NAV_HELP[k as keyof typeof HELP.NAV_HELP]).toBeTruthy();
    for (const k of ['compliance', 'review', 'abnormal'] as const) expect(HELP.KPI_HELP[k]).toBeTruthy();
    for (const k of ['overview', 'log', 'predictive', 'details', 'history', 'reservations', 'workorders']) expect(HELP.MACHINE_HELP.tabs[k]).toBeTruthy();
    for (const k of ['cleaning', 'pm', 'requalification', 'breakdowns', 'calibration']) expect(HELP.MACHINE_HELP.card[k]).toBeTruthy();
    for (const k of ['clean', 'use', 'dirty', 'cleaning', 'verify', 'released']) expect(HELP.MACHINE_HELP.cycle[k]).toBeTruthy();
    for (const k of ['LEAD logbook history', 'LEAD machine data', 'Historian']) expect(HELP.REC_HELP.source[k]).toBeTruthy();
  });

  it('keeps every text to one or two short sentences', () => {
    const all = Object.values(HELP).flatMap(texts);
    expect(all.length).toBeGreaterThan(100);
    for (const t of all) {
      expect(t.length, t).toBeLessThanOrEqual(200);
      expect(t.split(/[.!?](\s|$)/).filter((x) => x.trim().length > 1).length, t).toBeLessThanOrEqual(3);
    }
    expect(HELP.DUES_HELP.bar(85)).toContain('85%');
  });

  it('explains a status with the item\'s own hours', () => {
    expect(HELP.stateHelp('dirty_expired', { dirty: 24 })).toBe('This item was used and not cleaned within 24\u00a0h, the allowed time. Clean it and record why it was late.');
    expect(HELP.stateHelp('dirty_expired')).toBe('This item was used and not cleaned within the allowed time. Clean it and record why it was late.');
    expect(HELP.stateHelp('clean_expired', { clean: 72 })).toContain('not used within 72\u00a0h');
    expect(HELP.stateHelp('dirty', { dirty: 8 })).toContain('within 8\u00a0h');
    for (const s of Object.keys(STATE_LABEL)) expect(HELP.stateHelp(s), s).toBeTruthy();
  });
});

describe('hover help: plain status words (display only)', () => {
  it('renames the jargon states, keeps the others', () => {
    expect(STATE_LABEL.dirty![0]).toBe('Needs cleaning');
    expect(STATE_LABEL.dirty_expired![0]).toBe('Not cleaned in time');
    expect(STATE_LABEL.clean_expired![0]).toBe('Clean status ran out');
    expect(STATE_LABEL.clean![0]).toBe('Clean');
    expect(STATE_LABEL.in_use![0]).toBe('In use');
    expect(STATE_LABEL.out_of_service![0]).toBe('Out of service');
  });

  it('the status chip shows the plain word and is described by its help', () => {
    const html = renderToStaticMarkup(createElement(StatusChip, { status: status({ state: 'dirty_expired', deadline: { kind: 'dirty_hold', at: '2026-12-17T00:00:00Z', hours: 24, soon: false, overdue: true } }) }));
    expect(html).toBe('<span class="chip chip-bad" data-help="">Not cleaned in time</span>');
    expect(holdHours(status({ deadline: { kind: 'clean_hold', at: '2026-12-17T00:00:00Z', hours: 72, soon: false, overdue: true } }))).toEqual({ clean: 72 });
  });
});

describe('hover help: the component', () => {
  it('marks the element it explains and leaves its text, name and own description alone (the tip is added on show)', () => {
    const html = renderToStaticMarkup(createElement(Help, { text: 'Plain words', children: createElement('button', { 'aria-describedby': 'other' }, 'Send to DIVE') }));
    expect(html).toBe('<button aria-describedby="other" data-help="">Send to DIVE</button>');
  });

  it('with no text it shows the element as it is', () => {
    expect(renderToStaticMarkup(createElement(Help, { text: '', children: createElement('span', null, 'Clean') }))).toBe('<span>Clean</span>');
  });

  it('the "i" button is a real button named Help', () => {
    expect(renderToStaticMarkup(createElement(InfoTip, { text: 'x' }))).toMatch(/<button type="button" class="infotip" aria-label="Help"/);
  });
});
