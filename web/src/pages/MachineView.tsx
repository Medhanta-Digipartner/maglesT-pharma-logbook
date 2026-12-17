import { useEffect, useState, type ReactNode } from 'react';
import {
  api, daysLeft, joinParts, MEANING_LABEL, nDays, plantDay, plantTime, STATE_LABEL, timeLeft, TYPE_LABEL, UNSIGNED_OLDER, unsignedOlder, useOf,
  sterileLines, mediaFillLine, type Due, type Entry, type Equipment, type EquipmentStatus,
} from '../api.js';
import { valueLabel } from '../../../server/labels.js';
import { dayText } from '../../../server/dates.js';
import { serverNowMs } from '../clock.js';
import { reservationLine } from '../components/Reservations.js';
import { remainingLine, STATUS_TEXT, WearChart, type Rec, type Watch } from './Maintenance.js';
import { Help, InfoTip } from '../components/Help.js';
import { MACHINE_HELP, TIMELINE_HELP } from '../help.js';

// LEAD redesign (owner, 17 Dec 2026, approved mock-up "machine page"): one item's page as a hero card with its status,
// a row of health cards (cleaning, maintenance, requalification, breakdowns, calibration), a "What happened" timeline in
// place of the wide entries table, and a side panel (machine health, calibration, details). Every capability of the old
// table stays on each entry card (actions) or in its details (all fields, signatures, versions).

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'off';

const PLANT_TZ = 'Asia/Kolkata';
/** The plant day (YYYY-MM-DD) of a moment. */
export const plantDayOf = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: PLANT_TZ });
/** The plant clock time of a moment, 24-hour ("17:05"). */
export const clockOf = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { timeZone: PLANT_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hoursText = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.floor(h / 24)} days${h % 24 ? ` ${h % 24} h` : ''}`;
};
const clamp = (v: number) => Math.max(0, Math.min(1, v));

// ---------------------------------------------------------------- section heads and activity colours

/** One colour per activity (theme: --act-*), used on health cards, timeline dots, chips and dues. */
export type Act = 'use' | 'cln' | 'pm' | 'req' | 'brk' | 'cal' | 'other';
export function actOf(e: Pick<Entry, 'logbookType' | 'data'>): Act {
  if (e.logbookType === 'calibration') return 'cal';
  if (e.logbookType === 'requalification') return 'req';
  const g = groupOf(e);
  return g === 'use' ? 'use' : g === 'cleaning' ? 'cln' : g === 'breakdown' ? 'brk' : g === 'maintenance' ? 'pm' : 'other';
}
const HEAD_ICON: Record<string, string> = { use: '▶', cln: '✦', pm: '✚', req: '◆', brk: '!', cal: '◎', other: '•', health: '♥', info: 'i', list: '≡', cycle: '↻' };
const HEAD_ACT: Record<string, Act> = { use: 'use', cln: 'cln', pm: 'pm', req: 'req', brk: 'brk', cal: 'cal', health: 'pm', info: 'other', list: 'use', cycle: 'cln', other: 'other' };
/** A section header: an icon in the activity colour, a title and one plain line. */
export function SectionHead({ icon, title, sub, right, help }: { icon: keyof typeof HEAD_ICON | string; title: string; sub?: string; right?: ReactNode; help?: string }) {
  return (
    <div className="mp-card-head">
      <div className="sec-head">
        <span className={`sec-icon act-${HEAD_ACT[icon] ?? 'other'}`} aria-hidden="true">{HEAD_ICON[icon] ?? '•'}</span>
        <div>{help ? <div className="sec-title"><Help text={help} noTab><h2>{title}</h2></Help><InfoTip text={help} /></div> : <h2>{title}</h2>}{sub && <p className="mp-sub">{sub}</p>}</div>
      </div>
      {right}
    </div>
  );
}

// ---------------------------------------------------------------- hero status

/** The big status pill: the item's state in the status chip's own words, with a plain hint. */
export function heroState(s: EquipmentStatus): { text: string; tone: Tone; until: string | null } {
  const [label, cls] = STATE_LABEL[s.state] ?? [s.state, 'chip-warn'];
  const tone: Tone = cls === 'chip-ok' ? 'ok' : cls === 'chip-bad' ? 'bad' : cls === 'chip-info' ? 'info' : cls === 'chip-off' ? 'off' : 'warn';
  const ready = s.blockers.length === 0;
  const hint = (s.state === 'clean' || s.state === 'available') ? (ready ? ' · ready to use' : ' · not ready')
    : s.state === 'dirty' ? ' · before the next use'
    : s.state === 'out_of_service' ? ' · breakdown' : '';
  let until: string | null = null;
  if (s.inUse) until = `${useOf(s.inUse.source) === 'analysis' ? 'Analysis' : 'Batch'} ${s.inUse.batch ?? ''}${s.inUse.stage ? ` · ${s.inUse.stage}` : ''}${s.inUse.source !== 'Logbook' ? ` · in ${s.inUse.source}` : ''} since ${plantTime(s.inUse.since)}`;
  else if (s.cleanUntil && ready) until = `Stays clean until ${plantTime(s.cleanUntil)}`;
  else if (s.deadline && !s.deadline.overdue) until = s.deadline.kind === 'dirty_hold' ? `Clean by ${plantTime(s.deadline.at)}` : s.deadline.kind === 'frequency' ? `Next cleaning due ${plantTime(s.deadline.at)}` : `Clean until ${plantTime(s.deadline.at)}`;
  return { text: `${label}${hint}`, tone: !ready && tone === 'ok' ? 'warn' : tone, until };
}

// ---------------------------------------------------------------- health cards

export interface Health { key: string; label: string; pill: string; tone: Tone; value: string; sub: string; progress: number | null }
const CARD_ACT: Record<string, Act> = { cleaning: 'cln', pm: 'pm', requalification: 'req', breakdowns: 'brk', calibration: 'cal' };

const due = (s: EquipmentStatus, k: Due['kind']) => s.dues.find((d) => d.kind === k);
const blocker = (s: EquipmentStatus, re: RegExp) => s.blockers.find((b) => re.test(b));
const CLEAN_BAD = /^(Dirty|Clean-hold|Cleaning overdue)/;
const CAL_BAD = /^(Calibration|Not calibrated|Re-calibration)/;
const RQ_BAD = /^(Not qualified|Requalification needed)/;
const isCleaning = (e: Pick<Entry, 'logbookType'>) => e.logbookType === 'equipment_cleaning' || e.logbookType === 'area_cleaning';
export const isBreakdown = (e: Pick<Entry, 'logbookType' | 'data'>) => e.logbookType === 'maintenance' && e.data.kind === 'breakdown';
const when = (e: Pick<Entry, 'activityStart' | 'activityEnd'>) => e.activityEnd ?? e.activityStart;
const signer = (e: Entry, meaning: string) => e.signatures.find((g) => g.meaning === meaning && g.valid);

/** A date-based schedule (PM, calibration, requalification) as a card. */
function dateCard(key: string, label: string, d: Due | undefined, everyDays: number | null, everyText: string | null, bad: string | undefined, noneSub: string): Health {
  if (bad) return { key, label, pill: 'Not OK', tone: 'bad', value: d ? `Was due ${plantDay(d.due)}` : 'Not OK', sub: bad, progress: 1 };
  if (!d && !everyText) return { key, label, pill: 'Not needed', tone: 'off', value: '—', sub: noneSub, progress: null };
  if (!d) return { key, label, pill: 'No record', tone: 'warn', value: 'Not recorded yet', sub: `${everyText}: no ${label.toLowerCase()} recorded yet`, progress: null };
  const left = Math.round((Date.parse(d.due) - Date.parse(new Date(serverNowMs()).toLocaleDateString('en-CA', { timeZone: PLANT_TZ }))) / 86_400_000);
  const progress = everyDays ? clamp(1 - left / everyDays) : null;
  const tone: Tone = d.overdue ? 'bad' : d.soon ? 'warn' : 'ok';
  return { key, label, pill: d.overdue ? 'Overdue' : d.soon ? 'Due soon' : 'OK', tone, value: d.overdue ? `Was due ${plantDay(d.due)}` : `Next ${plantDay(d.due)}`,
    sub: joinParts([daysLeft(d.due), d.frequency]), progress };
}

/** The five health cards of an item, from its status, master data and Logbook entries. */
export function healthCards(eq: Equipment, s: EquipmentStatus, entries: Entry[], now = serverNowMs()): Health[] {
  const out: Health[] = [];
  // Cleaning.
  const lastClean = entries.filter((e) => isCleaning(e) && !e.inProgress).sort((a, b) => when(b).localeCompare(when(a)))[0];
  const cleanedLine = lastClean ? `Cleaned ${plantDay(when(lastClean))} by ${signer(lastClean, 'performed')?.printedName ?? lastClean.enteredBy}${signer(lastClean, 'verified') ? ' · verified' : lastClean.awaitingVerification ? ' · waiting for verification' : ''}` : '';
  const dl = s.deadline;
  const dlProgress = dl && dl.hours ? clamp(1 - (Date.parse(dl.at) - now) / (dl.hours * 3_600_000)) : null;
  const cleanBad = blocker(s, CLEAN_BAD);
  const noCleaning = !dl && !eq.cleanHoldHours && !eq.dirtyHoldHours && !eq.cleaningFrequencyHours && !lastClean && !cleanBad && s.state !== 'dirty';
  if (s.state === 'retired') out.push({ key: 'cleaning', label: 'Cleaning', pill: 'Retired', tone: 'off', value: '—', sub: 'Not active: nothing is due', progress: null });
  else if (noCleaning) out.push({ key: 'cleaning', label: 'Cleaning', pill: 'Not needed', tone: 'off', value: '—', sub: 'No cleaning schedule for this item', progress: null });
  else if (cleanBad) out.push({ key: 'cleaning', label: 'Cleaning', pill: 'Not OK', tone: 'bad', value: STATE_LABEL[s.state]?.[0] ?? 'Not clean', sub: cleanBad, progress: 1 });
  else if (s.state === 'dirty') out.push({ key: 'cleaning', label: 'Cleaning', pill: dl?.soon ? 'Due soon' : 'Needs cleaning', tone: 'warn', value: 'Needs cleaning',
    sub: dl ? `Clean within ${timeLeft(dl.at, now)} (by ${plantTime(dl.at)})` : 'Clean before the next use', progress: dlProgress });
  else if (s.state === 'in_use' || s.inUse) out.push({ key: 'cleaning', label: 'Cleaning', pill: 'In use', tone: 'info', value: 'In use', sub: cleanedLine || 'Clean it after this use', progress: dlProgress });
  else out.push({ key: 'cleaning', label: 'Cleaning', pill: dl?.soon ? 'Due soon' : 'OK', tone: dl?.soon ? 'warn' : 'ok', value: 'Clean',
    sub: cleanedLine || (dl ? `${dl.kind === 'frequency' ? 'Next cleaning due' : 'Clean until'} ${plantTime(dl.at)}` : 'Clean'), progress: dlProgress });
  // Maintenance (PM).
  out.push(dateCard('pm', 'Maintenance', due(s, 'pm'), eq.pmFrequencyDays, eq.pmFrequencyDays ? `Every ${nDays(eq.pmFrequencyDays)}` : null, undefined, 'No maintenance schedule for this item'));
  // Requalification.
  const rqMonths = eq.requalificationFrequencyMonths;
  out.push(dateCard('requalification', 'Requalification', due(s, 'requalification'), rqMonths ? rqMonths * 30.4 : null, rqMonths ? `Every ${rqMonths} months` : null,
    blocker(s, RQ_BAD), 'No requalification schedule for this item'));
  // Breakdowns.
  const bds = entries.filter(isBreakdown).sort((a, b) => b.activityStart.localeCompare(a.activityStart));
  const year = new Date(now).toLocaleDateString('en-CA', { timeZone: PLANT_TZ }).slice(0, 4);
  const thisYear = bds.filter((e) => plantDayOf(e.activityStart).startsWith(year)).length;
  const open = bds.filter((e) => e.inProgress || !signer(e, 'released')).length;
  const out_ = s.state === 'out_of_service' || Boolean(blocker(s, /^Out of service/));
  const last = bds[0];
  out.push({ key: 'breakdowns', label: 'Breakdowns', pill: out_ ? 'Open' : open ? `${open} not released` : 'None open', tone: out_ ? 'bad' : open ? 'warn' : 'off',
    value: `${thisYear} this year`,
    sub: last ? `Last: ${plantDay(last.activityStart)}${last.inProgress ? ', repair in progress' : last.activityEnd ? `, fixed in ${hoursText(Date.parse(last.activityEnd) - Date.parse(last.activityStart))}` : ''}` : 'No breakdown recorded',
    progress: null });
  // Calibration.
  const calEvery = eq.calibrationFrequencyDays;
  const calNeeded = Boolean(calEvery) || eq.needsCalibration || eq.kind === 'instrument';
  out.push(dateCard('calibration', 'Calibration', due(s, 'calibration'), calEvery, calNeeded ? (calEvery ? `Every ${nDays(calEvery)}` : 'Calibrated') : null,
    blocker(s, CAL_BAD), eq.kind === 'area' ? 'No calibration for a room' : 'No calibration for this item'));
  return out;
}

const pillHelp = (pill: string) => MACHINE_HELP.pill[pill] ?? (/not released$/.test(pill) ? MACHINE_HELP.pillNotReleased : '');
export function HealthRow({ cards }: { cards: Health[] }) {
  return (
    <div className="mp-health" role="group" aria-label="Health">
      {cards.map((c) => (
        <Help key={c.key} text={MACHINE_HELP.card[c.key]}><section className={`mp-hcard tone-${c.tone} act-${CARD_ACT[c.key] ?? 'other'}`} aria-label={c.label}>
          <div className="mp-hhead"><span>{c.label}</span><Help text={pillHelp(c.pill)}><span className={`mp-pill tone-${c.tone}`}>{c.pill}</span></Help></div>
          <b className="mp-hval">{c.value}</b>
          <span className="mp-hsub">{c.sub}</span>
          <span className="mp-track" aria-hidden="true"><i style={{ width: `${Math.round((c.progress ?? 0) * 100)}%` }} /></span>
        </section></Help>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- timeline

export type Group = 'use' | 'cleaning' | 'maintenance' | 'breakdown' | 'other';
export const GROUP_LABEL: Record<Group, string> = { use: 'Use', cleaning: 'Cleaning', maintenance: 'Maintenance', breakdown: 'Breakdowns', other: 'Other' };
export function groupOf(e: Pick<Entry, 'logbookType' | 'data'>): Group {
  if (e.logbookType === 'equipment_use' || e.logbookType === 'change_over') return 'use';
  if (isCleaning(e)) return 'cleaning';
  if (isBreakdown(e)) return 'breakdown';
  if (e.logbookType === 'maintenance' || e.logbookType === 'calibration' || e.logbookType === 'requalification') return 'maintenance';
  return 'other';
}
const ICON: Record<Group, string> = { use: '▶', cleaning: '✦', maintenance: '✚', breakdown: '!', other: '•' };

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const cut = (t: string, n = 70) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);
const label = (field: string, v: unknown) => valueLabel(field, v) ?? str(v);

/** A plain title for an entry ("Batch to batch cleaning", "Used for batch B-1", "Breakdown: motor trips"). */
export function entryTitle(e: Pick<Entry, 'logbookType' | 'data' | 'batch' | 'inProgress'>): string {
  const d = e.data;
  switch (e.logbookType) {
    case 'equipment_use': return e.batch ? (e.inProgress ? `In use for batch ${e.batch}` : `Used for batch ${e.batch}`) : (e.inProgress ? 'In use' : 'Used');
    case 'equipment_cleaning': case 'area_cleaning': {
      const t = label('cleaningType', d.cleaningType);
      return t ? `${t} cleaning` : 'Cleaned';
    }
    case 'change_over': return str(d.toBatch) ? `Change over to batch ${str(d.toBatch)}` : 'Change over';
    case 'maintenance': {
      if (d.kind === 'breakdown') return str(d.description) ? `Breakdown: ${cut(str(d.description))}` : 'Breakdown';
      if (d.kind === 'preventive') return 'Preventive maintenance';
      return d.kind === 'repair' ? 'Repair' : 'Maintenance';
    }
    case 'calibration': return `Calibration${str(d.result) ? ` · ${label('result', d.result)}` : ''}`;
    case 'requalification': return joinParts([`Requalification${str(d.stage) ? ` ${label('stage', d.stage)}` : ''}`, label('outcome', d.outcome)]);
    case 'steriliser_cycle': return joinParts([`${label('cycleType', d.cycleType) || 'Sterilisation'} cycle${str(d.cycleId) ? ` ${str(d.cycleId)}` : ''}`, label('result', d.result)]);
    case 'steriliser_test': return joinParts([label('test', d.test) || 'Steriliser test', label('result', d.result)]);
    case 'glove_integrity': return joinParts(['Glove integrity test', label('result', d.result)]);
    case 'pressure_reading': return joinParts(['Pressure reading', str(d.point), str(d.value)]);
    case 'room_move': return str(d.toRoom) ? `Moved to ${str(d.toRoom)}` : 'Moved to another room';
    case 'general_log': { const t = str(d.description) || str(d.notes) || str(d.remarks) || str(d.comment); return t ? cut(t) : 'General log'; }
    default: return TYPE_LABEL[e.logbookType] ?? e.logbookType;
  }
}

/** One detail line: product and batch, how long, the key fields and who recorded it. */
export function entryLine(e: Entry, productName: (id: number | null) => string): string {
  const d = e.data;
  const dur = e.activityEnd && e.activityEnd !== e.activityStart ? hoursText(Date.parse(e.activityEnd) - Date.parse(e.activityStart)) : '';
  const parts: string[] = [];
  if (e.logbookType !== 'equipment_use' && e.batch) parts.push(`batch ${e.batch}`);
  parts.push(productName(e.productId));
  switch (e.logbookType) {
    case 'equipment_use': if (dur) parts.push(`used ${dur}`); break;
    case 'equipment_cleaning': case 'area_cleaning': parts.push(str(d.agent) && `agent ${str(d.agent)}`, str(d.disinfectantLot) && `lot ${str(d.disinfectantLot)}`, dur && `took ${dur}`); break;
    case 'change_over': parts.push(str(d.fromBatch) && `from batch ${str(d.fromBatch)}`, dur && `took ${dur}`); break;
    case 'maintenance': parts.push(label('failureCategory', d.failureCategory), cut(str(d.workDone), 60), dur && `${d.kind === 'breakdown' ? 'down' : 'took'} ${dur}`); break;
    case 'calibration': parts.push(str(d.certificateRef) && `certificate ${str(d.certificateRef)}`, str(d.nextDue) && `next due ${plantDay(str(d.nextDue).slice(0, 10))}`); break;
    case 'requalification': parts.push(str(d.protocolNumber) && `protocol ${str(d.protocolNumber)}`); break;
    case 'room_move': parts.push(str(d.fromRoom) && `from ${str(d.fromRoom)}`, cut(str(d.reason), 60)); break;
    default: break;
  }
  parts.push(`by ${e.enteredBy}`);
  return joinParts(parts);
}

export interface Step { text: string; state: 'done' | 'now' | 'run'; help?: string }
/** The entry's way through recording, verifying and (a breakdown) release, in words. */
export function entrySteps(e: Entry): Step[] {
  const performed = signer(e, 'performed');
  const steps: Step[] = [{ text: performed ? `Recorded and signed by ${performed.printedName}` : 'Recorded', state: 'done', help: TIMELINE_HELP.recorded }];
  if (e.inProgress) { steps.push({ text: 'In progress', state: 'run', help: TIMELINE_HELP.inProgress }); return steps; }
  const verified = signer(e, 'verified');
  if (verified) steps.push({ text: `Verified by ${verified.printedName}, ${plantTime(verified.signedAt)}`, state: 'done', help: TIMELINE_HELP.verified });
  else if (e.awaitingVerification) steps.push({ text: 'Waiting for a senior to verify', state: 'now', help: TIMELINE_HELP.waiting });
  if (isBreakdown(e)) {
    const released = signer(e, 'released');
    if (released) steps.push({ text: `Released to service by ${released.printedName}, ${plantTime(released.signedAt)}`, state: 'done', help: TIMELINE_HELP.released });
    else if (verified) steps.push({ text: 'Waiting for release to service', state: 'now', help: TIMELINE_HELP.waitingRelease });
  }
  return steps;
}

export function Steps({ steps }: { steps: Step[] }) {
  return (
    <div className="mp-steps">
      {steps.map((s, i) => (
        <span key={i} className="mp-step-wrap">
          {i > 0 && <i className={`mp-step-line ${s.state === 'done' ? 'done' : ''}`} aria-hidden="true" />}
          <Help text={s.help}><span className={`mp-step ${s.state}`}><b aria-hidden="true">{s.state === 'done' ? '✓' : ''}</b>{s.text}</span></Help>
        </span>
      ))}
    </div>
  );
}

/** The day heading: "Today · 17 Dec 2026", "Yesterday · …", "Mon · 15 Dec 2026". */
export function dayHeading(day: string, now = serverNowMs()): string {
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: PLANT_TZ });
  const yesterday = new Date(now - 86_400_000).toLocaleDateString('en-CA', { timeZone: PLANT_TZ });
  const name = day === today ? 'Today' : day === yesterday ? 'Yesterday' : new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
  return `${name} · ${dayText(day)}`;
}

export const TIMELINE_PAGE = 20;

export function Timeline({ entries, productName, actions, details }: {
  entries: Entry[];
  productName: (id: number | null) => string;
  /** The buttons an entry offers (end use, verify, correct, versions, …), the same rules as before. */
  actions: (e: Entry) => ReactNode;
  /** Everything recorded on the entry: fields, signatures, voice notes, correction. */
  details: (e: Entry) => ReactNode;
}) {
  const [group, setGroup] = useState<Group | 'all'>('all');
  const [limit, setLimit] = useState(TIMELINE_PAGE);
  useEffect(() => setLimit(TIMELINE_PAGE), [group]);
  const counts = new Map<Group, number>();
  for (const e of entries) counts.set(groupOf(e), (counts.get(groupOf(e)) ?? 0) + 1);
  const chips = (['all', 'use', 'cleaning', 'maintenance', 'breakdown', 'other'] as const).filter((g) => g === 'all' || g === group || (counts.get(g) ?? 0) > 0);
  // Newest first by the activity's start (the order of the old table), so an open use stays on top.
  const list = entries.filter((e) => group === 'all' || groupOf(e) === group).sort((a, b) => b.activityStart.localeCompare(a.activityStart) || b.id - a.id);
  const shown = list.slice(0, limit);
  const days: { day: string; items: Entry[] }[] = [];
  for (const e of shown) {
    const d = plantDayOf(e.activityStart);
    if (days.at(-1)?.day !== d) days.push({ day: d, items: [] });
    days.at(-1)!.items.push(e);
  }
  return (
    <section className="mp-card mp-timeline" aria-label="What happened">
      <SectionHead icon="list" title="What happened" sub="Every entry, who did it and who checked it" help={MACHINE_HELP.tabs.log} right={
        <div className="mp-chips" role="group" aria-label="Show">
          {chips.map((g) => (
            <Help key={g} text={TIMELINE_HELP.filter}><button type="button" aria-pressed={group === g} className={`mp-chip chip-${g}${group === g ? ' on' : ''}`} onClick={() => setGroup(g)}>
              {g === 'all' ? 'All' : GROUP_LABEL[g]} <span className="mp-chip-n">{g === 'all' ? entries.length : counts.get(g) ?? 0}</span>
            </button></Help>
          ))}
        </div>} />
      <p className="mp-note">Entries made in the Logbook. Uses recorded in TrueBatch and other products, master data changes, reviews and missed limits are on
        the History card tab.</p>
      {list.length === 0 && <p className="mp-empty">{entries.length ? 'No entry of this kind.' : 'No entries in the Logbook for this item yet.'}</p>}
      {days.map((d) => (
        <div key={d.day} className="mp-day">
          <h3 className="mp-day-head">{dayHeading(d.day)}</h3>
          <ol className="mp-events">
            {d.items.map((e) => {
              const g = groupOf(e);
              const endsOther = e.activityEnd && plantDayOf(e.activityEnd) !== d.day;
              const invalid = e.signatures.some((s) => !s.valid);
              const acts = actions(e);
              return (
                <li key={e.id} className={`mp-ev g-${g} act-${actOf(e)}${e.awaitingVerification ? ' waiting' : ''}`}>
                  <span className="mp-ev-time">{clockOf(e.activityStart)}{e.activityEnd && e.activityEnd !== e.activityStart && <small>to {endsOther ? plantTime(e.activityEnd) : clockOf(e.activityEnd)}</small>}</span>
                  <span className="mp-ev-dot" aria-hidden="true">{ICON[g]}</span>
                  <article className="tl-card" aria-label={`${TYPE_LABEL[e.logbookType] ?? e.logbookType}, ${plantTime(e.activityStart)}`}>
                    <header className="tl-head">
                      <b className="tl-title">{entryTitle(e)}</b>
                      <span className="tl-tags">
                        {e.inProgress && <Help text={TIMELINE_HELP.inProgress}><span className="mp-pill tone-info">In progress</span></Help>}
                        {e.late && <Help text={`${TIMELINE_HELP.late}${e.lateReason ? ` Reason: ${e.lateReason}` : ''}`}><span className="mp-pill tone-warn">Late entry</span></Help>}
                        {e.change === 'corrected' && <Help text={TIMELINE_HELP.corrected}><span className="mp-pill tone-off">Corrected · version {e.version}</span></Help>}
                        {invalid && <Help text={TIMELINE_HELP.invalid}><span className="mp-pill tone-bad">Signature invalid</span></Help>}
                        <span className="tl-type">{TYPE_LABEL[e.logbookType] ?? e.logbookType}</span>
                      </span>
                    </header>
                    <p className="tl-line">{entryLine(e, productName)}</p>
                    {unsignedOlder(e) ? <p className="tl-line muted">{UNSIGNED_OLDER}</p> : <Steps steps={entrySteps(e)} />}
                    {acts && <div className="tl-actions">{acts}</div>}
                    <details className="tl-more">
                      <Help text={TIMELINE_HELP.details}><summary>Details and signatures</summary></Help>
                      {details(e)}
                    </details>
                  </article>
                </li>
              );
            })}
          </ol>
        </div>
      ))}
      {list.length > limit && <button type="button" className="mp-older" onClick={() => setLimit(limit + TIMELINE_PAGE)}>Show older entries ({list.length - limit}) →</button>}
    </section>
  );
}

/** The signatures of an entry, each with its meaning, name, time and training check. */
export function SignatureList({ e }: { e: Entry }) {
  if (!e.signatures.length) return null;
  return (
    <ul className="tl-sigs">
      {e.signatures.map((s, i) => (
        <li key={i}>
          <b>{MEANING_LABEL[s.meaning] ?? s.meaning}: {s.printedName}, {plantTime(s.signedAt)}</b>
          {!s.valid && <span className="chip chip-bad"> invalid</span>}
          {s.training && <span className={s.trainingTyped ? 'reason' : 'muted'}> · {s.training}</span>}
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- side panel

interface MachineData { mode: string; historianOff: string | null; items: Rec[]; watches: Watch[]; tags: unknown[] }
const WATCH_TONE: Record<string, Tone> = { normal: 'ok', watch: 'warn', warn: 'bad', alarm: 'bad', sensor_suspect: 'warn', insufficient_data: 'off' };
const PRIO_TONE: Record<string, Tone> = { urgent: 'bad', high: 'bad', medium: 'warn', low: 'ok' };

/** Machine health (predictive maintenance and machine data) in short, with the way to the full tab. */
export function MachineHealthCard({ equipment, onOpen }: { equipment: Equipment; onOpen: () => void }) {
  const [r, setR] = useState<MachineData | null | undefined>(undefined);
  useEffect(() => {
    void api<MachineData>('GET', `/api/maintenance/machine/${equipment.id}`)
      .then((d) => setR({ ...d, items: d.items.filter((x) => x.source !== 'calibration') }), () => setR(null));
  }, [equipment.id]);
  if (r === undefined) return <section className="mp-card" aria-label="Machine health"><SectionHead icon="health" title="Machine health" /><div className="skel skel-block" /></section>;
  if (r === null) return null;
  const watch = r.watches.find((w) => w.result) ?? r.watches[0];
  const tones = [...r.watches.map((w) => WATCH_TONE[w.result?.status ?? ''] ?? 'off'), ...r.items.map((x) => PRIO_TONE[x.priority] ?? 'warn')];
  const tone: Tone = tones.includes('bad') ? 'bad' : tones.includes('warn') ? 'warn' : tones.includes('ok') ? 'ok' : r.items.length || r.watches.length || r.tags.length ? 'ok' : 'off';
  const pill = tone === 'bad' ? 'Act soon' : tone === 'warn' ? 'Watch' : tone === 'ok' ? 'Good' : 'No data';
  return (
    <section className="mp-card" aria-label="Machine health">
      <SectionHead icon="health" title="Machine health" sub="Predictive maintenance in short" help={MACHINE_HELP.machineHealth} right={<Help text={MACHINE_HELP.machineHealthPill}><span className={`mp-pill tone-${tone}`}>{pill}</span></Help>} />
      {r.historianOff && <p className="error">{r.historianOff}</p>}
      {watch && (
        <div className="mp-watch">
          <p className="mp-sub">{watch.tag}{watch.unit ? ` (${watch.unit})` : ''} · {watch.modeName}{watch.result ? ` · ${STATUS_TEXT[watch.result.status] ?? watch.result.status}` : ''}</p>
          {watch.result && <WearChart w={watch.result} unit={watch.unit} />}
          <p className="mp-small">{remainingLine(watch.result)}</p>
        </div>
      )}
      {r.items.length > 0 ? (
        <ul className="mp-recs">
          {r.items.slice(0, 3).map((x) => (
            <li key={x.ref}><span className={`mp-dot tone-${PRIO_TONE[x.priority] ?? 'warn'}`} aria-hidden="true" /><span><b>{x.modeName}</b><small>{x.action} · by {plantDay(x.dueDate)}</small></span></li>
          ))}
          {r.items.length > 3 && <li className="mp-small">and {r.items.length - 3} more</li>}
        </ul>
      ) : <p className="mp-small">{r.watches.length ? 'No open maintenance recommendation.' : 'No warning signs: no open maintenance recommendation for this machine.'}</p>}
      {r.tags.length > 0 && <p className="mp-small">Live machine values: {r.tags.length} {r.tags.length === 1 ? 'tag' : 'tags'}.</p>}
      <button type="button" className="mp-link" onClick={onOpen}>See predictive maintenance →</button>
    </section>
  );
}

interface CalSummary { drift: { pctOfTolerance: number | null; daysToOot: number | null; ootDate: string | null; nextDue: string | null; confidence: string; points: number };
  watches: { result: { status: string } | null }[]; proposals: { status: string }[]; calibrations: unknown[] }

/** Predictive calibration in short, with the way to the full tab. */
export function CalibrationCard({ equipment, onOpen }: { equipment: Equipment; onOpen: () => void }) {
  const [r, setR] = useState<CalSummary | null | undefined>(undefined);
  useEffect(() => { void api<CalSummary>('GET', `/api/calibration/${equipment.id}`).then(setR, () => setR(null)); }, [equipment.id]);
  if (r === null) return null;
  if (r === undefined) return <section className="mp-card" aria-label="Calibration health"><SectionHead icon="cal" title="Calibration health" /><div className="skel skel-block" /></section>;
  const d = r.drift;
  const alert = r.watches.some((w) => w.result?.status === 'alert');
  const early = d.ootDate && d.nextDue && d.ootDate < d.nextDue;
  const tone: Tone = alert ? 'bad' : early || r.watches.some((w) => w.result?.status === 'watch') ? 'warn' : r.calibrations.length ? 'ok' : 'off';
  const pending = r.proposals.filter((p) => p.status === 'open').length;
  return (
    <section className="mp-card" aria-label="Calibration health">
      <SectionHead icon="cal" title="Calibration health" sub="Predictive calibration in short" help={MACHINE_HELP.calHealth} right={<Help text={MACHINE_HELP.calHealthPill}><span className={`mp-pill tone-${tone}`}>{tone === 'bad' ? 'Alert' : tone === 'warn' ? 'Check' : tone === 'ok' ? 'Good' : 'No data'}</span></Help>} />
      <p className="mp-small">{d.pctOfTolerance !== null ? `About ${Math.round(d.pctOfTolerance)}% of the tolerance used today.` : r.calibrations.length ? 'Not enough as-found errors yet for a drift estimate.' : 'No calibration recorded yet.'}
        {d.ootDate ? ` Out of tolerance expected around ${plantDay(d.ootDate)}${early ? ', before the next calibration is due' : ''}.` : ''}</p>
      {pending > 0 && <p className="mp-small">{pending} interval {pending === 1 ? 'proposal waits' : 'proposals wait'} for QA.</p>}
      <button type="button" className="mp-link" onClick={onOpen}>See predictive calibration →</button>
    </section>
  );
}

export function DetailsCard({ equipment: e, status, lastBatchText, lastProduct, onPrint }: { equipment: Equipment; status: EquipmentStatus | null; lastBatchText: string | null;
  lastProduct: string; onPrint: (() => void) | null }) {
  const rows: [string, ReactNode][] = [];
  if (e.cleanHoldHours) rows.push(['Clean status lasts', `${e.cleanHoldHours} h after cleaning`]);
  if (e.dirtyHoldHours) rows.push(['Must be cleaned within', `${e.dirtyHoldHours} h after use`]);
  if (e.kind === 'area' && e.cleaningBasis === 'frequency') rows.push(['Cleaned', e.cleaningFrequencyHours ? `every ${e.cleaningFrequencyHours} h` : 'on a schedule']);
  if (lastBatchText) rows.push(['Last batch', lastBatchText]);
  if (lastProduct) rows.push(['Last product', lastProduct]);
  rows.push(['Room', `${status?.room ?? e.location ?? '—'}${status?.movedAt ? ` (moved ${plantDay(status.movedAt)})` : ''}`]);
  if (e.make || e.model) rows.push(['Make / model', `${e.make ?? ''} ${e.model ?? ''}`.trim()]);
  if (e.serial) rows.push(['Serial number', e.serial]);
  if (status) for (const l of sterileLines(status)) rows.push(['Sterile check', l]);
  const mf = status ? mediaFillLine(status) : null;
  if (mf) rows.push(['Media fill', mf.replace(/^Media fill: /, '')]);
  if (status?.reservation) rows.push([status.reservation.now ? 'Reserved now' : 'Next reservation', reservationLine(status.reservation, '').replace(/^[:\s]+/, '')]);
  if (onPrint) rows.push(['QR label', <button key="qr" type="button" className="mp-link inline" onClick={onPrint}>Print label</button>]);
  return (
    <section className="mp-card" aria-label="Details">
      <SectionHead icon="info" title="Details" sub="Cleaning limits, last batch, room and label" help={MACHINE_HELP.details} />
      <dl className="mp-kv">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </section>
  );
}

/** The schedules from master data, in words. */
export function SchedulesCard({ equipment: e }: { equipment: Equipment }) {
  const rows: [string, string][] = [
    ['Cleaning', e.kind === 'area' && e.cleaningBasis === 'frequency' ? (e.cleaningFrequencyHours ? `every ${e.cleaningFrequencyHours} h` : 'on a schedule')
      : [e.dirtyHoldHours ? `within ${e.dirtyHoldHours} h after use` : '', e.cleanHoldHours ? `stays clean ${e.cleanHoldHours} h` : ''].filter(Boolean).join(' · ') || 'Not needed'],
    ['Preventive maintenance', e.pmFrequencyDays ? `every ${nDays(e.pmFrequencyDays)}` : 'Not needed'],
    ['Calibration', e.calibrationFrequencyDays ? `every ${nDays(e.calibrationFrequencyDays)}` : e.needsCalibration || e.kind === 'instrument' ? 'calibrated, no fixed interval' : 'Not needed'],
    ['Requalification', e.requalificationFrequencyMonths ? `every ${e.requalificationFrequencyMonths} months` : 'Not needed'],
  ];
  return (
    <section className="mp-card" aria-label="Schedules">
      <SectionHead icon="cycle" title="Schedules" sub="From master data: how often each activity falls due" help={MACHINE_HELP.schedules} />
      <dl className="mp-kv">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </section>
  );
}

/** The last few entries in one line each, with the way to the full timeline. */
export function LatestCard({ entries, onAll }: { entries: Entry[]; onAll: () => void }) {
  const last = [...entries].sort((a, b) => b.activityStart.localeCompare(a.activityStart)).slice(0, 4);
  return (
    <section className="mp-card" aria-label="Latest">
      <SectionHead icon="list" title="Latest" sub="The last entries in the Logbook" help={MACHINE_HELP.latest} />
      {last.length === 0 ? <p className="mp-empty">No entries in the Logbook for this item yet.</p> : (
        <ul className="latest">
          {last.map((e) => (
            <li key={e.id} className={`act-${actOf(e)}`}>
              <span className="latest-dot" aria-hidden="true" />
              <span><b>{entryTitle(e)}</b><small>{plantTime(e.activityStart)} · {e.enteredBy}{e.awaitingVerification ? ' · waiting for verification' : ''}</small></span>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="mp-link" onClick={onAll}>See everything that happened →</button>
    </section>
  );
}
