import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, plantDay, plantTime } from '../api.js';
import { SignDialog } from './SignDialog.js';
import { ReasonDialog } from './ReasonDialog.js';
import { Spark } from './Snapshot.js';
import { RecCard, type Rec } from '../pages/Maintenance.js';

// D-102: predictive calibration of one item: drift chart, prediction, interval proposal (QA), out-of-tolerance impact,
// and calibration watches on machine data. Advice only: the item's status and interval are not changed here.

interface CalPoint { entryId: number; at: string; day: string; result: string; asFound: number | null; asLeft: number | null; tolerance: number | null; unit: string;
  asFoundOot: boolean; nextDue: string | null; certificateRef: string }
interface Drift { points: number; pairs: number; ratePerDay: number | null; ratePer30: number | null; tolerance: number | null; unit: string; lastDay: string | null;
  startError: number | null; errorToday: number | null; pctOfTolerance: number | null; daysToOot: number | null; ootDate: string | null; currentDays: number | null;
  nextDue: string | null; suggestedDays: number | null; direction: string | null; confidence: string; reasons: string[] }
interface Proposal { id: number; currentDays: number; suggestedDays: number; direction: string; reasons: string[]; status: string; createdAt: string;
  decidedAt: string | null; decidedBy: string | null; note: string | null; contentHash: string }
interface WatchResult { status: string; text: string; series: { day: string; v: number }[]; value: number | null; limit: number | null; daysToLimit: number | null }
interface CalWatch { id: number; kind: 'pair' | 'device' | 'shift'; source: string; tagA: string; tagB: string | null; unit: string; limit: number | null;
  createdBy: string; createdAt: string; result: WatchResult | null; analysedAt: string | null }
interface Impact { ootDay: string; asFound: number | null; tolerance: number | null; unit: string; lastGood: string | null;
  uses: { at: string; batch: string; product: string | null; step: string; source: string }[]; notes: string[] }
export interface CalDetail { item: { id: number; code: string; name: string; calibrationFrequencyDays: number | null }; calibrations: CalPoint[]; drift: Drift;
  impact: Impact | null; proposals: Proposal[]; watches: CalWatch[]; machineData: string | null; machineOff: string | null; tags: { id: number; name: string; unit: string }[];
  mayApprove: boolean; maySetUp: boolean }

const KIND: Record<string, string> = { pair: 'Redundant sensors', device: 'Transmitter status', shift: 'Slow shift' };
const STATUS: Record<string, string> = { ok: 'OK', watch: 'Watch', alert: 'Alert', no_data: 'Not enough data' };
const DAY = 864e5;
const t = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** As found (filled) and as left (open) errors against the tolerance band, with the drift line to the predicted date. */
export function DriftChart({ cals, d }: { cals: CalPoint[]; d: Drift }) {
  const pts = cals.filter((c) => c.asFound !== null);
  if (!pts.length || d.tolerance === null) return <p className="muted">No as-found errors with a tolerance yet: the chart starts with the first one.</p>;
  const tol = d.tolerance;
  const proj = d.ratePerDay !== null && d.startError !== null && d.lastDay && d.ootDate ? [[t(d.lastDay), d.startError], [t(d.ootDate), d.startError + d.ratePerDay * (t(d.ootDate) - t(d.lastDay)) / DAY]] as [number, number][] : [];
  const xs = [...pts.map((c) => t(c.day)), ...proj.map((p) => p[0]), ...(d.nextDue ? [t(d.nextDue)] : [])];
  const ys = [tol * 1.25, -tol * 1.25, ...pts.map((c) => c.asFound!), ...pts.filter((c) => c.asLeft !== null).map((c) => c.asLeft!)];
  const x0 = Math.min(...xs), x1 = Math.max(...xs, x0 + DAY), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const W = 640, H = 220, L = 52, R = 12, T = 10, B = 26;
  const x = (v: number) => L + ((v - x0) / (x1 - x0)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const f = (v: number) => String(Math.round(v * 1000) / 1000);
  return (
    <svg className="wear-chart drift-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Calibration error over time with the tolerance">
      <rect x={L} y={y(tol)} width={W - L - R} height={y(-tol) - y(tol)} className="tol-band" />
      <line x1={L} y1={T} x2={L} y2={H - B} className="axis" />
      <line x1={L} y1={H - B} x2={W - R} y2={H - B} className="axis" />
      <line x1={L} x2={W - R} y1={y(tol)} y2={y(tol)} className="threshold" />
      <line x1={L} x2={W - R} y1={y(-tol)} y2={y(-tol)} className="threshold" />
      <line x1={L} x2={W - R} y1={y(0)} y2={y(0)} className="zero" />
      <text x={L - 6} y={y(tol) + 4} textAnchor="end" className="tick">+{f(tol)}</text>
      <text x={L - 6} y={y(-tol) + 4} textAnchor="end" className="tick">-{f(tol)}</text>
      <text x={L - 6} y={y(0) + 4} textAnchor="end" className="tick">0</text>
      <text x={L} y={H - 6} className="tick">{plantDay(new Date(x0).toISOString().slice(0, 10))}</text>
      <text x={W - R} y={H - 6} textAnchor="end" className="tick">{plantDay(new Date(x1).toISOString().slice(0, 10))}</text>
      {proj.length === 2 && <path d={`M${x(proj[0]![0]).toFixed(1)},${y(proj[0]![1]).toFixed(1)}L${x(proj[1]![0]).toFixed(1)},${y(proj[1]![1]).toFixed(1)}`} className="forecast" />}
      {d.nextDue && <><line x1={x(t(d.nextDue))} x2={x(t(d.nextDue))} y1={T} y2={H - B} className="due-line" /><text x={x(t(d.nextDue)) - 3} y={T + 10} textAnchor="end" className="tick">next due</text></>}
      {pts.map((c) => <g key={c.entryId}>
        {c.asLeft !== null && <line x1={x(t(c.day))} x2={x(t(c.day))} y1={y(c.asFound!)} y2={y(c.asLeft)} className="adjust" />}
        <circle cx={x(t(c.day))} cy={y(c.asFound!)} r={4.5} className={c.asFoundOot ? 'pt-bad' : 'pt-found'}><title>{`${c.day}: as found ${c.asFound} ${c.unit}`}</title></circle>
        {c.asLeft !== null && <circle cx={x(t(c.day))} cy={y(c.asLeft)} r={3.5} className="pt-left"><title>{`${c.day}: as left ${c.asLeft} ${c.unit}`}</title></circle>}
      </g>)}
    </svg>
  );
}

// D-106 (owner 15 Dec 2026): the item's "Predictive calibration" tab: drift, predicted out-of-tolerance date, interval
// proposal and QA's decision, batches to check, and the calibration suggestions (plan / dismiss), which are no longer on
// the Predictive maintenance tab.
export function CalibrationPanel({ equipmentId, onChanged, onOpenWorkOrder }: { equipmentId: number; onChanged?: () => void; onOpenWorkOrder?: (id: number) => void }) {
  const [r, setR] = useState<CalDetail | null>(null);
  const [error, setError] = useState('');
  const [approving, setApproving] = useState<Proposal | null>(null);
  const [rejecting, setRejecting] = useState<Proposal | null>(null);
  const [adding, setAdding] = useState(false);
  const [retiring, setRetiring] = useState<CalWatch | null>(null);
  const [recs, setRecs] = useState<{ items: Rec[]; mayDecide: boolean } | null>(null);
  const load = useCallback(() => {
    api<CalDetail>('GET', `/api/calibration/${equipmentId}`).then(setR).catch((e: Error) => setError(e.message));
    api<{ items: Rec[]; mayDecide: boolean }>('GET', `/api/maintenance/machine/${equipmentId}`).then(setRecs).catch(() => setRecs(null));
  }, [equipmentId]);
  useEffect(load, [load]);
  const reload = () => { load(); onChanged?.(); };
  if (error) return <p className="error">{error}</p>;
  if (!r) return <p className="muted">Loading…</p>;
  const d = r.drift;
  const open = r.proposals.find((p) => p.status === 'open');
  return (
    <section className="card" aria-label="Predictive calibration">
      <h2>Predictive calibration</h2>
      {recs?.items.filter((x) => x.source === 'calibration').map((x) => (
        <RecCard key={x.ref} x={x} compact mayDecide={recs.mayDecide} reload={reload} onOpenWorkOrder={(id) => onOpenWorkOrder?.(id)} />))}
      {r.calibrations.length > 0 && <>
      <p className="muted">Advice only: worked out from the as-found and as-left errors of the calibrations. The interval is kept in master data; QA decides a proposal here.</p>
      <DriftChart cals={r.calibrations} d={d} />
      <p className="cal-legend muted small"><span className="dot found" /> as found <span className="dot left" /> as left <span className="dot bad" /> as found out of tolerance · dashed: the drift ahead · band: tolerance</p>
      <dl className="details cal-facts">
        <dt>Tolerance</dt><dd>{d.tolerance !== null ? `+/-${d.tolerance} ${d.unit}` : 'not set (item details)'}</dd>
        <dt>Drift</dt><dd>{d.ratePer30 !== null ? `${d.ratePer30 > 0 ? '+' : ''}${d.ratePer30} ${d.unit} a month` : '-'} <span className="muted">({d.pairs} interval{d.pairs === 1 ? '' : 's'}, {d.confidence} confidence)</span></dd>
        <dt>Expected error today</dt><dd>{d.errorToday !== null ? `${d.errorToday} ${d.unit} (${d.pctOfTolerance} % of the tolerance)` : '-'}</dd>
        <dt>Predicted out of tolerance</dt><dd className={d.ootDate && d.nextDue && d.ootDate < d.nextDue ? 'bad' : ''}>{d.ootDate ? plantDay(d.ootDate) : '-'}</dd>
        <dt>Next calibration due</dt><dd>{d.nextDue ? plantDay(d.nextDue) : '-'}</dd>
        <dt>Interval now</dt><dd>{d.currentDays ? `${d.currentDays} days` : '-'}{r.item.calibrationFrequencyDays ? ' (master data)' : ''}</dd>
      </dl>
      {d.reasons.length > 0 && !open && <ul className="reasons">{d.reasons.map((x) => <li key={x}>{x}</li>)}</ul>}
      </>}

      {open && (
        <div className="proposal">
          <h3>Interval proposal: {open.direction} from {open.currentDays} to {open.suggestedDays} days</h3>
          <ul>{open.reasons.map((x) => <li key={x}>{x}</li>)}</ul>
          <p className="muted">A suggestion only. Approved by QA, the interval is then changed in master data by its owner.</p>
          {r.mayApprove ? <div className="actions"><button className="primary" onClick={() => setApproving(open)}>Approve…</button><button onClick={() => setRejecting(open)}>Reject…</button></div>
            : <p className="muted">Waiting for QA.</p>}
        </div>
      )}
      {r.proposals.filter((p) => p.status !== 'open').slice(0, 3).map((p) => (
        <p key={p.id} className="muted">Proposal {p.currentDays} → {p.suggestedDays} days: {p.status}{p.decidedBy ? ` by ${p.decidedBy}` : ''}{p.decidedAt ? ` on ${plantTime(p.decidedAt)}` : ''}{p.note ? `: ${p.note}` : ''}.</p>
      ))}

      {r.impact && (
        <div className="impact">
          <h3>As found out of tolerance on {plantDay(r.impact.ootDay)}: check the batches</h3>
          <p>As found {r.impact.asFound} {r.impact.unit} against +/-{r.impact.tolerance} {r.impact.unit}. Uses since the last good calibration
            ({r.impact.lastGood ? plantDay(r.impact.lastGood) : 'none on record: the last 12 months'}): {r.impact.uses.length}.</p>
          {r.impact.notes.map((n) => <p key={n} className="muted">{n}</p>)}
          {r.impact.uses.length > 0 && <div className="table-wrap"><table><thead><tr><th>When</th><th>Batch</th><th>Product</th><th>Step</th><th>Recorded in</th></tr></thead>
            <tbody>{r.impact.uses.map((u, i) => <tr key={i}><td>{plantTime(u.at)}</td><td>{u.batch}</td><td>{u.product ?? '-'}</td><td>{u.step || '-'}</td><td>{u.source}</td></tr>)}</tbody></table></div>}
        </div>
      )}

      <h3>Calibrations</h3>
      {!r.calibrations.length ? <p className="muted">No calibrations recorded.</p> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Date</th><th>Result</th><th className="num">As found</th><th className="num">As left</th><th className="num">Tolerance</th><th>Next due</th><th>Certificate</th></tr></thead>
          <tbody>{[...r.calibrations].reverse().map((c) => (
            <tr key={c.entryId}><td>{plantDay(c.day)}</td><td>{c.result}</td>
              <td className={`num ${c.asFoundOot ? 'bad' : ''}`}>{c.asFound ?? '-'}{c.asFoundOot ? ' (out)' : ''}</td><td className="num">{c.asLeft ?? '-'}</td>
              <td className="num">{c.tolerance !== null ? `+/-${c.tolerance} ${c.unit}` : '-'}</td><td>{c.nextDue ? plantDay(c.nextDue) : '-'}</td><td>{c.certificateRef || '-'}</td></tr>
          ))}</tbody>
        </table></div>
      )}

      <h3>Calibration watches on machine data</h3>
      {!r.machineData && <p className="muted">No machine data on this server (no Historian linked, no LEAD collector).</p>}
      {r.machineOff && <p className="error">{r.machineOff}</p>}
      {r.machineData && !r.watches.length && <p className="muted">No calibration watches on this item.</p>}
      {r.watches.map((w) => (
        <div key={w.id} className="cal-watch">
          <p><strong>{KIND[w.kind]}</strong>: {w.tagA}{w.tagB ? ` vs ${w.tagB}` : ''}{w.limit !== null ? ` · limit ${w.limit} ${w.unit}` : ''}
            {w.result && <span className={`chip ${w.result.status === 'alert' ? 'chip-bad' : w.result.status === 'watch' ? 'chip-warn' : w.result.status === 'ok' ? 'chip-ok' : 'chip-off'}`}>{STATUS[w.result.status]}</span>}</p>
          {w.result && <><p>{w.result.text}</p><Spark points={w.result.series.map((p) => [t(p.day) / 1000, p.v])} w={260} h={40} /></>}
          <p className="muted small">Set up by {w.createdBy} on {plantTime(w.createdAt)}{w.analysedAt ? ` · checked ${plantTime(w.analysedAt)}` : ''} · from {w.source === 'historian' ? 'the Historian' : 'LEAD\'s machine data'}
            {r.maySetUp && <> · <button className="link" onClick={() => setRetiring(w)}>Retire</button></>}</p>
        </div>
      ))}
      {r.machineData && r.maySetUp && r.tags.length > 0 && !adding && <div className="actions"><button onClick={() => setAdding(true)}>Set up a calibration watch</button></div>}
      {adding && <AddCalWatch r={r} onCancel={() => setAdding(false)} onDone={() => { setAdding(false); reload(); }} />}

      {approving && (
        <SignDialog meaning="approved" what={`Approve changing the calibration interval of ${r.item.code} from ${approving.currentDays} to ${approving.suggestedDays} days (to be changed in master data).`}
          onCancel={() => setApproving(null)}
          onSign={async ({ proof }) => { await api('POST', `/api/calibration/proposals/${approving.id}/approve`, { proof, contentHash: approving.contentHash }); setApproving(null); reload(); }}>
          <dl className="details"><dt>Interval now</dt><dd>{approving.currentDays} days</dd><dt>Proposed</dt><dd>{approving.suggestedDays} days ({approving.direction})</dd>
            <dt>Why</dt><dd>{approving.reasons.join(' ')}</dd></dl>
        </SignDialog>
      )}
      {rejecting && <ReasonDialog title={`Reject the interval proposal for ${r.item.code}`} onCancel={() => setRejecting(null)}
        onSubmit={async (reason) => { await api('POST', `/api/calibration/proposals/${rejecting.id}/reject`, { reason }); setRejecting(null); reload(); }} />}
      {retiring && <ReasonDialog title={`Retire the calibration watch ${retiring.tagA}`} onCancel={() => setRetiring(null)}
        onSubmit={async (reason) => { await api('POST', `/api/calibration/watches/${retiring.id}/retire`, { reason }); setRetiring(null); reload(); }} />}
    </section>
  );
}

function AddCalWatch({ r, onCancel, onDone }: { r: CalDetail; onCancel: () => void; onDone: () => void }) {
  const [kind, setKind] = useState<'pair' | 'device' | 'shift'>('pair');
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [limit, setLimit] = useState('');
  const [error, setError] = useState('');
  const unit = r.tags.find((x) => String(x.id) === a)?.unit ?? '';
  const save = async () => {
    setError('');
    try {
      await api('POST', '/api/calibration/watches', { equipmentId: r.item.id, kind, tagA: Number(a), tagB: kind === 'pair' && b ? Number(b) : null,
        limit: kind === 'device' ? null : limit ? Number(limit) : null });
      onDone();
    } catch (e) { setError(e instanceof ApiError && e.problems.length ? e.problems.join(' ') : (e as Error).message); }
  };
  return (
    <div className="card inset">
      <h3>New calibration watch</h3>
      <label>What to watch
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="pair">Two sensors on the same thing (redundant pair)</option>
          <option value="device">A smart transmitter's own status tag</option>
          <option value="shift">A reading creeping over weeks (slow shift)</option>
        </select></label>
      <label>{kind === 'pair' ? 'First sensor' : kind === 'device' ? 'Status tag' : 'Reading'}
        <select value={a} onChange={(e) => setA(e.target.value)}><option value="">Pick a tag…</option>{r.tags.map((x) => <option key={x.id} value={x.id}>{x.name}{x.unit ? ` (${x.unit})` : ''}</option>)}</select></label>
      {kind === 'pair' && <label>Second sensor
        <select value={b} onChange={(e) => setB(e.target.value)}><option value="">Pick a tag…</option>{r.tags.filter((x) => String(x.id) !== a).map((x) => <option key={x.id} value={x.id}>{x.name}{x.unit ? ` (${x.unit})` : ''}</option>)}</select></label>}
      {kind !== 'device' && <label>{kind === 'pair' ? 'Largest allowed difference' : 'Largest allowed shift'}{unit ? ` (${unit})` : ''}
        <input type="number" step="any" min="0" value={limit} onChange={(e) => setLimit(e.target.value)} /></label>}
      {error && <p className="error">{error}</p>}
      <div className="actions"><button className="primary" onClick={() => void save()} disabled={!a || (kind === 'pair' && !b) || (kind !== 'device' && !limit)}>Save</button><button onClick={onCancel}>Cancel</button></div>
    </div>
  );
}

/** The Calibration page's overview: instruments and their calibration outlook. */
export function CalibrationOverview({ onOpen }: { onOpen: (id: number) => void }) {
  const [r, setR] = useState<{ items: { id: number; code: string; name: string; place: string; calibrations: number; withAsFound: number; tolerance: number | null; unit: string;
    ratePer30: number | null; errorToday: number | null; pctOfTolerance: number | null; ootDate: string | null; nextDue: string | null; currentDays: number | null; confidence: string;
    ootFound: string | null; proposal: { suggested_days: number; current_days: number; direction: string } | null }[] } | null>(null);
  useEffect(() => { void api<NonNullable<typeof r>>('GET', '/api/calibration').then(setR); }, []);
  if (!r) return <p className="muted">Loading…</p>;
  const shown = r.items.filter((i) => i.calibrations > 0);
  return (
    <section className="card" aria-label="Calibration outlook">
      <h2>Calibration outlook</h2>
      <p className="muted">Per instrument, from the as-found and as-left errors of its calibrations. Open one for its drift chart, the batches to check after an out-of-tolerance finding and QA's interval decision.</p>
      {!shown.length ? <p className="muted">No calibrations recorded yet.</p> : (
        <div className="table-wrap"><table className="cal-outlook">
          <thead><tr><th>Item</th><th className="num">Drift / month</th><th className="num">Error today</th><th>Out of tolerance by</th><th>Next due</th><th>Flags</th></tr></thead>
          <tbody>{shown.map((i) => (
            <tr key={i.id}><td><button className="link" onClick={() => onOpen(i.id)}>{i.code}</button> <span className="muted">{i.name}</span></td>
              <td className="num">{i.ratePer30 !== null ? `${i.ratePer30 > 0 ? '+' : ''}${i.ratePer30} ${i.unit}` : '-'}</td>
              <td className="num">{i.errorToday !== null ? `${i.errorToday} (${i.pctOfTolerance} %)` : '-'}</td>
              <td className={i.ootDate && i.nextDue && i.ootDate < i.nextDue ? 'bad' : ''}>{i.ootDate ? plantDay(i.ootDate) : '-'}</td>
              <td>{i.nextDue ? plantDay(i.nextDue) : '-'}</td>
              <td>{i.ootFound && <span className="chip chip-bad">Found out {plantDay(i.ootFound)}</span>}
                {i.proposal && <span className="chip chip-warn">Interval {i.proposal.current_days} → {i.proposal.suggested_days} d</span>}
                {i.withAsFound < 2 && <span className="muted small">{i.withAsFound ? 'one as-found' : 'no as-found yet'}</span>}</td></tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}
