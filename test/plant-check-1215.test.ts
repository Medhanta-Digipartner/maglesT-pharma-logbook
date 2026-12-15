import { describe, expect, it } from 'vitest';
import { nDays } from '../server/labels.js';
import { recordsWord } from '../server/routes/entries.js';
import { fromLocalInput, localInputValue } from '../web/src/api.js';
import { plantDayFromNow } from '../web/src/clock.js';
import { itemLine } from '../web/src/pages/EquipmentPage.js';
import type { Equipment } from '../web/src/api.js';

// Plant Logbook screen check (15 Dec 2026): fixes found on the demo plant's screens.
describe('plant Logbook check 15 Dec 2026', () => {
  it('"every 1 day", not "every 1 days"', () => {
    expect(nDays(1)).toBe('1 day');
    expect(nDays(90)).toBe('90 days');
    expect(nDays('1')).toBe('1 day');
  });

  it('date-and-time inputs are plant time (IST) whatever the browser zone', () => {
    // 15 Dec 2026 09:18 UTC is 14:48 IST.
    expect(localInputValue('2026-12-15T09:18:00Z')).toBe('2026-12-15T14:48');
    expect(fromLocalInput('2026-12-15T14:48').toISOString()).toBe('2026-12-15T09:18:00.000Z');
    expect(fromLocalInput('2026-12-15T14:48:30').toISOString()).toBe('2026-12-15T09:18:30.000Z');
    // A late evening in UTC is already the next plant day.
    expect(localInputValue('2026-12-15T19:00:00Z')).toBe('2026-12-16T00:30');
    expect(plantDayFromNow(0)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('the end-of-use rule names one product, or "another product" when several batch records are linked', () => {
    expect(recordsWord('TrueBatch')).toBe('TrueBatch');
    expect(recordsWord('TrueBatch, TrueBatch Injectables, TrueBatch Capsules')).toBe('another product');
  });

  it('an instrument without hold times has no "Cleaning: —" in its line', () => {
    const eq = (over: Partial<Equipment>) => ({ id: 1, code: 'X', name: 'X', kind: 'instrument', location: 'Q-401', sterile: false, classified: false, active: true, ...over }) as Equipment;
    expect(itemLine(eq({ calibrationFrequencyDays: 1 }))).toBe('Q-401 · calibration every 1 day');
    expect(itemLine(eq({ kind: 'equipment', dirtyHoldHours: 24 }))).toBe('Q-401 · Cleaning: Dirty hold 24 h');
  });
});
