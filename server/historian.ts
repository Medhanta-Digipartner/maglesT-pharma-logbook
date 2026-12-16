import type { Sql } from './db.js';
import { isCut } from './batches.js';
import { ConnectionOff } from './master.js';

// D-96 (owner, 4 Dec 2026: the product that owns a job keeps it, the linked one reads it): the Medhanta Historian watches
// machine wear and publishes its open maintenance recommendations in report.maintenance_recommendation_v1 (failure mode,
// action, checks, priority, due date, planned date, assignee, the signal against its threshold, remaining days, a link to
// the machine's page). With its link on (HISTORIAN_DATABASE_URL) the Logbook shows a machine's open and planned
// recommendations on its Work orders tab, and an engineer plans one as a preventive work order with everything pulled
// from the Historian (source_ref 'historian:rec:<id>', one work order per recommendation). Nothing is written back and
// the item's status does not change: the Logbook's own rules decide fit for use, as before. Link off: nothing shown.

export interface HistorianRec {
  recommendationId: number;
  sourceRef: string;
  equipmentId: string;           // master-data item id
  failureMode: string;
  failureModeKey: string | null;  // the Historian's failure-mode key (D-101: dedupe with LEAD's own)
  action: string;
  checks: string;
  effect: string;
  priority: string;              // low, medium, high, urgent
  status: string;                // open, planned
  dueDate: string;               // YYYY-MM-DD
  plannedFor: string | null;     // YYYY-MM-DD
  assignee: string | null;       // a name, as typed in the Historian
  signal: string | null;
  signalValue: number | null;
  signalBaseline: number | null;
  signalThreshold: number | null;
  progressPct: number | null;
  remainingDays: number | null;
  remainingDaysLow: number | null;
  remainingDaysHigh: number | null;
  repairHours: number | null;
  machineUrl: string | null;
  createdAt: Date;
  /** D-108: when the wear started (the Historian's wear onset), if the Historian publishes it. */
  wearOnsetAt: Date | null;
}
export interface Historian {
  /** The open and planned recommendations of these master-data items, most urgent first. */
  openFor(itemIds: string[]): Promise<HistorianRec[]>;
  /** One recommendation (any status), or undefined. */
  one(recommendationId: number): Promise<HistorianRec | undefined>;
  /** D-102 / D-103: the machine tags of these master-data items (report.tag_v1). */
  tags(itemIds: string[]): Promise<HistorianTag[]>;
  /** Hourly values of these tags whose hour overlaps [from, to] (report.tag_hourly_v1; the Historian publishes hourly). */
  hourly(tagIds: number[], from: Date, to: Date): Promise<HourlyValue[]>;
  /** Limit excursions (alarms) of these items that overlap [from, to] (report.excursion_v1). */
  excursions(itemIds: string[], from: Date, to: Date): Promise<HistorianExcursion[]>;
  /** Batch runs of these items overlapping [from, to] (report.batch_v1): when the machine ran a batch. */
  batchRuns(itemIds: string[], from: Date, to: Date): Promise<{ equipmentId: string; batchNo: string; product: string; start: Date; end: Date | null }[]>;
}
export interface HistorianTag { tagId: number; name: string; equipmentId: string; unit: string; dataType: string; description: string; active: boolean }
export interface HourlyValue { tagId: number; hour: Date; avg: number | null; min: number | null; max: number | null; n: number }
export interface HistorianExcursion { tag: string; unit: string; level: string; direction: string; limitValue: number | null; start: Date; end: Date | null; worst: number | null }

export const HISTORIAN_OFF = 'Connection to the Historian is off: its maintenance recommendations are not shown. Try again later or ask your administrator.';
export class HistorianOff extends ConnectionOff {
  constructor() { super(); this.message = HISTORIAN_OFF; }
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const day = (v: unknown) => (v === null || v === undefined ? null : String(v));

export function sqlHistorian(q: Sql, schema = 'report'): Historian {
  const view = q(`${schema}.maintenance_recommendation_v1`);
  const read = async <T>(f: () => Promise<T>) => { try { return await f(); } catch (e) { if (isCut(e)) throw new HistorianOff(); throw e; } };
  const cols = q`recommendation_id, source_ref, equipment_id::text, failure_mode, failure_mode_key, action, checks, effect, priority, status, due_date::text,
    planned_for::text, assignee, signal, signal_value, signal_baseline, signal_threshold, progress_pct, remaining_days, remaining_days_low,
    remaining_days_high, repair_hours, machine_url, created_at`;
  const map = (r: Record<string, unknown>): HistorianRec => ({
    recommendationId: Number(r.recommendation_id), sourceRef: String(r.source_ref ?? `historian:rec:${r.recommendation_id}`), equipmentId: String(r.equipment_id),
    failureMode: String(r.failure_mode ?? ''), failureModeKey: (r.failure_mode_key as string | null) || null, action: String(r.action ?? ''), checks: String(r.checks ?? ''), effect: String(r.effect ?? ''),
    priority: String(r.priority), status: String(r.status), dueDate: String(r.due_date), plannedFor: day(r.planned_for),
    assignee: (r.assignee as string | null) || null, signal: (r.signal as string | null) || null, signalValue: num(r.signal_value),
    signalBaseline: num(r.signal_baseline), signalThreshold: num(r.signal_threshold), progressPct: num(r.progress_pct), remainingDays: num(r.remaining_days),
    remainingDaysLow: num(r.remaining_days_low), remainingDaysHigh: num(r.remaining_days_high), repairHours: num(r.repair_hours),
    machineUrl: /^https?:\/\/\S+$/.test(String(r.machine_url ?? '')) ? String(r.machine_url) : null, createdAt: r.created_at as Date,
    wearOnsetAt: r.wear_onset_at && !Number.isNaN(new Date(String(r.wear_onset_at)).getTime()) ? new Date(String(r.wear_onset_at)) : null,
  });
  // D-108: wear_onset_at is read through to_jsonb, so a Historian that does not publish the column is still read.
  const onset = q`to_jsonb(v) ->> 'wear_onset_at' as wear_onset_at`;
  return {
    openFor: (itemIds) => read(async () => (itemIds.length ? await q<Record<string, unknown>[]>`
      select ${cols}, ${onset} from ${view} v where status in ('open', 'planned') and equipment_id::text = any(${itemIds}::text[])
      order by case priority when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, due_date, recommendation_id limit 500` : []).map(map)),
    tags: (itemIds) => read(async () => (itemIds.length ? await q<Record<string, unknown>[]>`
      select tag_id, name, equipment_id::text, unit, data_type, description, active from ${q(`${schema}.tag_v1`)}
      where equipment_id::text = any(${itemIds}::text[]) order by name limit 2000` : []).map((r) => ({ tagId: Number(r.tag_id), name: String(r.name),
      equipmentId: String(r.equipment_id), unit: String(r.unit ?? ''), dataType: String(r.data_type ?? 'number'), description: String(r.description ?? ''), active: r.active !== false }))),
    hourly: (tagIds, from, to) => read(async () => (tagIds.length ? await q<Record<string, unknown>[]>`
      select tag_id, hour, avg, min, max, n from ${q(`${schema}.tag_hourly_v1`)}
      where tag_id = any(${tagIds}::int[]) and hour > ${new Date(from.getTime() - 3600_000)} and hour <= ${to} order by tag_id, hour limit 100000` : [])
      .map((r) => ({ tagId: Number(r.tag_id), hour: r.hour as Date, avg: num(r.avg), min: num(r.min), max: num(r.max), n: Number(r.n ?? 0) }))),
    excursions: (itemIds, from, to) => read(async () => (itemIds.length ? await q<Record<string, unknown>[]>`
      select tag, unit, level, direction, limit_value, start_ts, end_ts, worst from ${q(`${schema}.excursion_v1`)}
      where equipment_id::text = any(${itemIds}::text[]) and start_ts <= ${to} and (end_ts is null or end_ts >= ${from}) order by start_ts limit 200` : [])
      .map((r) => ({ tag: String(r.tag), unit: String(r.unit ?? ''), level: String(r.level ?? ''), direction: String(r.direction ?? ''), limitValue: num(r.limit_value),
        start: r.start_ts as Date, end: (r.end_ts as Date | null) ?? null, worst: num(r.worst) }))),
    batchRuns: (itemIds, from, to) => read(async () => (itemIds.length ? await q<Record<string, unknown>[]>`
      select equipment_id::text, batch_no, product, start_ts, end_ts from ${q(`${schema}.batch_v1`)}
      where equipment_id::text = any(${itemIds}::text[]) and start_ts <= ${to} and (end_ts is null or end_ts >= ${from}) order by start_ts limit 5000` : [])
      .map((r) => ({ equipmentId: String(r.equipment_id), batchNo: String(r.batch_no ?? ''), product: String(r.product ?? ''), start: r.start_ts as Date, end: (r.end_ts as Date | null) ?? null }))),
    one: (id) => read(async () => {
      const [r] = await q<Record<string, unknown>[]>`select ${cols}, ${onset} from ${view} v where recommendation_id = ${id}`;
      return r ? map(r) : undefined;
    }),
  };
}

const fig = (v: number | null) => (v === null ? '' : String(Math.round(v * 1000) / 1000));
/** The signal in words: "<signal> <value> (threshold <t>, baseline <b>)". */
export function signalText(r: HistorianRec): string {
  const bits = [r.signalThreshold !== null ? `threshold ${fig(r.signalThreshold)}` : '', r.signalBaseline !== null ? `baseline ${fig(r.signalBaseline)}` : ''].filter(Boolean);
  return [r.signal ?? 'Signal', fig(r.signalValue), bits.length ? `(${bits.join(', ')})` : ''].filter(Boolean).join(' ');
}
/** Remaining days in words: "about 12 days (8 to 15)". */
export function remainingText(r: HistorianRec): string {
  if (r.remainingDays === null) return '';
  const range = r.remainingDaysLow !== null && r.remainingDaysHigh !== null ? ` (${Math.round(r.remainingDaysLow)} to ${Math.round(r.remainingDaysHigh)})` : '';
  return `about ${Math.round(r.remainingDays)} days${range}`;
}
/** What the planned work order says is to be done (pulled from the Historian). */
export function planDescription(r: HistorianRec): string {
  return [
    `Action: ${r.action}`,
    r.checks ? `Checks: ${r.checks}` : '',
    `Historian signal: ${signalText(r)}${r.remainingDays !== null ? `; remaining ${remainingText(r)}` : ''}.`,
    r.effect ? `If not done: ${r.effect}` : '',
    `Historian recommendation ${r.recommendationId} (${r.priority} priority).`,
  ].filter(Boolean).join('\n');
}
