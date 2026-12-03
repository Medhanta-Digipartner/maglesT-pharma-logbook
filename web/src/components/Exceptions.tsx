import { useEffect, useState } from 'react';
import { api, ApiError, plantTime } from '../api.js';
import { SignDialog } from './SignDialog.js';

// D-80 (owner decision, 20 Nov 2026): every missed limit is an exception in the Logbook. A person holding
// logbook.exception.decide closes it here (reason and e-signature) or sends it to Deviations, which files only those.
export interface Exception {
  id: number; equipmentId: number; code: string; name: string; label: string; dueAt: string; title: string; contentHash: string;
  decision: { kind: 'closed' | 'sent'; label: string; reason: string | null; by: string | null; at: string; signedBy: string | null } | null;
  deviation: { number: string; status: string } | null;
}
// LB-4: the true counts and one page of the list (waiting first, oldest first; then the decided, newest first).
export interface Overdue { linked: boolean; mayDecide: boolean; waiting: number; decided: number; total: number; offset: number; limit: number; events: Exception[] }
export const OVERDUE_PAGE = 25;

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
  const [more, setMore] = useState<Exception[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => setMore([]), [data]);
  const events = [...data.events, ...more];
  const waiting = data.waiting;
  const showMore = async () => {
    setBusy(true);
    try {
      const next = await api<Overdue>('GET', `/api/overdue?offset=${data.offset + events.length}&limit=${OVERDUE_PAGE}`);
      setMore([...more, ...next.events]);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };

  const send = async (e: Exception) => {
    setError('');
    try {
      await api('POST', `/api/overdue/${e.id}/send`, {});
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError && err.problems.length ? err.problems.join(' ') : (err as Error).message);
    }
  };

  return (
    <section className="dash-panel" aria-label="Missed limits">
      <div className="panel-head"><h2>Missed limits (exceptions)</h2>{waiting > 0 && <span className="pill bad">{waiting} waiting</span>}
        <span className="pill" title="decided in the last 90 days">{data.decided} decided</span></div>
      <p className="muted small">Each missed limit is closed here (reason and e-signature) or sent to DIVE{data.mayDecide ? '' : ', by a person who may decide exceptions'}.</p>
      {error && <p className="error">{error}</p>}
      <table className="plain-table">
        <thead><tr><th>Item</th><th>Missed limit</th><th>Ran out</th><th>Decision</th></tr></thead>
        <tbody>{events.map((e) => (
          <tr key={e.id}>
            <td><button className="link" onClick={() => onOpen(e.equipmentId)}><strong>{e.code}</strong></button> {e.name}</td>
            <td>{e.label}</td><td>{plantTime(e.dueAt)}</td>
            <td>
              <Outcome e={e} linked={data.linked} />
              {!e.decision && data.mayDecide && (
                <div className="actions">
                  <button onClick={() => { setReason(''); setClosing(e); }}>Close here</button>
                  <button disabled={!data.linked} title={data.linked ? '' : 'DIVE is not linked'} onClick={() => void send(e)}>Send to DIVE</button>
                </div>
              )}
            </td>
          </tr>))}</tbody>
      </table>
      <p className="show-more muted">Showing {events.length} of {data.total}.{' '}
        {events.length < data.total && <button disabled={busy} onClick={() => void showMore()}>Show more ({Math.min(OVERDUE_PAGE, data.total - events.length)} of {data.total - events.length} more)</button>}</p>
      {closing && (
        <SignDialog meaning="closed" what={`Close the missed limit of ${closing.code} here, without a deviation: ${closing.title}`}
          onCancel={() => setClosing(null)}
          onSign={async ({ proof }) => {
            if (!reason.trim()) throw new Error('Give the reason for closing it here.');
            await api('POST', `/api/overdue/${closing.id}/close`, { proof, contentHash: closing.contentHash, reason });
            setClosing(null);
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
