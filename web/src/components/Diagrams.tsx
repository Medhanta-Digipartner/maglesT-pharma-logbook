import type { Entry, Equipment, EquipmentStatus } from '../api.js';
import { STATE_LABEL } from '../api.js';
import { serverNowMs } from '../clock.js';
import { groupOf } from '../pages/MachineView.js';
import { useReveal } from '../motion.js';
import { Help } from './Help.js';
import { MACHINE_HELP, ONTIME_HELP } from '../help.js';

// LEAD redesign (owner, 17 Dec 2026): small pictures that explain the screens, drawn from the real data. Each is an SVG
// with a viewBox (it scales), role="img" and a plain-words label. Colours come from the theme (styles.css, .dg-*).

// ---------------------------------------------------------------- a) the cleaning cycle of an item

type Step = 'clean' | 'use' | 'dirty' | 'cleaning' | 'verify' | 'released';
const STEP_LABEL: Record<Step, string> = { clean: 'Clean', use: 'In use', dirty: 'Needs cleaning', cleaning: 'Cleaning', verify: 'Verified', released: 'Released' };
const STEP_ACT: Record<Step, string> = { clean: 'ok', use: 'use', dirty: 'cal', cleaning: 'cln', verify: 'pm', released: 'ok' };

/** Where the item is in its cleaning cycle, and the caption under the marker; null step = outside the cycle now. */
export function cycleStep(e: Pick<Equipment, 'kind' | 'cleaningBasis'>, s: EquipmentStatus, entries: Entry[]): { steps: Step[]; at: Step | null; caption: string } {
  const frequency = e.kind === 'area' && e.cleaningBasis === 'frequency';
  const steps: Step[] = frequency ? ['clean', 'cleaning', 'verify', 'released'] : ['clean', 'use', 'dirty', 'cleaning', 'verify', 'released'];
  const lastCleaning = entries.filter((x) => groupOf(x) === 'cleaning').sort((a, b) => b.activityStart.localeCompare(a.activityStart))[0];
  const running = s.inUse?.entryId != null ? entries.find((x) => x.id === s.inUse!.entryId) : undefined;
  if (s.state === 'in_use' || s.state === 'in_change_over') {
    if (running && groupOf(running) === 'cleaning') return { steps, at: 'cleaning', caption: 'Being cleaned now' };
    return frequency ? { steps, at: 'clean', caption: 'In use' } : { steps, at: 'use', caption: 'In use now: clean it after use' };
  }
  if (['dirty', 'dirty_expired', 'clean_expired'].includes(s.state)) return frequency ? { steps, at: 'cleaning', caption: 'Cleaning is due' } : { steps, at: 'dirty', caption: 'Needs cleaning before the next use' };
  if (s.state === 'cleaning_due') return { steps, at: frequency ? 'cleaning' : 'dirty', caption: 'Cleaning is overdue' };
  if (s.state === 'clean' || s.state === 'available') {
    if (lastCleaning?.awaitingVerification) return { steps, at: 'verify', caption: 'Cleaned: waiting for a senior to verify' };
    return { steps, at: 'clean', caption: 'Clean and released: ready to use' };
  }
  return { steps, at: null, caption: `Outside the cleaning cycle now: ${STATE_LABEL[s.state]?.[0] ?? s.state}` };
}

export const hasCleaningCycle = (e: Pick<Equipment, 'kind' | 'cleaningBasis' | 'dirtyHoldHours' | 'cleanHoldHours' | 'cleaningFrequencyHours'>) =>
  Boolean(e.dirtyHoldHours || e.cleanHoldHours || (e.kind === 'area' && e.cleaningBasis === 'frequency'));

export function MachineCycle({ equipment, status, entries }: { equipment: Equipment; status: EquipmentStatus; entries: Entry[] }) {
  const ref = useReveal<SVGSVGElement>();
  if (!hasCleaningCycle(equipment)) return null;
  const { steps, at, caption } = cycleStep(equipment, status, entries);
  const W = 600, step = W / steps.length, cy = 58;
  return (
    <figure className="dg dg-cycle">
      <svg ref={ref} viewBox={`0 0 ${W} 132`} role="img" aria-label={`Cleaning cycle: ${steps.map((x) => STEP_LABEL[x]).join(', then ')}. You are here: ${at ? STEP_LABEL[at] : 'outside the cycle'}. ${caption}.`}>
        <defs><marker id="dg-cyc-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" className="dg-arrowhead" /></marker></defs>
        {steps.slice(0, -1).map((x, i) => (
          <line key={`l${x}`} className="dg-arrow draw" pathLength={1} x1={step * i + step / 2 + 28} y1={cy} x2={step * (i + 1) + step / 2 - 30} y2={cy} markerEnd="url(#dg-cyc-arrow)" style={{ ['--d' as string]: `${i * 90}ms` }} />
        ))}
        <path className="dg-arrow dg-return fade" d={`M${W - step / 2} ${cy + 30} C ${W - step / 2} 124, ${step / 2} 124, ${step / 2} ${cy + 32}`} markerEnd="url(#dg-cyc-arrow)" style={{ ['--d' as string]: `${steps.length * 90}ms` }} />
        {steps.map((x, i) => {
          const cx = step * i + step / 2, on = x === at;
          return (
            <Help key={x} text={MACHINE_HELP.cycle[x]}><g className={`dg-node act-${STEP_ACT[x]}${on ? ' on' : ''}`} role="img" aria-label={`Step ${i + 1}: ${STEP_LABEL[x]}${on ? ', you are here' : ''}`}>
              {on && <circle className="dg-here-ring" cx={cx} cy={cy} r="34" />}
              <circle cx={cx} cy={cy} r="26" className="dg-node-disc" />
              <text x={cx} y={cy + 5} textAnchor="middle" className="dg-node-num">{i + 1}</text>
              <text x={cx} y={cy - 38} textAnchor="middle" className="dg-node-label">{STEP_LABEL[x]}</text>
              {on && <text x={cx} y={cy + 48} textAnchor="middle" className="dg-here">You are here</text>}
            </g></Help>
          );
        })}
      </svg>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------- b) cleaning time bars

const hText = (h: number) => (Math.abs(h) < 1 ? `${Math.max(1, Math.round(Math.abs(h) * 60))} min` : Math.abs(h) < 48 ? `${Math.round(Math.abs(h) * 10) / 10} h` : `${Math.round(Math.abs(h) / 24)} days`);

function TimeBar({ kind, title, used, total, note, act, help }: { kind: string; title: string; used: number | null; total: number; note: string; act: 'cln' | 'cal'; help: string }) {
  const ref = useReveal<SVGSVGElement>();
  const share = used === null ? 0 : Math.max(0, Math.min(1, used / total));
  const over = used !== null && used > total;
  const W = 600;
  return (
    <Help text={help}><div className={`dg-timebar act-${act}${over ? ' over' : ''}`} data-kind={kind}>
      <div className="dg-tb-head"><b>{title}</b><span>{note}</span></div>
      <svg ref={ref} viewBox={`0 0 ${W} 34`} role="img" aria-label={`${title}. ${note}`} preserveAspectRatio="none">
        <rect x="0" y="10" width={W} height="14" rx="7" className="dg-track" />
        {used !== null && <rect x="0" y="10" width={W * share} height="14" rx="7" className="dg-fill grow" />}
        {used !== null && <g className="dg-now slide" style={{ ['--x' as string]: `${W * share}px` }}><line x1={W * share} x2={W * share} y1="2" y2="32" className="dg-now-line" /></g>}
      </svg>
      <div className="dg-tb-scale"><span>0 h</span><span>{hText(total)}</span></div>
    </div></Help>
  );
}

/** "After use: must be cleaned within X h" and "After cleaning: stays clean for Y h", with how much of it is used now. */
export function CleaningTimeBars({ equipment: e, status: s }: { equipment: Equipment; status: EquipmentStatus }) {
  if (!e.dirtyHoldHours && !e.cleanHoldHours) return null;
  const now = serverNowMs();
  const d = s.deadline;
  const usedOf = (kind: string, hours: number) => {
    if (!d || d.kind !== kind) return null;
    return hours - (Date.parse(d.at) - now) / 3_600_000;
  };
  const dirty = e.dirtyHoldHours ? usedOf('dirty_hold', e.dirtyHoldHours) : null;
  const clean = e.cleanHoldHours ? usedOf('clean_hold', e.cleanHoldHours) : null;
  return (
    <div className="dg dg-timebars">
      {e.dirtyHoldHours && (
        <TimeBar kind="dirty" act="cal" help={MACHINE_HELP.dirtyBar(e.dirtyHoldHours)} title={`After use: must be cleaned within ${hText(e.dirtyHoldHours)}`} total={e.dirtyHoldHours} used={dirty}
          note={dirty === null ? 'Not counting now' : dirty > e.dirtyHoldHours ? `Ran out ${hText(dirty - e.dirtyHoldHours)} ago` : `${hText(dirty)} used · ${hText(e.dirtyHoldHours - dirty)} left`} />
      )}
      {e.cleanHoldHours && (
        <TimeBar kind="clean" act="cln" help={MACHINE_HELP.cleanBar(e.cleanHoldHours)} title={`After cleaning: stays clean for ${hText(e.cleanHoldHours)}`} total={e.cleanHoldHours} used={clean}
          note={clean === null ? (s.state === 'in_use' ? 'In use now' : 'Not counting now') : clean > e.cleanHoldHours ? `Ran out ${hText(clean - e.cleanHoldHours)} ago` : `${hText(e.cleanHoldHours - clean)} left`} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- c) the dues rule

/** Green "not shown" up to the due share, amber "Due" to the limit, red "Overdue" after it; with an example. */
export function DuesExplainer({ share }: { share: number }) {
  const ref = useReveal<SVGSVGElement>();
  const W = 640, limit = W * 0.82, due = limit * share / 100;
  const exH = 24, exDue = Math.round(exH * share) / 100;
  return (
    <figure className="dg dg-dues">
      <svg ref={ref} viewBox={`0 0 ${W} 58`} role="img" aria-label={`Dues: an item is not shown until ${share}% of its allowed time has passed, then it is due, and after 100% it is overdue. Example: cleaning every ${exH} h shows as due after ${exDue} h and overdue after ${exH} h.`}>
        <rect x="0" y="18" width={due} height="16" rx="8" className="dg-seg ok grow" />
        <rect x={due} y="18" width={limit - due} height="16" className="dg-seg warn grow" style={{ ['--d' as string]: '120ms' }} />
        <rect x={limit} y="18" width={W - limit} height="16" rx="8" className="dg-seg bad grow" style={{ ['--d' as string]: '240ms' }} />
        <text x={due / 2} y="12" textAnchor="middle" className="dg-lbl">Not shown</text>
        <text x={(due + limit) / 2} y="12" textAnchor="middle" className="dg-lbl warn">Due</text>
        <text x={(limit + W) / 2} y="12" textAnchor="middle" className="dg-lbl bad">Overdue</text>
        <text x={due} y="52" textAnchor="middle" className="dg-tick">{share}%</text>
        <text x={limit} y="52" textAnchor="middle" className="dg-tick">100%</text>
        <text x="2" y="52" className="dg-tick">0</text>
      </svg>
      <figcaption>Example: cleaning every {exH} h shows here after {exDue} h ({share}%), and is overdue after {exH} h.</figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------- d) the on-time formula

export function OnTimeFormula({ onTime, total, percent }: { onTime: number; total: number; percent: number | null }) {
  const ref = useReveal<SVGSVGElement>();
  const missed = Math.max(0, total - onTime);
  const W = 520, a = total ? (W * onTime) / total : 0;
  return (
    <figure className="dg dg-formula">
      <div className="dg-eq">
        <Help text={ONTIME_HELP.onTime}><span className="dg-frac"><b>{onTime}</b><small>on time</small></span></Help><span className="dg-op" aria-hidden="true">÷</span>
        <Help text={ONTIME_HELP.total}><span className="dg-frac"><b>{total}</b><small>all that fell due</small></span></Help><span className="dg-op" aria-hidden="true">=</span>
        <Help text={ONTIME_HELP.result}><span className="dg-frac res"><b>{percent === null ? '—' : `${percent}%`}</b><small>on time</small></span></Help>
      </div>
      <svg ref={ref} viewBox={`0 0 ${W} 22`} preserveAspectRatio="none" role="img"
        aria-label={`${onTime} on time divided by ${total} that fell due is ${percent === null ? 'no figure yet' : `${percent}%`}. ${missed} missed their limit (done late or not done yet).`}>
        <rect x="0" y="3" width={W} height="16" rx="8" className="dg-track" />
        {total > 0 && <rect x="0" y="3" width={a} height="16" rx="8" className="dg-seg ok grow" />}
        {missed > 0 && <rect x={a} y="3" width={W - a} height="16" rx="8" className="dg-seg bad grow" style={{ ['--d' as string]: '150ms' }} />}
      </svg>
      <figcaption><Help text={ONTIME_HELP.onTime}><span><span className="dg-key ok" />On time {onTime}</span></Help> <Help text={ONTIME_HELP.missed}><span><span className="dg-key bad" />Missed the limit {missed}</span></Help> <small>(done late or not done yet)</small></figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------- e) what happens to a missed limit

export function ExceptionFlow({ dive }: { dive: boolean }) {
  const ref = useReveal<SVGSVGElement>();
  const box = (x: number, y: number, w: number, act: string, title: string, sub: string, d: number) => (
    <g className={`dg-box act-${act} fade`} style={{ ['--d' as string]: `${d}ms` }}>
      <rect x={x} y={y} width={w} height="54" rx="12" className="dg-box-bg" />
      <text x={x + 14} y={y + 23} className="dg-box-title">{title}</text>
      <text x={x + 14} y={y + 42} className="dg-box-sub">{sub}</text>
    </g>
  );
  const H = dive ? 160 : 84;
  return (
    <figure className="dg dg-flow">
      <svg ref={ref} viewBox={`0 0 960 ${H}`} role="img" aria-label={`What happens to a missed limit: it waits for a decision, then it is closed with a reason and an e-signature and kept in the audit trail${dive ? ', or it is sent to DIVE, investigated there, with a CAPA in QMS' : ''}.`}>
        <defs><marker id="dg-flow-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" className="dg-arrowhead" /></marker></defs>
        {box(0, 14, 170, 'brk', 'Limit missed', 'found by LEAD', 0)}
        {box(222, 14, 210, 'cal', 'Waiting for a decision', 'Exception register', 100)}
        {box(484, 14, 228, 'pm', 'Close with a reason', 'e-signature', 200)}
        {box(764, 14, 196, 'ok', 'Decided', 'kept in the audit trail', 300)}
        <line className="dg-arrow draw" pathLength={1} x1="172" y1="41" x2="218" y2="41" markerEnd="url(#dg-flow-arrow)" />
        <line className="dg-arrow draw" pathLength={1} x1="434" y1="41" x2="480" y2="41" markerEnd="url(#dg-flow-arrow)" style={{ ['--d' as string]: '120ms' }} />
        <line className="dg-arrow draw" pathLength={1} x1="714" y1="41" x2="760" y2="41" markerEnd="url(#dg-flow-arrow)" style={{ ['--d' as string]: '240ms' }} />
        {dive && <>
          {box(484, 96, 228, 'req', 'Send to DIVE', 'instead of closing here', 250)}
          {box(764, 96, 196, 'use', 'Investigated in DIVE', 'CAPA in QMS', 350)}
          <path className="dg-arrow draw" pathLength={1} d="M327 70 C 327 123, 400 123, 480 123" markerEnd="url(#dg-flow-arrow)" style={{ ['--d' as string]: '300ms' }} />
          <line className="dg-arrow draw" pathLength={1} x1="714" y1="123" x2="760" y2="123" markerEnd="url(#dg-flow-arrow)" style={{ ['--d' as string]: '360ms' }} />
          <text x="338" y="112" className="dg-or">or</text>
        </>}
      </svg>
    </figure>
  );
}
