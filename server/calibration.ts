import type { FastifyInstance } from 'fastify';
import type { Sql } from './db.js';
import { audit } from './audit.js';
import { logbookItems, type LogbookItem } from './master.js';
import { hourlyMeans, machineSource, type MachineSource, type Point } from './machine-read.js';
import { plantDay } from './pdm.js';
import { HistorianOff } from './historian.js';

// D-102 (owner 15 Dec 2026): predictive calibration. Advice only: nothing here changes an item's status, due date or
// interval. From the calibration entries' as-found and as-left errors against the item's tolerance:
//   drift rate (error change per day between one calibration's as-left and the next one's as-found), the error expected
//   today, the predicted out-of-tolerance date, and a suggested interval (shorter when the instrument would go out before
//   its next calibration, longer when it stays well inside); a suggestion becomes an interval proposal that QA approves or
//   rejects with an e-signature (the interval itself is changed in master data, by its owner).
// An as-found error outside the tolerance flags "check the batches since the last good calibration", with the list.
// With machine data (the Historian linked, or LEAD's own collector): calibration watches on two sensors measuring the same
// thing (pair), a smart transmitter's own status tag (device), and a reading creeping week after week (shift).
// All alerts are recommendations (source 'calibration') on the instrument's predictive-maintenance tab: the calibration owner decides.

export const CAL_MODE = 'calibration';
const DAY = 864e5;

export interface CalPoint { entryId: number; at: Date; day: string; result: string; asFound: number | null; asLeft: number | null;
  tolerance: number | null; unit: string; asFoundOot: boolean; nextDue: string | null; certificateRef: string }

export async function calHistory(sql: Sql, equipmentId: number): Promise<CalPoint[]> {
  const rows = await sql<{ entry_id: number; at: Date; data: Record<string, unknown> }[]>`
    select e.entry_id::int, coalesce(e.activity_end, e.activity_start) as at, e.data from entries e
    where e.equipment_id = ${equipmentId} and e.logbook_type = 'calibration' and not exists (select 1 from entries x where x.supersedes = e.id)
    order by 2, 1`;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return rows.map((r) => {
    const tol = n(r.data.tolerance);
    const found = n(r.data.asFound);
    return { entryId: r.entry_id, at: r.at, day: plantDay(r.at), result: String(r.data.result ?? ''), asFound: found, asLeft: n(r.data.asLeft),
      tolerance: tol, unit: String(r.data.unit ?? ''), asFoundOot: r.data.asFoundOot === true || (tol !== null && found !== null && Math.abs(found) > tol),
      nextDue: typeof r.data.nextDue === 'string' ? r.data.nextDue : null, certificateRef: String(r.data.certificateRef ?? '') };
  });
}

export interface Drift {
  points: number;                 // calibrations with an as-found error
  pairs: number;                  // intervals the rate rests on
  ratePerDay: number | null;      // error change per day
  ratePer30: number | null;
  tolerance: number | null; unit: string;
  lastDay: string | null;
  startError: number | null;      // error left at the last calibration
  errorToday: number | null;
  pctOfTolerance: number | null;  // |errorToday| / tolerance, %
  daysToOot: number | null;       // from the last calibration
  ootDate: string | null;
  currentDays: number | null;     // the interval now (master data, else the last next-due gap)
  nextDue: string | null;
  suggestedDays: number | null;   // null: keep
  direction: 'shorten' | 'extend' | null;
  confidence: 'low' | 'medium' | 'high';
  reasons: string[];
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + Math.round(n) * DAY).toISOString().slice(0, 10);

/** The drift of an instrument from its calibrations (pure). `frequencyDays`: master data's calibration interval. */
export function analyseDrift(cals: CalPoint[], frequencyDays: number | null, now = Date.now()): Drift {
  const withFound = cals.filter((c) => c.asFound !== null);
  const last = cals.at(-1) ?? null;
  const tol = [...cals].reverse().find((c) => c.tolerance !== null)?.tolerance ?? null;
  const unit = [...cals].reverse().find((c) => c.tolerance !== null)?.unit ?? '';
  const lastGap = last?.nextDue ? Math.round((Date.parse(`${last.nextDue}T00:00:00Z`) - Date.parse(`${last.day}T00:00:00Z`)) / DAY) : null;
  const currentDays = frequencyDays ?? (lastGap && lastGap > 0 ? lastGap : null);
  const base: Drift = { points: withFound.length, pairs: 0, ratePerDay: null, ratePer30: null, tolerance: tol, unit, lastDay: last?.day ?? null,
    startError: null, errorToday: null, pctOfTolerance: null, daysToOot: null, ootDate: null, currentDays, nextDue: last?.nextDue ?? null,
    suggestedDays: null, direction: null, confidence: 'low', reasons: [] };
  // Rate: between one calibration's error left and the next one's error found.
  let sumDelta = 0, sumDays = 0, pairs = 0, pos = 0, neg = 0;
  for (let i = 1; i < cals.length; i++) {
    const prev = cals[i - 1]!, cur = cals[i]!;
    const start = prev.asLeft ?? prev.asFound;
    if (start === null || cur.asFound === null) continue;
    const days = (cur.at.getTime() - prev.at.getTime()) / DAY;
    if (days < 1) continue;
    const d = cur.asFound - start;
    sumDelta += d; sumDays += days; pairs++;
    if (d > 0) pos++; else if (d < 0) neg++;
  }
  if (!last || tol === null) {
    base.reasons.push(tol === null ? 'No tolerance on the calibrations yet: set it in the item\'s details, then record as-found errors.' : 'No calibrations yet.');
    return base;
  }
  const startError = last.asLeft ?? last.asFound;
  base.startError = startError;
  base.pairs = pairs;
  if (!pairs || startError === null) {
    base.reasons.push('Two calibrations with as-found errors are needed for a drift rate.');
    return base;
  }
  const rate = sumDelta / sumDays;
  base.ratePerDay = rate; base.ratePer30 = r3(rate * 30);
  const sinceLast = (now - last.at.getTime()) / DAY;
  base.errorToday = r3(startError + rate * sinceLast);
  base.pctOfTolerance = Math.round((Math.abs(base.errorToday) / tol) * 100);
  const consistent = Math.max(pos, neg) / pairs;
  base.confidence = pairs >= 4 && consistent >= 0.75 ? 'high' : pairs >= 2 && consistent >= 0.66 ? 'medium' : 'low';
  if (Math.abs(rate) < 1e-9) {
    base.reasons.push('No drift seen between the calibrations.');
  } else {
    const limit = Math.sign(rate) * tol;
    const days = (limit - startError) / rate;
    base.daysToOot = days > 0 ? Math.round(days) : 0;
    base.ootDate = addDays(last.day, base.daysToOot);
    base.reasons.push(`The error moves ${rate > 0 ? 'up' : 'down'} by about ${Math.abs(r3(rate * 30))} ${unit} a month (${pairs} interval${pairs > 1 ? 's' : ''} between calibrations).`);
    base.reasons.push(`At this rate it reaches the tolerance of +/-${tol} ${unit} about ${base.daysToOot} days after the last calibration (${base.ootDate}).`);
  }
  if (currentDays && pairs >= 2) {
    const safe = base.daysToOot === null ? Infinity : base.daysToOot * 0.8;
    if (safe < currentDays) {
      base.suggestedDays = Math.max(7, Math.floor(safe));
      base.direction = 'shorten';
      base.reasons.push(`It would go out of tolerance before its next calibration (interval ${currentDays} days): shorten to ${base.suggestedDays} days (80 % of the time to the tolerance).`);
    } else if (pairs >= 3 && withFound.slice(-4).every((c) => Math.abs(c.asFound!) <= tol * 0.5) && safe >= currentDays * 2) {
      base.suggestedDays = Math.min(Math.round(currentDays * 1.5), Math.floor(safe));
      base.direction = 'extend';
      base.reasons.push(`The last as-found errors stayed within half the tolerance and the drift is slow: the interval could be extended to ${base.suggestedDays} days.`);
    }
  }
  return base;
}

/** The last as-found out of tolerance and the last good calibration before it (null: none). */
export function lastOot(cals: CalPoint[]): { oot: CalPoint; lastGood: CalPoint | null } | null {
  for (let i = cals.length - 1; i >= 0; i--) {
    if (!cals[i]!.asFoundOot) continue;
    const lastGood = cals.slice(0, i).reverse().find((c) => !c.asFoundOot && c.result === 'pass') ?? null;
    return { oot: cals[i]!, lastGood };
  }
  return null;
}

// ---------------------------------------------------------------- recommendations

const priorityByDays = (d: number) => (d <= 0 ? 'urgent' : d <= 7 ? 'high' : d <= 30 ? 'medium' : 'low');

async function upsertRec(sql: Sql, equipmentId: number, rule: string, priority: string, dueDay: string, confidence: string, reasons: string[], evidence: Record<string, unknown>) {
  const [open] = await sql<{ id: number; status: string }[]>`select id::int, status from pdm_recommendations
    where equipment_id = ${equipmentId} and rule = ${rule} and mode_key = ${CAL_MODE} and status in ('open', 'planned', 'superseded')`;
  if (open) {
    if (open.status === 'open') await sql`update pdm_recommendations set priority = ${priority}, due_date = ${dueDay}, confidence = ${confidence},
      reasons = ${sql.json(reasons)}, evidence = ${sql.json(evidence as never)}, updated_at = now() where id = ${open.id}`;
    return open.id;
  }
  // A decided one (planned and done, or dismissed) for the same thing is not raised again.
  const key = String(evidence.key ?? '');
  const [decided] = key ? await sql<{ id: number }[]>`select id::int from pdm_recommendations where equipment_id = ${equipmentId} and rule = ${rule}
    and mode_key = ${CAL_MODE} and evidence->>'key' = ${key} and status in ('done', 'dismissed')
    and (${key} not like 'watch:%' or closed_at > now() - interval '14 days')` : [];
  if (decided) return null;
  const [row] = await sql<{ id: number }[]>`insert into pdm_recommendations (equipment_id, source, rule, mode_key, priority, due_date, confidence, reasons, evidence)
    values (${equipmentId}, 'calibration', ${rule}, ${CAL_MODE}, ${priority}, ${dueDay}, ${confidence}, ${sql.json(reasons)}, ${sql.json(evidence as never)}) returning id::int`;
  await audit(sql, { actorId: null, action: 'maintenance.recommended', objectType: 'maintenance', objectId: row!.id, new: { rule, priority, dueDate: dueDay } });
  return row!.id;
}

async function resolveRec(sql: Sql, equipmentId: number, rule: string, note: string) {
  const rows = await sql<{ id: number }[]>`update pdm_recommendations set status = 'resolved', closed_at = now(), close_note = ${note}, updated_at = now()
    where equipment_id = ${equipmentId} and rule = ${rule} and mode_key = ${CAL_MODE} and status = 'open' returning id::int`;
  for (const r of rows) await audit(sql, { actorId: null, action: 'maintenance.resolved', objectType: 'maintenance', objectId: r.id, reason: note });
}

export interface ImpactUse { at: string; batch: string; product: string | null; step: string; source: string }
export type ImpactReader = (equipmentId: number, from: Date, to: Date) => Promise<{ uses: ImpactUse[]; notes: string[] }>;

/** Works out the drift, the OOT impact and the interval proposal of every instrument with calibrations; returns the count. */
export async function refreshCalibration(sql: Sql, items: LogbookItem[], impact: ImpactReader, now = Date.now()) {
  const ids = (await sql<{ equipment_id: number }[]>`select distinct equipment_id::int from entries where logbook_type = 'calibration'`).map((r) => r.equipment_id);
  const byId = new Map(items.map((i) => [i.id, i]));
  const today = plantDay(new Date(now));
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) continue;
    const cals = await calHistory(sql, id);
    const d = analyseDrift(cals, item.care.calibrationFrequencyDays, now);
    // Predicted out of tolerance before the next calibration.
    if (d.ootDate && d.nextDue && d.ootDate < d.nextDue && d.daysToOot !== null && d.confidence !== 'low') {
      const left = Math.round((Date.parse(`${d.ootDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY);
      const due = left <= 3 ? today : addDays(d.ootDate, -3);
      await upsertRec(sql, id, 'cal_drift', priorityByDays(left), due, d.confidence,
        [`Predicted out of tolerance on ${d.ootDate}, before the next calibration due ${d.nextDue}.`, ...d.reasons.slice(0, 2),
          `Expected error today: ${d.errorToday} ${d.unit} (${d.pctOfTolerance} % of the tolerance).`],
        { key: `drift:${cals.at(-1)!.entryId}`, mode_name: 'Instrument drift', action: `Raise an unscheduled calibration of ${item.code} before ${d.ootDate}.`,
          checks: 'Compare against a reference standard at the points used in production; record as found and as left.',
          effect: 'Readings used for batch decisions may be outside tolerance; an out-of-tolerance as found starts a batch impact check.',
          repair_hours: 2, rate_per_30: d.ratePer30, error_today: d.errorToday, tolerance: d.tolerance, unit: d.unit, oot_date: d.ootDate, next_due: d.nextDue,
          rul_days: Math.max(0, left), signal: `Calibration error (${d.unit})`, value: d.errorToday, threshold: d.tolerance });
    } else await resolveRec(sql, id, 'cal_drift', 'No longer predicted out of tolerance before the next calibration.');
    // As found out of tolerance: check the batches since the last good calibration.
    const o = lastOot(cals);
    if (o) {
      const from = o.lastGood?.at ?? new Date(o.oot.at.getTime() - 365 * DAY);
      const imp = await impact(id, from, o.oot.at);
      await upsertRec(sql, id, 'cal_oot', 'high', today, 'high',
        [`As found ${o.oot.asFound} ${o.oot.unit} on ${o.oot.day} was outside the tolerance of +/-${o.oot.tolerance} ${o.oot.unit}.`,
          `Check the batches since the last good calibration (${o.lastGood ? o.lastGood.day : 'none on record: the last 12 months'}): ${imp.uses.length} use${imp.uses.length === 1 ? '' : 's'} found.`, ...imp.notes],
        { key: `oot:${o.oot.entryId}`, mode_name: 'Out of tolerance found', action: `Assess the impact on the batches made with ${item.code} since ${o.lastGood?.day ?? 'its last good calibration'}.`,
          checks: 'For each batch: was the reading used for a release decision, by how much was it off, is a deviation needed?',
          effect: 'A batch made with a wrong reading may be out of specification without anyone knowing.', repair_hours: 1,
          oot_entry: o.oot.entryId, as_found: o.oot.asFound, tolerance: o.oot.tolerance, unit: o.oot.unit, last_good: o.lastGood?.day ?? null, oot_day: o.oot.day,
          uses: imp.uses.slice(0, 200), uses_total: imp.uses.length });
    }
    // Interval proposal (QA decides).
    const [open] = await sql<{ id: number; suggested_days: number; current_days: number }[]>`select id::int, suggested_days, current_days from cal_interval_proposals
      where equipment_id = ${id} and status = 'open'`;
    if (d.suggestedDays && d.currentDays && d.direction) {
      const lastId = cals.at(-1)!.entryId;
      const [decided] = await sql`select 1 from cal_interval_proposals where equipment_id = ${id} and status in ('approved', 'rejected') and (basis->>'lastEntry')::bigint = ${lastId}`;
      if (decided) continue;
      const basis = { lastEntry: lastId, ratePer30: d.ratePer30, tolerance: d.tolerance, unit: d.unit, daysToOot: d.daysToOot, pairs: d.pairs, confidence: d.confidence };
      if (open && (open.suggested_days !== d.suggestedDays || open.current_days !== d.currentDays)) {
        await sql`update cal_interval_proposals set suggested_days = ${d.suggestedDays}, current_days = ${d.currentDays}, direction = ${d.direction},
          reasons = ${sql.json(d.reasons)}, basis = ${sql.json(basis)}, updated_at = now() where id = ${open.id}`;
      } else if (!open) {
        const [p] = await sql<{ id: number }[]>`insert into cal_interval_proposals (equipment_id, current_days, suggested_days, direction, reasons, basis)
          values (${id}, ${d.currentDays}, ${d.suggestedDays}, ${d.direction}, ${sql.json(d.reasons)}, ${sql.json(basis)}) returning id::int`;
        await audit(sql, { actorId: null, action: 'cal_interval.proposed', objectType: 'cal_interval', objectId: p!.id, new: { currentDays: d.currentDays, suggestedDays: d.suggestedDays } });
      }
    } else if (open) {
      await sql`update cal_interval_proposals set status = 'withdrawn', updated_at = now(), decision_note = 'The newer calibrations no longer support it.' where id = ${open.id}`;
      await audit(sql, { actorId: null, action: 'cal_interval.withdrawn', objectType: 'cal_interval', objectId: open.id });
    }
  }
  return ids.length;
}

// ---------------------------------------------------------------- calibration watches (machine data)

export interface CalWatchRow { id: number; equipment_id: number; kind: 'pair' | 'device' | 'shift'; source: MachineSource; tag_a: number; tag_a_name: string;
  tag_b: number | null; tag_b_name: string | null; unit: string; limit_value: number | null; created_by_name: string; created_at: Date;
  last_result: Record<string, unknown> | null; analysed_at: Date | null; retired_at: Date | null }

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
/** Daily means of hourly points (plant day). */
export function daily(pts: Point[]): { day: string; v: number }[] {
  const m = new Map<string, number[]>();
  for (const p of pts) if (p.avg !== null) { const d = plantDay(new Date(p.t * 1000)); (m.get(d) ?? m.set(d, []).get(d)!).push(p.avg); }
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, xs]) => ({ day, v: r3(mean(xs)!) }));
}
/** Least-squares slope per index step. */
export function slope(ys: number[]): number {
  const n = ys.length;
  if (n < 2) return 0;
  const mx = (n - 1) / 2, my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  ys.forEach((y, i) => { num += (i - mx) * (y - my); den += (i - mx) ** 2; });
  return den ? num / den : 0;
}

export interface WatchResult { status: 'ok' | 'watch' | 'alert' | 'no_data'; text: string; series: { day: string; v: number }[]; value: number | null;
  limit: number | null; daysToLimit: number | null }

/** Two sensors on the same thing: the daily mean difference A - B against the limit (pure). */
export function analysePair(a: Point[], b: Point[], limit: number, unit: string): WatchResult {
  const bmap = new Map(b.filter((p) => p.avg !== null).map((p) => [Math.round(p.t / 3600), p.avg!]));
  const diffs: Point[] = a.filter((p) => p.avg !== null && bmap.has(Math.round(p.t / 3600))).map((p) => ({ t: p.t, avg: p.avg! - bmap.get(Math.round(p.t / 3600))!, min: null, max: null }));
  const s = daily(diffs);
  if (s.length < 3) return { status: 'no_data', text: 'Not enough hours with both sensors yet (3 days needed).', series: s, value: null, limit, daysToLimit: null };
  const now = s.at(-1)!.v;
  const k = slope(s.slice(-14).map((x) => x.v));
  const daysToLimit = Math.abs(now) >= limit ? 0 : k !== 0 && Math.sign(k) === Math.sign(now || k) ? Math.round((Math.sign(k) * limit - now) / k) : null;
  const status = Math.abs(now) >= limit ? 'alert' : daysToLimit !== null && daysToLimit <= 14 ? 'watch' : 'ok';
  const text = status === 'alert' ? `The two sensors differ by ${now} ${unit} (limit ${limit} ${unit}): one of them is off.`
    : status === 'watch' ? `The difference grows by ${r3(k * 7)} ${unit} a week: it reaches the limit of ${limit} ${unit} in about ${daysToLimit} days.`
    : `The two sensors agree (difference ${now} ${unit}, limit ${limit} ${unit}).`;
  return { status, text, series: s, value: now, limit, daysToLimit };
}

/** A smart transmitter's own status tag: anything but 0 is a problem it reports itself (pure). */
export function analyseDevice(a: Point[]): WatchResult {
  const s = daily(a.map((p) => ({ ...p, avg: p.max ?? p.avg })));
  if (!s.length) return { status: 'no_data', text: 'No status values yet.', series: s, value: null, limit: null, daysToLimit: null };
  const bad = (p: Point) => (p.max ?? p.avg ?? 0) >= 0.5;   // status codes are whole numbers; 0 = OK
  const lastBad = [...a].reverse().find(bad);
  const recent = a.filter((p) => p.t * 1000 > Date.now() - 2 * DAY);
  const badNow = recent.some(bad);
  const badHours = a.filter(bad).length;
  const status = badNow ? 'alert' : badHours ? 'watch' : 'ok';
  const text = badNow ? `The transmitter reports a fault of its own (status ${lastBad!.max ?? lastBad!.avg}) in the last 2 days: ${badHours} hour${badHours === 1 ? '' : 's'} with a fault in 28 days.`
    : badHours ? `The transmitter reported a fault in ${badHours} hour${badHours === 1 ? '' : 's'} in the last 28 days, none in the last 2 days.` : 'The transmitter reports no fault of its own.';
  return { status, text, series: s, value: lastBad ? (lastBad.max ?? lastBad.avg) : 0, limit: null, daysToLimit: null };
}

/** A reading of the same machine (in the same kind of run) creeping week after week (pure): the last quarter of the days
 * against the first quarter (at least 8 days with values, 14 days apart or more). */
export function analyseShift(a: Point[], limit: number, unit: string): WatchResult {
  const s = daily(a);
  const span = s.length ? (Date.parse(`${s.at(-1)!.day}T00:00:00Z`) - Date.parse(`${s[0]!.day}T00:00:00Z`)) / DAY : 0;
  if (s.length < 8 || span < 14) return { status: 'no_data', text: 'Not enough days yet (8 days with values over 2 weeks or more).', series: s, value: null, limit, daysToLimit: null };
  const q = Math.max(2, Math.floor(s.length / 4));
  const first = mean(s.slice(0, q).map((x) => x.v))!, lastW = mean(s.slice(-q).map((x) => x.v))!;
  const shift = r3(lastW - first);
  // Rate per day over the span (least squares on the daily means against their day).
  const xs = s.map((x) => (Date.parse(`${x.day}T00:00:00Z`) - Date.parse(`${s[0]!.day}T00:00:00Z`)) / DAY);
  const mx = mean(xs)!, my = mean(s.map((x) => x.v))!;
  let num = 0, den = 0;
  s.forEach((x, i) => { num += (xs[i]! - mx) * (x.v - my); den += (xs[i]! - mx) ** 2; });
  const k = den ? num / den : 0;
  const daysToLimit = Math.abs(shift) >= limit ? 0 : k !== 0 && Math.sign(k) === Math.sign(shift || k) ? Math.round((Math.sign(k) * limit - shift) / k) : null;
  const status = Math.abs(shift) >= limit ? 'alert' : daysToLimit !== null && daysToLimit <= 21 ? 'watch' : 'ok';
  const weeks = Math.round(span / 7);
  const text = status === 'alert' ? `The reading moved by ${shift} ${unit} in ${weeks} weeks (limit ${limit} ${unit}) while the process stayed the same: suspect the sensor.`
    : status === 'watch' ? `The reading creeps by ${r3(k * 7)} ${unit} a week: ${shift} ${unit} so far, the limit of ${limit} ${unit} in about ${daysToLimit} days.`
    : `No slow shift (${shift} ${unit} in ${weeks} weeks, limit ${limit} ${unit}).`;
  return { status, text, series: s, value: shift, limit, daysToLimit };
}

const RULE = { pair: 'cal_pair', device: 'cal_device', shift: 'cal_shift' } as const;

/** Analyses the calibration watches (28 days of hourly means; shift: 8 weeks, in-batch hours where the Historian knows them). */
export async function runCalWatches(app: FastifyInstance, sql: Sql, now = Date.now()) {
  const src = machineSource(app);
  const watches = await sql<CalWatchRow[]>`select * from cal_watches where retired_at is null order by id`;
  if (!src || !watches.length) return 0;
  const items = await logbookItems(sql, app.master);
  const byId = new Map(items.map((i) => [i.id, i]));
  let n = 0;
  for (const w of watches) {
    if (w.source !== src) continue;
    const to = new Date(now), from = new Date(now - (w.kind === 'shift' ? 56 : 28) * DAY);
    let res: WatchResult;
    try {
      const vals = await hourlyMeans(app, sql, src, [Number(w.tag_a), ...(w.tag_b ? [Number(w.tag_b)] : [])], from, to);
      let a = vals.get(Number(w.tag_a)) ?? [];
      if (w.kind === 'shift' && src === 'historian') {
        const [eq] = await sql<{ item_id: string | null }[]>`select item_id::text from equipment where id = ${w.equipment_id}`;
        const runs = eq?.item_id ? await app.historian!.batchRuns([eq.item_id], from, to) : [];
        if (runs.length) a = a.filter((p) => runs.some((r) => p.t * 1000 >= r.start.getTime() && p.t * 1000 <= (r.end?.getTime() ?? now)));
      }
      res = w.kind === 'pair' ? analysePair(a, vals.get(Number(w.tag_b)) ?? [], w.limit_value!, w.unit)
        : w.kind === 'device' ? analyseDevice(a) : analyseShift(a, w.limit_value!, w.unit);
    } catch (e) {
      if (e instanceof HistorianOff) continue;
      throw e;
    }
    await sql`update cal_watches set last_result = ${sql.json(res as never)}, analysed_at = now() where id = ${w.id}`;
    n++;
    const item = byId.get(w.equipment_id);
    const rule = RULE[w.kind];
    if (res.status === 'alert' || (res.status === 'watch' && w.kind !== 'device')) {
      const left = res.daysToLimit ?? 0;
      const tagText = w.kind === 'pair' ? `${w.tag_a_name} and ${w.tag_b_name}` : w.tag_a_name;
      await upsertRec(sql, w.equipment_id, rule, res.status === 'alert' ? 'high' : priorityByDays(left), res.status === 'alert' ? plantDay(new Date(now)) : addDays(plantDay(new Date(now)), Math.max(0, left - 3)),
        res.status === 'alert' ? 'high' : 'medium',
        [res.text, w.kind === 'pair' ? 'Two sensors on the same thing should agree; a growing gap means one of them drifts.' : w.kind === 'device' ? 'A smart (HART-style) transmitter checks itself: its status says when its own reading is not to be trusted.' : 'The same step on the same machine should read the same; a slow creep over weeks is usually the sensor, not the process.'],
        { key: `watch:${w.id}`, watch: w.id, mode_name: w.kind === 'pair' ? 'Redundant sensors disagree' : w.kind === 'device' ? 'Transmitter reports a fault' : 'Slow shift of a reading',
          action: `Raise an unscheduled calibration of ${tagText} on ${item?.code ?? 'the machine'}.`,
          checks: w.kind === 'pair' ? 'Check both sensors against a reference; replace or calibrate the one that is off.' : w.kind === 'device' ? 'Read the transmitter\'s diagnostics (HART status), check its wiring and supply, then calibrate.' : 'Check the sensor against a reference at the step\'s set point.',
          effect: 'Process readings may be wrong without any alarm.', repair_hours: 2, signal: tagText, value: res.value, threshold: res.limit, rul_days: res.daysToLimit });
    } else if (res.status === 'ok') await resolveRec(sql, w.equipment_id, rule, 'The machine data is back within limits.');
  }
  return n;
}

export const calWatchContent = (w: Pick<CalWatchRow, 'id' | 'equipment_id' | 'kind' | 'tag_a_name' | 'tag_b_name' | 'limit_value' | 'unit'>) =>
  ({ id: Number(w.id), equipmentId: Number(w.equipment_id), kind: w.kind, tagA: w.tag_a_name, tagB: w.tag_b_name, limit: w.limit_value, unit: w.unit });
