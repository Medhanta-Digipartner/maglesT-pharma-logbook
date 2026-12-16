import { guessMode, modeByKey } from '../shared/failure-modes.js';

// D-108 (owner 16 Dec 2026): every recommendation on an item's "Predictive maintenance" tab has a chart. The numbers are
// worked out here (pure, tested); the page only draws them.
//   signal  (a Historian recommendation): the signal's readings from the Historian's published hourly values (tag_hourly_v1,
//           the item's tag named in the recommendation), its normal level and failure threshold, and the expected rise to the
//           threshold with its low / high range, from the Historian's own remaining-life figures. Readings before a part
//           change (a step back against the wear) are left out: the trend restarts there, as in the Historian. No readings:
//           the line is drawn from the recommendation's own figures (normal at the wear start, the value now) and says so.
//   history (a LEAD repeat-failure recommendation): the item's breakdowns and closed work orders of the last year on a
//           timeline, the same-kind breakdowns marked, their average gap (MTBF for this failure) and the next one expected if
//           the cause stays (the last one plus that gap).
// Machine watches keep their wear chart (WearChart). Advice only, read only.

const DAY = 86400_000;
const HOUR = 3600_000;

export interface SignalChart {
  kind: 'signal';
  signal: string;
  unit: string;
  /** 'readings': the Historian's hourly values; 'figures': no readings, drawn from the recommendation's own numbers. */
  drawnFrom: 'readings' | 'figures';
  /** [time (ms), value]: hourly averages, grouped into longer means when there are many. */
  points: [number, number][];
  /** Hours averaged per point (1 = hourly). */
  hoursPerPoint: number;
  /** Readings before this time are left out: the signal stepped back (part changed), the trend restarts here. */
  restartedAt: number | null;
  /** When the wear started (the Historian's wear onset), if known. */
  onsetAt: number | null;
  /** Where the forecast line starts: the last reading (or now). */
  at: number;
  current: number | null;
  baseline: number | null;
  threshold: number | null;
  /** When the threshold is reached: expected, earliest, latest (ms), counted from now as the Historian counts its remaining
   *  days and its due date (its published hourly values may end a little earlier). Null without a remaining-life estimate. */
  reachAt: number | null;
  reachLow: number | null;
  reachHigh: number | null;
  /** Plan by (the recommendation's due date, plant day). */
  due: string;
}

export interface HistoryEvent { at: number; kind: 'same' | 'other' | 'work'; label: string; ref: string }
export interface HistoryChart {
  kind: 'history';
  modeName: string;
  events: HistoryEvent[];
  /** Average days between the same-kind breakdowns (MTBF for this failure). */
  gapDays: number | null;
  /** The next same-kind breakdown expected if nothing changes: the last one plus the average gap (ms). */
  nextAt: number | null;
  due: string;
}
export type PdmChart = SignalChart | HistoryChart;

/** Hourly values in, readings out: sorted, nulls dropped. */
export interface Reading { at: number; value: number }

/**
 * The last part change in the readings: the latest place where the mean of the next 24 readings is back from the mean of
 * the 24 before it, against the wear direction, by more than half the distance from normal to the threshold. Null when
 * there is none or the distance is unknown.
 */
export function restartOf(rs: Reading[], baseline: number | null, threshold: number | null, win = 24): number | null {
  if (baseline === null || threshold === null || threshold === baseline || rs.length < 2 * win) return null;
  const dir = Math.sign(threshold - baseline);
  const gap = Math.abs(threshold - baseline) / 2;
  const sum = [0];
  for (const r of rs) sum.push(sum[sum.length - 1]! + r.value);
  const mean = (a: number, b: number) => (sum[b]! - sum[a]!) / (b - a);
  let best: { i: number; d: number } | null = null;
  let lastCluster = -Infinity;
  for (let i = win; i + win <= rs.length; i++) {
    const d = (mean(i, i + win) - mean(i - win, i)) * dir;
    if (d >= -gap) continue;
    // A new cluster of candidates (more than a window after the last one) replaces the earlier part change.
    if (i - lastCluster > win) best = null;
    lastCluster = i;
    if (!best || d < best.d) best = { i, d };
  }
  if (!best) return null;
  // The exact step: the biggest single fall (against the wear) near the window's middle.
  let at = best.i;
  let worst = 0;
  for (let j = Math.max(1, best.i - win); j < Math.min(rs.length, best.i + win); j++) {
    const s = (rs[j]!.value - rs[j - 1]!.value) * dir;
    if (s < worst) { worst = s; at = j; }
  }
  return rs[at]!.at;
}

/** Means of `hours` consecutive hours, at the middle of each group. At most `max` points. */
export function thin(rs: Reading[], max = 240): { points: [number, number][]; hours: number } {
  if (rs.length <= max) return { points: rs.map((r) => [r.at, r.value]), hours: 1 };
  const hours = Math.ceil(rs.length / max);
  const out: [number, number][] = [];
  let group: Reading[] = [];
  const start = (t: number) => Math.floor(t / (hours * HOUR));
  for (const r of rs) {
    if (group.length && start(group[0]!.at) !== start(r.at)) {
      out.push([group.reduce((a, g) => a + g.at, 0) / group.length, group.reduce((a, g) => a + g.value, 0) / group.length]);
      group = [];
    }
    group.push(r);
  }
  if (group.length) out.push([group.reduce((a, g) => a + g.at, 0) / group.length, group.reduce((a, g) => a + g.value, 0) / group.length]);
  return { points: out, hours };
}

export interface SignalRec {
  signal: string | null; signalValue: number | null; signalBaseline: number | null; signalThreshold: number | null;
  remainingDays: number | null; remainingDaysLow: number | null; remainingDaysHigh: number | null; dueDate: string; wearOnsetAt: Date | null;
}

/** The chart of a Historian recommendation from its figures and the signal's hourly readings (any order, nulls allowed). */
export function signalChart(rec: SignalRec, unit: string, hourly: { hour: Date; avg: number | null }[], now = Date.now()): SignalChart {
  const all = hourly.filter((h): h is { hour: Date; avg: number } => h.avg !== null && Number.isFinite(h.avg))
    .map((h) => ({ at: h.hour.getTime() + HOUR / 2, value: h.avg })).sort((a, b) => a.at - b.at);
  const onsetAt = rec.wearOnsetAt ? rec.wearOnsetAt.getTime() : null;
  const restartedAt = restartOf(all, rec.signalBaseline, rec.signalThreshold);
  // From the part change, or a week before the wear started (so the normal level shows), at most 45 days back.
  const last = all.length ? all[all.length - 1]!.at : null;
  const end = last ?? now;
  const from = Math.max(restartedAt ?? -Infinity, onsetAt !== null ? onsetAt - Math.max(7 * DAY, (end - onsetAt) / 2) : end - 30 * DAY, end - 45 * DAY);
  const shown = all.filter((r) => r.at >= from);
  const base = { kind: 'signal' as const, signal: rec.signal ?? 'Signal', unit, restartedAt: restartedAt !== null && restartedAt >= from - HOUR ? restartedAt : null,
    onsetAt, baseline: rec.signalBaseline, threshold: rec.signalThreshold, due: rec.dueDate };
  const reach = (at: number, d: number | null) => (d === null || rec.remainingDays === 0 ? null : Math.max(at, now) + d * DAY);
  if (shown.length >= 2) {
    const t = thin(shown);
    const at = shown[shown.length - 1]!.at;
    return { ...base, drawnFrom: 'readings', points: t.points, hoursPerPoint: t.hours, at, current: rec.signalValue ?? shown[shown.length - 1]!.value,
      reachAt: reach(at, rec.remainingDays), reachLow: reach(at, rec.remainingDaysLow), reachHigh: reach(at, rec.remainingDaysHigh) };
  }
  // No readings: the normal level when the wear started and the value now, as the Historian gives them.
  const points: [number, number][] = [];
  const start = onsetAt !== null && onsetAt < now ? onsetAt : now - 14 * DAY;
  if (rec.signalBaseline !== null) points.push([start, rec.signalBaseline]);
  if (rec.signalValue !== null) points.push([now, rec.signalValue]);
  return { ...base, drawnFrom: 'figures', points, hoursPerPoint: 0, restartedAt: null, at: now, current: rec.signalValue,
    reachAt: reach(now, rec.remainingDays), reachLow: reach(now, rec.remainingDaysLow), reachHigh: reach(now, rec.remainingDaysHigh) };
}

export interface ItemBreakdown { entryId: number; occurredAt: Date; text: string; description: string }
export interface ItemWork { id: number; number: string; doneAt: Date; title: string }

/** The timeline of a repeat-failure recommendation: the item's breakdowns (same kind marked) and closed work of the last year. */
export function historyChart(modeKey: string, sameEntryIds: number[], breakdowns: ItemBreakdown[], work: ItemWork[], due: string): HistoryChart {
  const mode = modeByKey(modeKey);
  const same = new Set(sameEntryIds);
  const events: HistoryEvent[] = [
    ...breakdowns.map((b) => {
      const isSame = same.has(b.entryId) || (!sameEntryIds.length && guessMode(b.text).key === modeKey);
      return { at: b.occurredAt.getTime(), kind: isSame ? 'same' as const : 'other' as const, ref: `entry:${b.entryId}`,
        label: `${isSame ? 'Breakdown' : `Other breakdown (${modeByKey(guessMode(b.text).key).name.toLowerCase()})`}: ${b.description.slice(0, 120)}` };
    }),
    ...work.map((w) => ({ at: w.doneAt.getTime(), kind: 'work' as const, ref: `wo:${w.id}`, label: `Work order ${w.number} done: ${w.title.slice(0, 120)}` })),
  ].sort((a, b) => a.at - b.at);
  const times = events.filter((e) => e.kind === 'same').map((e) => e.at);
  const gapDays = times.length >= 2 ? (times[times.length - 1]! - times[0]!) / (times.length - 1) / DAY : null;
  const nextAt = gapDays !== null ? times[times.length - 1]! + gapDays * DAY : null;
  return { kind: 'history', modeName: mode.name, events, gapDays: gapDays === null ? null : Math.round(gapDays * 10) / 10, nextAt, due };
}

/** The Historian's tag for a recommendation's signal: the item's tag of that name ("FilterDP" or "UT-AHU-01.FilterDP"). */
export function tagForSignal<T extends { name: string; dataType: string }>(tags: T[], signal: string | null): T | null {
  if (!signal) return null;
  const s = signal.trim().toLowerCase();
  const numeric = tags.filter((t) => t.dataType === 'number' || t.dataType === '');
  return numeric.find((t) => t.name.toLowerCase() === s) ?? numeric.find((t) => t.name.toLowerCase().split('.').pop() === s.split('.').pop()) ?? null;
}
