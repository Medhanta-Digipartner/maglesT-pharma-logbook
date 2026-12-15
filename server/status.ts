import { nDays } from './labels.js';
import type { Sql, Tx } from './db.js';
import { careByLocalId, type Care, type Master } from './master.js';
import { QualificationOff, type MediaFill, type Qualification, type QualStatus } from './qualification.js';
import { QLIMS, UsesOff, type BulkIssue, type TrueBatchUse, type TrueBatchUses, type UseSource } from './batches.js';
import { dayText, timeText } from './dates.js';

// Plant time zone: calibration due dates are plant-local dates (D-19).
export const PLANT_TZ = process.env.DISPLAY_TZ ?? 'Asia/Kolkata';

// Equipment and area status (LB-05–08), computed from the latest entry versions. Nothing is stored:
// the log is the single source of truth.

export type StatusCode = 'in_use' | 'in_change_over' | 'sterile_expired' | 'dirty' | 'dirty_expired' | 'clean' | 'clean_expired' | 'cleaning_due' | 'pm_overdue' | 'requalification_overdue' | 'requalification_needed' | 'not_qualified' | 'out_of_service' | 'calibration_overdue' | 'calibration_failed' | 'not_calibrated' | 'available' | 'retired';

/** PL-08: the blocker of an item retired (not active) in master data. */
export const RETIRED = 'Not active in master data: not for use.';

export interface EquipmentStatus {
  equipmentId: number;
  // The headline state shown on screens.
  state: StatusCode;
  // Why a new use is refused; empty when the item is fit for use.
  blockers: string[];
  // Blockers other than cleaning: these also stop a sterilisation cycle (S6).
  cycleBlockers: string[];
  warnings: string[];
  // D-46: a use open in TrueBatch (D-47: or TrueBatch Packing) occupies the item as a Logbook use does (no entry:
  // entryId and productId null).
  inUse: { entryId: number | null; productId: number | null; batch: string | null; stage: string; since: Date; source: 'Logbook' | UseSource } | null;
  lastUseEnd: Date | null;
  // D-46: the last use, when it was recorded in TrueBatch or TrueBatch Packing (it ended after the Logbook's last use).
  lastTrueBatchUse: { batch: string; step: string; endedAt: Date; source: UseSource } | null;
  hasPassedSterilizerTest: boolean;
  // D-50: the sterile facts published for TrueBatch Injectables. lastDecontamination: the newest verified passed VHP
  // cycle; lastGloveTest: the port whose last test is oldest (the one that expires first); sterileValidUntil: the last
  // plant day the item is fit on its steriliser test, decontamination and glove tests (the earliest of them).
  lastDecontamination: Date | null;
  lastGloveTest: Date | null;
  sterileValidUntil: string | null;
  // D-64: each sterile check with its last valid plant day (YYYY-MM-DD), shown on the item page; overdue once passed.
  sterileDues: SterileDue[];
  cleanUntil: Date | null;
  // Plant-local date (YYYY-MM-DD).
  calibrationDue: string | null;
  // Owner 2026-11-12: how the cleaning is scheduled and the next cleaning deadline (dirty hold, clean hold, frequency).
  schedule: 'hold' | 'frequency' | null;
  dirtyUntil: Date | null;
  deadline: CleaningDeadline | null;
  // Dates due in days (PM, calibration, requalification): soon within DUES_WARN_DAYS, overdue once passed.
  dues: Due[];
  qualification: QualStatus['status'] | null;
  // D-45: the end of the verified cleaning in force (after the last use), and when this status was worked out.
  lastCleanEnd: Date | null;
  // D-67: the product of the last use (Logbook uses only; null for a TrueBatch use) and whether a verified product-changeover
  // (or major) cleaning followed it.
  lastUseProductCode: string | null;
  changeoverCleaned: boolean;
  // D-67: the product code that alone may follow (the last use's antibiotic product, until a verified product-changeover
  // or major cleaning); published as equipment_status_v1.only_product for TrueBatch. Null otherwise.
  onlyProduct: string | null;
  // D-73: a sterile barrier's newest approved media fill (of it or its room), from Qualification; null: not a barrier,
  // Qualification not linked or down, or none approved (then a warning says so).
  mediaFill: { number: string; itemCode: string; outcome: string | null; approvedAt: string; nextDue: string | null; overdue: boolean } | null;
  // D-84: the room the Logbook has the item in now (its last move here, else master data's room) and that move's time.
  room: string | null;
  movedAt: Date | null;
  // D-85: the reservation in force now, else the next one (null: none).
  reservation: Reservation | null;
  checkedAt: Date;
}

export interface Reservation { id: number; from: Date; until: Date; batch: string | null; by: string; purpose: string; now: boolean }

export interface SterileDue {
  kind: 'steriliser_test' | 'decontamination' | 'glove_test' | 'sip';
  until: string;
  overdue: boolean;
}

// The next time by which the item must be cleaned. soon: in the last quarter of the hold or frequency (at least 1 hour).
export interface CleaningDeadline {
  kind: 'dirty_hold' | 'clean_hold' | 'frequency';
  at: Date;
  hours: number;
  soon: boolean;
  overdue: boolean;
}
export interface Due {
  kind: 'pm' | 'calibration' | 'requalification';
  due: string;                      // plant date
  frequency: string;                // in words, e.g. "every 90 days"
  soon: boolean;
  overdue: boolean;
  dueFrom: string;                  // plant date from which it counts as due (85 % of the allowed time, D-41)
}
// Owner (point 8): pending activities show from 15 days before they are due (where no start is known; D-41: 85 %).
export const DUES_WARN_DAYS = 15;
// D-41: a cleaning is due once 85 % of its hold or interval has passed.
export const WARN_FRACTION = 1 - 0.85;
export const WARN_MIN_HOURS = 0;
export function deadline(kind: CleaningDeadline['kind'], from: Date, hours: number, now: number): CleaningDeadline {
  const at = new Date(from.getTime() + hours * 3_600_000);
  const left = at.getTime() - now;
  const window = Math.max(WARN_MIN_HOURS, hours * WARN_FRACTION) * 3_600_000;
  return { kind, at, hours, overdue: left < 0, soon: left >= 0 && left <= window };
}
// Times in messages carry the plant time zone (e.g. "11 Nov 2026, 11:51 am IST"): the published status also has UTC times.
// D-49: days and times in words, never ISO.
const ZONE = new Intl.DateTimeFormat('en-IN', { timeZone: PLANT_TZ, timeZoneName: 'short' }).formatToParts(new Date())
  .find((p) => p.type === 'timeZoneName')?.value ?? PLANT_TZ;
export const plantTime = (d: Date) => timeText(d, { tz: PLANT_TZ, zone: ZONE });
export const plantDay = (v: string | Date | null | undefined) => dayText(v, { tz: PLANT_TZ });
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const plantDate = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: PLANT_TZ });
const addMonths = (date: string, months: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  if (d.getUTCDate() < day) d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
};
// Owner 2026-11-13 (D-41): an activity is due once 85 % of its allowed time has passed (PM, calibration, requalification:
// from the last one to the next due date). Without a known start, DUES_WARN_DAYS before the due date.
export const DUE_AT_FRACTION = 0.85;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
function dueOf(kind: Due['kind'], due: string, today: string, frequency: string, start: string | null = null): Due {
  const span = start ? daysBetween(start, due) : 0;
  const window = span > 0 ? Math.ceil(span * (1 - DUE_AT_FRACTION)) : DUES_WARN_DAYS;
  return { kind, due, frequency, overdue: due < today, soon: due >= today && due <= addDays(today, window), dueFrom: addDays(due, -window) };
}

/** What the status needs from master data and the Qualification product, by local item id (platform D-24). */
export interface StatusContext {
  care: Map<number, Care & { needsCalibration: boolean; addedAt: Date; active: boolean }>;
  qual: Map<number, QualStatus> | null;           // null: no Qualification link, or it is down
  // D-70 (G15): Qualification is linked but does not answer: the status goes on without it and says so.
  qualDown?: boolean;
  // D-46: the uses recorded in TrueBatch and TrueBatch Packing (D-47) by local item id (the newest open and the newest
  // ended, of both); null: neither is linked.
  trueBatch?: Map<number, { open: TrueBatchUse | null; last: TrueBatchUse | null }> | null;
  // D-46: the linked products that do not answer: the status says so for each, and is not published.
  usesOff?: UseSource[];
  // D-67: the codes of the antibiotic products (master data).
  antibiotics?: Set<string>;
  // D-73: per sterile barrier item (isolator, RABS, BFS: master data sets its decontamination, glove test or SIP validity),
  // the newest approved media fill of the item or its room (null: none), and the line in words ("EQS-ISO-01 or RM-207").
  // Items not in the map: not a barrier, or Qualification not linked or down.
  mediaFill?: Map<number, { fill: MediaFill | null; line: string }>;
}
/** D-73: an isolator, RABS or BFS machine used as the aseptic barrier (D-51, D-66): its media fill is shown. */
export const isBarrier = (c: Pick<Care, 'decontaminationValidDays' | 'gloveTestEveryDays' | 'sipValidDays'>) =>
  Boolean(c.decontaminationValidDays || c.gloveTestEveryDays || c.sipValidDays);
/** D-73: the newest approved media fill of each barrier item or of the room it stands in. */
async function mediaFills(sql: Sql | Tx, master: Master, qualification: Qualification, care: StatusContext['care']): Promise<StatusContext['mediaFill']> {
  const barriers = [...care].filter(([, c]) => isBarrier(c)).map(([id]) => id);
  if (!barriers.length || !qualification.mediaFills) return new Map();
  const fills = await qualification.mediaFills();
  const items = await master.items();
  const byId = new Map(items.map((i) => [i.itemId, i]));
  const ids = await sql<{ id: number; item_id: string }[]>`select id::int, item_id::text from equipment where id = any(${barriers}::bigint[]) and item_id is not null`;
  return new Map(ids.flatMap((r) => {
    const item = byId.get(r.item_id);
    if (!item) return [];
    const room = item.room ? items.find((i) => i.kind === 'area' && i.code === item.room) : undefined;
    const found = [fills.get(item.itemId), room ? fills.get(room.itemId) : undefined].filter((f): f is MediaFill => Boolean(f))
      .sort((a, b) => b.approvedAt.localeCompare(a.approvedAt));
    return [[r.id, { fill: found[0] ?? null, line: [item.code, room?.code].filter(Boolean).join(' or ') }] as const];
  }));
}
/** D-46, D-47: the uses of every item recorded in each linked product, read live; a cut link leaves its uses out and says so. */
async function trueBatchUses(sql: Sql | Tx, sources: TrueBatchUses[]): Promise<Pick<StatusContext, 'trueBatch' | 'usesOff'>> {
  const items = await sql<{ id: number; code: string }[]>`select id::int, upper(code) as code from equipment`;
  const codes = items.map((i) => i.code);
  const read = await Promise.all(sources.map((s) => s.latest(codes).catch((e) => {
    if (e instanceof UsesOff) return null;
    throw e;
  })));
  const usesOff = sources.filter((_, i) => read[i] === null).map((s) => s.source);
  const byCode = new Map<string, { open: TrueBatchUse | null; last: TrueBatchUse | null }>();
  const all = read.flatMap((r) => r ?? []);
  for (const { use: u, endedBy } of await holdEnds(all, sources)) {
    // D-88: a hold a later use ended is left out (the tank was emptied and used again).
    if (endedBy === 'later use') continue;
    const s = byCode.get(u.code) ?? { open: null, last: null };
    if (u.endedAt) { if (!s.last || u.endedAt > s.last.endedAt!) s.last = u; }
    else if (!s.open || u.startedAt > s.open.startedAt) s.open = u;
    byCode.set(u.code, s);
  }
  return { trueBatch: new Map(items.flatMap((i) => (byCode.has(i.code) ? [[i.id, byCode.get(i.code)!] as const] : []))), usesOff };
}
/**
 * The end of each open hold of a bulk (D-88, D-89), one rule for the status and the history card (fix round 3, 1 Dec
 * 2026: the history card showed an ended hold as open): a later use of the item ends it (the tank was emptied and used
 * again; endedAt is that use's start), except a packing batch filling this bulk from it (the rest of a part issue still
 * waits in it); all of the bulk issued to packing with every packing batch of it done with it ends it then (bulkEmptiedAt).
 * Other uses come back as they are.
 */
export async function holdEnds(all: TrueBatchUse[], sources: TrueBatchUses[]): Promise<{ use: TrueBatchUse; endedBy: 'later use' | 'packing' | null }[]> {
  // D-89: the packing batches' issues of the bulks held open, from every packing product that publishes them.
  const held = all.filter((u) => !u.endedAt && u.holds);
  const issues = held.length ? (await Promise.all(sources.map((s) => s.bulkIssues?.([...new Set(held.map((u) => u.batchNumber))]) ?? []))).flat() : [];
  return all.map((u) => {
    if (u.endedAt || !u.holds) return { use: u, endedBy: null };
    const mine = issues.filter((i) => i.bulk.toUpperCase() === u.batchNumber.toUpperCase());
    const later = all.filter((x) => x !== u && x.code === u.code && x.startedAt > u.startedAt && !mine.some((i) => i.batchNumber === x.batchNumber))
      .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())[0];
    if (later) return { use: { ...u, endedAt: later.startedAt }, endedBy: 'later use' };
    const emptied = bulkEmptiedAt(u, mine);
    return emptied ? { use: { ...u, endedAt: emptied, step: `${u.step}; all issued to packing batch ${mine.map((i) => i.batchNumber).join(', ')}` }, endedBy: 'packing' } : { use: u, endedBy: null };
  });
}
/**
 * D-89 (fix round 3, 1 Dec 2026): when the bulk a holding tank holds is all issued to packing and every packing batch of
 * it is done with it (its filling stage closed, or approved or terminated): the last of those times; null while it still
 * waits (nothing issued, a packing batch still filling, or less issued than the bulk's good quantity). Without a good
 * quantity in the same unit, the issues once done count as all of it.
 */
export function bulkEmptiedAt(hold: Pick<TrueBatchUse, 'bulkGood' | 'bulkUnit'>, issues: BulkIssue[]): Date | null {
  if (!issues.length || issues.some((i) => !i.doneAt)) return null;
  const milli = (x: string | null | undefined) => (x == null || x.trim() === '' || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 1000));
  const good = milli(hold.bulkGood);
  if (good !== null && issues.every((i) => milli(i.issued) !== null && (!hold.bulkUnit || !i.unit || i.unit === hold.bulkUnit))) {
    if (issues.reduce((sum, i) => sum + milli(i.issued)!, 0) < good) return null;
  }
  return new Date(Math.max(...issues.map((i) => i.doneAt!.getTime())));
}
export async function statusContext(sql: Sql | Tx, master: Master, qualification: Qualification | null, uses: TrueBatchUses[] = []): Promise<StatusContext> {
  const care = await careByLocalId(sql, master);
  const tb = { ...(uses.length ? await trueBatchUses(sql, uses) : { trueBatch: null }), antibiotics: new Set((await master.products()).filter((p) => p.antibiotic).map((p) => p.code)) };
  if (!qualification) return { care, qual: null, ...tb };
  // D-70 (owner 17 Nov 2026, G15): a Qualification link that is down counts as not linked (with a warning), so it never
  // stops every entry; adding an item and a requalification still wait for it.
  let byMaster: Map<string, QualStatus>;
  try { byMaster = await qualification.statuses(); } catch (e) {
    if (e instanceof QualificationOff) return { care, qual: null, qualDown: true, ...tb };
    throw e;
  }
  let mediaFill: StatusContext['mediaFill'];
  try { mediaFill = await mediaFills(sql, master, qualification, care); } catch (e) {
    if (e instanceof QualificationOff) return { care, qual: null, qualDown: true, ...tb };
    throw e;
  }
  const ids = await sql<{ id: number; item_id: string }[]>`select id::int, item_id::text from equipment where item_id is not null`;
  return { care, qual: new Map(ids.flatMap((r) => (byMaster.has(r.item_id) ? [[r.id, byMaster.get(r.item_id)!] as const] : []))), mediaFill, ...tb };
}
/** D-67 (owner, 17 Nov 2026): a product change to or from an antibiotic needs a verified product-changeover (or major)
 * cleaning after the last use; a batch-to-batch cleaning is enough only for the same product. Null when the use may go on. */
export function antibioticBlocker(last: { code: string; antibiotic?: boolean } | undefined,
  next: { code: string; antibiotic?: boolean }, changeoverCleaned: boolean): string | null {
  if (!last || last.code === next.code || changeoverCleaned) return null;
  if (last.antibiotic) return `Last used for an antibiotic (${last.code}): a product-changeover cleaning is needed before another product.`;
  if (next.antibiotic) return `${next.code} is an antibiotic and the last use was ${last.code}: a product-changeover cleaning is needed first.`;
  return null;
}
/** D-46, D-47: what a cut link to TrueBatch or TrueBatch Packing leaves out of the status. */
export const usesOffWarning = (source: UseSource) => source === QLIMS
  ? `Connection to ${source} is off: instrument uses recorded in ${source} (in use) are not shown. Ask your administrator.`
  : `Connection to ${source} is off: machine and room uses recorded in ${source} (in use, dirty after use) are not shown. Ask your administrator.`;
export const TRUEBATCH_USES_OFF = usesOffWarning('TrueBatch');
/** D-70: what a Qualification link that is down leaves out of the status. */
export const QUAL_DOWN_WARNING = 'Qualification not reachable: qualification not checked.';

interface Facts {
  id: number;
  kind: 'equipment' | 'instrument' | 'area';
  // From master data (platform D-24), merged in after the query; D-84: with the Logbook's room.
  care: Care & { needsCalibration: boolean; addedAt: Date; active?: boolean; room?: string | null; masterRoom?: string | null; movedAt?: Date | null };
  // D-85: the reservation in force now or the next one, as JSON from the query.
  reservation: { id: number; from: string; until: string; batch: string | null; by: string; purpose: string } | null;
  qual: QualStatus | null;
  hasQual: boolean;
  tb: { open: TrueBatchUse | null; last: TrueBatchUse | null } | null;
  antibiotics: Set<string>;
  usesOff: UseSource[];
  qualDown: boolean;
  mediaFill: { fill: MediaFill | null; line: string } | null;
  last_pm_end: Date | null;
  last_cal_pass_at: Date | null;
  open_change_over_since: Date | null;
  // The latest verified requalification written in the Logbook (owner 2026-11-12): its date and next due date.
  last_requal_at: Date | null;
  last_requal_due: string | null;
  // The "Last requalification" date typed in the item's details (e.g. a vendor requalification before go-live).
  details_requal_on: string | null;
  tracks_cleaning: boolean;
  open_use_id: number | null;
  open_use_product: number | null;
  open_use_batch: string | null;
  open_use_stage: string | null;
  open_use_since: Date | null;
  last_use_end: Date | null;
  last_clean_end: Date | null;
  unverified_cleanings: number;
  open_breakdowns: number;
  // End of the latest repair that asked for re-calibration, when no verified pass followed it (D-25).
  recalibration_due_since: Date | null;
  calibrations_enabled: boolean;
  // Newest calibration (latest version), verified or not.
  cal_result: string | null;
  cal_due: string | null;
  cal_verified: boolean;
  // Newest verified calibration.
  vcal_result: string | null;
  vcal_due: string | null;
  failed_steriliser_tests: string[] | null;
  has_passed_steriliser_test: boolean;
  failed_glove_ports: string[] | null;
  last_cycle_result: string | null;
  // D-50: steriliser test, VHP decontamination and glove tests (validity: D-51).
  has_steriliser_tests: boolean;
  last_steriliser_pass_at: Date | null;
  has_vhp_cycles: boolean;
  last_vhp_pass_at: Date | null;
  last_sip_pass_at: Date | null;
  last_use_product: string | null;
  last_changeover_clean_end: Date | null;
  oldest_glove_test_at: Date | null;
  pressure_out_of_limit: string[] | null;
  today: string;
  now: Date;
}

const DUE_SOON_DAYS = 7;
/** The blocker of a use in progress (D-45: the published status leaves it out; in_use_batch says it). */
export const IN_USE = 'In use: end the current use first.';
/** D-46: the blocker of a use open in TrueBatch (D-47: or TrueBatch Packing). D-49: since TrueBatch 1.6.0 a use ends when
 * the batch is done with the item there (the last stage using it closes, or the batch is approved or terminated). */
export const inTrueBatch = (batch: string, step: string, source: UseSource = 'TrueBatch', holds = false) => holds
  // D-88: a holding tank holding the bulk for packing.
  ? `In use by batch ${batch} in ${source}${step ? ` (${step})` : ''}: the bulk waits in it for packing. It ends when the bulk is all issued to packing and filled, the batch is rejected, or the bulk's hold runs out.`
  : source === QLIMS
  // D-76: a lab instrument use open in LIMS, for an analysis.
  ? `In use by analysis ${batch} in ${source}${step ? ` (${step})` : ''}: it ends when the analysis is done with it in ${source} (every step naming it is signed done, or the analysis is stopped or reviewed).`
  : `In use by batch ${batch} in ${source}${step ? ` (${step})` : ''}: it ends when the batch is done with it in ${source} (its last stage using it closes, or the batch is approved or terminated).`;
export const isInUse = (blocker: string) => blocker === IN_USE || blocker.startsWith('In use by batch ') || blocker.startsWith('In use by analysis ');

// One query for any number of items: the facts status is derived from. The entry scan is limited
// to the requested items (review S4-4).
async function facts(q: Sql | Tx, ids: number[] | null, ctx: StatusContext): Promise<Facts[]> {
  const scope = ids === null ? q`true` : q`e.equipment_id = any(${ids}::bigint[])`;
  // D-46: the end of the last TrueBatch (or TrueBatch Packing) use counts as a use end (a cleaning must follow it).
  const tbEnds = [...(ctx.trueBatch ?? [])].filter(([id, u]) => u.last?.endedAt && (ids === null || ids.includes(id)));
  const rows = await q<Omit<Facts, 'care' | 'qual' | 'hasQual' | 'tb' | 'usesOff' | 'qualDown' | 'antibiotics' | 'mediaFill'>[]>`
    with latest as (
      select e.*,
        exists (select 1 from signatures g where g.object_type = 'entry' and g.object_id = e.id and g.meaning = 'verified') as verified
      from entries e
      where ${scope} and not exists (select 1 from entries x where x.supersedes = e.id)
    ),
    enabled as (
      select distinct on (s.logbook_type) s.logbook_type, (s.settings->>'enabled')::boolean as on
      from logbook_settings s
      join signatures g on g.object_type = 'settings' and g.object_id = s.id and g.meaning = 'approved'
      where s.effective_from <= now()
      order by s.logbook_type, s.version desc
    ),
    uses as (
      -- When the end of use was first recorded; a later correction of the use does not move it (S8 review).
      select distinct on (equipment_id) equipment_id, activity_end as last_use_end,
        (select p.code from products p where p.id = latest.product_id) as last_use_product,
        (select min(x.entered_at) from entries x where x.entry_id = latest.entry_id and x.activity_end is not null) as last_use_entered_at
      from latest where logbook_type = 'equipment_use' and activity_end is not null
      order by equipment_id, activity_end desc
    )
    select q.id::int, q.kind,
      (select max(l.activity_end) from latest l where l.equipment_id = q.id and l.verified and l.logbook_type = 'maintenance'
         and l.data->>'kind' = 'preventive') as last_pm_end,
      (select max(coalesce(l.activity_end, l.activity_start)) from latest l where l.equipment_id = q.id and l.verified
         and l.logbook_type = 'calibration' and l.data->>'result' = 'pass') as last_cal_pass_at,
      (select max(l.activity_start) from latest l where l.equipment_id = q.id and l.logbook_type = 'change_over' and l.activity_end is null) as open_change_over_since,
      rq.at as last_requal_at, rq.due as last_requal_due,
      (select nullif(d.details->>'lastRequalification', '') from equipment_details d where d.equipment_id = q.id
         order by d.version desc limit 1) as details_requal_on,
      -- D-62 (owner, 17 Nov 2026): an instrument (balance, filter integrity tester) is not made dirty by a use: calibration decides.
      q.kind <> 'instrument' and coalesce((select en.on from enabled en
                where en.logbook_type = case when q.kind = 'area' then 'area_cleaning' else 'equipment_cleaning' end), false) as tracks_cleaning,
      coalesce((select en.on from enabled en where en.logbook_type = 'calibration'), false) as calibrations_enabled,
      u.id::int as open_use_id, u.product_id::int as open_use_product, u.batch as open_use_batch,
      u.data->>'stage' as open_use_stage, u.activity_start as open_use_since,
      lu.last_use_end, case when lu.last_use_end = us.last_use_end then us.last_use_product end as last_use_product,
      -- A cleaning counts only if it started after the last use ended (review S4-3). Forms enter whole
      -- minutes, so one in the minute the use ended counts if it was first entered after the use ended (S8).
      -- D-46: the last use is the Logbook's or TrueBatch's, whichever ended later (a TrueBatch end is known when signed).
      (select max(l.activity_end) from latest l where l.equipment_id = q.id and l.verified
         and l.logbook_type in ('equipment_cleaning', 'area_cleaning')
         and (lu.last_use_end is null or l.activity_start >= lu.last_use_end
              or (l.activity_start >= date_trunc('minute', lu.last_use_end)
                  and (select min(x.entered_at) from entries x where x.entry_id = l.entry_id) > lu.last_use_entered_at))) as last_clean_end,
      -- D-67: the same, a product-changeover (or major) cleaning only.
      (select max(l.activity_end) from latest l where l.equipment_id = q.id and l.verified
         and l.logbook_type in ('equipment_cleaning', 'area_cleaning') and l.data->>'cleaningType' in ('product_change', 'major')
         and (lu.last_use_end is null or l.activity_start >= lu.last_use_end
              or (l.activity_start >= date_trunc('minute', lu.last_use_end)
                  and (select min(x.entered_at) from entries x where x.entry_id = l.entry_id) > lu.last_use_entered_at))) as last_changeover_clean_end,
      (select count(*)::int from latest l where l.equipment_id = q.id and not l.verified
         and l.logbook_type in ('equipment_cleaning', 'area_cleaning')) as unverified_cleanings,
      (select count(*)::int from latest l where l.equipment_id = q.id and l.logbook_type = 'maintenance' and l.data->>'kind' = 'breakdown'
         and not exists (select 1 from signatures g where g.object_type = 'entry' and g.object_id = l.id and g.meaning = 'released')) as open_breakdowns,
      (select max(l.activity_end) from latest l where l.equipment_id = q.id and l.logbook_type = 'maintenance'
         and coalesce((l.data->>'recalibrationNeeded')::boolean, false)
         and not exists (select 1 from latest k where k.equipment_id = q.id and k.logbook_type = 'calibration' and k.verified
                         and k.data->>'result' = 'pass' and k.activity_start >= date_trunc('minute', l.activity_end))) as recalibration_due_since,
      c.data->>'result' as cal_result, c.data->>'nextDue' as cal_due, coalesce(c.verified, false) as cal_verified,
      vc.data->>'result' as vcal_result, vc.data->>'nextDue' as vcal_due,
      -- S6: the latest result per steriliser test type and per glove port, the latest cycle, and
      -- the latest reading per pressure point.
      -- A failed steriliser test blocks at once; only a verified pass clears it (review S6-2): per test
      -- type, the latest result, and the latest verified result when the latest is an unverified pass.
      (select array_agg(t.test) from (
         select distinct on (l.data->>'test') l.data->>'test' as test, l.data->>'result' as result, l.verified,
           (select v.data->>'result' from latest v where v.equipment_id = q.id and v.logbook_type = 'steriliser_test'
              and v.data->>'test' = l.data->>'test' and v.verified order by v.activity_start desc limit 1) as verified_result
         from latest l where l.equipment_id = q.id and l.logbook_type = 'steriliser_test'
         order by l.data->>'test', l.activity_start desc) t
       where t.result = 'fail' or (not t.verified and coalesce(t.verified_result, 'none') <> 'pass')) as failed_steriliser_tests,
      exists (select 1 from latest l where l.equipment_id = q.id and l.logbook_type = 'steriliser_test'
              and l.verified and l.data->>'result' = 'pass') as has_passed_steriliser_test,
      (select array_agg(g.port) from (
         select distinct on (l.data->>'port') l.data->>'port' as port, l.data->>'result' as result
         from latest l where l.equipment_id = q.id and l.logbook_type = 'glove_integrity'
         order by l.data->>'port', l.activity_start desc) g where g.result = 'fail') as failed_glove_ports,
      (select l.data->>'result' from latest l where l.equipment_id = q.id and l.logbook_type = 'steriliser_cycle'
         order by l.activity_start desc limit 1) as last_cycle_result,
      -- D-50: the sterile facts.
      exists (select 1 from latest l where l.equipment_id = q.id and l.logbook_type = 'steriliser_test') as has_steriliser_tests,
      (select max(coalesce(l.activity_end, l.activity_start)) from latest l where l.equipment_id = q.id and l.logbook_type = 'steriliser_test'
         and l.verified and l.data->>'result' = 'pass') as last_steriliser_pass_at,
      exists (select 1 from latest l where l.equipment_id = q.id and l.logbook_type = 'steriliser_cycle' and l.data->>'cycleType' = 'vhp') as has_vhp_cycles,
      (select max(coalesce(l.activity_end, l.activity_start)) from latest l where l.equipment_id = q.id and l.logbook_type = 'steriliser_cycle'
         and l.data->>'cycleType' = 'vhp' and l.verified and l.data->>'result' = 'pass') as last_vhp_pass_at,
      -- D-66: the newest verified passed SIP cycle (a BFS machine used as the aseptic barrier).
      (select max(coalesce(l.activity_end, l.activity_start)) from latest l where l.equipment_id = q.id and l.logbook_type = 'steriliser_cycle'
         and l.data->>'cycleType' = 'sip' and l.verified and l.data->>'result' = 'pass') as last_sip_pass_at,
      (select min(g.at) from (
         select distinct on (l.data->>'port') coalesce(l.activity_end, l.activity_start) as at
         from latest l where l.equipment_id = q.id and l.logbook_type = 'glove_integrity'
         order by l.data->>'port', l.activity_start desc) g) as oldest_glove_test_at,
      (select array_agg(p.point) from (
         select distinct on (l.data->>'point') l.data->>'point' as point, (l.data->>'outOfLimit')::boolean as oos
         from latest l where l.equipment_id = q.id and l.logbook_type = 'pressure_reading'
         order by l.data->>'point', l.activity_start desc) p where p.oos) as pressure_out_of_limit,
      -- D-85: the reservation in force now, else the next one (not cancelled).
      (select jsonb_build_object('id', r.id, 'from', r.starts_at, 'until', r.ends_at, 'batch', r.batch, 'by', r.reserved_by_name, 'purpose', r.purpose)
         from reservations r where r.equipment_id = q.id and r.ends_at > now()
           and not exists (select 1 from reservation_cancellations x where x.reservation_id = r.id)
         order by r.starts_at limit 1) as reservation,
      to_char((now() at time zone ${PLANT_TZ})::date, 'YYYY-MM-DD') as today,
      now() as now
    from equipment q
    left join uses us on us.equipment_id = q.id
    left join unnest(${tbEnds.map(([id]) => id)}::bigint[], ${tbEnds.map(([, u]) => u.last!.endedAt!.toISOString())}::timestamptz[]) as tb(id, ended)
      on tb.id = q.id
    left join lateral (
      select v.* from (values (us.last_use_end, us.last_use_entered_at), (tb.ended, tb.ended)) as v(last_use_end, last_use_entered_at)
      where v.last_use_end is not null order by v.last_use_end desc limit 1
    ) lu on true
    left join lateral (
      select l.* from latest l where l.equipment_id = q.id and l.logbook_type = 'equipment_use' and l.activity_end is null
      order by l.activity_start desc limit 1
    ) u on true
    left join lateral (
      select l.* from latest l where l.equipment_id = q.id and l.logbook_type = 'calibration' order by l.activity_start desc limit 1
    ) c on true
    left join lateral (
      select coalesce(l.activity_end, l.activity_start) as at, nullif(l.data->>'nextDue', '') as due from latest l
      where l.equipment_id = q.id and l.logbook_type = 'requalification' and l.verified and l.data->>'outcome' <> 'fail'
      order by coalesce(l.activity_end, l.activity_start) desc limit 1
    ) rq on true
    left join lateral (
      select l.* from latest l where l.equipment_id = q.id and l.logbook_type = 'calibration' and l.verified
      order by l.activity_start desc limit 1
    ) vc on true
    where ${ids === null ? q`true` : q`q.id = any(${ids}::bigint[])`}`;
  const none = { cleanHoldHours: null, dirtyHoldHours: null, cleaningBasis: null, cleaningFrequencyHours: null, pmFrequencyDays: null,
    calibrationFrequencyDays: null, requalificationFrequencyMonths: null, needsCalibration: false, addedAt: new Date(0) };
  return rows.map((r) => ({ ...r, care: ctx.care.get(r.id) ?? none, qual: ctx.qual?.get(r.id) ?? null, hasQual: ctx.qual !== null,
    tb: ctx.trueBatch?.get(r.id) ?? null, usesOff: ctx.usesOff ?? [], qualDown: ctx.qualDown ?? false, antibiotics: ctx.antibiotics ?? new Set(),
    mediaFill: ctx.mediaFill?.get(r.id) ?? null }));
}

export function deriveStatus(f: Facts): EquipmentStatus {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const now = f.now.getTime();
  // LB-08 / D-46: the use in progress, written in the Logbook or open in TrueBatch or TrueBatch Packing (the Logbook's first).
  const tbOpen = f.tb?.open ?? null;
  const inUse: EquipmentStatus['inUse'] = f.open_use_id
    ? { entryId: f.open_use_id, productId: f.open_use_product, batch: f.open_use_batch, stage: f.open_use_stage ?? '', since: f.open_use_since!, source: 'Logbook' }
    : tbOpen ? { entryId: null, productId: null, batch: tbOpen.batchNumber, stage: tbOpen.step, since: tbOpen.startedAt, source: tbOpen.source } : null;
  const tbLast = f.tb?.last;
  const lastTrueBatchUse = tbLast?.endedAt && f.last_use_end && tbLast.endedAt.getTime() === f.last_use_end.getTime()
    ? { batch: tbLast.batchNumber, step: tbLast.step, endedAt: tbLast.endedAt, source: tbLast.source } : null;
  for (const source of f.usesOff) warnings.push(usesOffWarning(source));
  if (f.qualDown) warnings.push(QUAL_DOWN_WARNING);

  // LB-06 / SchM 18.4.3: defective equipment is withdrawn until released.
  if (f.open_breakdowns > 0) blockers.push('Out of service: a breakdown has not been released by QA.');

  // LB-05: calibration status, for items that need calibration. The newest calibration decides:
  // a failed result blocks at once, verified or not; a newer pass awaiting verification falls back
  // to the previous verified one only if that passed and is in date (review S4-1/2).
  let calibrationDue: string | null = null;
  let calState: StatusCode | null = null;
  const dueOk = (due: string | null) => !due || due.slice(0, 10) >= f.today;
  if (f.care.needsCalibration) {
    if (!f.calibrations_enabled) {
      blockers.push('Not calibrated: the calibration logbook is not switched on at this site.');
      calState = 'not_calibrated';
    } else if (f.cal_result === 'fail') {
      blockers.push('Calibration failed: do not use until a passed calibration is verified.');
      calState = 'calibration_failed';
    } else {
      const usable = f.cal_verified ? { result: f.cal_result, due: f.cal_due } : f.vcal_result === 'pass' ? { result: 'pass', due: f.vcal_due } : null;
      if (!f.cal_verified && f.cal_result) warnings.push('A newer calibration is awaiting verification.');
      if (!usable) {
        blockers.push(f.cal_result ? 'Not calibrated: the calibration is awaiting verification.' : 'Not calibrated: no verified calibration on record.');
        calState = 'not_calibrated';
      } else {
        calibrationDue = usable.due ? usable.due.slice(0, 10) : null;
        // D-24: with a calibration frequency in master data, the next calibration is due that long after the last verified
        // pass, or on the date the certificate gives, whichever comes first.
        if (f.care.calibrationFrequencyDays && f.last_cal_pass_at) {
          const byFrequency = addDays(plantDate(f.last_cal_pass_at), f.care.calibrationFrequencyDays);
          if (!calibrationDue || byFrequency < calibrationDue) calibrationDue = byFrequency;
        }
        if (calibrationDue && calibrationDue < f.today) {
          blockers.push(`Calibration overdue since ${plantDay(calibrationDue)}.`);
          calState = 'calibration_overdue';
        } else if (calibrationDue && Date.parse(calibrationDue) - Date.parse(f.today) < DUE_SOON_DAYS * 86_400_000) {
          warnings.push(`Calibration due on ${plantDay(calibrationDue)}.`);
        }
      }
    }
  }

  // D-25: a repair that needs re-calibration blocks use until a verified passed calibration after it.
  // Where the item is not calibrated in this system, it is a warning (review S9).
  if (f.recalibration_due_since) {
    const day = plantDay(f.recalibration_due_since);
    if (f.care.needsCalibration && f.calibrations_enabled) {
      blockers.push(`Re-calibration needed after the repair of ${day}: record and verify a passed calibration.`);
      calState ??= 'not_calibrated';
    } else warnings.push(`The repair of ${day} asked for re-calibration; this item is not calibrated in the logbook.`);
  }

  // S6 (Annex 1): sterile checks.
  const TEST_LABEL: Record<string, string> = { leak: 'leak test', air_removal: 'air-removal (Bowie-Dick) test' };
  for (const test of f.failed_steriliser_tests ?? []) blockers.push(`Steriliser ${TEST_LABEL[test] ?? test} failed or awaiting verification: a verified pass is needed before use.`);
  for (const port of f.failed_glove_ports ?? []) blockers.push(`Glove integrity failed on port ${port}: replace and pass before use.`);
  if (f.last_cycle_result === 'fail') warnings.push('The last sterilisation cycle failed: see its deviation.');
  // D-50 (TrueBatch Injectables plan 3b): a steriliser is fit only with a verified passed test today (fixed: tested every
  // day it is used); an isolator or RABS only with a verified passed decontamination (VHP) and every glove port tested
  // within the days its qualification set in master data (D-51, platform D-38: decontaminationValidDays,
  // gloveTestEveryDays; not set: not fit, never a default). Each applies to an item that keeps that record. Valid
  // through the last plant day.
  const sterile: [SterileDue['kind'], number | null | undefined, Date | null, string, string, string][] = [];
  if (f.has_steriliser_tests) sterile.push(['steriliser_test', 1, f.last_steriliser_pass_at, 'Steriliser test', 'pass a leak or air-removal test', '']);
  // D-65 (owner, 17 Nov 2026): a barrier whose master data sets a decontamination validity or glove test interval is not fit
  // until its first verified pass, not only once a first one was recorded.
  if (f.has_vhp_cycles || f.care.decontaminationValidDays) sterile.push(['decontamination', f.care.decontaminationValidDays, f.last_vhp_pass_at, 'Decontamination (VHP)', 'decontaminate', 'Decontamination valid for (days)']);
  // D-66 (owner, 17 Nov 2026): a BFS machine used as the aseptic barrier (master data sets its SIP validity) is fit only with a
  // verified passed SIP cycle within those days; set only by master data (other items' SIP cycles stay unchecked).
  if (f.care.sipValidDays) sterile.push(['sip', f.care.sipValidDays, f.last_sip_pass_at, 'SIP', 'sterilise in place', 'SIP valid for (days)']);
  if (f.oldest_glove_test_at || f.care.gloveTestEveryDays) sterile.push(['glove_test', f.care.gloveTestEveryDays, f.oldest_glove_test_at, 'Glove test', 'test every glove port', 'Glove test every (days)']);
  let sterileValidUntil: string | null = null;
  let sterileState: StatusCode | null = null;
  const sterileDues: SterileDue[] = [];
  for (const [kind, days, at, what, todo, field] of sterile) {
    if (!days) { blockers.push(`${what}: its validity is not set in master data ("${field}", from the qualification): not fit for use until it is.`); sterileState = 'sterile_expired'; continue; }
    // Never passed: not fit before its first use (D-65). Glove tests need no verification (D-63), so any glove test counts.
    if (!at) { blockers.push(`${what}: no ${kind === 'glove_test' ? 'glove test' : 'verified pass'} on record: ${todo} before first use.`); sterileState = 'sterile_expired'; continue; }
    const until = addDays(plantDate(at), days - 1);
    if (!sterileValidUntil || until < sterileValidUntil) sterileValidUntil = until;
    sterileDues.push({ kind, until, overdue: until < f.today });
    if (until < f.today) { blockers.push(`${what} overdue since ${plantDay(addDays(until, 1))}: ${todo} before use.`); sterileState = 'sterile_expired'; }
  }
  for (const point of f.pressure_out_of_limit ?? []) warnings.push(`Last pressure reading out of limits: ${point}.`);

  // D-84: moved here to another room than master data shows: the Logbook's room counts; master data should follow.
  const room = f.care.room ?? null;
  const movedAt = f.care.movedAt ?? null;
  if (movedAt && f.kind !== 'area' && room !== (f.care.masterRoom ?? null)) {
    warnings.push(`Moved to ${room} on ${plantTime(movedAt)}; master data still shows ${f.care.masterRoom ?? 'no room'}: ask the master data editor to update it.`);
  }
  // D-85: a reservation in force now is a warning (the use for its batch goes on; the Logbook refuses another batch).
  const r = f.reservation;
  const reservation: Reservation | null = r ? { id: r.id, from: new Date(r.from), until: new Date(r.until), batch: r.batch, by: r.by, purpose: r.purpose,
    now: new Date(r.from).getTime() <= now } : null;
  if (reservation?.now) warnings.push(reservationText(reservation));

  // LB-07: cleaning status, where the site tracks cleaning for this kind of item. A frequency-based room is due its
  // cleaning every cleaning_frequency_hours; everything else is cleaned after use, within its dirty hold, and stays clean
  // for its clean hold (master data, D-24).
  let cleanUntil: Date | null = null;
  let dirtyUntil: Date | null = null;
  let due: CleaningDeadline | null = null;
  let cleanState: StatusCode | null = null;
  // D-67: the last use's product: the Logbook use's, or the product of the TrueBatch batch that used it last.
  const lastUseProductCode = f.last_use_product ?? (lastTrueBatchUse ? tbLast?.productCode ?? null : null);
  let onlyProduct: string | null = null;
  const c = f.care;
  const schedule: EquipmentStatus['schedule'] = !f.tracks_cleaning ? null
    : f.kind === 'area' && c.cleaningBasis === 'frequency' && c.cleaningFrequencyHours ? 'frequency' : 'hold';
  if (f.tracks_cleaning && !inUse) {
    // The query only returns cleanings that followed the last use.
    if (!f.last_clean_end) {
      cleanState = 'dirty';
      if (schedule === 'hold' && c.dirtyHoldHours && f.last_use_end) {
        due = deadline('dirty_hold', f.last_use_end, c.dirtyHoldHours, now);
        dirtyUntil = due.at;
        if (due.overdue) cleanState = 'dirty_expired';
      }
      blockers.push(f.unverified_cleanings > 0 ? 'Dirty: the cleaning is awaiting verification.'
        : cleanState === 'dirty_expired' ? `Dirty-hold time expired at ${plantTime(dirtyUntil!)}: the cleaning is late; clean, verify and record why.`
          : 'Dirty: clean and verify before the next use.');
      if (due?.soon) warnings.push(`Dirty hold ends at ${plantTime(due.at)}: clean before then.`);
    } else if (schedule === 'frequency') {
      due = deadline('frequency', f.last_clean_end, c.cleaningFrequencyHours!, now);
      cleanUntil = due.at;
      if (due.overdue) {
        blockers.push(`Cleaning overdue since ${plantTime(due.at)} (every ${c.cleaningFrequencyHours} h): clean and verify.`);
        cleanState = 'cleaning_due';
      } else {
        cleanState = 'clean';
        if (due.soon) warnings.push(`Next cleaning due at ${plantTime(due.at)}.`);
      }
    } else if (c.cleanHoldHours) {
      due = deadline('clean_hold', f.last_clean_end, c.cleanHoldHours, now);
      cleanUntil = due.at;
      if (due.overdue) {
        blockers.push(`Clean-hold time expired at ${plantTime(cleanUntil)}: clean again before use.`);
        cleanState = 'clean_expired';
      } else {
        cleanState = 'clean';
        if (due.soon) warnings.push(`Clean hold ends at ${plantTime(cleanUntil)}: use or clean again before then.`);
      }
    } else cleanState = 'clean';
    // D-67: after an antibiotic, only the same product may follow until a product-changeover cleaning (checked at the next use
    // here; TrueBatch reads only_product).
    if (lastUseProductCode && f.antibiotics.has(lastUseProductCode) && !f.last_changeover_clean_end) {
      onlyProduct = lastUseProductCode;
      warnings.push(`Last used for an antibiotic (${onlyProduct}): only ${onlyProduct} may follow until a product-changeover cleaning.`);
    }
  }

  // Owner 2026-11-12 (slide 4, point 8): preventive maintenance, calibration and requalification dues, from master data's
  // frequencies and the Qualification product. Overdue blocks use.
  const dues: Due[] = [];
  let duesState: StatusCode | null = null;
  if (c.pmFrequencyDays) {
    const from = f.last_pm_end ?? c.addedAt;
    const d = dueOf('pm', addDays(plantDate(from), c.pmFrequencyDays), f.today, `every ${nDays(c.pmFrequencyDays)}`, plantDate(from));
    dues.push(d);
    if (d.overdue) { blockers.push(`Preventive maintenance overdue since ${plantDay(d.due)}: do the PM before use.`); duesState ??= 'pm_overdue'; }
  }
  if (calibrationDue && (c.calibrationFrequencyDays || f.care.needsCalibration)) {
    dues.push(dueOf('calibration', calibrationDue, f.today, c.calibrationFrequencyDays ? `every ${nDays(c.calibrationFrequencyDays)}` : 'per certificate',
      f.last_cal_pass_at ? plantDate(f.last_cal_pass_at) : null));
  }
  // A requalification written in the Logbook gives the due date where the Qualification product has none;
  // without one, the "Last requalification" date in the item's details is the start of the frequency.
  const requalFrom = f.last_requal_at ? plantDate(f.last_requal_at) : f.details_requal_on;
  const requalDue = f.qual?.nextReviewDue ?? f.last_requal_due
    ?? (requalFrom && c.requalificationFrequencyMonths ? addMonths(requalFrom, c.requalificationFrequencyMonths) : null);
  if (requalDue && !f.qual?.nextReviewDue) {
    const d = dueOf('requalification', requalDue, f.today, c.requalificationFrequencyMonths ? `every ${c.requalificationFrequencyMonths} months` : 'per requalification report',
      requalFrom);
    dues.push(d);
    if (d.overdue) { blockers.push(`Requalification overdue since ${plantDay(d.due)}: requalify before use.`); duesState ??= 'requalification_overdue'; }
  }
  if (f.qual) {
    if (f.qual.nextReviewDue) {
      const d = dueOf('requalification', f.qual.nextReviewDue, f.today,
        c.requalificationFrequencyMonths ? `every ${c.requalificationFrequencyMonths} months` : 'per qualification report',
        c.requalificationFrequencyMonths ? addMonths(f.qual.nextReviewDue, -c.requalificationFrequencyMonths) : (f.last_requal_at ? plantDate(f.last_requal_at) : null));
      dues.push(d);
      if (d.overdue) { blockers.push(`Requalification overdue since ${plantDay(d.due)}: requalify before use.`); duesState ??= 'requalification_overdue'; }
    }
    if (f.qual.status === 'not_qualified' || f.qual.status === 'requalification_needed') {
      blockers.push(f.qual.status === 'not_qualified' ? 'Not qualified: see EQUIP.' : 'Requalification needed: see EQUIP.');
      // EQ-2: the badge uses EQUIP's own status words.
      duesState ??= f.qual.status === 'not_qualified' ? 'not_qualified' : 'requalification_needed';
    }
  }

  // D-73 (suite finding S8): a sterile barrier's media fill, from Qualification. A warning only: TrueBatch Injectables refuses
  // aseptic work itself when it failed or is overdue.
  let mediaFill: EquipmentStatus['mediaFill'] = null;
  if (f.mediaFill) {
    const m = f.mediaFill.fill;
    if (!m) warnings.push(`No approved media fill of ${f.mediaFill.line} in Qualification: no aseptic filling on this line until one has passed.`);
    else {
      const overdue = m.nextDue !== null && m.nextDue < f.today;
      mediaFill = { number: m.number, itemCode: m.itemCode, outcome: m.outcome, approvedAt: m.approvedAt, nextDue: m.nextDue, overdue };
      if (m.outcome === 'fail') warnings.push(`The last media fill of ${f.mediaFill.line} failed (Qualification ${m.number}): no aseptic filling on this line until one has passed.`);
      else if (!m.nextDue) warnings.push(`The media fill ${m.number} of ${f.mediaFill.line} has no next date in Qualification.`);
      else if (overdue) warnings.push(`Media fill overdue since ${plantDay(m.nextDue)} (Qualification ${m.number}): no aseptic filling on this line until it is repeated.`);
    }
  }

  // Owner 2026-11-12: one activity at a time; a change over in progress occupies the item like a use.
  if (f.open_change_over_since) blockers.push(`Change over in progress since ${plantTime(f.open_change_over_since)}: end it first.`);
  // LB-08: the item in use shows what is in it.
  if (inUse) blockers.push(inUse.source === 'Logbook' ? IN_USE : inTrueBatch(inUse.batch!, inUse.stage, inUse.source, !!tbOpen?.holds));
  // Cycles are stopped by everything except the cleaning status (review S6-1: including use).
  // D-50: nor by an expired sterile status (the cycle or test is how it is renewed).
  const cycleBlockers = blockers.filter((b) => !/^(Dirty|Clean-hold|Cleaning overdue|Steriliser test|Decontamination \(VHP\)|SIP|Glove test)/.test(b));

  const state: StatusCode = inUse
    ? 'in_use'
    : f.open_change_over_since ? 'in_change_over'
    : f.open_breakdowns > 0 || (f.failed_steriliser_tests?.length ?? 0) > 0 || (f.failed_glove_ports?.length ?? 0) > 0
      ? 'out_of_service'
      : (calState ?? sterileState ?? duesState ?? cleanState ?? 'available');

  // PL-08: an item retired in master data is not for use and nothing is due on it: it is never dirty, due a cleaning or
  // overdue (so never in a dirty, to-clean or due list or count), and its status says it is retired.
  const retired = f.care.active === false;
  return {
    equipmentId: f.id,
    state: retired ? 'retired' : state,
    blockers: retired ? [RETIRED, ...blockers.filter(isInUse)] : blockers,
    cycleBlockers: retired ? [RETIRED] : cycleBlockers,
    warnings: retired ? [] : warnings,
    inUse,
    lastUseEnd: f.last_use_end,
    lastTrueBatchUse,
    hasPassedSterilizerTest: f.has_passed_steriliser_test,
    lastDecontamination: f.last_vhp_pass_at,
    lastGloveTest: f.oldest_glove_test_at,
    sterileValidUntil,
    sterileDues: retired ? [] : sterileDues,
    cleanUntil: retired ? null : cleanUntil,
    calibrationDue,
    schedule: retired ? null : schedule,
    dirtyUntil: retired ? null : dirtyUntil,
    deadline: retired ? null : due,
    dues: retired ? [] : dues,
    qualification: f.qual?.status ?? null,
    lastCleanEnd: f.last_clean_end,
    lastUseProductCode,
    onlyProduct: retired ? null : onlyProduct,
    mediaFill: retired ? null : mediaFill,
    room,
    movedAt,
    reservation,
    changeoverCleaned: f.last_changeover_clean_end !== null,
    checkedAt: f.now,
  };
}

/** D-85: a reservation in words. */
export const reservationText = (r: Pick<Reservation, 'from' | 'until' | 'batch' | 'by' | 'purpose'>) =>
  `Reserved${r.batch ? ` for batch ${r.batch}` : ''} from ${plantTime(r.from)} to ${plantTime(r.until)} by ${r.by}: ${r.purpose}`;

export async function statusOf(q: Sql | Tx, equipmentId: number, ctx: StatusContext): Promise<EquipmentStatus | null> {
  const [f] = await facts(q, [equipmentId], ctx);
  return f ? deriveStatus(f) : null;
}

// In groups: each group's lookups scan only its own entries, not every entry once per item
// (S11: 317 items in one query took over 2 s on the trial server).
const GROUP = 25;

export async function allStatuses(q: Sql | Tx, ctx: StatusContext): Promise<EquipmentStatus[]> {
  const ids = (await q<{ id: number }[]>`select id::int from equipment order by id`).map((r) => r.id);
  // LB-18 (fix round 3 Dec 2026): up to 4 groups at a time on the pool (a transaction runs them one after the other).
  const groups: number[][] = [];
  for (let i = 0; i < ids.length; i += GROUP) groups.push(ids.slice(i, i + GROUP));
  const out: Facts[][] = new Array(groups.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, groups.length) }, async () => {
    while (next < groups.length) { const g = next++; out[g] = await facts(q, groups[g]!, ctx); }
  }));
  return out.flat().map(deriveStatus);
}
