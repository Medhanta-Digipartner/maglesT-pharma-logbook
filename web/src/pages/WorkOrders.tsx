import { useEffect, useState, type FormEvent } from 'react';
import { api, plantDay, plantTime, refusalLines, type BreakdownItem, type Equipment, type Me, type Due, DUE_LABEL } from '../api.js';
import { SignDialog } from '../components/SignDialog.js';
import { serverNowMs, plantDayFromNow } from '../clock.js';

// Engineering work orders (owner decision, 22 Nov 2026): a list, a page per work order, a tab on the equipment page.
// Raised from a breakdown, a due preventive maintenance or calibration, or by hand; people are picked from the list.
export interface WorkOrder {
  id: number; number: string; equipmentId: number; code: string; name?: string; kind: string; kindLabel: string; title: string; description: string;
  status: 'open' | 'in_progress' | 'done' | 'closed'; statusLabel: string; overdue: boolean; entryId: number | null; sourceRef?: string | null; assignedTo: number | null; assignedToName: string | null;
  targetDate: string | null; raisedBy: string; raisedAt: string; startedAt: string | null; workDone: string; parts: { name: string; partNumber: string; quantity: number }[];
  partsText: string; timeMinutes: number | null; timeText: string; doneBy: string | null; doneAt: string | null; closedBy: string | null; closedAt: string | null;
  mayDo: boolean; mayClose: boolean;
  signatures?: { meaning: string; by: string; at: string }[]; history?: { at: string; by: string; text: string }[]; doneHash?: string; closeHash?: string;
}
interface Person { id: number; name: string }
const STATUS_CHIP: Record<string, string> = { open: 'chip-warn', in_progress: 'chip-warn', done: 'chip-ok', closed: 'chip-ok' };
const KINDS: [string, string][] = [['breakdown', 'Breakdown'], ['preventive', 'Preventive maintenance'], ['calibration', 'Calibration'], ['other', 'Other']];
const problemsOf = (err: unknown) => refusalLines(err, {}).join(' ');

export const woStatusChip = (w: Pick<WorkOrder, 'status' | 'statusLabel' | 'overdue'>) => (
  <><span className={`chip ${STATUS_CHIP[w.status]}`}>{w.statusLabel}</span>{w.overdue && <> <span className="chip chip-bad">Overdue</span></>}</>
);
const mayRaise = (me: Me) => me.permissions.includes('logbook.workorder.raise');

// The box that raises a work order; what the caller knows is filled in (item, kind, title, description, breakdown).
export interface RaisePreset { equipmentId?: number; kind?: string; title?: string; description?: string; entryId?: number }
export function RaiseDialog({ preset, equipment, onDone, onCancel }: { preset: RaisePreset; equipment: Equipment[]; onDone: (id: number) => void; onCancel: () => void }) {
  const [f, setF] = useState({ equipmentId: String(preset.equipmentId ?? ''), kind: preset.kind ?? 'other', title: preset.title ?? '', description: preset.description ?? '', targetDate: '', assignedTo: '' });
  const [people, setPeople] = useState<Person[]>([]);
  const [error, setError] = useState('');
  // Optional: link one of the item's open breakdowns that has no work order yet.
  const [breakdowns, setBreakdowns] = useState<BreakdownItem[]>([]);
  const [linked, setLinked] = useState<number | null>(preset.entryId ?? null);
  useEffect(() => { void api<Person[]>('GET', '/api/workorders/people').then(setPeople).catch(() => setPeople([])); }, []);
  useEffect(() => {
    setBreakdowns([]);
    if (preset.entryId !== undefined || !f.equipmentId) return;
    const day = (offset: number) => plantDayFromNow(offset);
    void api<{ items: BreakdownItem[] }>('GET', `/api/breakdowns?fromDay=${day(-365)}&toDay=${day(1)}&equipmentId=${f.equipmentId}`)
      .then((r) => setBreakdowns(r.items.filter((b) => !b.workOrder && b.status !== 'released'))).catch(() => setBreakdowns([]));
  }, [f.equipmentId]);
  const link = (v: string) => {
    const b = breakdowns.find((x) => String(x.entryId) === v);
    setLinked(b ? b.entryId : null);
    if (b) setF({ ...f, kind: 'breakdown', title: f.title || b.description.slice(0, 120), description: f.description || b.description });
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const r = await api<{ id: number }>('POST', '/api/workorders', { equipmentId: Number(f.equipmentId), kind: f.kind, title: f.title, description: f.description,
        targetDate: f.targetDate || null, assignedTo: f.assignedTo ? Number(f.assignedTo) : null, entryId: linked });
      onDone(r.id);
    } catch (err) { setError(problemsOf(err)); }
  };
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog" onSubmit={submit}>
        <h2>Raise a work order</h2>
        <label>Item
          <select value={f.equipmentId} onChange={(e) => set('equipmentId', e.target.value)} disabled={preset.equipmentId !== undefined} required>
            <option value="">Choose…</option>
            {equipment.filter((q) => q.active).map((q) => <option key={q.id} value={q.id}>{q.code} · {q.name}</option>)}
          </select>
        </label>
        {preset.entryId === undefined && breakdowns.length > 0 && (
          <label>For a breakdown (optional)
            <select value={linked ?? ''} onChange={(e) => link(e.target.value)}>
              <option value="">None</option>
              {breakdowns.map((b) => <option key={b.entryId} value={b.entryId}>{plantTime(b.occurredAt)} · {b.description.slice(0, 60)}</option>)}
            </select>
          </label>
        )}
        <label>Kind
          <select value={f.kind} onChange={(e) => set('kind', e.target.value)} disabled={linked !== null}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </label>
        <label>Title<input value={f.title} onChange={(e) => set('title', e.target.value)} maxLength={200} required /></label>
        <label>What is to be done<textarea value={f.description} onChange={(e) => set('description', e.target.value)} maxLength={2000} /></label>
        <label>Assigned to
          <select value={f.assignedTo} onChange={(e) => set('assignedTo', e.target.value)}>
            <option value="">Nobody yet</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Target date<input type="date" value={f.targetDate} onChange={(e) => set('targetDate', e.target.value)} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button type="button" onClick={onCancel}>Cancel</button><button className="primary" type="submit">Raise</button></div>
      </form>
    </div>
  );
}

function Table({ items, onOpen, showItem }: { items: WorkOrder[]; onOpen: (id: number) => void; showItem: boolean }) {
  if (!items.length) return <p className="muted">No work orders.</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>Number</th>{showItem && <th>Item</th>}<th>Kind</th><th>Title</th><th>Status</th><th>Assigned to</th><th>Raised</th><th>Target date</th><th>Closed</th></tr></thead>
        <tbody>
          {items.map((w) => (
            <tr key={w.id} className="clickable" onClick={() => onOpen(w.id)}>
              <td className="nowrap"><strong>{w.number}</strong></td>
              {showItem && <td>{w.code}<br /><span className="muted">{w.name}</span></td>}
              <td>{w.kindLabel}</td>
              <td>{w.title}</td>
              <td>{woStatusChip(w)}</td>
              <td>{w.assignedToName ?? <span className="muted">Nobody yet</span>}</td>
              <td>{plantTime(w.raisedAt)}<br /><span className="muted">{w.raisedBy}</span></td>
              <td>{w.targetDate ? plantDay(w.targetDate) : '—'}</td>
              <td>{w.closedAt ? plantTime(w.closedAt) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The menu page: every work order, newest first, by status and item.
export function WorkOrders({ me, openId, onOpenItem }: { me: Me; openId?: number; onOpenItem: (equipmentId: number) => void }) {
  const [equipment, setEquipment] = useState<Equipment[]>([]);
  const [f, setF] = useState({ status: '', equipmentId: '', overdue: '' });
  const [items, setItems] = useState<WorkOrder[] | null>(null);
  const [open, setOpen] = useState<number | undefined>(openId);
  const [raising, setRaising] = useState(false);
  const query = () => new URLSearchParams(Object.entries(f).filter(([, v]) => v !== '')).toString();
  const load = async (q = query()) => setItems((await api<{ items: WorkOrder[] }>('GET', `/api/workorders?${q}`)).items);
  useEffect(() => { void api<Equipment[]>('GET', '/api/equipment').then(setEquipment); void load(); }, []);
  if (open !== undefined) return <WorkOrderPage me={me} id={open} onBack={() => { setOpen(undefined); void load(); }} onOpenItem={onOpenItem} />;
  const set = (k: keyof typeof f, v: string) => { const n = { ...f, [k]: v }; setF(n); void load(new URLSearchParams(Object.entries(n).filter(([, x]) => x !== '')).toString()); };
  return (
    <>
      <h1>Work orders</h1>
      <div className="card row">
        <label>Status
          <select value={f.status} onChange={(e) => set('status', e.target.value)}>
            <option value="">All</option><option value="open">Open</option><option value="in_progress">In progress</option><option value="done">Done</option><option value="closed">Closed</option>
          </select>
        </label>
        <label>Item
          <select value={f.equipmentId} onChange={(e) => set('equipmentId', e.target.value)}>
            <option value="">All items</option>
            {equipment.map((q) => <option key={q.id} value={q.id}>{q.code} · {q.name}</option>)}
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={f.overdue === '1'} onChange={(e) => set('overdue', e.target.checked ? '1' : '')} />Overdue only</label>
        {mayRaise(me) && <button className="primary" onClick={() => setRaising(true)}>+ Raise a work order</button>}
        <a className="button" href="/api/workorders.csv">CSV</a>
      </div>
      {items && <Table items={items} onOpen={setOpen} showItem />}
      {raising && <RaiseDialog preset={{}} equipment={equipment} onCancel={() => setRaising(false)} onDone={(id) => { setRaising(false); setOpen(id); }} />}
    </>
  );
}

// One work order: details, assign, start, record the work, Done (doer's signature), Close (second person's).
export function WorkOrderPage({ me, id, onBack, onOpenItem }: { me: Me; id: number; onBack: () => void; onOpenItem: (equipmentId: number) => void }) {
  const [w, setW] = useState<(WorkOrder & { mayRaise: boolean }) | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [error, setError] = useState('');
  const [signing, setSigning] = useState<'done' | 'close' | null>(null);
  const [work, setWork] = useState({ workDone: '', hours: '', minutes: '', parts: [] as { name: string; partNumber: string; quantity: string }[] });
  const load = async () => {
    const r = await api<WorkOrder & { mayRaise: boolean }>('GET', `/api/workorders/${id}`);
    setW(r);
    const m = r.timeMinutes ?? 0;
    setWork({ workDone: r.workDone, hours: r.timeMinutes === null ? '' : String(Math.floor(m / 60)), minutes: r.timeMinutes === null ? '' : String(m % 60),
      parts: r.parts.map((p) => ({ name: p.name, partNumber: p.partNumber, quantity: String(p.quantity) })) });
  };
  useEffect(() => { void load(); void api<Person[]>('GET', '/api/workorders/people').then(setPeople).catch(() => setPeople([])); }, [id]);
  if (!w) return <p className="muted">Loading…</p>;
  const act = async (fn: () => Promise<unknown>) => { setError(''); try { await fn(); await load(); } catch (err) { setError(problemsOf(err)); } };
  const saveWork = (e: FormEvent) => { e.preventDefault(); void act(() => api('POST', `/api/workorders/${id}/work`, {
    workDone: work.workDone, timeMinutes: (Number(work.hours) || 0) * 60 + (Number(work.minutes) || 0),
    parts: work.parts.filter((p) => p.name.trim()).map((p) => ({ name: p.name, partNumber: p.partNumber, quantity: Number(p.quantity) || 1 })) })); };
  const setPart = (i: number, k: 'name' | 'partNumber' | 'quantity', v: string) => setWork({ ...work, parts: work.parts.map((p, n) => (n === i ? { ...p, [k]: v } : p)) });
  const editing = w.status === 'in_progress' && w.mayDo;

  return (
    <>
      <p><button className="link" onClick={onBack}>← All work orders</button></p>
      <h1>{w.number} · {w.title}</h1>
      <p className="muted">{w.kindLabel} · <button className="link" onClick={() => onOpenItem(w.equipmentId)}>{w.code}{w.name ? ` · ${w.name}` : ''}</button> · {woStatusChip(w)}</p>
      <div className="card">
        <dl className="details">
          <dt>What is to be done</dt><dd>{w.description || '—'}</dd>
          <dt>Raised</dt><dd>{plantTime(w.raisedAt)} by {w.raisedBy}</dd>
          <dt>Assigned to</dt>
          <dd>{w.assignedToName ?? 'Nobody yet'}
            {w.mayRaise && (w.status === 'open' || w.status === 'in_progress') && (
              <> <select aria-label="Assign to" value="" onChange={(e) => e.target.value && void act(() => api('POST', `/api/workorders/${id}/assign`, { userId: Number(e.target.value) }))}>
                <option value="">{w.assignedToName ? 'Give to someone else…' : 'Assign to…'}</option>
                {people.filter((p) => p.id !== w.assignedTo).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></>
            )}
          </dd>
          <dt>Target date</dt><dd>{w.targetDate ? plantDay(w.targetDate) : '—'}</dd>
          {w.sourceRef?.startsWith('historian:rec:') && <><dt>From</dt><dd>Historian recommendation {w.sourceRef.slice('historian:rec:'.length)}</dd></>}
          {w.sourceRef?.startsWith('erp:') && <><dt>From</dt><dd>ERP maintenance order {w.sourceRef.slice('erp:'.length)} (the ERP is told when this work order is done)</dd></>}
          {w.sourceRef?.startsWith('logbook:rec:') && <><dt>From</dt><dd>LEAD maintenance recommendation {w.sourceRef.slice('logbook:rec:'.length)} (advice only)</dd></>}
          {w.entryId !== null && <><dt>Breakdown</dt><dd><button className="link" onClick={() => onOpenItem(w.equipmentId)}>Open the breakdown on the item page</button></dd></>}
          {w.startedAt && <><dt>Started</dt><dd>{plantTime(w.startedAt)}</dd></>}
          {w.status !== 'in_progress' && w.workDone && <><dt>Work done</dt><dd>{w.workDone}</dd><dt>Spare parts used</dt><dd>{w.partsText || 'None'}</dd><dt>Time spent</dt><dd>{w.timeText}</dd></>}
          {w.doneAt && <><dt>Done</dt><dd>{plantTime(w.doneAt)} by {w.doneBy}</dd></>}
          {w.closedAt && <><dt>Closed</dt><dd>{plantTime(w.closedAt)} by {w.closedBy}</dd></>}
        </dl>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          {w.status === 'open' && w.mayDo && <button className="primary" onClick={() => void act(() => api('POST', `/api/workorders/${id}/start`, {}))}>Start work</button>}
          {w.status === 'done' && w.mayClose && <button className="primary" onClick={() => setSigning('close')}>Close work order</button>}
          <a className="button" href={`/api/workorders/${id}/export.pdf`}>PDF</a>
        </div>
      </div>

      {editing && (
        <form className="card" onSubmit={saveWork}>
          <h2>Work done</h2>
          <label>What was done<textarea value={work.workDone} onChange={(e) => setWork({ ...work, workDone: e.target.value })} maxLength={4000} required /></label>
          <h3>Spare parts used</h3>
          {work.parts.map((p, i) => (
            <div className="row" key={i}>
              <label>Part<input value={p.name} onChange={(e) => setPart(i, 'name', e.target.value)} /></label>
              <label>Part no.<input value={p.partNumber} onChange={(e) => setPart(i, 'partNumber', e.target.value)} /></label>
              <label>Quantity<input inputMode="decimal" value={p.quantity} onChange={(e) => setPart(i, 'quantity', e.target.value)} /></label>
              <button type="button" onClick={() => setWork({ ...work, parts: work.parts.filter((_, n) => n !== i) })}>Remove</button>
            </div>
          ))}
          <div className="row"><button type="button" onClick={() => setWork({ ...work, parts: [...work.parts, { name: '', partNumber: '', quantity: '1' }] })}>+ Add a spare part</button></div>
          <div className="row">
            <label>Time spent: hours<input inputMode="numeric" value={work.hours} onChange={(e) => setWork({ ...work, hours: e.target.value })} /></label>
            <label>minutes<input inputMode="numeric" value={work.minutes} onChange={(e) => setWork({ ...work, minutes: e.target.value })} /></label>
          </div>
          <div className="actions">
            <button type="submit">Save the work</button>
            <button type="button" className="primary" disabled={!w.workDone || w.timeMinutes === null} title={w.workDone ? '' : 'Save the work first'} onClick={() => setSigning('done')}>Mark done (sign)</button>
          </div>
        </form>
      )}

      {w.signatures && w.signatures.length > 0 && (
        <div className="card"><h2>Signatures</h2>{w.signatures.map((s) => <p key={s.meaning}>{s.meaning}: {s.by}, {plantTime(s.at)}</p>)}</div>
      )}
      {w.history && (
        <div className="card"><h2>Audit trail</h2>
          <table><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead>
            <tbody>{w.history.map((h, i) => <tr key={i}><td>{plantTime(h.at)}</td><td>{h.by}</td><td>{h.text}</td></tr>)}</tbody></table>
        </div>
      )}

      {signing && (
        <SignDialog meaning={signing === 'done' ? 'performed' : 'closed'} what={signing === 'done' ? `Work order ${w.number}: the work was done as recorded below.` : `Close work order ${w.number}, done by ${w.doneBy}.`}
          onCancel={() => setSigning(null)}
          onSign={async ({ proof }) => {
            await api('POST', `/api/workorders/${id}/${signing === 'done' ? 'done' : 'close'}`, { proof, contentHash: signing === 'done' ? w.doneHash : w.closeHash });
            setSigning(null);
            await load();
          }}>
          <p>{w.workDone}</p>
          <p className="muted">Spare parts: {w.partsText || 'None'} · Time spent: {w.timeText}</p>
        </SignDialog>
      )}
    </>
  );
}

// The "Work orders" tab of an item: its work orders, raise by hand, and what is due now (preventive maintenance, calibration).
export function WorkOrdersTab({ me, equipment, dues, onOpen }: { me: Me; equipment: Equipment; dues: Due[]; onOpen: (id: number) => void }) {
  const [items, setItems] = useState<WorkOrder[] | null>(null);
  const [raising, setRaising] = useState<RaisePreset | null>(null);
  const load = async () => setItems((await api<{ items: WorkOrder[] }>('GET', `/api/workorders?equipmentId=${equipment.id}`)).items);
  useEffect(() => { void load(); }, [equipment.id]);
  const raise = mayRaise(me);
  const due = dues.filter((d) => (d.kind === 'pm' || d.kind === 'calibration') && (d.overdue || d.soon));
  return (
    <>
      {raise && <div className="row"><button className="primary" onClick={() => setRaising({ equipmentId: equipment.id })}>+ Raise a work order</button></div>}
      {raise && due.map((d) => (
        <p key={d.kind}><span className="reason">{DUE_LABEL[d.kind]} {d.overdue ? 'overdue since' : 'due'} {plantDay(d.due)}</span>{' '}
          <button onClick={() => setRaising({ equipmentId: equipment.id, kind: d.kind === 'pm' ? 'preventive' : 'calibration', title: `${DUE_LABEL[d.kind]} of ${equipment.code}` })}>Raise a work order</button></p>
      ))}
      <HistorianRecs equipment={equipment} onOpen={onOpen} />
      <ErpOrders equipment={equipment} onOpen={onOpen} />
      {items && <Table items={items.map((w) => ({ ...w, name: equipment.name }))} onOpen={onOpen} showItem={false} />}
      {raising && <RaiseDialog preset={raising} equipment={[equipment]} onCancel={() => setRaising(null)} onDone={(id) => { setRaising(null); onOpen(id); }} />}
    </>
  );
}

// D-96: the Historian's open and planned maintenance recommendations for this machine (read only), each planned in LEAD as
// a preventive work order with one click: everything is pulled from the Historian; the person and the date may be changed.
interface HistorianRec {
  recommendationId: number; failureMode: string; action: string; checks: string; priority: string; status: string; dueDate: string; plannedFor: string | null;
  assignee: string | null; signalText: string; remainingText: string; progressPct: number | null; machineUrl: string | null; targetDate: string; assigneeId: number | null;
  workOrder: { id: number; number: string; status: string; statusLabel: string } | null;
}
const PRIORITY_CHIP: Record<string, string> = { urgent: 'chip-bad', high: 'chip-bad', medium: 'chip-warn', low: '' };
function HistorianRecs({ equipment, onOpen }: { equipment: Equipment; onOpen: (id: number) => void }) {
  const [r, setR] = useState<{ linked: boolean; off?: string; mayPlan?: boolean; items: HistorianRec[] } | null>(null);
  const [planning, setPlanning] = useState<HistorianRec | null>(null);
  useEffect(() => { void api<NonNullable<typeof r>>('GET', `/api/workorders/historian?equipmentId=${equipment.id}`).then(setR).catch(() => setR(null)); }, [equipment.id]);
  if (!r || !r.linked) return null;
  return (
    <div className="card">
      <h2>Historian maintenance recommendations</h2>
      {r.off ? <p className="muted">{r.off}</p> : !r.items.length ? <p className="muted">No open recommendations from the Historian for this machine.</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Failure mode</th><th>Priority</th><th>Signal</th><th>Remaining</th><th>Due</th><th>Planned for</th><th>Work order</th></tr></thead>
            <tbody>
              {r.items.map((x) => (
                <tr key={x.recommendationId}>
                  <td><strong>{x.failureMode}</strong><br /><span className="muted">{x.action}</span>
                    {x.machineUrl && <><br /><a href={x.machineUrl} target="_blank" rel="noopener noreferrer">Open in the Historian</a></>}</td>
                  <td><span className={`chip ${PRIORITY_CHIP[x.priority] ?? ''}`}>{x.priority}</span></td>
                  <td>{x.signalText}{x.progressPct !== null && <><br /><span className="muted">{Math.round(x.progressPct)}% of the way to the threshold</span></>}</td>
                  <td>{x.remainingText || '—'}</td>
                  <td>{plantDay(x.dueDate)}</td>
                  <td>{x.plannedFor ? plantDay(x.plannedFor) : '—'}{x.assignee && <><br /><span className="muted">{x.assignee}</span></>}</td>
                  <td>{x.workOrder ? <button className="link" onClick={() => onOpen(x.workOrder!.id)}>{x.workOrder.number}</button>
                    : r.mayPlan ? <button className="primary" onClick={() => setPlanning(x)}>Plan in LEAD</button> : <span className="muted">Not planned</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {planning && <PlanDialog rec={planning} equipment={equipment} onCancel={() => setPlanning(null)} onDone={(id) => { setPlanning(null); onOpen(id); }} />}
    </div>
  );
}

function PlanDialog({ rec, equipment, onDone, onCancel }: { rec: HistorianRec; equipment: Equipment; onDone: (id: number) => void; onCancel: () => void }) {
  const [people, setPeople] = useState<Person[]>([]);
  const [f, setF] = useState({ targetDate: rec.targetDate, assignedTo: rec.assigneeId ? String(rec.assigneeId) : '' });
  const [error, setError] = useState('');
  useEffect(() => { void api<Person[]>('GET', '/api/workorders/people').then(setPeople).catch(() => setPeople([])); }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const r = await api<{ id: number }>('POST', `/api/workorders/historian/${rec.recommendationId}`, { targetDate: f.targetDate || null, assignedTo: f.assignedTo ? Number(f.assignedTo) : null });
      onDone(r.id);
    } catch (err) { setError(problemsOf(err)); }
  };
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog" onSubmit={submit}>
        <h2>Plan preventive maintenance</h2>
        <p><strong>{equipment.code} · {rec.failureMode}</strong></p>
        <dl className="details">
          <dt>Action</dt><dd>{rec.action}</dd>
          {rec.checks && <><dt>Checks</dt><dd>{rec.checks}</dd></>}
          <dt>Historian signal</dt><dd>{rec.signalText}{rec.remainingText && `; remaining ${rec.remainingText}`}</dd>
        </dl>
        <label>Assigned to
          <select value={f.assignedTo} onChange={(e) => setF({ ...f, assignedTo: e.target.value })}>
            <option value="">Nobody yet</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {rec.assignee && !rec.assigneeId && <p className="muted">The Historian names {rec.assignee}, who is not in the list of people for work orders.</p>}
        <label>Target date<input type="date" value={f.targetDate} onChange={(e) => setF({ ...f, targetDate: e.target.value })} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button type="button" onClick={onCancel}>Cancel</button><button className="primary" type="submit">Plan in LEAD</button></div>
      </form>
    </div>
  );
}

// D-108 (pull, don't type): the ERP's open maintenance orders for this machine (read only, the plant's ERP through the ERP
// Connector), matched on master data's ERP equipment number. "Raise work order from this" fills the work order from the
// order; only the person and the date may be changed. The ERP is told when the work order is done (by the Connector).
interface ErpOrder {
  orderNumber: string; orderType: string; equipmentNumber: string; description: string; plannedStart: string | null; plannedEnd: string | null;
  priority: string | null; priorityLabel: string | null; status: string; notificationNumber: string | null; maintenancePlan: string | null;
  activityType: string | null; systemLabel: string; simulated: boolean; kind: string; targetDate: string | null;
  workOrder: { id: number; number: string; status: string; statusLabel: string } | null;
}
const KIND_LABEL = Object.fromEntries(KINDS);
const plannedText = (o: ErpOrder) => {
  const a = o.plannedStart ? plantDay(o.plannedStart) : '';
  const b = o.plannedEnd && o.plannedEnd !== o.plannedStart ? plantDay(o.plannedEnd) : '';
  return a && b ? `${a} to ${b}` : a || b || '—';
};
function ErpOrders({ equipment, onOpen }: { equipment: Equipment; onOpen: (id: number) => void }) {
  const [r, setR] = useState<{ linked: boolean; erpCode?: string | null; off?: string; mayRaise?: boolean; items: ErpOrder[] } | null>(null);
  const [raising, setRaising] = useState<ErpOrder | null>(null);
  useEffect(() => { void api<NonNullable<typeof r>>('GET', `/api/workorders/erp?equipmentId=${equipment.id}`).then(setR).catch(() => setR(null)); }, [equipment.id]);
  if (!r || !r.linked) return null;
  return (
    <div className="card">
      <h2>ERP maintenance orders</h2>
      {r.off ? <p className="muted">{r.off}</p>
        : !r.erpCode ? <p className="muted">This machine has no ERP equipment number in master data, so its ERP orders cannot be shown.</p>
        : !r.items.length ? <p className="muted">No open maintenance orders in the ERP for this machine (ERP equipment {r.erpCode}).</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Order</th><th>Type</th><th>Description</th><th>Planned</th><th>Priority</th><th>ERP status</th><th>Work order</th></tr></thead>
            <tbody>
              {r.items.map((x) => (
                <tr key={x.orderNumber}>
                  <td><strong>{x.orderNumber}</strong>{x.notificationNumber && <><br /><span className="muted">Notification {x.notificationNumber}</span></>}</td>
                  <td>{x.orderType}<br /><span className="muted">{KIND_LABEL[x.kind]}</span></td>
                  <td>{x.description}{x.maintenancePlan && <><br /><span className="muted">Plan {x.maintenancePlan}</span></>}</td>
                  <td>{plannedText(x)}</td>
                  <td>{x.priorityLabel ?? '—'}</td>
                  <td>{x.status}</td>
                  <td>{x.workOrder ? <button className="link" onClick={() => onOpen(x.workOrder!.id)}>{x.workOrder.number}</button>
                    : r.mayRaise ? <button className="primary" onClick={() => setRaising(x)}>Raise work order from this</button> : <span className="muted">No work order</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {raising && <ErpRaiseDialog order={raising} equipment={equipment} onCancel={() => setRaising(null)} onDone={(id) => { setRaising(null); onOpen(id); }} />}
    </div>
  );
}

function ErpRaiseDialog({ order, equipment, onDone, onCancel }: { order: ErpOrder; equipment: Equipment; onDone: (id: number) => void; onCancel: () => void }) {
  const [people, setPeople] = useState<Person[]>([]);
  const [f, setF] = useState({ targetDate: order.targetDate ?? '', assignedTo: '' });
  const [error, setError] = useState('');
  useEffect(() => { void api<Person[]>('GET', '/api/workorders/people').then(setPeople).catch(() => setPeople([])); }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      const r = await api<{ id: number }>('POST', `/api/workorders/erp/${encodeURIComponent(order.orderNumber)}`,
        { equipmentId: equipment.id, targetDate: f.targetDate || null, assignedTo: f.assignedTo ? Number(f.assignedTo) : null });
      onDone(r.id);
    } catch (err) { setError(problemsOf(err)); }
  };
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog" onSubmit={submit}>
        <h2>Raise a work order from the ERP</h2>
        <dl className="details">
          <dt>Item</dt><dd>{equipment.code} · {equipment.name}</dd>
          <dt>Kind</dt><dd>{KIND_LABEL[order.kind]}</dd>
          <dt>Title</dt><dd>{order.description || `ERP order ${order.orderNumber}`}</dd>
          <dt>ERP order</dt><dd>{order.orderNumber} ({order.orderType}{order.activityType ? `, ${order.activityType}` : ''}) · {order.systemLabel}</dd>
          <dt>Planned in the ERP</dt><dd>{plannedText(order)}</dd>
          {order.maintenancePlan && <><dt>Maintenance plan</dt><dd>{order.maintenancePlan}</dd></>}
          {order.notificationNumber && <><dt>Notification</dt><dd>{order.notificationNumber}</dd></>}
        </dl>
        <label>Assigned to
          <select value={f.assignedTo} onChange={(e) => setF({ ...f, assignedTo: e.target.value })}>
            <option value="">Nobody yet</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Target date<input type="date" value={f.targetDate} onChange={(e) => setF({ ...f, targetDate: e.target.value })} /></label>
        <p className="muted">When this work order is done, the ERP is told through the ERP Connector.</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button type="button" onClick={onCancel}>Cancel</button><button className="primary" type="submit">Raise work order</button></div>
      </form>
    </div>
  );
}
