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
}
export interface Historian {
  /** The open and planned recommendations of these master-data items, most urgent first. */
  openFor(itemIds: string[]): Promise<HistorianRec[]>;
  /** One recommendation (any status), or undefined. */
  one(recommendationId: number): Promise<HistorianRec | undefined>;
}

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
  });
  return {
    openFor: (itemIds) => read(async () => (itemIds.length ? await q<Record<string, unknown>[]>`
      select ${cols} from ${view} where status in ('open', 'planned') and equipment_id::text = any(${itemIds}::text[])
      order by case priority when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, due_date, recommendation_id limit 500` : []).map(map)),
    one: (id) => read(async () => {
      const [r] = await q<Record<string, unknown>[]>`select ${cols} from ${view} where recommendation_id = ${id}`;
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
