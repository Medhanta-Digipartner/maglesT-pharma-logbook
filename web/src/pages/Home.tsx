import { explain, KIND_WORD, type AbRow } from './explain.js';
import { useEffect, useState, type ReactNode } from 'react';
import { OVERDUE_PAGE, type Overdue } from '../components/Exceptions.js';
import { api, nDays, useOf, daysLeft, DEADLINE_LABEL, plantDay, plantTime, timeLeft, timeText, type Due, type Entry, type Equipment, type EquipmentStatus, type Me } from '../api.js';
import { serverNow } from '../clock.js';
import { SectionHead } from './MachineView.js';
import { DuesExplainer, OnTimeFormula } from '../components/Diagrams.js';
import { CountUp } from '../motion.js';
import { Help } from '../components/Help.js';
import { DUES_HELP, KPI_HELP, ONTIME_HELP, PLANT_HELP } from '../help.js';

// The in-page section links scroll without touching the URL hash (the app keeps its page in the hash).
const jump = (id: string) => (e: { preventDefault: () => void }) => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

// Owner 2026-11-13 (D-41): the home dashboard.
//  1. Compliance: on-time completion of scheduled activities; dues in four columns (cleaning, PM, calibration,
//     requalification; due once 85 % of the allowed time has passed); a graph in four sections (cleaning status,
//     lifecycle management, change over, in use) that zooms into each section.
//  2. Pending review and approval: mine (green normal, yellow getting late) and, for senior people, others' by department.
// D-68: the third part (exceptions and abnormalities from Batchwright's batch records) went with Batchwright.
//  3. D-105: open exceptions and abnormalities, back: from the TrueBatch products and the Historian (server/abnormal.ts).

export interface Item { eq: Equipment; st: EquipmentStatus }
type Tab = 'compliance' | 'review' | 'abnormal';
// D-105: part 3, open exceptions and abnormalities from the TrueBatch products and the Historian (read only).
interface AbData { linked: boolean; days?: number; sources?: string[]; off?: string[]; rows?: AbRow[]; error?: boolean;
  analysis?: { total: number; open: number; critical: number; both: number; bySeverity: { key: string; n: number }[]; byKind: { key: string; n: number }[];
    bySource: { key: string; n: number }[]; byBatch: { key: string; n: number }[]; insights: { level: 'high' | 'medium' | 'info'; text: string }[] } }
interface Compliance { days: number; total: number; onTime: number; percent: number | null;
  byKind: Record<'cleaning' | 'pm' | 'calibration' | 'requalification', { total: number; onTime: number; missed: number; percent: number | null }> }
interface Pending { kind: 'verify' | 'release' | 'approve'; id: number; equipmentId: number | null; code: string; name: string; what: string; by: string;
  byMe: boolean; since: string; ageHours: number; late: boolean; department: string }
interface PendingData { lateAfterHours: number; total: number; forMe: Pending[]; mine: Pending[]; others: Pending[] | null;
  byDepartment: { department: string; normal: number; late: number }[] | null }

// Theme colours (styles.css theme block), so a new theme recolours the graphs too.
const C = { ready: 'var(--ok-fill)', dirty: 'var(--act-cal)', due: 'var(--warn-fill)', over: 'var(--danger-fill)', life: 'var(--act-req)', co: 'var(--act-pm)', use: 'var(--act-use)', grey: 'var(--off)' };
const shortTime = (iso: string) => timeText(iso);
const age = (h: number) => (h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`);

// ---- graph sections ----
type Section = 'cleaning' | 'lifecycle' | 'change_over' | 'in_use';
const SECTIONS: { key: Section; label: string; color: string; note: string }[] = [
  { key: 'cleaning', label: 'Cleaning status', color: C.ready, note: 'clean / ready, dirty, cleaning due and overdue' },
  { key: 'lifecycle', label: 'Lifecycle management', color: C.life, note: 'breakdown, PM, calibration, requalification' },
  { key: 'change_over', label: 'Change over', color: C.co, note: 'change over in progress' },
  { key: 'in_use', label: 'In use', color: C.use, note: 'in use for a batch or analysis, or under repair' },
];
const CAL_BAD = ['calibration_overdue', 'calibration_failed', 'not_calibrated'];
const due = (s: EquipmentStatus, k: Due['kind']) => s.dues.find((d) => d.kind === k);
const lifecycle = (s: EquipmentStatus) => ({
  breakdown: s.state === 'out_of_service',
  pmOver: Boolean(due(s, 'pm')?.overdue), pmDue: Boolean(due(s, 'pm')?.soon),
  calOver: CAL_BAD.includes(s.state) || Boolean(due(s, 'calibration')?.overdue), calDue: Boolean(due(s, 'calibration')?.soon),
  rqOver: Boolean(due(s, 'requalification')?.overdue) || s.qualification === 'not_qualified' || s.qualification === 'requalification_needed' || s.state === 'not_qualified' || s.state === 'requalification_needed',
  rqDue: Boolean(due(s, 'requalification')?.soon),
});
// R13-1: "In use" is one set, counted the same in the status tile and listed in the "In use" panel: an item in use for a
// batch or analysis (a Logbook use or one open in another product) or with a breakdown repair in progress. A repaired item
// sits here, not under Lifecycle, while the repair is open (one section per item).
export type Repairs = Map<number, Entry>;
export const inUseNow = (i: Item, repairs: Repairs) => i.st.state === 'in_use' || Boolean(i.st.inUse) || repairs.has(i.eq.id);
export function sectionOf(i: Item, repairs: Repairs): Section {
  const s = i.st;
  if (inUseNow(i, repairs)) return 'in_use';
  if (s.state === 'in_change_over') return 'change_over';
  if (Object.values(lifecycle(s)).some(Boolean)) return 'lifecycle';
  return 'cleaning';
}
type CleanKey = 'ready' | 'dirty' | 'due' | 'overdue';
function cleanOf(s: EquipmentStatus): CleanKey {
  if (s.deadline?.overdue || ['dirty_expired', 'clean_expired', 'cleaning_due'].includes(s.state)) return 'overdue';
  if (s.deadline?.soon) return 'due';
  if (s.state === 'dirty') return 'dirty';
  return 'ready';
}

function Donut({ parts, center, sub, size = 168, onPick, picked }: { parts: { key: string; color: string; n: number; label: string }[]; center: string; sub: string;
  size?: number; onPick?: (k: string) => void; picked?: string | null }) {
  const total = parts.reduce((a, p) => a + p.n, 0);
  const r = 62, c = 2 * Math.PI * r;
  let off = 0;
  return (
    <svg className="donut" viewBox="0 0 160 160" width={size} height={size} role="img" aria-label={`${center} ${sub}`}>
      <circle cx="80" cy="80" r={r} fill="none" stroke="var(--line)" strokeWidth="20" />
      {total > 0 && parts.filter((p) => p.n > 0).map((p) => {
        const len = (p.n / total) * c;
        const el = (
          <circle key={p.key} cx="80" cy="80" r={r} fill="none" strokeWidth={picked === p.key ? 26 : 20}
            strokeDasharray={`${Math.max(len - 1.5, 0.5)} ${c}`} strokeDashoffset={-off} transform="rotate(-90 80 80)"
            style={{ stroke: p.color, ['--len' as string]: `${Math.max(len - 1.5, 0.5)}` }}
            className={`${onPick ? 'seg clickable' : 'seg'}${picked && picked !== p.key ? ' dim' : ''}`} onClick={onPick ? () => onPick(p.key) : undefined}><title>{p.label}: {p.n}</title></circle>
        );
        off += len;
        return el;
      })}
      <text x="80" y="80" textAnchor="middle" className="donut-big">{center}</text>
      <text x="80" y="100" textAnchor="middle" className="donut-sub">{sub}</text>
    </svg>
  );
}

function Bars({ rows, onPick }: { rows: { key: string; label: string; n: number; color: string; hint?: string }[]; onPick?: (k: string) => void }) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <ul className="bars">
      {rows.map((r) => (
        <li key={r.key}>
          <button className="bar-row" disabled={!onPick || r.n === 0} onClick={() => onPick?.(r.key)}>
            <i className="dot" style={{ background: r.color }} />
            <span className="bar-label">{r.label}{r.hint && <small>{r.hint}</small>}</span>
            <span className="bar-track"><i style={{ width: `${(r.n / max) * 100}%`, background: r.color }} /></span>
            <b>{r.n}</b>
          </button>
        </li>
      ))}
    </ul>
  );
}

function ItemList({ items, onOpen, note }: { items: Item[]; onOpen: (id: number) => void; note: (i: Item) => ReactNode }) {
  if (!items.length) return <p className="all-good"><span aria-hidden="true">✓</span> None.</p>;
  return (
    <div className="mini-list">
      {items.map((i) => (
        <button key={i.eq.id} className="mini-row" onClick={() => onOpen(i.eq.id)}>
          <strong>{i.eq.code}</strong><span className="mini-name">{i.eq.name}</span><span className="mini-note">{note(i)}</span>
        </button>
      ))}
    </div>
  );
}

const SCOPES: { key: string; label: string; test: (e: Equipment) => boolean }[] = [
  { key: 'all', label: 'All', test: () => true },
  { key: 'equipment', label: 'Equipment', test: (e) => (e.group ?? e.kind) === 'equipment' },
  { key: 'system', label: 'Engineering systems', test: (e) => e.group === 'system' },
  { key: 'instrument', label: 'Instruments', test: (e) => e.kind === 'instrument' },
  { key: 'operation', label: 'Operation-based rooms', test: (e) => e.kind === 'area' && e.cleaningBasis !== 'frequency' },
  { key: 'frequency', label: 'Frequency-based rooms', test: (e) => e.kind === 'area' && e.cleaningBasis === 'frequency' },
];

function StatusGraph({ items, repairs, onOpen }: { items: Item[]; repairs: Repairs; onOpen: (id: number) => void }) {
  const [scope, setScope] = useState('all');
  const [zoom, setZoom] = useState<Section | null>(null);
  const [sub, setSub] = useState<string | null>(null);
  const shown = items.filter((i) => SCOPES.find((s) => s.key === scope)!.test(i.eq));
  const count = (k: Section) => shown.filter((i) => sectionOf(i, repairs) === k).length;
  const ready = shown.filter((i) => i.st.blockers.length === 0 && !['in_use', 'in_change_over'].includes(i.st.state)).length;
  const parts = SECTIONS.map((s) => ({ key: s.key, label: s.label, color: s.color, n: count(s.key) }));
  const inZoom = zoom ? shown.filter((i) => sectionOf(i, repairs) === zoom) : [];
  const pick = (k: string) => { setZoom(zoom === k ? null : (k as Section)); setSub(null); };

  // Zoomed detail. Lifecycle counts flags (an item may have more than one), cleaning counts each item once.
  let detail: ReactNode = null;
  if (zoom === 'lifecycle') {
    const L = inZoom.map((i) => ({ i, l: lifecycle(i.st) }));
    const rows = [
      { key: 'breakdown', label: 'Breakdown', n: L.filter((x) => x.l.breakdown).length, color: 'var(--act-brk)' },
      { key: 'pmOver', label: 'PM overdue', n: L.filter((x) => x.l.pmOver).length, color: C.over },
      { key: 'pmDue', label: 'PM due', n: L.filter((x) => x.l.pmDue).length, color: C.due },
      { key: 'calOver', label: 'Calibration overdue / failed', n: L.filter((x) => x.l.calOver).length, color: C.over },
      { key: 'calDue', label: 'Calibration due', n: L.filter((x) => x.l.calDue).length, color: C.due },
      { key: 'rqOver', label: 'Requalification overdue / needed', n: L.filter((x) => x.l.rqOver).length, color: C.over },
      { key: 'rqDue', label: 'Requalification due', n: L.filter((x) => x.l.rqDue).length, color: C.due },
    ];
    const list = sub ? L.filter((x) => x.l[sub as keyof ReturnType<typeof lifecycle>]).map((x) => x.i) : [];
    detail = (
      <div className="zoom">
        <div className="zoom-groups">
          {([['Breakdown', rows.slice(0, 1)], ['Preventive maintenance', rows.slice(1, 3)], ['Calibration', rows.slice(3, 5)], ['Requalification', rows.slice(5, 7)]] as const).map(([t, r]) => (
            <div key={t} className="zoom-card"><h4>{t}</h4><Bars rows={[...r]} onPick={(k) => setSub(sub === k ? null : k)} /></div>
          ))}
        </div>
        {sub && <ItemList items={list} onOpen={onOpen} note={(i) => i.st.blockers[0] ?? i.st.warnings[0] ?? ''} />}
      </div>
    );
  } else if (zoom === 'cleaning') {
    const rows: { key: CleanKey; label: string; n: number; color: string }[] = [
      { key: 'ready', label: 'Clean / ready', n: 0, color: C.ready }, { key: 'dirty', label: 'Needs cleaning', n: 0, color: C.dirty },
      { key: 'due', label: 'Cleaning due', n: 0, color: C.due }, { key: 'overdue', label: 'Cleaning overdue', n: 0, color: C.over },
    ];
    for (const i of inZoom) rows.find((r) => r.key === cleanOf(i.st))!.n++;
    const list = sub ? inZoom.filter((i) => cleanOf(i.st) === sub) : [];
    detail = (
      <div className="zoom">
        <div className="zoom-row">
          <Donut parts={rows} center={String(inZoom.length)} sub="items" size={140} onPick={(k) => setSub(sub === k ? null : k)} picked={sub} />
          <Bars rows={rows} onPick={(k) => setSub(sub === k ? null : k)} />
        </div>
        {sub && <ItemList items={list} onOpen={onOpen} note={(i) => i.st.deadline ? `${DEADLINE_LABEL[i.st.deadline.kind]} ${i.st.deadline.overdue ? 'ran out' : 'ends'} ${shortTime(i.st.deadline.at)}` : (i.st.blockers[0] ?? '')} />}
      </div>
    );
  } else if (zoom) {
    detail = <div className="zoom"><ItemList items={inZoom} onOpen={onOpen} note={(i) => i.st.inUse?.batch ? `${useOf(i.st.inUse.source)} ${i.st.inUse.batch} · since ${shortTime(i.st.inUse.since)}`
      : repairs.has(i.eq.id) ? `Repair (breakdown) · since ${shortTime(repairs.get(i.eq.id)!.activityStart)}` : i.st.warnings[0] ?? ''} /></div>;
  }
  return (
    <section className="dash-panel" aria-label="Status of the plant" id="plant-status">
      <div className="panel-head">
        <SectionHead icon="use" title="Status of the plant" sub="Every item now: select a part of the ring to see which" help={PLANT_HELP.section} />
        <div className="chips" role="tablist">{SCOPES.filter((s) => s.key !== 'system' || scope === 'system' || items.some((i) => i.eq.group === 'system')).map((s) => <Help key={s.key} text={PLANT_HELP.scopes[s.key as keyof typeof PLANT_HELP.scopes]}><button role="tab" aria-selected={scope === s.key} className={scope === s.key ? 'scope-chip on' : 'scope-chip'} onClick={() => { setScope(s.key); setSub(null); }}>{s.label}</button></Help>)}</div>
      </div>
      <div className="graph">
        <Help text={PLANT_HELP.ring}><div className="donut-help"><Donut parts={parts} center={`${shown.length ? Math.round((ready / shown.length) * 100) : 0}%`} sub="ready" onPick={pick} picked={zoom} /></div></Help>
        <div className="section-cards">
          {SECTIONS.map((s) => (
            <Help key={s.key} text={PLANT_HELP.tiles[s.key]}><button className={zoom === s.key ? 'section-card on' : 'section-card'} onClick={() => pick(s.key)} style={{ borderLeftColor: s.color }}>
              <b>{count(s.key)}</b><span>{s.label}</span><small>{s.note}</small>
            </button></Help>
          ))}
        </div>
      </div>
      {zoom && <div className="zoom-head"><h3>{SECTIONS.find((s) => s.key === zoom)!.label}</h3><button className="link dark" onClick={() => { setZoom(null); setSub(null); }}>Close ✕</button></div>}
      {detail}
    </section>
  );
}

// ---- dues in four columns ----
// Owner 2026-11-14: dues divided by equipment, engineering systems (D-42a), instruments and areas (a filter on top,
// groups inside each column); a group longer than 6 folds.
type Group = 'equipment' | 'instrument' | 'area' | 'system';
const KINDS: { key: Group; label: string }[] = [
  { key: 'equipment', label: 'Equipment' }, { key: 'instrument', label: 'Instruments' }, { key: 'area', label: 'Areas' }, { key: 'system', label: 'Engineering systems' }];
const groupOfEq = (e: Equipment): Group => e.group ?? e.kind;
// LEAD redesign (owner, 17 Dec 2026): each due in plain words, a one-line explanation on top, and the columns that have
// nothing due folded into one "nothing due" line (no tall empty boxes).
export const DUE_SHARE = 85;
export function deadlineWords(d: { kind: 'dirty_hold' | 'clean_hold' | 'frequency'; at: string; overdue: boolean }, now?: number): string {
  const t = timeLeft(d.at, now);
  if (d.kind === 'dirty_hold') return d.overdue ? `Should have been cleaned ${t} ago: clean it now` : `Must be cleaned within ${t}`;
  if (d.kind === 'clean_hold') return d.overdue ? `Clean status ran out ${t} ago: clean before use` : `Clean status ends in ${t}: use it or clean again`;
  return d.overdue ? `Scheduled cleaning is ${t} late` : `Scheduled cleaning due in ${t}`;
}
export function dueWords(d: Pick<Due, 'due' | 'overdue'>): string {
  return d.overdue ? `Was due ${plantDay(d.due)}: ${daysLeft(d.due)}` : `Due ${plantDay(d.due)}: ${daysLeft(d.due)}`;
}
function DueColumns({ items, onOpen }: { items: Item[]; onOpen: (id: number) => void }) {
  const [kind, setKind] = useState<'all' | Group>('all');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const cleaning = items.filter((i) => i.st.deadline && (i.st.deadline.overdue || i.st.deadline.soon))
    .map((i) => ({ i, over: i.st.deadline!.overdue, when: i.st.deadline!.at, text: deadlineWords(i.st.deadline!) }));
  const col = (k: Due['kind']) => items.flatMap((i) => i.st.dues.filter((d) => d.kind === k && (d.overdue || d.soon))
    .map((d) => ({ i, over: d.overdue, when: d.due, text: dueWords(d) })));
  const cols = [
    { key: 'cleaning', act: 'cln', title: 'Cleaning', rows: cleaning }, { key: 'pm', act: 'pm', title: 'Preventive maintenance', rows: col('pm') },
    { key: 'cal', act: 'cal', title: 'Calibration', rows: col('calibration') }, { key: 'rq', act: 'req', title: 'Requalification', rows: col('requalification') },
  ];
  const all = cols.flatMap((c) => c.rows);
  const n = (k: string) => all.filter((r) => k === 'all' || groupOfEq(r.i.eq) === k).length;
  // Only the groups that have dues get a chip (a site without engineering systems sees no empty chip).
  const chips = (['all', ...KINDS.map((k) => k.key)] as const).filter((k) => k === 'all' || k === kind || n(k) > 0);
  const shownCols = cols.map((c) => ({ ...c, rows: [...c.rows].filter((r) => kind === 'all' || groupOfEq(r.i.eq) === kind).sort((a, b) => Number(b.over) - Number(a.over) || a.when.localeCompare(b.when)) }));
  const withDues = shownCols.filter((c) => c.rows.length);
  const empty = shownCols.filter((c) => !c.rows.length);
  return (
    <section className="dash-panel" aria-label="Dues" id="dues">
      <div className="panel-head"><SectionHead icon="cal" title="Dues" sub="What to do next, by activity" help={DUES_HELP.section} />
        <div className="chips" role="tablist" aria-label="Dues of">
          {chips.map((k) => (
            <Help key={k} text={DUES_HELP.chip[k]}><button role="tab" aria-selected={kind === k} className={kind === k ? 'scope-chip on' : 'scope-chip'} onClick={() => setKind(k)}>
              {k === 'all' ? 'All' : KINDS.find((x) => x.key === k)!.label} <b className="chip-n">{n(k)}</b></button></Help>))}
        </div></div>
      <p className="dues-explain">Activities coming due soon or already late. An item appears here once {DUE_SHARE}% of its allowed time has passed.
        <span className="dues-legend"><Help text={DUES_HELP.late}><span><i className="l-late" />late</span></Help><Help text={DUES_HELP.soon(DUE_SHARE)}><span><i className="l-soon" />due soon</span></Help></span></p>
      <Help text={DUES_HELP.bar(DUE_SHARE)}><div className="dues-bar-help"><DuesExplainer share={DUE_SHARE} /></div></Help>
      {withDues.length > 0 && (
        <div className="dues-grid">
          {withDues.map((c) => {
            const over = c.rows.filter((r) => r.over).length;
            const groups = KINDS.filter((k) => kind === 'all' || k.key === kind).map((k) => ({ ...k, rows: c.rows.filter((r) => groupOfEq(r.i.eq) === k.key) })).filter((g) => g.rows.length);
            return (
              <div key={c.key} className={`dues-col act-${c.act}`} aria-label={`${c.title} dues`}>
                <div className="dues-col-head"><Help text={DUES_HELP[c.key as 'cleaning' | 'pm' | 'cal' | 'rq']}><h3>{c.title}</h3></Help><span className="count">{c.rows.length}</span>
                  <Help text={DUES_HELP.late}><span className="pill bad" hidden={!over}>{over} late</span></Help><Help text={DUES_HELP.soon(DUE_SHARE)}><span className="pill warn" hidden={c.rows.length - over === 0}>{c.rows.length - over} due soon</span></Help></div>
                {groups.map((g) => (
                  <div key={g.key} className="dues-group">
                    {groups.length > 1 && <h4>{g.label} <span>{g.rows.length}</span></h4>}
                    {(open[`${c.key}-${g.key}`] ? g.rows : g.rows.slice(0, 6)).map((r, i) => (
                      <button key={`${g.key}-${i}`} className={r.over ? 'due-card2 over' : 'due-card2'} onClick={() => onOpen(r.i.eq.id)}>
                        <span className="dc-top"><span className="dc-code">{r.i.eq.code}</span><span className="dc-name" title={r.i.eq.name}>{r.i.eq.name}</span></span>
                        <span className="dc-what">{r.text}</span>
                      </button>
                    ))}
                    {g.rows.length > 6 && <button className="link due-more" onClick={() => setOpen({ ...open, [`${c.key}-${g.key}`]: !open[`${c.key}-${g.key}`] })}>
                      {open[`${c.key}-${g.key}`] ? 'Show fewer' : `Show all ${g.rows.length}`}</button>}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
      {empty.length > 0 && (
        <p className="dues-none">{withDues.length === 0 ? 'Nothing is due:' : 'Nothing due in'} {empty.map((c) => <span key={c.key} className={`ok act-${c.act}`}>{c.title} <span aria-hidden="true">✓</span></span>)}</p>
      )}
    </section>
  );
}

function Gauge({ value, color }: { value: number | null; color: string }) {
  const r = 70, c = Math.PI * r, v = Math.max(0, Math.min(100, value ?? 0));
  return (
    <svg className="gauge" viewBox="0 0 180 110" role="img" aria-label={`${value ?? '—'} %`}>
      <defs><linearGradient id="gauge-g" x1="0" x2="1"><stop offset="0" style={{ stopColor: 'var(--danger-fill)' }} /><stop offset="0.55" style={{ stopColor: 'var(--warn-fill)' }} /><stop offset="1" style={{ stopColor: 'var(--ok-fill)' }} /></linearGradient></defs>
      <path d="M20 95 A70 70 0 0 1 160 95" fill="none" stroke="var(--line)" strokeWidth="16" strokeLinecap="round" />
      <path className="gauge-arc" d="M20 95 A70 70 0 0 1 160 95" fill="none" stroke="url(#gauge-g)" strokeWidth="16" strokeLinecap="round"
        strokeDasharray={`${(v / 100) * c} ${c}`} style={{ ['--len' as string]: `${(v / 100) * c}` }} />
      <text x="90" y="86" textAnchor="middle" className="gauge-big" style={{ fill: color }}>{value === null ? '—' : `${value}%`}</text>
      <text x="90" y="104" textAnchor="middle" className="donut-sub">on time</text>
    </svg>
  );
}

function OnTime({ c }: { c: Compliance | null }) {
  if (!c) return null;
  const rows = [['cleaning', 'Cleaning'], ['pm', 'Preventive maintenance'], ['calibration', 'Calibration'], ['requalification', 'Requalification']] as const;
  const color = (p: number | null) => (p === null ? C.grey : p >= 95 ? C.ready : p >= 85 ? C.due : C.over);
  return (
    <section className="dash-panel" aria-label="On-time completion" id="on-time">
      <div className="panel-head"><SectionHead icon="cln" title="On-time logbook completion" sub={`Scheduled activities done before their deadline and verified, last ${nDays(c.days)}`} help={ONTIME_HELP.section} /></div>
      <div className="ontime">
        <Help text={ONTIME_HELP.gauge}><div className="ontime-big"><Gauge value={c.percent} color={color(c.percent)} /><small>{c.onTime} of {c.total} on time</small></div></Help>
        <div className="ontime-rows">
          {rows.map(([k, label]) => { const r = c.byKind[k]; return (
            <Help key={k} text={ONTIME_HELP.kind[k]}><div className="ontime-row">
              <span>{label}</span>
              <span className="bar-track"><i style={{ width: `${r.percent ?? 0}%`, background: color(r.percent) }} /></span>
              <b>{r.percent === null ? '—' : `${r.percent}%`}</b><small>{r.onTime}/{r.total}{r.missed ? ` · ${r.missed} missed` : ''}</small>
            </div></Help>); })}
        </div>
      </div>
      <OnTimeFormula onTime={c.onTime} total={c.total} percent={c.percent} />
      <p className="formula muted">On time ÷ all that fell due × 100. An activity counts once it is verified (where verification applies). A missed limit counts against it, even if the activity was done later.</p>
    </section>
  );
}

// ---- review and approval ----
function PendingList({ rows, onOpen, empty }: { rows: Pending[]; onOpen: (id: number) => void; empty: string }) {
  if (!rows.length) return <p className="all-good"><span aria-hidden="true">✓</span> {empty}</p>;
  return (
    <div className="pending-list">
      {rows.map((p) => (
        <button key={`${p.kind}-${p.id}`} className={p.late ? 'pending-row late' : 'pending-row'} disabled={p.equipmentId === null} onClick={() => p.equipmentId && onOpen(p.equipmentId)}>
          <span className={p.late ? 'age-dot late' : 'age-dot'} aria-hidden="true" />
          <span className="pending-what"><strong>{p.code}</strong> {p.name}<small>{p.what} · by {p.by} · {p.department}</small></span>
          <span className="pending-age">{age(p.ageHours)}<small>{p.late ? 'getting late' : 'waiting'}</small></span>
        </button>
      ))}
    </div>
  );
}
function Review({ d, onOpen, exceptions, onExceptions }: { d: PendingData | null; onOpen: (id: number) => void; exceptions: number; onExceptions: () => void }) {
  if (!d) return null;
  return (
    <>
      <div className="two-col">
        <section className="dash-panel" aria-label="Waiting for me">
          <div className="panel-head"><h2>Waiting for me</h2><span className="pill">{d.forMe.length}</span></div>
          <p className="muted small">Entries to verify, breakdowns to release, settings to approve{exceptions > 0 && ', missed limits to decide'}.{d.forMe.length > 0 && <> <span className="legend-dot" /> normal · <span className="legend-dot late" /> getting late (over {d.lateAfterHours} h)</>}</p>
          {/* Plant Logbook check 15 Dec 2026: a person who decides exceptions sees the waiting missed limits here too. */}
          {exceptions > 0 && (
            <button className="pending-row late exceptions-row" onClick={onExceptions}>
              <span className="age-dot late" aria-hidden="true" />
              <span className="pending-what"><strong>{exceptions} missed {exceptions === 1 ? 'limit' : 'limits'}</strong> waiting for your decision<small>Close each with a reason and e-signature, or send it to DIVE</small></span>
              <span className="pending-age">Open<small>Exception register</small></span>
            </button>
          )}
          {(exceptions === 0 || d.forMe.length > 0) && <PendingList rows={d.forMe} onOpen={onOpen} empty="Nothing waiting for you." />}
        </section>
        <section className="dash-panel" aria-label="My entries waiting for review">
          <div className="panel-head"><h2>My entries waiting for review</h2><span className="pill">{d.mine.length}</span></div>
          <PendingList rows={d.mine} onOpen={onOpen} empty="None of your entries is waiting." />
        </section>
      </div>
      {d.others && d.byDepartment && (
        <section className="dash-panel" aria-label="Waiting with others">
          <div className="panel-head"><h2>Pending reviews and approvals of others</h2><span className="pill">{d.others.length}</span></div>
          <div className="dept-grid">
            {d.byDepartment.map((x) => (
              <div key={x.department} className="dept-card">
                <h4>{x.department}</h4>
                <div className="dept-bar"><i className="ok" style={{ flex: x.normal }} /><i className="late" style={{ flex: x.late }} /></div>
                <span><b className="ok-t">{x.normal}</b> normal · <b className="late-t">{x.late}</b> getting late</span>
              </div>
            ))}
          </div>
          <PendingList rows={d.others} onOpen={onOpen} empty="Nothing pending with others." />
        </section>
      )}
    </>
  );
}


const KIND_LABEL: Record<string, string> = { reading: 'Reading out of limits', check: 'Failed check', deviation: 'Deviation note', excursion: 'Live excursion',
  spc: 'Outside validated range', finding: 'Historian finding' };
const SEV_COLOR: Record<string, string> = { critical: C.over, major: 'var(--act-brk)', minor: C.due };
const limits = (r: AbRow) => (r.low === null && r.high === null ? '' : `${r.low ?? '–'} to ${r.high ?? '–'}`);
function Abnormal({ d, codeToId, onOpen }: { d: AbData | null; codeToId: (code: string) => number | undefined; onOpen: (id: number) => void }) {
  // D-106: the first 50 rows, then 50 more at a time. D-107: the section is the list only; a row opens its explanation
  // (what happened, why it matters, what to do, its own analysis); a batch opens the batch drawer.
  const [shown, setShown] = useState(50);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [batch, setBatch] = useState<string | null>(null);
  if (!d) return <div className="dash-panel"><div className="skel skel-line w40" /><div className="skel skel-block" /></div>;
  if (d.error) return <section className="dash-panel"><p className="error">The batch records could not be read just now. Try again in a minute.</p></section>;
  if (!d.linked) return <section className="dash-panel"><p className="muted">TrueBatch not linked: no batch records to read on this site.</p></section>;
  const all = d.rows!;
  const rows = [...all].sort((x, y) => Number(y.open) - Number(x.open) || y.at.localeCompare(x.at));
  return (
    <section className="dash-panel" aria-label="Exceptions and abnormalities">
      <div className="panel-head"><h2>Exceptions and abnormalities</h2><span className="pill bad">{rows.length}</span>
        <span className="muted">from {d.sources!.join(', ')} · last {d.days} days and everything still open · select a row for what to do</span></div>
      {d.off!.length > 0 && <p className="error" role="alert">Not reachable just now: {d.off!.join(', ')}. The rest is shown.</p>}
      {rows.length === 0 ? <p className="all-good"><span aria-hidden="true">✓</span> Nothing abnormal.</p> : (
        <div className="table-wrap"><table className="plain-table ab-table">
          <thead><tr><th>Batch</th><th>What</th><th>Value</th><th>Severity</th><th>Status</th><th>Source</th><th>When</th></tr></thead>
          <tbody>{rows.slice(0, shown).map((r) => {
            const on = openKey === r.key;
            return [
              <tr key={r.key} className={`clickable${on ? ' on' : ''}`} aria-expanded={on} onClick={() => setOpenKey(on ? null : r.key)}>
                <td className="nowrap"><strong>{r.batch ?? '—'}</strong>{r.product && <small className="cell-sub">{r.product}</small>}</td>
                <td>{r.what}<small className="cell-sub">{KIND_LABEL[r.kind] ?? r.kind}{r.where ? ` · ${r.where}` : ''}</small></td>
                <td className="nowrap">{r.value !== null ? `${r.value}${r.unit ? ` ${r.unit}` : ''}` : ''}{limits(r) && <small className="cell-sub">limits {limits(r)}</small>}</td>
                <td><span className="sev" style={{ background: SEV_COLOR[r.severity] }}>{r.severity}</span></td>
                <td>{r.open ? 'open' : r.status.split('; ')[0]}</td><td>{r.sources.join(' + ')}</td><td className="nowrap">{shortTime(r.at)}</td></tr>,
              on && <tr key={`${r.key}-x`} className="ab-explain-row"><td colSpan={7}><Explain r={r} all={all} codeToId={codeToId} onOpen={onOpen} onBatch={setBatch} /></td></tr>,
            ];
          })}</tbody>
        </table></div>
      )}
      {rows.length > shown && <p className="show-more"><button onClick={() => setShown(shown + 50)}>Show more ({rows.length - shown} more)</button></p>}
      {batch && <BatchDrawer number={batch} codeToId={codeToId} onClose={() => setBatch(null)} onOpen={(id) => { setBatch(null); onOpen(id); }} />}
    </section>
  );
}

function Explain({ r, all, codeToId, onOpen, onBatch }: { r: AbRow; all: AbRow[]; codeToId: (code: string) => number | undefined; onOpen: (id: number) => void; onBatch?: (b: string) => void }) {
  const x = explain(r, all, shortTime);
  const item = r.where ? codeToId(r.where) : undefined;
  return (
    <div className="ab-explain">
      <h3>{x.problem}</h3>
      <dl>
        <dt>What happened</dt><dd>{x.happened}</dd>
        <dt>Why it matters</dt><dd>{x.why}</dd>
        <dt>What to do</dt><dd>{x.todo}</dd>
        {x.analysis.length > 0 && <><dt>Analysis</dt><dd><ul className="plain">{x.analysis.map((a) => <li key={a}>{a}</li>)}</ul></dd></>}
      </dl>
      <div className="actions">
        {r.batch && onBatch && <button className="primary" onClick={() => onBatch(r.batch!)}>Open batch {r.batch}</button>}
        {item !== undefined && <button onClick={() => onOpen(item)}>Open {r.where} logbook</button>}
      </div>
      <p className="muted small">Advice only. The batch record and the Historian are the evidence; decisions are recorded there and in Deviations.</p>
    </div>
  );
}

interface BatchData { number: string; batch: { productCode: string; status: string; source: string; inProduction: boolean } | null; rows: AbRow[]; off: string[];
  deviations: { number: string; status: string; title: string | null }[] | null;
  logbook: { id: number; equipmentId: number; code: string; name: string; what: string; start: string; end: string | null; by: string }[];
  summary: { total: number; open: number; critical: number; byKind: { key: string; n: number }[] } }
function BatchDrawer({ number, codeToId, onClose, onOpen }: { number: string; codeToId: (code: string) => number | undefined; onClose: () => void; onOpen: (id: number) => void }) {
  const [d, setD] = useState<BatchData | null>(null);
  const [error, setError] = useState('');
  const [openKey, setOpenKey] = useState<string | null>(null);
  useEffect(() => { void api<BatchData>('GET', `/api/dashboard/batches/${encodeURIComponent(number)}`).then(setD).catch(() => setError('This batch could not be read just now.')); }, [number]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  return (
    <div className="drawer-wrap" role="dialog" aria-modal="true" aria-label={`Batch ${number}`} onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <div><h2>Batch {number}</h2>{d?.batch && <p className="muted">{d.batch.productCode} · {d.batch.status.toLowerCase().replaceAll('_', ' ')} · {d.batch.source}</p>}</div>
          <button onClick={onClose}>Close</button>
        </header>
        {error && <p className="error">{error}</p>}
        {!d ? !error && <div className="skel skel-block" aria-label="Loading" /> : <>
          <h3>Summary</h3>
          <p>{d.summary.total ? <>{d.summary.total} problem(s) in the last 30 days: {d.summary.byKind.map((k) => `${k.n} ${KIND_WORD[k.key] ?? k.key}`).join(', ')}. {d.summary.open} still open{d.summary.critical ? `, ${d.summary.critical} critical` : ''}.</> : 'No problems in the last 30 days.'}
            {d.deviations && d.deviations.length > 0 ? ` Deviations naming this batch: ${d.deviations.length}.` : d.deviations ? ' No deviation names this batch.' : ''}
            {d.summary.open ? ' Close the open items before the batch is reviewed for release.' : ''}</p>
          {d.off.length > 0 && <p className="error">Not reachable just now: {d.off.join(', ')}.</p>}
          <h3>Problems (batch record and Historian)</h3>
          {!d.rows.length ? <p className="muted">None.</p> : <ul className="plain drawer-list">{d.rows.map((r) => {
            const on = openKey === r.key;
            return <li key={r.key}><button className="drawer-item" aria-expanded={on} onClick={() => setOpenKey(on ? null : r.key)}>
              <span className="sev" style={{ background: SEV_COLOR[r.severity] }}>{r.severity}</span> {r.what} <span className="muted">· {KIND_LABEL[r.kind] ?? r.kind} · {r.sources.join(' + ')} · {shortTime(r.at)}</span></button>
              {on && <Explain r={r} all={d.rows} codeToId={codeToId} onOpen={onOpen} />}</li>;
          })}</ul>}
          <h3>Deviations</h3>
          {d.deviations === null ? <p className="muted">Deviations not linked.</p> : !d.deviations.length ? <p className="muted">None names this batch.</p>
            : <div className="drawer-devs">{d.deviations.map((x) => <span key={x.number} className="dev-chip"><strong>{x.number}</strong> · {x.status}{x.title ? ` · ${x.title}` : ''}</span>)}</div>}
          <h3>Logbook entries for this batch</h3>
          {!d.logbook.length ? <p className="muted">None.</p> : <div className="table-wrap"><table className="plain-table">
            <thead><tr><th>Item</th><th>Activity</th><th>From</th><th>To</th><th>By</th></tr></thead>
            <tbody>{d.logbook.map((e) => <tr key={e.id} className="clickable" onClick={() => onOpen(e.equipmentId)}><td className="nowrap"><strong>{e.code}</strong><small className="cell-sub">{e.name}</small></td>
              <td>{e.what}</td><td className="nowrap">{shortTime(e.start)}</td><td className="nowrap">{e.end ? shortTime(e.end) : '—'}</td><td>{e.by}</td></tr>)}</tbody>
          </table></div>}
        </>}
      </aside>
    </div>
  );
}

export function Home({ me, onOpen, onExceptions }: { me: Me; onOpen: (equipmentId: number) => void; onExceptions: () => void }) {
  const [tab, setTab] = useState<Tab>('compliance');
  const [equipment, setEquipment] = useState<Equipment[]>([]);
  const [statuses, setStatuses] = useState<EquipmentStatus[]>([]);
  const [open, setOpen] = useState<Entry[]>([]);
  const [compliance, setCompliance] = useState<Compliance | null>(null);
  const [pending, setPending] = useState<PendingData | null>(null);
  const [raised, setRaised] = useState<Overdue | null>(null);
  const [abnormal, setAbnormal] = useState<AbData | null>(null);
  const [updated, setUpdated] = useState<string | null>(null);

  // Owner 2026-11-14 (speed): every read starts at once and each part shows as soon as its data is in; until the plant
  // status is in, placeholders are shown, never a false "Nothing due" or "—".
  const [ready, setReady] = useState(false);
  const load = async (background = false) => {
    const get = <T,>(u: string) => api<T>('GET', u, undefined, background);
    const main = Promise.all([get<EquipmentStatus[]>('/api/equipment/status'), get<Equipment[]>('/api/equipment'), get<Entry[]>('/api/entries/open')])
      .then(([s, e, o]) => { setStatuses(s); setEquipment(e); setOpen(o); setReady(true); });
    const rest = [
      get<Compliance>('/api/dashboard/compliance').then(setCompliance).catch(() => setCompliance(null)),
      get<PendingData>('/api/dashboard/pending').then(setPending).catch(() => setPending(null)),
      get<Overdue>(`/api/overdue?show=waiting&limit=${OVERDUE_PAGE}`).then(setRaised).catch(() => setRaised(null)),
      get<AbData>('/api/dashboard/exceptions').then(setAbnormal).catch(() => setAbnormal({ linked: true, error: true })),
    ];
    await Promise.all([main, ...rest]);
    setUpdated(serverNow().toISOString());
  };
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(true).catch(() => {}), 60_000);
    return () => clearInterval(timer);
  }, []);

  const byId = new Map(equipment.map((e) => [e.id, e]));
  // PL-08: retired items are left out of every list and count (never dirty or due a cleaning).
  const items: Item[] = statuses.flatMap((st) => { const eq = byId.get(st.equipmentId); return eq?.active && st.state !== 'retired' ? [{ eq, st }] : []; });
  const inProgress = open.filter((e) => e.inProgress);
  // J-8 / R13-1: the "In use" panel lists exactly the items the status tile counts as "In use" (inUseNow): uses for a batch
  // or analysis, in the Logbook or open in another product (TrueBatch, QLIMS, which have no Logbook entry), and breakdown
  // repairs in progress. A change over in progress has its own tile.
  const repairs: Repairs = new Map(inProgress.filter((e) => e.logbookType === 'maintenance').map((e) => [e.equipmentId, e]));
  // Plant time (IST), not the browser's zone: a browser elsewhere still greets by the plant's clock.
  const hour = Number(serverNow().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }));
  const pct = compliance?.percent;
  const tabs: { key: Tab; title: string; value: string; sub: string; tone: string; loading?: boolean }[] = [
    { key: 'compliance', title: 'Compliance', value: pct === null || pct === undefined ? '—' : `${pct}%`, sub: 'on-time logbook completion', loading: compliance === null && !updated, tone: pct === null || pct === undefined ? '' : pct >= 95 ? 'ok' : pct >= 85 ? 'warn' : 'bad' },
    { key: 'review', title: 'Workflow', value: String(pending ? pending.forMe.length + (raised?.mayDecide ? raised.waiting : 0) : '—'), sub: `waiting for me${pending?.others ? ` · ${pending.total} pending in the plant` : ''}`, loading: pending === null && !updated, tone: pending?.forMe.some((p) => p.late) || (raised?.mayDecide && raised.waiting > 0) ? 'warn' : 'info' },
    { key: 'abnormal', title: 'Open exceptions and abnormalities', value: abnormal?.analysis ? String(abnormal.analysis.total) : '—',
      sub: abnormal && !abnormal.linked && !abnormal.error ? 'TrueBatch not linked' : abnormal?.analysis ? `${abnormal.analysis.open} open · ${abnormal.analysis.critical} critical · last ${abnormal.days} days` : 'from the batch records and live data',
      loading: abnormal === null && !updated, tone: abnormal?.analysis ? (abnormal.analysis.critical || abnormal.analysis.open ? 'bad' : abnormal.analysis.total ? 'warn' : 'ok') : '' },
  ];

  return (
    <>
      <div className="home-head">
        <div>
          <h1>Logbook analytics</h1>
          <p className="greeting">Good {hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'}, {me.fullName.split(' (')[0]}. Here is how the plant stands right now.</p>
        </div>
        {updated && <span className="updated">Updated {plantTime(updated)}</span>}
      </div>
      <div className="part-tabs" role="tablist">
        {tabs.map((t) => (
          <Help key={t.key} text={KPI_HELP[t.key]}><button role="tab" aria-selected={tab === t.key} className={`part-tab ${t.tone} ${tab === t.key ? 'on' : ''}`} onClick={() => setTab(t.key)}>
            <span className="pt-title">{t.title}</span>{t.loading ? <b className="skel skel-num" aria-label="Loading" /> : <b><CountUp text={t.value} /></b>}<span className="pt-sub">{t.sub}</span>
          </button></Help>
        ))}
      </div>

      {tab === 'compliance' && !ready && (
        <div className="skel-page" aria-label="Loading the plant status">
          <div className="dash-panel"><div className="skel skel-line w40" /><div className="skel skel-block" /></div>
          <div className="dash-panel"><div className="skel skel-line w30" /><div className="skel-cols">{[0, 1, 2, 3].map((i) => <div key={i} className="skel skel-col" />)}</div></div>
          <div className="dash-panel"><div className="skel skel-line w30" /><div className="skel skel-block tall" /></div>
        </div>
      )}
      {tab === 'compliance' && ready && (
        <>
          <nav className="sec-nav" aria-label="On this page"><span>On this page</span><a href="#dues" onClick={jump('dues')}>Dues</a>
            <a href="#on-time" onClick={jump('on-time')}>On-time completion</a><a href="#plant-status" onClick={jump('plant-status')}>Status of the plant</a></nav>
          <DueColumns items={items} onOpen={onOpen} />
          <OnTime c={compliance} />
          <StatusGraph items={items} repairs={repairs} onOpen={onOpen} />
          {/* LEAD redesign (17 Dec 2026): the missed limits are on their own page (Exception register); the "In use" list went:
              the status graph above shows what is in use. */}
        </>
      )}
      {tab === 'abnormal' && <Abnormal d={abnormal} codeToId={(c) => equipment.find((e) => e.code === c)?.id} onOpen={onOpen} />}
      {tab === 'review' && <Review d={pending} onOpen={onOpen} exceptions={raised?.mayDecide ? raised.waiting : 0} onExceptions={onExceptions} />}
    </>
  );
}
