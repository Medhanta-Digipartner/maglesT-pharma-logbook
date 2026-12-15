import type { Sql } from './db.js';
import { audit } from './audit.js';
import { OVERDUE_LABEL as OVERDUE_WORDS, nDays } from './labels.js';
import { logbookItems, type LogbookItem, type Master } from './master.js';
import type { Qualification } from './qualification.js';
import { allStatuses, PLANT_TZ, plantDay, plantTime, statusContext, type EquipmentStatus } from './status.js';
import { saveStatuses } from './item-status.js';
import { useOf, type TrueBatchUses } from './batches.js';

// D-80 (owner decision, 20 Nov 2026; replaces the automatic deviation of D-37): a missed limit is an EXCEPTION in the
// Logbook. A person holding logbook.exception.decide closes it here (reason and e-signature) or sends it to
// Deviations (overdue_decisions, migration 0028); Deviations files only the ones sent (overdue_v1.sent_at).
// Owner 2026-11-12 (D-37): a missed limit raises a deviation on its own. The Logbook records each overdue cleaning
// (dirty hold, clean hold, scheduled cleaning), preventive maintenance, calibration and requalification once, with the
// report Deviations files for it (report.overdue_v1). Deviations reads the records through its platform link and files
// each one; the Logbook reads the deviation numbers back from Deviations' report.deviation_v1 (source_ref).

export type OverdueKind = 'dirty_hold' | 'clean_hold' | 'frequency' | 'pm' | 'calibration' | 'requalification';
export const OVERDUE_LABEL = OVERDUE_WORDS as Record<OverdueKind, string>;

interface Report { title: string; description: string; immediateAction: string; impactNotes: string }

const plant = plantTime;
const what = (i: LogbookItem) => (i.kind === 'area' ? 'Room' : i.kind === 'instrument' ? 'Instrument' : 'Equipment');
const named = (i: LogbookItem) => `${what(i)} ${i.code} (${i.name}${i.room ? `, ${i.room}` : ''})`;
const AUTO = 'Recorded automatically by the Logbook.';

/** The end of a plant day (YYYY-MM-DD): the moment a date due is passed. */
const endOfPlantDay = async (sql: Sql, day: string) =>
  (await sql<{ at: Date }[]>`select ((${day}::date + 1)::timestamp at time zone ${PLANT_TZ}) as at`)[0]!.at;

async function lastUse(sql: Sql, equipmentId: number) {
  const [u] = await sql<{ batch: string | null; product: string | null; ended: Date | null }[]>`
    select e.batch, pr.code || ' ' || pr.name as product, e.activity_end as ended
    from entries e left join products pr on pr.id = e.product_id
    where e.equipment_id = ${equipmentId} and e.logbook_type = 'equipment_use' and e.activity_end is not null
      and not exists (select 1 from entries x where x.supersedes = e.id)
    order by e.activity_end desc limit 1`;
  return u;
}

async function report(sql: Sql, kind: OverdueKind, i: LogbookItem, s: EquipmentStatus, at: Date, due: string | null): Promise<Report> {
  const blocks = `The Logbook blocks any use of ${i.code} until`;
  const c = i.care;
  switch (kind) {
    case 'dirty_hold': {
      // D-46: the last use may be TrueBatch's (D-47: or TrueBatch Packing's).
      const tb = s.lastTrueBatchUse;
      const u = tb ? { ended: tb.endedAt, batch: `${tb.batch} in ${tb.source}${tb.step ? ` (${tb.step})` : ''}`, product: null } : await lastUse(sql, i.id);
      const what = tb ? useOf(tb.source) : 'batch'; // D-76: an analysis in QLIMS
      return {
        title: `Dirty hold expired: ${i.code} not cleaned within ${c.dirtyHoldHours ?? '?'} h of use`,
        description: `${named(i)} was not cleaned within its dirty hold of ${c.dirtyHoldHours ?? '?'} hours after use. `
          + `The use ended ${u?.ended ? plant(u.ended) : '(not recorded)'}${u?.batch ? `, ${what} ${u.batch}${u.product ? ` of ${u.product}` : ''}` : ''}. `
          + `The dirty hold ran out ${plant(at)} with no verified cleaning on record. ${AUTO}`,
        immediateAction: `${blocks} a cleaning is recorded and verified. No action recorded yet: this report was made when the dirty hold ran out.`,
        impactNotes: 'Automatic report from the Logbook: QA to assess the impact (cleaning validation of the dirty hold time, residue and microbial risk, the batch last made).',
      };
    }
    case 'clean_hold':
      return {
        title: `Clean hold expired: ${i.code} not used within ${c.cleanHoldHours ?? '?'} h of cleaning`,
        description: `${named(i)} was cleaned but not used within its clean hold of ${c.cleanHoldHours ?? '?'} hours. `
          + `The clean hold ran out ${plant(at)}. ${AUTO}`,
        immediateAction: `${blocks} it is cleaned again and the cleaning verified. No action recorded yet: this report was made when the clean hold ran out.`,
        impactNotes: 'Automatic report from the Logbook: QA to assess the impact (validated clean hold time, microbial risk, whether the item was used after the clean hold ran out).',
      };
    case 'frequency':
      return {
        title: `Scheduled cleaning missed: ${i.code} (every ${c.cleaningFrequencyHours ?? '?'} h)`,
        description: `${named(i)} is cleaned on a schedule, every ${c.cleaningFrequencyHours ?? '?'} hours. `
          + `Its next cleaning was due ${plant(at)} and no verified cleaning was recorded by then. ${AUTO}`,
        immediateAction: `${blocks} a cleaning is recorded and verified. No action recorded yet: this report was made when the cleaning became overdue.`,
        impactNotes: 'Automatic report from the Logbook: QA to assess the impact of the missed scheduled cleaning (area status, activities in the room since).',
      };
    case 'pm':
      return {
        title: `Preventive maintenance overdue: ${i.code} (due ${plantDay(due!)})`,
        description: `${named(i)} has preventive maintenance every ${c.pmFrequencyDays ? nDays(c.pmFrequencyDays) : '? days'}. It was due ${plantDay(due!)} and no verified preventive maintenance was recorded by then. ${AUTO}`,
        immediateAction: `${blocks} its preventive maintenance is recorded and verified. No action recorded yet: this report was made when the preventive maintenance became overdue.`,
        impactNotes: 'Automatic report from the Logbook: QA and engineering to assess the impact (condition of the item, batches made since the due date).',
      };
    case 'calibration':
      return {
        title: `Calibration overdue: ${i.code} (due ${plantDay(due!)})`,
        description: `${named(i)} needs calibration${c.calibrationFrequencyDays ? ` every ${nDays(c.calibrationFrequencyDays)}` : ''}. It was due ${plantDay(due!)} and no passed calibration was recorded by then. ${AUTO}`,
        immediateAction: `${blocks} a passed calibration is recorded and verified. No action recorded yet: this report was made when the calibration became overdue.`,
        impactNotes: 'Automatic report from the Logbook: QA to assess the impact (results and batches that relied on the instrument after the due date).',
      };
    case 'requalification':
      return {
        title: `Requalification overdue: ${i.code} (due ${plantDay(due!)})`,
        description: `${named(i)} is requalified${c.requalificationFrequencyMonths ? ` every ${c.requalificationFrequencyMonths} months` : ''}. Its requalification was due ${plantDay(due!)} and none was completed by then. ${AUTO}`,
        immediateAction: `${blocks} it is requalified. No action recorded yet: this report was made when the requalification became overdue.`,
        impactNotes: 'Automatic report from the Logbook: QA to assess the impact (qualified state of the item, batches made since the due date).',
      };
  }
}

/** Records every limit now overdue that is not on record yet, and publishes the statuses (D-45). Returns the number of new records. */
export async function recordOverdue(sql: Sql, master: Master, qualification: Qualification | null, trueBatch: TrueBatchUses[] = []): Promise<number> {
  // Without the Qualification product the requalification due date is not known for sure: no requalification records.
  // D-70: a Qualification link that is down reads as not linked (ctx.qualDown).
  const ctx = await statusContext(sql, master, qualification, trueBatch);
  const qualKnown = qualification !== null && !ctx.qualDown;
  const items = new Map((await logbookItems(sql, master)).filter((i) => i.active).map((i) => [i.id, i]));
  const statuses = await allStatuses(sql, ctx);
  // D-45: the same check publishes each item's status (report.equipment_status_v1). Not while Qualification is linked
  // but not answering: without it the status would miss the qualification checks, so the published rows grow old.
  // D-46: nor while TrueBatch (D-47: or TrueBatch Packing) is linked but not answering (its uses would be missing).
  if ((qualKnown || !qualification) && !ctx.usesOff?.length) await saveStatuses(sql, statuses, ctx);
  // Only limits that ran out after the feature was installed (migration 0019).
  const since = (await sql<{ since: Date }[]>`select since from overdue_since`)[0]?.since ?? new Date();
  let added = 0;
  for (const s of statuses) {
    const i = items.get(s.equipmentId);
    if (!i) continue;
    const found: { kind: OverdueKind; at: Date; due: string | null }[] = [];
    if (s.deadline?.overdue) found.push({ kind: s.deadline.kind, at: s.deadline.at, due: null });
    for (const d of s.dues) {
      if (!d.overdue || (d.kind === 'requalification' && !qualKnown)) continue;
      found.push({ kind: d.kind, at: await endOfPlantDay(sql, d.due), due: d.due });
    }
    for (const f of found) {
      if (f.at < since) continue;
      const [exists] = await sql`select 1 from overdue_events where equipment_id = ${i.id} and kind = ${f.kind} and due_at = ${f.at}`;
      if (exists) continue;
      const r = await report(sql, f.kind, i, s, f.at, f.due);
      const row = await sql.begin(async (tx) => {
        const [e] = await tx<{ id: number }[]>`
          insert into overdue_events (equipment_id, kind, due_at, code, name, item_kind, location, title, description, immediate_action, impact_notes)
          values (${i.id}, ${f.kind}, ${f.at}, ${i.code}, ${i.name}, ${i.kind}, ${i.room ?? ''}, ${r.title}, ${r.description}, ${r.immediateAction}, ${r.impactNotes})
          on conflict (equipment_id, kind, due_at) do nothing returning id::int`;
        if (e) await audit(tx, { actorId: null, action: 'overdue.recorded', objectType: 'equipment', objectId: i.id,
          new: { event: e.id, kind: f.kind, dueAt: f.at.toISOString() } });
        return e;
      });
      if (row) added++;
    }
  }
  return added;
}

/** Checks every minute inside the server process (as the daily integrity check does). */
export function scheduleOverdue(sql: Sql, master: Master, qualification: Qualification | null, log: (msg: string) => void, everyMs = 60_000,
  trueBatch: TrueBatchUses[] = []): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const n = await recordOverdue(sql, master, qualification, trueBatch);
      if (n) log(`overdue: ${n} new missed limit(s) recorded as exceptions`);
    } catch (e) {
      log(`overdue check could not run: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 5_000);
  const timer = setInterval(tick, everyMs);
  return () => { clearTimeout(first); clearInterval(timer); };
}

// ---- The deviation numbers, read back from Deviations (report.deviation_v1, platform link).

export interface RaisedDeviation { number: string; status: string }
export interface PickedDeviation { number: string; title: string; status: string }
export interface Deviations {
  bySource(prefix: string): Promise<Map<string, RaisedDeviation>>;
  /** LB-7 (fix round 4 Dec 2026): the deviations a reference may be picked from: open ones, and those of the last 180 days. */
  recent?(): Promise<PickedDeviation[]>;
  /** D-107: the deviations that name a batch (deviation_v1.batch), for Home's batch drawer. */
  byBatch?(batch: string): Promise<{ number: string; status: string; title: string | null; openedAt: string | null; closedAt: string | null }[]>;
}

export function sqlDeviations(q: Sql): Deviations {
  return {
    async bySource(prefix) {
      const rows = await q<{ source_ref: string; number: string; status: string }[]>`
        select distinct on (source_ref) source_ref, number, status from report.deviation_v1
        where source_ref like ${prefix + '%'} order by source_ref, number`;
      return new Map(rows.map((r) => [r.source_ref, { number: r.number, status: r.status }]));
    },
    async byBatch(batch) {
      return (await q<{ number: string; status: string; title: string | null; opened_at: string | null; closed_at: string | null }[]>`
        select distinct on (number) number, status, title, opened_at::text, closed_at::text from report.deviation_v1
        where batch = ${batch} order by number desc limit 50`).map((r) => ({ number: r.number, status: r.status, title: r.title, openedAt: r.opened_at, closedAt: r.closed_at }));
    },
    async recent() {
      return q<PickedDeviation[]>`
        select number, coalesce(title, '') as title, status from (
          select distinct on (number) number, title, status, opened_at from report.deviation_v1
          where status not in ('closed', 'rejected', 'cancelled') or opened_at > now() - interval '180 days'
          order by number, read_at desc nulls last) d
        order by opened_at desc nulls last, number desc limit 200`;
    },
  };
}

export const SOURCE_PREFIX = 'logbook:overdue:';

// ---- D-80: the decision on a missed limit (an exception): closed here or sent to Deviations.

export type Decision = 'closed' | 'sent';
export interface ExceptionRow { id: number; equipment_id: number; code: string; name: string; kind: OverdueKind; due_at: Date; title: string }
/** What the person closing an exception signs: the missed limit as the Logbook recorded it (the reason is kept with the decision). */
export const exceptionContent = (e: ExceptionRow) =>
  ({ event: e.id, equipment: e.code, kind: e.kind, dueAt: new Date(e.due_at).toISOString(), title: e.title, decision: 'closed' });
export const DECISION_LABEL: Record<Decision | 'open', string> = { open: 'Waiting for a decision', closed: 'Closed in LEAD', sent: 'Sent to DIVE' };
