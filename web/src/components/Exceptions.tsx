import { useEffect, useState } from 'react';
import { api, ApiError, plantTime } from '../api.js';
import { SignDialog } from './SignDialog.js';
import { ExceptionFlow } from './Diagrams.js';
import { toast } from '../motion.js';
import { SectionHead } from '../pages/MachineView.js';
import { Help } from './Help.js';
import { EXC_HELP, limitHelp } from '../help.js';

// D-80 (owner decision, 20 Nov 2026): every missed limit is an exception in the Logbook. A person holding
// logbook.exception.decide closes it here (reason and e-signature) or sends it to Deviations, which files only those.
export interface Exception {
  id: number; equipmentId: number; code: string; name: string; label: string; dueAt: string; title: string; contentHash: string;
  decision: { kind: 'closed' | 'sent'; label: string; reason: string | null; by: string | null; at: string; signedBy: string | null } | null;
  deviation: { number: string; status: string } | null;
}
// LB-4: the true counts and one page of the list (waiting first, oldest first; then the decided, newest first).
export interface Overdue { linked: boolean; mayDecide: boolean; waiting: number; decided: number; show?: OverdueShow | 'all'; total: number; offset: number; limit: number; events: Exception[] }
// LB-4, LB-17 (fix round 4 Dec 2026): Home shows one group at a time, "Waiting" (oldest first) or "Decided" (newest first).
export type OverdueShow = 'waiting' | 'decided';
/** The group Home opens on: the waiting ones while there are any, else the decided ones. */
export const firstShow = (d: Pick<Overdue, 'waiting' | 'show'>): OverdueShow => (d.show === 'waiting' || d.show === 'decided' ? d.show : d.waiting > 0 ? 'waiting' : 'decided');
export const OVERDUE_PAGE = 25;

// LEAD redesign (owner, 17 Dec 2026): each missed limit's activity, by its label, for the type chips and colours.
export type ExcType = 'cln' | 'pm' | 'cal' | 'req' | 'other';
export const EXC_TYPE_LABEL: Record<ExcType, string> = { cln: 'Cleaning', pm: 'Maintenance', cal: 'Calibration', req: 'Requalification', other: 'Other' };
// Plain words for the register's labels (the stored record keeps the server's label; only the screen text changes).
const PLAIN_LIMIT: Record<string, string> = {
  'Clean hold expired': 'Clean status ran out', 'Dirty hold expired': 'Not cleaned in time after use', 'Scheduled cleaning missed': 'Scheduled cleaning missed',
};
export const plainLimit = (label: string) => PLAIN_LIMIT[label] ?? label;
export function excType(label: string): ExcType {
  if (/clean|dirty|steril|glove|decontam|sip/i.test(label)) return 'cln';
  if (/calibrat/i.test(label)) return 'cal';
  if (/requalif|qualif|media fill/i.test(label)) return 'req';
  if (/maintenance|\bPM\b/i.test(label)) return 'pm';
  return 'other';
}

const DEV_STEP: Record<string, string> = { classification: 'awaiting QA classification', approval: 'awaiting approval', investigation: 'under investigation',
  closure: 'awaiting closure', closed: 'closed', rejected: 'rejected', cancelled: 'cancelled: not a deviation' };

function Outcome({ e, linked }: { e: Exception; linked: boolean }) {
  const d = e.decision;
  if (!d) return <span className="pill warn">Waiting for a decision</span>;
  if (d.kind === 'closed') return <>Closed here by {d.by}, {plantTime(d.at)}<br /><span className="muted">Reason: {d.reason}</span></>;
  return <>Sent to DIVE{d.by ? ` by ${d.by}` : ' automatically'}{' · '}
    {e.deviation ? <><strong>{e.deviation.number}</strong> · {DEV_STEP[e.deviation.status] ?? e.deviation.status}</>
      : linked ? <span className="muted">being filed in DIVE…</span> : <span className="muted">DIVE not linked</span>}</>;
}

export function Exceptions({ data, onOpen, onChanged }: { data: Overdue; onOpen: (equipmentId: number) => void; onChanged: () => void }) {
  const [closing, setClosing] = useState<Exception | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  // LB-4, LB-17: the first page comes with Home; "Show more" adds the next pages (no cut at 200, no 30,000 px page).
  // "Waiting" and "Decided" each list their own group, so a decided one (with its DEV number) is reachable at once.
  const [view, setView] = useState<OverdueShow>(firstShow(data));
  const [page, setPage] = useState<Overdue>(data);
  const [more, setMore] = useState<Exception[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setPage(data); setMore([]); setView(firstShow(data)); }, [data]);
  const [type, setType] = useState<ExcType | 'all'>('all');
  const loaded = [...page.events, ...more];
  const types = (['cln', 'pm', 'cal', 'req', 'other'] as const).filter((t) => t === type || loaded.some((e) => excType(e.label) === t));
  const events = loaded.filter((e) => type === 'all' || excType(e.label) === type);
  const waiting = data.waiting;
  const pick = async (v: OverdueShow) => {
    setView(v);
    setError('');
    if (page.show === v) return;
    setBusy(true);
    try {
      setPage(await api<Overdue>('GET', `/api/overdue?show=${v}&limit=${OVERDUE_PAGE}`));
      setMore([]);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  const showMore = async () => {
    setBusy(true);
    try {
      const next = await api<Overdue>('GET', `/api/overdue?show=${view}&offset=${page.offset + loaded.length}&limit=${OVERDUE_PAGE}`);
      setMore([...more, ...next.events]);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  const send = async (e: Exception) => {
    setError('');
    try {
      await api('POST', `/api/overdue/${e.id}/send`, {});
      toast('Sent to DIVE');
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError && err.problems.length ? err.problems.join(' ') : (err as Error).message);
    }
  };

  return (
    <section className="dash-panel" aria-label="Missed limits">
      <div className="panel-head"><h2>Missed limits</h2>
        <div className="seg" role="group" aria-label="Show">
          <Help text={EXC_HELP.waiting}><button aria-pressed={view === 'waiting'} className={view === 'waiting' ? 'on' : ''} disabled={busy} onClick={() => void pick('waiting')}>
            Waiting <span className={`pill ${waiting > 0 ? 'bad' : ''}`}>{waiting}</span></button></Help>
          <Help text={EXC_HELP.decided}><button aria-pressed={view === 'decided'} className={view === 'decided' ? 'on' : ''} disabled={busy} onClick={() => void pick('decided')}>
            Decided <span className="pill">{data.decided}</span></button></Help>
        </div></div>
      {!data.mayDecide && <p className="muted">Only a person who may decide exceptions can close a missed limit or send it to DIVE.</p>}
      {types.length > 1 && (
        <div className="exc-filters" role="group" aria-label="Type">
          <Help text={EXC_HELP.type.all}><button type="button" className={type === 'all' ? 'exc-chip on' : 'exc-chip'} aria-pressed={type === 'all'} onClick={() => setType('all')}>All {loaded.length}</button></Help>
          {types.map((t) => (
            <Help key={t} text={EXC_HELP.type[t]}><button type="button" className={`exc-chip act-${t}${type === t ? ' on' : ''}`} aria-pressed={type === t} onClick={() => setType(t)}>
              {EXC_TYPE_LABEL[t]} {loaded.filter((e) => excType(e.label) === t).length}</button></Help>
          ))}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <table className="plain-table exc-table">
        <thead><tr><th>Item</th><th>Missed limit</th><th>Ran out</th><th>Decision</th></tr></thead>
        <tbody>{!events.length && <tr><td colSpan={4} className="muted">{view === 'waiting' ? 'Nothing waiting for a decision.' : 'Nothing decided in the last 90 days.'}</td></tr>}
          {events.map((e) => (
          <tr key={e.id} className={`act-${excType(e.label)}`}>
            <td><button className="link" onClick={() => onOpen(e.equipmentId)}><strong>{e.code}</strong></button> {e.name}</td>
            <td><Help text={`${limitHelp(e.label)}${e.label !== plainLimit(e.label) ? ` Recorded as: ${e.label}.` : ''}`}><span className="exc-type">{plainLimit(e.label)}</span></Help></td><td>{plantTime(e.dueAt)}</td>
            <td>
              <Outcome e={e} linked={data.linked} />
              {!e.decision && data.mayDecide && (
                <div className="actions">
                  <Help text={EXC_HELP.closeHere}><button onClick={() => { setReason(''); setClosing(e); }}>Close here</button></Help>
                  <Help text={data.linked ? EXC_HELP.sendToDive : `${EXC_HELP.sendToDive} DIVE is not linked on this site, so this is off.`}><button aria-disabled={!data.linked || undefined} className={data.linked ? '' : 'is-off'} onClick={() => { if (data.linked) void send(e); }}>Send to DIVE</button></Help>
                </div>
              )}
            </td>
          </tr>))}</tbody>
      </table>
      <p className="show-more muted">Showing {events.length} of {page.total}{type !== 'all' ? ` (${EXC_TYPE_LABEL[type]} only, of the ${loaded.length} loaded)` : ''}.{' '}
        {loaded.length < page.total && <button disabled={busy} onClick={() => void showMore()}>Show more ({Math.min(OVERDUE_PAGE, page.total - loaded.length)} of {page.total - loaded.length} more)</button>}</p>
      {closing && (
        <SignDialog meaning="closed" what={`Close this missed limit here, without a deviation. ${closing.title}`}
          onCancel={() => setClosing(null)}
          onSign={async ({ proof }) => {
            if (!reason.trim()) throw new Error('Give the reason for closing it here.');
            await api('POST', `/api/overdue/${closing.id}/close`, { proof, contentHash: closing.contentHash, reason });
            setClosing(null);
            toast('Closed with your signature');
            onChanged();
          }}>
          <label>Reason for closing it here
            <textarea aria-label="Reason" value={reason} onChange={(ev) => setReason(ev.target.value)} required maxLength={1000} />
          </label>
        </SignDialog>
      )}
    </section>
  );
}

// LEAD redesign (owner, 17 Dec 2026): the missed limits have their own page, the Exception register (same Waiting and
// Decided lists, actions and permissions as on Home before).
export function ExceptionRegister({ onOpen }: { onOpen: (equipmentId: number) => void }) {
  const [data, setData] = useState<Overdue | null>(null);
  const [error, setError] = useState('');
  const load = () => api<Overdue>('GET', `/api/overdue?show=waiting&limit=${OVERDUE_PAGE}`).then((d) => { setData(d); setError(''); }, (e: Error) => setError(e.message));
  useEffect(() => { void load(); }, []);
  return (
    <>
      <h1>Exception register</h1>
      <p className="page-intro">A missed limit is an activity (cleaning, maintenance, calibration or requalification) that ran past its deadline. Each one is
        decided here: closed with a reason and e-signature, or sent to DIVE as a deviation.</p>
      <section className="mp-card" aria-label="What happens to a missed limit">
        <SectionHead icon="brk" title="What happens to a missed limit" sub="Every missed limit is decided once, with a reason and an e-signature" />
        <ExceptionFlow dive={data ? data.linked : false} />
      </section>
      {error && <p className="error">{error}</p>}
      {!data && !error && <div className="skel skel-block" aria-label="Loading" />}
      {data && <Exceptions data={data} onOpen={onOpen} onChanged={() => void load()} />}
    </>
  );
}
