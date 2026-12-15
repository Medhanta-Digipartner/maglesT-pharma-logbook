import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, plantDay, plantTime, refusalLines, type Equipment, type Me } from '../api.js';
import { SignDialog } from '../components/SignDialog.js';
import { CalibrationOverview } from '../components/Calibration.js';
import { ReasonDialog } from '../components/ReasonDialog.js';

// D-101 (owner 15 Dec 2026): predictive maintenance in LEAD. One list of recommendations (LEAD's machine data, LEAD's
// logbook history, the Historian), each planned as a work order in one click or dismissed with a reason; the machine-data
// set-up when LEAD is sold alone; and how the predictions work. Advice only.

export interface Rec {
  ref: string; id: number; source: 'sensor' | 'history' | 'historian'; sourceLabel: string; rule: string; equipmentId: number | null; code: string; name: string; place: string;
  modeKey: string; modeName: string; action: string; checks: string; effect: string; priority: string; dueDate: string; status: string; confidence: string;
  reasons: string[]; evidence: Record<string, unknown>; workOrder: { id: number; number: string | null; status: string | null; statusLabel?: string } | null;
  supersededBy: string | null; closedAt: string | null; closedBy: string | null; closeNote: string | null; createdAt: string; machineUrl: string | null;
}
interface Mode { key: string; name: string; action: string; checks: string; effect: string; repairHours: number }
interface ListResponse {
  enabled: boolean; mode: 'historian' | 'own' | 'off'; historianLinked: boolean; historianOff: string | null; mayDecide: boolean; maySetUp: boolean;
  items: Rec[]; covered: Rec[]; closed: Rec[]; health: Record<string, number | null>; modes: Mode[];
}
interface Person { id: number; name: string }
const PRIORITY_CHIP: Record<string, string> = { urgent: 'chip-bad', high: 'chip-bad', medium: 'chip-warn', low: 'chip-info' };
const PRIORITY_WORD: Record<string, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };
const SOURCE_CHIP: Record<string, string> = { sensor: 'chip-info', history: 'chip-off', historian: 'chip-info' };
const STATUS_WORD: Record<string, string> = { open: 'Open', planned: 'Planned', done: 'Done', dismissed: 'Dismissed', resolved: 'Resolved by itself', superseded: 'Covered' };
const problemsOf = (err: unknown) => refusalLines(err, {}).join(' ');
const refText = (ref: string | null) => (!ref ? '' : ref.startsWith('historian:rec:') ? `Historian recommendation ${ref.slice(14)}` : ref.startsWith('logbook:rec:') ? `LEAD recommendation ${ref.slice(12)}` : ref);

export function Maintenance({ me, onOpenItem, onOpenWorkOrder }: { me: Me; onOpenItem: (id: number) => void; onOpenWorkOrder: (id: number) => void }) {
  const [tab, setTab] = useState<'recs' | 'cal' | 'data' | 'how'>('recs');
  const [r, setR] = useState<ListResponse | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => { void api<ListResponse>('GET', '/api/maintenance').then(setR).catch((e) => setError(problemsOf(e))); }, []);
  useEffect(load, [load]);
  return (
    <>
      <h1>Maintenance</h1>
      <p className="muted">Predictive maintenance: what to do, by when and why, from machine data and the logbook history. Advice only: it never changes an item's status, a due date or a maintenance interval.</p>
      <nav className="subtabs" aria-label="Maintenance">
        <button className={tab === 'recs' ? 'tab on' : 'tab'} onClick={() => setTab('recs')}>Recommendations</button>
        <button className={tab === 'cal' ? 'tab on' : 'tab'} onClick={() => setTab('cal')}>Calibration</button>
        {r?.mode === 'own' && <button className={tab === 'data' ? 'tab on' : 'tab'} onClick={() => setTab('data')}>Machine data</button>}
        <button className={tab === 'how' ? 'tab on' : 'tab'} onClick={() => setTab('how')}>How predictions work</button>
      </nav>
      {error && <p className="error" role="alert">{error}</p>}
      {!r ? <p>Loading…</p> : tab === 'recs' ? <Recommendations r={r} reload={load} onOpenItem={onOpenItem} onOpenWorkOrder={onOpenWorkOrder} />
        : tab === 'cal' ? <CalibrationOverview onOpen={(id) => { sessionStorage.setItem('lead.openTab', 'calibration'); onOpenItem(id); }} />
        : tab === 'data' ? <MachineData me={me} /> : <HowItWorks />}
    </>
  );
}

function Recommendations({ r, reload, onOpenItem, onOpenWorkOrder }: { r: ListResponse; reload: () => void; onOpenItem: (id: number) => void; onOpenWorkOrder: (id: number) => void }) {
  const [showCovered, setShowCovered] = useState(false);
  return (
    <>
      <div className="card pdm-notes">
        {!r.enabled && <p className="muted">LEAD's own predictions are switched off at this site (Logbook settings, "Predictive maintenance", approved by QA).{r.historianLinked ? ' The Historian\'s recommendations are shown.' : ''}</p>}
        {r.mode === 'historian' && <p className="muted">The Historian is linked: machine data and its wear watches are in the Historian; its recommendations are listed here with LEAD's own.</p>}
        {r.mode === 'off' && <p className="muted">Machine data is not set up on this server: LEAD recommends from the logbook history only.</p>}
        {r.historianOff && <p className="error">{r.historianOff}</p>}
        <DataHealth h={r.health} mode={r.mode} />
      </div>
      {!r.items.length ? <div className="card"><p className="muted">No open maintenance recommendations.</p></div> : (
        <div className="pdm-list">
          {r.items.map((x) => <RecCard key={x.ref} x={x} mayDecide={r.mayDecide} reload={reload} onOpenItem={onOpenItem} onOpenWorkOrder={onOpenWorkOrder} />)}
        </div>
      )}
      {r.covered.length > 0 && (
        <div className="card">
          <button className="link dark" onClick={() => setShowCovered(!showCovered)}>{showCovered ? 'Hide' : 'Show'} recommendations covered by a stronger one ({r.covered.length})</button>
          {showCovered && (
            <ul className="plain">
              {r.covered.map((x) => <li key={x.ref}>{x.code} · {x.modeName} ({x.sourceLabel}): covered by {refText(x.supersededBy)}.</li>)}
            </ul>
          )}
        </div>
      )}
      {r.closed.length > 0 && (
        <div className="card">
          <h2>Closed in the last 90 days</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Machine</th><th>Failure mode</th><th>Source</th><th>Outcome</th><th>When</th><th>Note</th></tr></thead>
              <tbody>
                {r.closed.map((x) => (
                  <tr key={x.ref}>
                    <td>{x.code}</td><td>{x.modeName}</td><td>{x.sourceLabel}</td><td>{STATUS_WORD[x.status] ?? x.status}</td>
                    <td>{x.closedAt ? plantTime(x.closedAt) : '—'}{x.closedBy && <><br /><span className="muted">{x.closedBy}</span></>}</td><td>{x.closeNote}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

function DataHealth({ h, mode }: { h: Record<string, number | null>; mode: string }) {
  const seen = h.collector_seen_s;
  return (
    <details>
      <summary>What the predictions stand on</summary>
      <ul className="plain">
        <li>{h.breakdowns180 ?? 0} breakdowns on {h.machines180 ?? 0} machines in the last 180 days (repeat failures).</li>
        {mode === 'own' && <>
          <li>{h.tags ?? 0} machine tags on {h.machines_with_tags ?? 0} machines; {h.means_day ?? 0} ten-minute values in the last day.</li>
          <li>{h.watches ?? 0} approved wear watches{h.watches_waiting ? `, ${h.watches_waiting} waiting for approval` : ''}.</li>
          <li>Collector: {seen == null ? 'not seen yet' : seen < 60 ? 'reporting' : `last seen ${Math.round(seen / 60)} minutes ago`}.</li>
        </>}
      </ul>
    </details>
  );
}

export function RecCard({ x, mayDecide, reload, onOpenItem, onOpenWorkOrder, compact = false }: { x: Rec; mayDecide: boolean; reload: () => void; onOpenItem?: (id: number) => void;
  onOpenWorkOrder: (id: number) => void; compact?: boolean }) {
  const [planning, setPlanning] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  return (
    <article className="card pdm-card" aria-label={`${x.code} ${x.modeName}`}>
      <header className="pdm-head">
        <span className={`chip ${PRIORITY_CHIP[x.priority] ?? ''}`}>{PRIORITY_WORD[x.priority] ?? x.priority}</span>
        <span className={`chip ${SOURCE_CHIP[x.source] ?? ''}`}>{x.sourceLabel}</span>
        {x.status === 'planned' && <span className="chip chip-ok">Planned</span>}
        <h2>{!compact && <>{onOpenItem && x.equipmentId ? <button className="link dark inline" onClick={() => onOpenItem(x.equipmentId!)}>{x.code}</button> : x.code} · </>}{x.modeName}{x.rule === 'repeat' ? ' (repeat failure)' : ''}</h2>
      </header>
      {!compact && x.name && <p className="muted">{x.name}{x.place ? ` · ${x.place}` : ''}</p>}
      <dl className="details pdm-details">
        <dt>What</dt><dd>{x.action}{x.checks && <><br /><span className="muted">Also check: {x.checks}</span></>}</dd>
        <dt>By when</dt><dd><strong>{plantDay(x.dueDate)}</strong></dd>
        <dt>Why</dt><dd><ul className="plain">{x.reasons.slice(0, 3).map((t, i) => <li key={i}>{t}</li>)}</ul></dd>
        {x.effect && <><dt>If ignored</dt><dd>{x.effect}</dd></>}
        <dt>Confidence</dt><dd>{x.confidence[0]!.toUpperCase() + x.confidence.slice(1)}</dd>
      </dl>
      <div className="actions">
        {x.machineUrl && <a href={x.machineUrl} target="_blank" rel="noopener noreferrer">Open in the Historian</a>}
        {x.workOrder ? <button onClick={() => onOpenWorkOrder(x.workOrder!.id)}>Work order {x.workOrder.number}{x.workOrder.statusLabel ? ` (${x.workOrder.statusLabel})` : ''}</button> : mayDecide && <>
          {x.source !== 'historian' && <button onClick={() => setDismissing(true)}>Dismiss</button>}
          <button className="primary" onClick={() => setPlanning(true)}>Plan as work order</button>
        </>}
      </div>
      {planning && <PlanDialog x={x} onCancel={() => setPlanning(false)} onDone={(id) => { setPlanning(false); reload(); onOpenWorkOrder(id); }} />}
      {dismissing && <ReasonDialog title={`Dismiss: ${x.code} · ${x.modeName}`} label="Why is it not needed?" onCancel={() => setDismissing(false)}
        onSubmit={async (reason) => { await api('POST', `/api/maintenance/${x.id}/dismiss`, { reason }); setDismissing(false); reload(); }} />}
    </article>
  );
}

function PlanDialog({ x, onDone, onCancel }: { x: Rec; onDone: (id: number) => void; onCancel: () => void }) {
  const [people, setPeople] = useState<Person[]>([]);
  const [f, setF] = useState({ targetDate: x.dueDate, assignedTo: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void api<Person[]>('GET', '/api/workorders/people').then(setPeople).catch(() => setPeople([])); }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const body = { targetDate: f.targetDate || null, assignedTo: f.assignedTo ? Number(f.assignedTo) : null };
      const res = await api<{ id: number }>('POST', x.source === 'historian' ? `/api/workorders/historian/${x.id}` : `/api/maintenance/${x.id}/plan`, body);
      onDone(res.id);
    } catch (err) { setError(problemsOf(err)); setBusy(false); }
  };
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog" onSubmit={submit}>
        <h2>Plan as work order</h2>
        <p><strong>{x.code} · {x.modeName}</strong></p>
        <p className="muted">A preventive work order is raised with what to do, why and the checks, pulled from the recommendation. Only the person and the date may be changed.</p>
        <label>Assigned to
          <select value={f.assignedTo} onChange={(e) => setF({ ...f, assignedTo: e.target.value })}>
            <option value="">Nobody yet</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Target date<input type="date" value={f.targetDate} onChange={(e) => setF({ ...f, targetDate: e.target.value })} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button type="button" onClick={onCancel}>Cancel</button><button className="primary" type="submit" disabled={busy}>Raise the work order</button></div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- the machine's condition (machine page)
interface Watch {
  id: number; equipmentId: number; tagId: number; tag: string; unit: string; modeKey: string; modeName: string; threshold: number | null; thresholdRel: number | null;
  direction: string; createdBy: string; createdAt: string; approvedBy: string | null; approvedAt: string | null; analysedAt: string | null; contentHash: string; mayApprove: boolean;
  result: { status: string; rul_days?: number | null; rul_range_days?: (number | null)[] | null; rate_days?: number | null; threshold?: number | null; current?: number | null;
    baseline?: { median?: number } | null; progress?: number | null; note?: string; series?: { t: number[]; value: (number | null)[] }; curve?: { t: number[]; value: (number | null)[] } } | null;
}
interface LiveTag { id: number; equipmentId: number; connection: string; name: string; unit: string; role: string; dataType: string; lastTs: string | null; lastValue: number | null; lastText: string | null; lastQuality: number | null }
const STATUS_TEXT: Record<string, string> = { normal: 'Normal', watch: 'Watch: starting to change', warn: 'Warning: plan the work', alarm: 'Alarm: act now', sensor_suspect: 'Sensor suspect', insufficient_data: 'Not enough data yet' };
const STATUS_CLASS: Record<string, string> = { normal: 'chip-ok', watch: 'chip-warn', warn: 'chip-bad', alarm: 'chip-bad', sensor_suspect: 'chip-warn', insufficient_data: 'chip-off' };
const QUALITY = ['Good', 'Uncertain', 'Bad'];
const fig = (v: number | null | undefined) => (v == null ? '—' : String(Math.round(v * 100) / 100));
const days = (d: number) => (d < 2 ? `${Math.max(1, Math.round(d * 24))} hours` : `${Math.round(d)} days`);

export function remainingLine(w: Watch['result']): string {
  if (!w) return 'Not analysed yet.';
  if (w.rul_days === 0) return 'At or past the failure threshold.';
  if (w.rul_days != null) return `About ${days(w.rul_days)} left${w.rul_range_days?.[0] != null && w.rul_range_days?.[1] != null ? ` (${days(w.rul_range_days[0]!)} to ${days(w.rul_range_days[1]!)})` : ''}.`;
  if (w.rate_days != null) return `At the current rate the threshold is about ${days(w.rate_days)} away (an early estimate).`;
  return w.note ?? 'No wear trend.';
}

/** The wear trend: the signal (10-minute values), the forecast and the failure threshold. */
export function WearChart({ w }: { w: NonNullable<Watch['result']>; unit: string }) {
  const s = w.series;
  if (!s || s.t.length < 2) return <p className="muted">No trend to show yet.</p>;
  const pts = s.t.map((t, i) => [t, s.value[i]] as const).filter((p): p is readonly [number, number] => p[1] != null);
  const curve = (w.curve?.t ?? []).map((t, i) => [t, w.curve!.value[i]] as const).filter((p): p is readonly [number, number] => p[1] != null);
  const all = [...pts, ...curve];
  if (!all.length) return <p className="muted">No trend to show yet.</p>;
  const t0 = Math.min(...all.map((p) => p[0])), t1 = Math.max(...all.map((p) => p[0]));
  const ys = [...all.map((p) => p[1]), ...(w.threshold != null ? [w.threshold] : [])];
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y1 === y0) { y0 -= 1; y1 += 1; }
  const W = 640, H = 200, L = 48, R = 10, T = 10, B = 26;
  const x = (t: number) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const line = (p: readonly (readonly [number, number])[]) => p.map((q, i) => `${i ? 'L' : 'M'}${x(q[0]).toFixed(1)},${y(q[1]).toFixed(1)}`).join('');
  const day = (t: number) => plantDay(new Date(t * 1000).toISOString());
  return (
    <svg className="wear-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Wear trend with the failure threshold">
      <line x1={L} y1={T} x2={L} y2={H - B} className="axis" />
      <line x1={L} y1={H - B} x2={W - R} y2={H - B} className="axis" />
      <text x={L - 6} y={T + 10} textAnchor="end" className="tick">{fig(y1)}</text>
      <text x={L - 6} y={H - B} textAnchor="end" className="tick">{fig(y0)}</text>
      <text x={L} y={H - 6} className="tick">{day(t0)}</text>
      <text x={W - R} y={H - 6} textAnchor="end" className="tick">{day(t1)}</text>
      {w.threshold != null && <><line x1={L} x2={W - R} y1={y(w.threshold)} y2={y(w.threshold)} className="threshold" /><text x={W - R - 4} y={y(w.threshold) - 4 < T + 10 ? y(w.threshold) + 13 : y(w.threshold) - 4} textAnchor="end" className="tick bad">Threshold {fig(w.threshold)}</text></>}
      <path d={line(pts)} className="series" />
      {curve.length > 1 && <path d={line(curve)} className="forecast" />}
    </svg>
  );
}

export function MachineCondition({ equipment, me, onOpenWorkOrder, empty = false }: { equipment: Equipment; me: Me; onOpenWorkOrder: (id: number) => void; empty?: boolean }) {
  const [r, setR] = useState<{ mode: string; enabled: boolean; mayDecide: boolean; historianOff: string | null; items: Rec[]; covered: Rec[]; watches: Watch[]; tags: LiveTag[] } | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof r>>('GET', `/api/maintenance/machine/${equipment.id}`).then(setR).catch(() => setR(null)); }, [equipment.id]);
  useEffect(load, [load]);
  void me;
  if (!r) return empty ? <p className="muted">Loading…</p> : null;
  if (!r.items.length && !r.watches.length && !r.tags.length) return empty ? (
    <section className="card" aria-label="Machine condition"><h2>Machine condition</h2>
      <p className="muted">No open maintenance recommendations for this machine{r.mode === 'own' ? ', and no machine tags or wear watches yet (Maintenance, Machine data)' : ''}.</p></section>) : null;
  return (
    <section className="card" aria-label="Machine condition">
      <h2>Machine condition</h2>
      {r.historianOff && <p className="error">{r.historianOff}</p>}
      {r.items.map((x) => <RecCard key={x.ref} x={x} compact mayDecide={r.mayDecide} reload={load} onOpenWorkOrder={onOpenWorkOrder} />)}
      {r.watches.map((w) => (
        <div key={w.id} className="pdm-watch">
          <h3>{w.tag}{w.unit ? ` (${w.unit})` : ''} · {w.modeName} {w.result && <span className={`chip ${STATUS_CLASS[w.result.status] ?? ''}`}>{STATUS_TEXT[w.result.status] ?? w.result.status}</span>}
            {!w.approvedBy && <span className="chip chip-off">Waiting for approval</span>}</h3>
          <p>{remainingLine(w.result)}{w.result?.current != null && <> Now {fig(w.result.current)}{w.result.baseline?.median != null && <>, normal {fig(w.result.baseline.median)}</>}{w.result.threshold != null && <>, threshold {fig(w.result.threshold)}</>}.</>}</p>
          {w.result && <WearChart w={w.result} unit={w.unit} />}
          {w.analysedAt && <p className="muted">Analysed {plantTime(w.analysedAt)}.</p>}
        </div>
      ))}
      {r.tags.length > 0 && <LiveTable tags={r.tags} />}
    </section>
  );
}

function LiveTable({ tags }: { tags: LiveTag[] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>Tag</th><th>Connection</th><th>Value</th><th>Quality</th><th>Last value</th></tr></thead>
        <tbody>
          {tags.map((t) => (
            <tr key={t.id}>
              <td>{t.name}{t.role === 'run' && <span className="muted"> (running flag)</span>}</td><td>{t.connection}</td>
              <td>{t.lastText ?? fig(t.lastValue)}{t.unit && t.lastValue != null ? ` ${t.unit}` : ''}</td>
              <td>{t.lastQuality == null ? '—' : <span className={`chip ${t.lastQuality === 0 ? 'chip-ok' : t.lastQuality === 1 ? 'chip-warn' : 'chip-bad'}`}>{QUALITY[t.lastQuality]}</span>}</td>
              <td>{t.lastTs ? plantTime(t.lastTs) : 'No value in 2 days'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- machine data set-up (LEAD alone)
interface Connection { id: number; name: string; kind: string; endpoint: string; active: boolean; state: string | null; since: string | null; lastError: string | null; lastValueAt: string | null; tags: number }
interface SetUp {
  mode: string; maySetUp: boolean; mayDecide: boolean; collectors: { id: number; name: string; seenAt: string | null; version: string | null; bufferRows: number | null }[];
  connections: Connection[]; tags: LiveTag[]; watches: Watch[]; modes: Mode[]; machines: { id: number; code: string; name: string }[];
}
interface Found { ref: string; name: string; path: string; unit: string; dataType: string; description: string; sample?: unknown; pickedFor: number | null }

function MachineData({ me }: { me: Me }) {
  const [s, setS] = useState<SetUp | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => { void api<SetUp>('GET', '/api/machine-data').then(setS).catch((e) => setError(problemsOf(e))); }, []);
  useEffect(() => { load(); const t = setInterval(load, 15_000); return () => clearInterval(t); }, [load]);
  void me;
  if (!s) return <p>{error || 'Loading…'}</p>;
  const machine = (id: number) => s.machines.find((m) => m.id === id);
  return (
    <>
      <div className="card">
        <h2>Collector</h2>
        <p className="muted">The collector reads the machines (read only: it never writes to a machine), keeps values on its disk while the network is down, and sends them to LEAD.</p>
        {s.collectors.length ? s.collectors.map((c) => (
          <p key={c.id}><strong>{c.name}</strong>: {c.seenAt ? <>last report {plantTime(c.seenAt)}{c.bufferRows ? `, ${c.bufferRows} values waiting in its buffer` : ''}</> : 'not reporting yet'}</p>
        )) : <p className="muted">No collector yet: it registers itself when machine data starts.</p>}
      </div>
      <Connections s={s} reload={load} />
      <div className="card">
        <h2>Machine tags (live)</h2>
        {!s.tags.length ? <p className="muted">No tags picked yet: browse a connection and pick its tags for a machine.</p> : (
          <LiveTable tags={s.tags.map((t) => ({ ...t, name: `${machine(t.equipmentId)?.code ?? ''} · ${t.name}` }))} />
        )}
      </div>
      <Watches s={s} reload={load} />
    </>
  );
}

function Connections({ s, reload }: { s: SetUp; reload: () => void }) {
  const [adding, setAdding] = useState(false);
  const [browsing, setBrowsing] = useState<Connection | null>(null);
  return (
    <div className="card">
      <h2>Machine connections</h2>
      {s.connections.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Name</th><th>Kind</th><th>Address</th><th>State</th><th>Tags</th><th></th></tr></thead>
            <tbody>
              {s.connections.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}{!c.active && <span className="muted"> (off)</span>}</td><td>{c.kind === 'opcua' ? 'OPC UA' : c.kind === 'modbus' ? 'Modbus TCP' : 'MQTT'}</td><td>{c.endpoint}</td>
                  <td><span className={`chip ${c.state === 'connected' ? 'chip-ok' : c.state === 'error' ? 'chip-bad' : 'chip-warn'}`}>{c.state ?? 'waiting'}</span>
                    {c.lastError && <><br /><span className="muted">{c.lastError}</span></>}</td>
                  <td>{c.tags}</td>
                  <td>{s.maySetUp && c.active && <button onClick={() => setBrowsing(c)}>Browse and pick tags</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {s.maySetUp && <div className="actions"><button className="primary" onClick={() => setAdding(true)}>Add a connection</button></div>}
      {adding && <AddConnection onCancel={() => setAdding(false)} onDone={() => { setAdding(false); reload(); }} />}
      {browsing && <Browse c={browsing} machines={s.machines} onClose={() => { setBrowsing(null); reload(); }} />}
    </div>
  );
}

function AddConnection({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [f, setF] = useState({ name: '', kind: 'opcua', endpoint: '', registerCsv: '', heartbeat: '', topic: 'spBv1.0/#', format: 'sparkplug' });
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const settings = f.kind === 'modbus' ? { register_csv: f.registerCsv, ...(f.heartbeat ? { heartbeat: f.heartbeat } : {}) } : f.kind === 'mqtt' ? { topic: f.topic, format: f.format } : {};
    try { await api('POST', '/api/machine-data/connections', { name: f.name, kind: f.kind, endpoint: f.endpoint, settings }); onDone(); } catch (err) { setError(problemsOf(err)); }
  };
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog" onSubmit={submit}>
        <h2>Add a machine connection</h2>
        <label>Name<input value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Press 1 PLC" /></label>
        <label>Kind
          <select value={f.kind} onChange={(e) => set('kind', e.target.value)}>
            <option value="opcua">OPC UA</option><option value="modbus">Modbus TCP</option><option value="mqtt">MQTT / Sparkplug B</option>
          </select>
        </label>
        <label>Address<input value={f.endpoint} onChange={(e) => set('endpoint', e.target.value)} placeholder={f.kind === 'opcua' ? 'opc.tcp://host:4840/path' : f.kind === 'modbus' ? 'host:502' : 'host:1883'} /></label>
        {f.kind === 'modbus' && <>
          <label>Register map (CSV from the machine supplier: address,name,type,scale,unit,function,description)<textarea value={f.registerCsv} onChange={(e) => set('registerCsv', e.target.value)} rows={6} /></label>
          <label>Heartbeat register (optional)<input value={f.heartbeat} onChange={(e) => set('heartbeat', e.target.value)} /></label>
        </>}
        {f.kind === 'mqtt' && <>
          <label>Topic<input value={f.topic} onChange={(e) => set('topic', e.target.value)} /></label>
          <label>Format<select value={f.format} onChange={(e) => set('format', e.target.value)}><option value="sparkplug">Sparkplug B</option><option value="json">JSON</option></select></label>
        </>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button type="button" onClick={onCancel}>Cancel</button><button className="primary" type="submit">Add</button></div>
      </form>
    </div>
  );
}

function Browse({ c, machines, onClose }: { c: Connection; machines: SetUp['machines']; onClose: () => void }) {
  const [items, setItems] = useState<Found[] | null>(null);
  const [note, setNote] = useState('Asking the collector for the tag list…');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [eq, setEq] = useState('');
  const [role, setRole] = useState('signal');
  const [error, setError] = useState('');
  useEffect(() => {
    let stop = false;
    void (async () => {
      try {
        const { jobId } = await api<{ jobId: number }>('POST', `/api/machine-data/connections/${c.id}/browse`);
        for (let i = 0; i < 60 && !stop; i++) {
          await new Promise((res) => setTimeout(res, 2000));
          const r = await api<{ done: boolean; error?: string | null; items?: Found[]; problems?: string[] }>('GET', `/api/machine-data/browse/${jobId}`);
          if (r.done) { if (r.error) setNote(`The collector could not list the tags: ${r.error}`); else { setItems(r.items ?? []); setNote(''); } return; }
          if (r.problems?.length) setNote(r.problems.join(' '));
        }
      } catch (err) { setNote(problemsOf(err)); }
    })();
    return () => { stop = true; };
  }, [c.id]);
  const pick = async () => {
    setError('');
    try { await api('POST', '/api/machine-data/tags', { connectionId: c.id, equipmentId: Number(eq), role, refs: [...picked] }); onClose(); } catch (err) { setError(problemsOf(err)); }
  };
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <div className="card dialog wider">
        <h2>Tags of {c.name}</h2>
        {note && <p className="muted">{note}</p>}
        {items && (
          <>
            <div className="table-wrap browse-list">
              <table>
                <thead><tr><th></th><th>Tag</th><th>Unit</th><th>Type</th><th>Now</th><th>Picked for</th></tr></thead>
                <tbody>
                  {items.map((it) => (
                    <tr key={it.ref}>
                      <td><input type="checkbox" aria-label={`Pick ${it.name}`} checked={picked.has(it.ref)} disabled={it.pickedFor !== null}
                        onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(it.ref); else n.delete(it.ref); setPicked(n); }} /></td>
                      <td>{it.name}<br /><span className="muted">{it.path || it.ref}</span></td><td>{it.unit}</td><td>{it.dataType}</td>
                      <td>{it.sample === undefined || it.sample === null ? '—' : String(it.sample)}</td>
                      <td>{it.pickedFor ? machines.find((m) => m.id === it.pickedFor)?.code ?? '' : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <label>For the machine
              <select value={eq} onChange={(e) => setEq(e.target.value)}>
                <option value="">Pick a machine</option>
                {machines.map((m) => <option key={m.id} value={m.id}>{m.code} · {m.name}</option>)}
              </select>
            </label>
            <label>Use
              <select value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="signal">Signals to watch</option><option value="run">Running flag (on/off)</option>
              </select>
            </label>
          </>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button type="button" onClick={onClose}>Close</button>
          {items && <button className="primary" disabled={!eq || !picked.size} onClick={() => void pick()}>Pick {picked.size || ''} tags</button>}</div>
      </div>
    </div>
  );
}

function Watches({ s, reload }: { s: SetUp; reload: () => void }) {
  const [adding, setAdding] = useState(false);
  const [approving, setApproving] = useState<Watch | null>(null);
  const [retiring, setRetiring] = useState<Watch | null>(null);
  const [msg, setMsg] = useState('');
  const machine = (id: number) => s.machines.find((m) => m.id === id);
  const analyse = async (w: Watch) => {
    setMsg('Analysing…');
    try { await api('POST', `/api/machine-data/watches/${w.id}/analyse`); setMsg(''); reload(); } catch (err) { setMsg(problemsOf(err)); }
  };
  return (
    <div className="card">
      <h2>Wear watches</h2>
      <p className="muted">A wear watch follows one signal of a machine towards its failure threshold (the Historian's wear model: trend, remaining life and its range). It makes recommendations once a second person has approved it.</p>
      {msg && <p className="muted">{msg}</p>}
      {s.watches.map((w) => (
        <div key={w.id} className="pdm-watch">
          <h3>{machine(w.equipmentId)?.code} · {w.tag} · {w.modeName}
            {w.approvedBy ? <span className="chip chip-ok">Approved by {w.approvedBy}</span> : <span className="chip chip-off">Waiting for approval</span>}
            {w.result && <span className={`chip ${STATUS_CLASS[w.result.status] ?? ''}`}>{STATUS_TEXT[w.result.status] ?? w.result.status}</span>}</h3>
          <p className="muted">Threshold {w.threshold != null ? `${w.threshold} ${w.unit}` : `${Math.round((w.thresholdRel ?? 0) * 100)} % over normal`} ({w.direction === 'up' ? 'rising' : 'falling'}); set up by {w.createdBy}, {plantTime(w.createdAt)}.</p>
          <p>{remainingLine(w.result)}</p>
          {w.result && <WearChart w={w.result} unit={w.unit} />}
          <div className="actions">
            {s.mayDecide && <button onClick={() => void analyse(w)}>Analyse now</button>}
            {s.mayDecide && <button onClick={() => setRetiring(w)}>Retire</button>}
            {w.mayApprove && <button className="primary" onClick={() => setApproving(w)}>Approve</button>}
          </div>
        </div>
      ))}
      {s.mayDecide && <div className="actions"><button className="primary" onClick={() => setAdding(true)}>Set up a wear watch</button></div>}
      {adding && <AddWatch s={s} onCancel={() => setAdding(false)} onDone={() => { setAdding(false); reload(); }} />}
      {approving && (
        <SignDialog meaning="approved" what={`Approve the wear watch on ${machine(approving.equipmentId)?.code} · ${approving.tag} (${approving.modeName}). Its recommendations are advice only.`}
          onCancel={() => setApproving(null)}
          onSign={async ({ proof }) => { await api('POST', `/api/machine-data/watches/${approving.id}/approve`, { proof, contentHash: approving.contentHash }); setApproving(null); reload(); }}>
          <dl className="details"><dt>Signal</dt><dd>{approving.tag}</dd><dt>Failure mode</dt><dd>{approving.modeName}</dd>
            <dt>Threshold</dt><dd>{approving.threshold != null ? `${approving.threshold} ${approving.unit}` : `${Math.round((approving.thresholdRel ?? 0) * 100)} % over normal`}</dd></dl>
        </SignDialog>
      )}
      {retiring && <ReasonDialog title={`Retire the wear watch on ${retiring.tag}`} onCancel={() => setRetiring(null)}
        onSubmit={async (reason) => { await api('POST', `/api/machine-data/watches/${retiring.id}/retire`, { reason }); setRetiring(null); reload(); }} />}
    </div>
  );
}

function AddWatch({ s, onDone, onCancel }: { s: SetUp; onDone: () => void; onCancel: () => void }) {
  const signals = s.tags.filter((t) => t.role === 'signal' && t.dataType === 'number');
  const [f, setF] = useState({ tagId: '', covariateTagId: '', modeKey: 'generic', kind: 'value', threshold: '', rel: '', direction: 'up' });
  const [error, setError] = useState('');
  const tag = signals.find((t) => String(t.id) === f.tagId);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api('POST', '/api/machine-data/watches', { tagId: Number(f.tagId), covariateTagId: f.covariateTagId ? Number(f.covariateTagId) : null, modeKey: f.modeKey,
        threshold: f.kind === 'value' ? Number(f.threshold) : null, thresholdRel: f.kind === 'rel' ? Number(f.rel) / 100 : null, direction: f.direction });
      onDone();
    } catch (err) { setError(problemsOf(err)); }
  };
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  const code = (id: number) => s.machines.find((m) => m.id === id)?.code ?? '';
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog" onSubmit={submit}>
        <h2>Set up a wear watch</h2>
        <label>Signal
          <select value={f.tagId} onChange={(e) => set('tagId', e.target.value)}>
            <option value="">Pick a machine signal</option>
            {signals.map((t) => <option key={t.id} value={t.id}>{code(t.equipmentId)} · {t.name}{t.unit ? ` (${t.unit})` : ''}</option>)}
          </select>
        </label>
        <label>Failure mode
          <select value={f.modeKey} onChange={(e) => set('modeKey', e.target.value)}>
            {s.modes.map((m) => <option key={m.key} value={m.key}>{m.name}</option>)}
          </select>
        </label>
        <label>Failure threshold
          <select value={f.kind} onChange={(e) => set('kind', e.target.value)}><option value="value">A value (from the machine supplier or engineering)</option><option value="rel">A rise over normal (%)</option></select>
        </label>
        {f.kind === 'value' ? <label>Threshold{tag?.unit ? ` (${tag.unit})` : ''}<input inputMode="decimal" value={f.threshold} onChange={(e) => set('threshold', e.target.value)} /></label>
          : <label>Rise over normal (%)<input inputMode="decimal" value={f.rel} onChange={(e) => set('rel', e.target.value)} /></label>}
        <label>Direction<select value={f.direction} onChange={(e) => set('direction', e.target.value)}><option value="up">Rising is wear</option><option value="down">Falling is wear</option></select></label>
        <label>Load signal (optional: a heavier load is not taken for wear)
          <select value={f.covariateTagId} onChange={(e) => set('covariateTagId', e.target.value)}>
            <option value="">None</option>
            {signals.filter((t) => tag && t.equipmentId === tag.equipmentId && t.id !== tag.id).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button type="button" onClick={onCancel}>Cancel</button><button className="primary" type="submit">Set up</button></div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- model card
function HowItWorks() {
  const [m, setM] = useState<{ mode: string; enabled: boolean; historianLinked: boolean; workerUp: boolean; counts: Record<string, number>; modes: Mode[] } | null>(null);
  useEffect(() => { void api<NonNullable<typeof m>>('GET', '/api/maintenance/model').then(setM).catch(() => setM(null)); }, []);
  if (!m) return <p>Loading…</p>;
  const c = m.counts;
  return (
    <>
      <div className="card">
        <h2>How predictions work</h2>
        <p><strong>Machine data (main).</strong> A collector reads the machines' PLCs (OPC UA, Modbus TCP, MQTT/Sparkplug B), read only. For each wear watch the analysis
          takes the signal's 10-minute values of the last 60 days, keeps the steady running hours, corrects for load if a load signal is given, sets the normal level, finds
          when the change started (CUSUM), fits three wear shapes (straight, exponential, power) and gives the remaining life to the threshold with a range (bootstrap).
          A flat or spiking sensor gives "sensor suspect" instead of a maintenance warning. A repair restarts the trend.</p>
        <p><strong>The same engine as the Historian.</strong> LEAD runs the Historian's own collector and analysis images, not a copy, and plans with the Historian's rules:
          by when = remaining life minus 30 % (at least 2 days), earlier if the machine is reserved before; early in the wear (no remaining-life estimate yet) 30 % of the
          time at the current rate; priority urgent / high / medium / low from the status and the days left.</p>
        <p><strong>Logbook history (supporting).</strong> The failure mode of each breakdown is read from its text (library words and letter fragments). The same failure
          mode on the same machine twice or more within 180 days is a repeat failure: find the root cause.</p>
        <p><strong>Calibration (D-102).</strong> Each calibration records the error found before adjustment (as found) and after it (as left) against the item's tolerance.
          The drift rate is the change from one calibration's as-left to the next one's as-found, per day. From it: the error expected today, the date it would reach the
          tolerance and, with two intervals or more, an interval proposal (shorter if it would go out before the next calibration, longer if it stays within half the
          tolerance) that QA approves or rejects with an e-signature; the interval itself is changed in master data. An as-found error outside the tolerance lists the
          batches that used the item since its last good calibration. With machine data, calibration watches compare two sensors on the same thing, read a smart
          transmitter's own status, and look for a reading creeping over weeks in the same kind of run. All of it is a suggestion to the calibration owner.</p>
        <p><strong>Breakdown readings (D-103).</strong> When a breakdown is recorded, the readings of the machine's tags of the 30 minutes before it, and the alarms in
          that window, are copied into the record (read only, with a check sum) and given to the breakdown suggestion.</p>
        <p><strong>With the Historian linked</strong> its recommendations are listed here too. Same machine and failure mode: the Historian's counts, LEAD's own is shown as covered.</p>
        <p><strong>Limits.</strong> Advice only: a person decides, and nothing changes an item's status, a due date or a maintenance interval. A wear watch needs a sensible
          threshold from engineering and a few days of data; few breakdowns mean few history findings. The confidence on each card says how sure the estimate is.</p>
      </div>
      <div className="card">
        <h2>Now</h2>
        <ul className="plain">
          <li>LEAD's own predictions: {m.enabled ? 'switched on' : 'switched off'} at this site.</li>
          <li>Machine data: {m.mode === 'historian' ? 'from the Historian (linked)' : m.mode === 'own' ? `LEAD's own collector; analysis worker ${m.workerUp ? 'answering' : 'not answering'}` : 'not set up on this server'}.</li>
          <li>Recommendations made by LEAD: {c.made ?? 0}; done {c.done ?? 0}, dismissed {c.dismissed ?? 0}, resolved by themselves {c.resolved ?? 0}, covered by a stronger one {c.superseded ?? 0}.</li>
          <li>Machines that broke down while a recommendation was still open: {c.failed_while_open ?? 0}.</li>
        </ul>
      </div>
      <div className="card">
        <h2>Failure-mode library</h2>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Failure mode</th><th>What to do</th><th>If ignored</th></tr></thead>
            <tbody>{m.modes.map((x) => <tr key={x.key}><td>{x.name}</td><td>{x.action}</td><td>{x.effect}</td></tr>)}</tbody>
          </table>
        </div>
      </div>
    </>
  );
}
