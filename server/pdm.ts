import type { Sql, Tx } from './db.js';
import { audit } from './audit.js';
import type { LogbookItem } from './master.js';
import type { Historian, HistorianRec } from './historian.js';
import { HistorianOff } from './historian.js';
import { FAILURE_MODES, guessMode, modeByKey } from '../shared/failure-modes.js';
import type { PdmResult, WatchRow } from './machine-data.js';
import { PLANT_TZ } from './status.js';

// D-101 (owner 15 Dec 2026): LEAD's maintenance recommendations. Advice only: nothing here changes an item's status, a
// due date or a maintenance interval; a person plans a recommendation as a work order, or dismisses it with a reason.
//
//   sensor  (main): an approved wear watch on LEAD's own machine data, analysed by the shared worker (the Historian's
//           /pdm). WHAT = failure-mode library, BY WHEN = remaining life minus a 30 % margin (at least 2 days; moved
//           earlier to the start of the machine's next reservation), PRIORITY from the status and the days left, WHY =
//           the evidence, IF IGNORED = the library's effect. These are the Historian's rules (its server/maintenance.ts:
//           priorityOf, remainingDays, dueOf and the early-wear rule), so both products advise alike.
//   history (supporting, M4): the same machine failed with the same failure mode (M3: from the breakdown text) twice or
//           more within 180 days: find and fix the root cause.
//
// One list (merged on read): LEAD's own recommendations and, with the Historian linked, the Historian's (read live,
// never copied). Same machine + same failure-mode key: the Historian's wins, then LEAD's sensor one, then history; the
// weaker one is "superseded" (kept, shown as covered). Done comes by itself when the planned work order is closed.

export type Priority = 'low' | 'medium' | 'high' | 'urgent';
const DAY = 86400_000;

/** The Historian's priority rule: urgent = act now, high = this week, medium = within about 2 weeks. */
export function priorityOf(status: string, rul: number | null | undefined): Priority {
  if (status === 'alarm' || (rul != null && rul <= 2)) return 'urgent';
  if (status === 'warn' || (rul != null && rul <= 7)) return 'high';
  if (rul != null && rul <= 14) return 'medium';
  return 'low';
}
/** Days left for the plan: 0 once the value is at or past the failure threshold, else the analysis' estimate. */
export function remainingDays(rulDays: number | null | undefined, progressPct: number | null): number | null {
  if (progressPct != null && progressPct >= 100) return 0;
  return rulDays ?? null;
}
/** Do it by: remaining life minus a safety margin of 30 % (at least 2 days); without an estimate, within 14 days. */
export function dueOf(rul: number | null | undefined, now = Date.now()): Date {
  const days = rul == null ? 14 : Math.max(0, Math.min(rul * 0.7, rul - 2));
  return new Date(now + days * DAY);
}
export const plantDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: PLANT_TZ }).format(d);
const fig = (v: number | null | undefined, unit = '') => (v == null ? '' : `${Math.round(v * 100) / 100}${unit ? ` ${unit}` : ''}`);
const span = (d: number) => (d < 2 ? `${Math.max(1, Math.round(d * 24))} hours` : `${Math.round(d)} days`);

/** The machine's next reservation (a batch or dates) that starts after now: the work is best done before it. */
async function nextReservation(q: Sql | Tx, equipmentId: number): Promise<{ at: Date; batch: string | null } | null> {
  const [r] = await q<{ starts_at: Date; batch: string | null }[]>`select r.starts_at, r.batch from reservations r
    where r.equipment_id = ${equipmentId} and r.starts_at > now() and not exists (select from reservation_cancellations c where c.reservation_id = r.id)
    order by r.starts_at limit 1`;
  return r ? { at: r.starts_at, batch: r.batch } : null;
}

/** What a wear analysis means for the plan (pure: tested against the Historian's numbers). */
export function wearPlan(r: PdmResult, now = Date.now()) {
  const ys = (r.series?.value ?? []).filter((x): x is number => x != null);
  const current = r.current ?? (ys.length ? ys[ys.length - 1]! : null);
  const base = r.baseline?.median ?? null;
  const thr = r.threshold ?? null;
  const raw = r.progress != null ? Math.floor(100 * r.progress + 1e-9)
    : current != null && base != null && thr != null && thr !== base ? Math.floor((100 * (current - base)) / (thr - base)) : null;
  const progress = raw != null && raw >= 0 ? raw : null;
  const rul = remainingDays(r.rul_days, progress);
  // Early in the wear only the time at the current rate is known and wear usually speeds up (Historian validation:
  // the real time left was 20-60 % of it): plan at 30 % of it, medium priority (high within 2 days).
  const early = rul == null && r.rate_days != null ? r.rate_days * 0.3 : null;
  const priority: Priority = early != null ? (early <= 2 ? 'high' : 'medium') : priorityOf(r.status, rul);
  const due = early != null ? new Date(now + early * DAY) : dueOf(rul, now);
  const degrading = r.status === 'warn' || r.status === 'alarm' || (r.status === 'watch' && r.onset != null);
  return { current, base, thr, progress, rul, early, priority, due, degrading };
}

/** Confidence of a wear recommendation: high with a remaining-life estimate and its range within ±50 %, medium with an
 * estimate (or past the threshold), low when only the time at the current rate is known. */
export function wearConfidence(r: PdmResult, rul: number | null): 'low' | 'medium' | 'high' {
  if (rul === 0) return 'high';
  if (rul == null) return 'low';
  const [lo, hi] = r.rul_range_days ?? [];
  return lo != null && hi != null && rul > 0 && (hi - lo) / rul <= 1 ? 'high' : 'medium';
}

/** Creates or updates the open sensor recommendation of a watch from its latest analysis (one open per watch); closes it
 * as "resolved" when the data shows the part was changed after it was made. */
export async function recommendFromWear(sql: Sql, w: WatchRow & { code: string }, r: PdmResult, now = Date.now()): Promise<number | null> {
  const [open] = await sql<{ id: number; status: string; created_at: Date }[]>`
    select id::int, status, created_at from pdm_recommendations where watch_id = ${w.id} and status in ('open', 'planned', 'superseded')`;
  const p = wearPlan(r, now);
  if (!p.degrading) {
    if (open && open.status !== 'planned' && r.reset_at && r.reset_at * 1000 > open.created_at.getTime()) {
      await sql.begin(async (tx) => {
        await tx`update pdm_recommendations set status = 'resolved', closed_at = now(), closed_by_name = 'LEAD',
          close_note = 'The signal stepped down (part changed) and is back to normal.', updated_at = now() where id = ${open.id}`;
        await audit(tx, { actorId: null, action: 'maintenance.resolved', objectType: 'maintenance', objectId: open.id, reason: 'part change seen in the data' });
      });
    }
    return null;
  }
  const mode = modeByKey(w.mode_key);
  let due = p.due;
  const res = await nextReservation(sql, w.equipment_id);
  const atReservation = res && res.at < due ? res : null;
  if (atReservation) due = new Date(Math.max(now, atReservation.at.getTime() - DAY));
  const unit = w.tag_unit;
  const reasons = [
    p.rul === 0 ? `${w.tag_name} is at or past its failure threshold (${fig(p.thr, unit)}).`
      : p.rul != null ? `${w.tag_name} is wearing towards its failure threshold: about ${span(p.rul)} left${r.rul_range_days?.[0] != null && r.rul_range_days?.[1] != null ? ` (${span(r.rul_range_days[0]!)} to ${span(r.rul_range_days[1]!)})` : ''}.`
      : `${w.tag_name} has started to drift: at the current rate it reaches its threshold in about ${span(r.rate_days ?? 0)} (wear usually speeds up).`,
    p.current != null && p.base != null ? `Now ${fig(p.current, unit)} against a normal of ${fig(p.base, unit)}${p.thr != null ? ` and a threshold of ${fig(p.thr, unit)}` : ''}${p.progress != null ? ` (${p.progress} % of the way)` : ''}.` : '',
    r.onset ? `The change started on ${new Intl.DateTimeFormat('en-GB', { timeZone: PLANT_TZ, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(r.onset * 1000)).replace('Sept', 'Sep')}.` : '',
    atReservation ? `Reserved${atReservation.batch ? ` for batch ${atReservation.batch}` : ''} from ${plantDay(atReservation.at)}: do it before.` : '',
  ].filter(Boolean).slice(0, 3);
  const evidence = {
    mode_name: mode.name, action: mode.action, checks: mode.checks, effect: mode.effect, repair_hours: mode.repairHours,
    signal: w.tag_name, unit, status: r.status, value: p.current, corrected: !!r.series_corrected, baseline: p.base, threshold: p.thr, progress_pct: p.progress,
    onset: r.onset ?? null, rul_days: p.rul, rul_range_days: r.rul_range_days ?? null, rate_days: p.rul == null ? r.rate_days ?? null : null,
    reserved_from: atReservation?.at ?? null, reserved_batch: atReservation?.batch ?? null, note: r.note ?? null,
  };
  const dueDay = plantDay(due);
  const confidence = wearConfidence(r, p.rul);
  if (open) {
    await sql`update pdm_recommendations set priority = ${p.priority}, due_date = ${dueDay}, evidence = ${sql.json(evidence as never)}, reasons = ${sql.json(reasons as never)},
      confidence = ${confidence}, mode_key = ${mode.key}, updated_at = now() where id = ${open.id}`;
    return open.id;
  }
  return sql.begin(async (tx) => {
    const [n] = await tx<{ id: number }[]>`insert into pdm_recommendations (equipment_id, source, rule, mode_key, watch_id, priority, due_date, confidence, reasons, evidence)
      values (${w.equipment_id}, 'sensor', 'wear', ${mode.key}, ${w.id}, ${p.priority}, ${dueDay}, ${confidence}, ${tx.json(reasons as never)}, ${tx.json(evidence as never)})
      on conflict do nothing returning id::int`;
    if (n) await audit(tx, { actorId: null, action: 'maintenance.recommended', objectType: 'maintenance', objectId: n.id,
      new: { item: w.code, mode: mode.key, priority: p.priority, due: dueDay, signal: w.tag_name, rulDays: p.rul } });
    return n?.id ?? null;
  });
}

export const REPEAT_DAYS = 180;

export interface BreakdownText { entryId: number; equipmentId: number; occurredAt: Date; text: string; description: string; rootCause: string }

/** M4: per machine, the failure modes that occurred twice or more within REPEAT_DAYS (M3 tags the text). */
export function repeatFailures(list: BreakdownText[], now = Date.now()) {
  const recent = list.filter((b) => now - b.occurredAt.getTime() <= REPEAT_DAYS * DAY);
  const groups = new Map<string, (BreakdownText & { mode: string; score: number })[]>();
  for (const b of recent) {
    const g = guessMode(b.text);
    if (g.key === 'generic') continue;
    const k = `${b.equipmentId}:${g.key}`;
    groups.set(k, [...(groups.get(k) ?? []), { ...b, mode: g.key, score: g.score }]);
  }
  return [...groups.values()].filter((g) => g.length >= 2).map((g) => {
    const sorted = [...g].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const first = sorted[0]!, last = sorted[sorted.length - 1]!;
    const days = Math.max(1, Math.round((last.occurredAt.getTime() - first.occurredAt.getTime()) / DAY));
    const sinceLast = (now - last.occurredAt.getTime()) / DAY;
    const priority: Priority = sorted.length >= 3 || sinceLast <= 30 ? 'high' : 'medium';
    const confidence: 'low' | 'medium' | 'high' = sorted.every((b) => b.score >= 16) ? 'high' : sorted.every((b) => b.score >= 8) ? 'medium' : 'low';
    return { equipmentId: first.equipmentId, mode: first.mode, breakdowns: sorted, days, priority, confidence,
      due: new Date(now + (priority === 'high' ? 7 : 14) * DAY) };
  });
}

/** The machines' breakdowns of the last REPEAT_DAYS (latest version of each), with the text M3 reads. */
export async function recentBreakdowns(q: Sql | Tx): Promise<BreakdownText[]> {
  const rows = await q<{ entry_id: number; equipment_id: number; occurred_at: Date; data: Record<string, unknown> }[]>`
    select b.entry_id::int, b.equipment_id::int, b.occurred_at, e.data from breakdown_downtime b join entries e on e.id = b.version_id
    where b.occurred_at > now() - make_interval(days => ${REPEAT_DAYS}) order by b.occurred_at`;
  return rows.map((r) => ({ entryId: r.entry_id, equipmentId: r.equipment_id, occurredAt: r.occurred_at,
    description: String(r.data.description ?? ''), rootCause: String(r.data.rootCause ?? ''),
    text: [r.data.description, r.data.rootCause, r.data.workDone].filter(Boolean).join('. ') }));
}

/** Opens or updates the repeat-failure recommendations; one whose last breakdown is older than REPEAT_DAYS is resolved. */
export async function refreshHistory(sql: Sql, items: LogbookItem[], now = Date.now()) {
  const found = repeatFailures(await recentBreakdowns(sql), now);
  const code = new Map(items.map((i) => [i.id, i.code]));
  const keep = new Set<string>();
  for (const f of found) {
    keep.add(`${f.equipmentId}:${f.mode}`);
    const mode = modeByKey(f.mode);
    const d = (x: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: PLANT_TZ, day: 'numeric', month: 'short', year: 'numeric' }).format(x).replace('Sept', 'Sep');
    const last = f.breakdowns[f.breakdowns.length - 1]!;
    const reasons = [
      `${f.breakdowns.length} breakdowns of the same kind (${mode.name.toLowerCase()}) in ${f.days} days: ${f.breakdowns.map((b) => d(b.occurredAt)).join(', ')}.`,
      `Last one: "${last.description.slice(0, 140)}"${last.rootCause ? `; root cause recorded: "${last.rootCause.slice(0, 100)}"` : ''}.`,
      'A repeat failure means the cause was not removed: check the root cause, not only the part.',
    ];
    const evidence = { mode_name: mode.name, action: `Find and remove the root cause of the repeated ${mode.name.toLowerCase()}. ${mode.action}`,
      checks: mode.checks, effect: `${mode.effect} It is likely to happen again.`, repair_hours: mode.repairHours,
      entries: f.breakdowns.map((b) => ({ entryId: b.entryId, occurredAt: b.occurredAt, description: b.description })) };
    const dueDay = plantDay(f.due);
    const [open] = await sql<{ id: number; status: string }[]>`select id::int, status from pdm_recommendations
      where equipment_id = ${f.equipmentId} and rule = 'repeat' and mode_key = ${f.mode} and status in ('open', 'planned', 'superseded')`;
    if (open) {
      await sql`update pdm_recommendations set reasons = ${sql.json(reasons as never)}, evidence = ${sql.json(evidence as never)}, confidence = ${f.confidence},
        priority = ${f.priority}, updated_at = now() where id = ${open.id}`;
      continue;
    }
    // Dismissed before for the same breakdowns: not raised again until a new breakdown of the kind.
    const [dismissed] = await sql<{ id: number }[]>`select id::int from pdm_recommendations where equipment_id = ${f.equipmentId} and rule = 'repeat'
      and mode_key = ${f.mode} and status in ('dismissed', 'done') and closed_at > ${last.occurredAt} limit 1`;
    if (dismissed) continue;
    await sql.begin(async (tx) => {
      const [n] = await tx<{ id: number }[]>`insert into pdm_recommendations (equipment_id, source, rule, mode_key, priority, due_date, confidence, reasons, evidence)
        values (${f.equipmentId}, 'history', 'repeat', ${f.mode}, ${f.priority}, ${dueDay}, ${f.confidence}, ${tx.json(reasons as never)}, ${tx.json(evidence as never)})
        on conflict do nothing returning id::int`;
      if (n) await audit(tx, { actorId: null, action: 'maintenance.recommended', objectType: 'maintenance', objectId: n.id,
        new: { item: code.get(f.equipmentId), mode: f.mode, rule: 'repeat', priority: f.priority, due: dueDay, entries: f.breakdowns.map((b) => b.entryId) } });
    });
  }
  // A repeat finding that no longer holds (its breakdowns aged out) and was not planned: resolved.
  const stale = await sql<{ id: number; equipment_id: number; mode_key: string }[]>`select id::int, equipment_id::int, mode_key from pdm_recommendations
    where rule = 'repeat' and status in ('open', 'superseded')`;
  for (const s of stale.filter((s) => !keep.has(`${s.equipment_id}:${s.mode_key}`))) {
    await sql.begin(async (tx) => {
      await tx`update pdm_recommendations set status = 'resolved', closed_at = now(), closed_by_name = 'LEAD', close_note = 'No repeat in the last 180 days.', updated_at = now() where id = ${s.id}`;
      await audit(tx, { actorId: null, action: 'maintenance.resolved', objectType: 'maintenance', objectId: s.id, reason: 'no repeat in the last 180 days' });
    });
  }
  return found.length;
}

/** Outcomes: a recommendation planned as a work order is done once that work order is closed; a sensor one then marks a
 * part change at the work's done time, so the wear trend starts again there. */
export async function syncOutcomes(sql: Sql) {
  const rows = await sql<{ id: number; watch_id: number | null; number: string; done_at: Date | null; closed_by_name: string | null; work_done: string }[]>`
    select r.id::int, r.watch_id::int, w.number, w.done_at, w.closed_by_name, w.work_done from pdm_recommendations r join work_orders w on w.id = r.work_order_id
    where r.status = 'planned' and w.status = 'closed'`;
  for (const r of rows) {
    await sql.begin(async (tx) => {
      await tx`update pdm_recommendations set status = 'done', closed_at = now(), closed_by_name = ${r.closed_by_name}, close_note = ${`Work order ${r.number} closed.`}, updated_at = now() where id = ${r.id}`;
      if (r.watch_id && r.done_at) await tx`insert into md_part_changes (watch_id, at, note, by_name) values (${r.watch_id}, ${r.done_at}, ${`Work order ${r.number}: ${r.work_done}`.slice(0, 500)}, ${r.closed_by_name ?? 'LEAD'})`;
      await audit(tx, { actorId: null, action: 'maintenance.done', objectType: 'maintenance', objectId: r.id, new: { workOrder: r.number } });
    });
  }
  return rows.length;
}

/** The failure-mode key of a Historian recommendation: its own key (Historian 0010), else from its failure-mode text. */
export const historianKey = (r: HistorianRec) => (r.failureModeKey && FAILURE_MODES.some((m) => m.key === r.failureModeKey) ? r.failureModeKey : guessMode(`${r.failureMode} ${r.action}`).key);

const RANK = { historian: 0, sensor: 1, history: 2, calibration: 3 } as const;
/** Dedupe (pure): of the open items with the same machine (master-data item id) and failure-mode key, the strongest source
 * stays; returns, for each weaker LEAD recommendation id, the reference of the one that covers it. */
export function coveredBy(items: { ref: string; lrId: number | null; source: keyof typeof RANK; itemId: string | null; modeKey: string }[]) {
  const best = new Map<string, { ref: string; rank: number }>();
  for (const x of items) {
    if (!x.itemId) continue;
    const k = `${x.itemId}:${x.modeKey}`;
    const b = best.get(k);
    if (!b || RANK[x.source] < b.rank) best.set(k, { ref: x.ref, rank: RANK[x.source] });
  }
  const out = new Map<number, string>();
  for (const x of items) {
    if (x.lrId == null || !x.itemId) continue;
    const b = best.get(`${x.itemId}:${x.modeKey}`)!;
    if (b.ref !== x.ref && b.rank < RANK[x.source]) out.set(x.lrId, b.ref);
  }
  return out;
}

/** Marks LEAD's open recommendations covered by a stronger one as superseded, and frees those no longer covered. */
export async function applyDedupe(sql: Sql, historian: Historian | null) {
  const own = await sql<{ id: number; status: string; source: 'sensor' | 'history' | 'calibration'; mode_key: string; item_id: string | null; superseded_by: string | null }[]>`
    select r.id::int, r.status, r.source, r.mode_key, q.item_id::text, r.superseded_by from pdm_recommendations r join equipment q on q.id = r.equipment_id
    where r.status in ('open', 'superseded')`;
  let hist: HistorianRec[] = [];
  let histOff = false;
  if (historian) {
    const ids = [...new Set(own.map((o) => o.item_id).filter((x): x is string => !!x))];
    try { hist = ids.length ? await historian.openFor(ids) : []; } catch (e) { if (e instanceof HistorianOff) histOff = true; else throw e; }
  }
  const map = coveredBy([
    ...hist.map((h) => ({ ref: h.sourceRef, lrId: null, source: 'historian' as const, itemId: h.equipmentId, modeKey: historianKey(h) })),
    ...own.map((o) => ({ ref: `logbook:rec:${o.id}`, lrId: o.id, source: o.source, itemId: o.item_id, modeKey: o.mode_key })),
  ]);
  for (const o of own) {
    const by = map.get(o.id) ?? null;
    // With the Historian's link off, Historian coverage is kept as it was (not re-opened on a link outage).
    if (!by && histOff && o.superseded_by?.startsWith('historian:')) continue;
    if (by && (o.status !== 'superseded' || o.superseded_by !== by)) {
      await sql`update pdm_recommendations set status = 'superseded', superseded_by = ${by}, updated_at = now() where id = ${o.id}`;
      await audit(sql, { actorId: null, action: 'maintenance.superseded', objectType: 'maintenance', objectId: o.id, new: { by } });
    } else if (!by && o.status === 'superseded') {
      await sql`update pdm_recommendations set status = 'open', superseded_by = null, updated_at = now() where id = ${o.id}`;
      await audit(sql, { actorId: null, action: 'maintenance.reopened', objectType: 'maintenance', objectId: o.id, reason: 'no longer covered' });
    }
  }
  return { hist, histOff };
}
