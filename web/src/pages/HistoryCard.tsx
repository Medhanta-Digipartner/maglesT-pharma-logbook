import { useEffect, useState, type FormEvent } from 'react';
import {
  api, useOf, can, ApiError, EMPTY_DETAILS, MEANING_LABEL, plantDay, plantTime, QUALIFICATION_LABEL, refusalLines, TYPE_LABEL, UNSIGNED_OLDER, unsignedOlder,
  type Details, type Equipment, type EquipmentCard, type HistoryEvent, type Me, type Product,
} from '../api.js';
import { StatusChip } from '../components/StatusChip.js';
import { ITEM_ACTION_LABEL } from '../../../server/labels.js';
import { Summary, VoiceLinks } from './EquipmentPage.js';
import { VoiceNoteDialog } from '../components/VoiceNote.js';
import { SopPicker } from '../components/SopPicker.js';
import { serverNow, plantDayFromNow } from '../clock.js';

const day = (offset: number) => plantDayFromNow(offset);

// Equipment history card (S9, D-25): the details, current status and the full life history of one item.
export function HistoryCard({ me, equipment, products = [] }: { me: Me; equipment: Equipment; products?: Product[] }) {
  const [fromDay, setFromDay] = useState(day(-365));
  const [toDay, setToDay] = useState(day(0));
  const [type, setType] = useState('');
  const [data, setData] = useState<(EquipmentCard & { events: HistoryEvent[]; notes?: string[] }) | null>(null);
  const [editing, setEditing] = useState(false);
  const [listening, setListening] = useState<number | null>(null);
  const [error, setError] = useState('');

  const query = () => `fromDay=${fromDay}&toDay=${toDay}${type ? `&types=${type}` : ''}`;
  const load = async () => {
    setError('');
    try {
      setData(await api('GET', `/api/equipment/${equipment.id}/history?${query()}`));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    void load();
  }, [equipment.id]);

  const d = data?.details?.details;
  const m = data?.equipment ?? equipment;   // make, model and serial: master data (D-29 3)
  return (
    <>
      <div className="card">
        <h2>Equipment details {data && <StatusChip status={data.status} />}</h2>
        <dl className="details">
          <dt>Make / model</dt><dd>{`${m.make ?? ''} ${m.model ?? ''}`.trim() || '—'}</dd>
          <dt>Serial number</dt><dd>{m.serial || '—'}</dd>
          {d && <>
            <dt>Asset number</dt><dd>{d.assetNumber || '—'}</dd>
            <dt>Capacity / size</dt><dd>{d.capacity || '—'}</dd>
            <dt>Installed</dt><dd>{plantDay(d.installationDate)}{d.supplier && ` · supplier ${d.supplier}`}</dd>
            <dt>Qualification</dt>
            <dd>
              {QUALIFICATION_LABEL[d.qualificationStatus]} · IQ {plantDay(d.iq.date)} {d.iq.ref} · OQ {plantDay(d.oq.date)} {d.oq.ref} · PQ {plantDay(d.pq.date)} {d.pq.ref}
              {d.lastRequalification && ` · last requalification ${plantDay(d.lastRequalification)}`}
            </dd>
            <dt>Product contact / MOC</dt><dd>{d.productContactMoc || '—'}</dd>
            <dt>SOPs</dt><dd>{d.sopRefs || '—'}</dd>
            {d.calTolerance != null && <><dt>Calibration tolerance</dt><dd>+/-{d.calTolerance} {d.calUnit}</dd></>}
            <dt>Record</dt><dd className="muted">Version {data!.details!.version}, {data!.details!.changedBy}, {plantTime(data!.details!.changedAt)}: {data!.details!.reason}</dd>
          </>}
        </dl>
        {!d && <p className="muted">Asset number, capacity, qualification and SOPs are not entered yet.</p>}
        {can(me, 'site.manage') && <button onClick={() => setEditing(true)}>Edit details</button>}
        {data && data.locationHistory.length > 0 && (
          <>
            <h3>Location history</h3>
            <ul>
              {data.locationHistory.map((l, i) => (
                <li key={i}>{plantTime(l.at)}: {l.from === null ? `created at ${l.to || '—'}` : `moved from ${l.from || '—'} to ${l.to || '—'}`}{l.by && ` by ${l.by}`}{l.reason && ` (${l.reason})`}</li>
              ))}
            </ul>
          </>
        )}
      </div>

      <div className="card row">
        <label>From<input type="date" value={fromDay} onChange={(e) => setFromDay(e.target.value)} /></label>
        <label>To<input type="date" value={toDay} onChange={(e) => setToDay(e.target.value)} /></label>
        <label>
          Type
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All</option>
            <option value="breakdown">Breakdowns only</option>
            {Object.entries(TYPE_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            <option value="review">QA reviews</option>
            <option value="masterdata">Master-data changes</option>
            <option value="exception">Missed limits (exceptions)</option>
          </select>
        </label>
        <button className="primary" onClick={load}>Show</button>
        <a className="button" href={`/api/export/history.pdf?equipmentId=${equipment.id}&${query()}`}>PDF</a>
        <a className="button" href={`/api/export/history.csv?equipmentId=${equipment.id}&${query()}`}>CSV</a>
      </div>
      {error && <p className="error">{error}</p>}
      {data?.notes?.map((n) => <p key={n} className="muted">{n}</p>)}

      {data && (
        <table className="history">
          <thead><tr><th>When</th><th>What</th><th>Details</th><th>By</th><th>Signatures</th></tr></thead>
          <tbody>
            {data.events.length === 0 && <tr><td colSpan={5} className="muted">Nothing in this period.</td></tr>}
            {data.events.map((ev, i) => <EventRow key={i} ev={ev} onVoice={setListening} products={products} />)}
          </tbody>
        </table>
      )}
      {listening !== null && <VoiceNoteDialog id={listening} onClose={() => setListening(null)} />}
      {editing && (
        <DetailsDialog
          equipmentId={equipment.id}
          current={data?.details ?? null}
          onCancel={() => setEditing(false)}
          onDone={async () => {
            setEditing(false);
            await load();
          }}
        />
      )}
    </>
  );
}

function EventRow({ ev, onVoice, products }: { ev: HistoryEvent; onVoice: (id: number) => void; products: Product[] }) {
  if (ev.kind === 'entry') {
    const e = ev.entry;
    return (
      <tr className={ev.breakdown ? 'breakdown' : !e.latest ? 'superseded' : ''}>
        <td>{plantTime(e.activityStart)}{e.activityEnd && e.activityEnd !== e.activityStart && <><br />to {plantTime(e.activityEnd)}</>}</td>
        <td>
          {TYPE_LABEL[e.logbookType]}<br />
          <span className="muted">#{e.entryId} v{e.version} · {e.change}{!e.latest && ' (superseded)'}</span>
          {e.correctionReason && <><br />Reason: {e.correctionReason}</>}
        </td>
        <td>
          {ev.breakdown && <div><strong>Downtime {ev.breakdown.downtime}</strong> · parts: {ev.breakdown.parts || '—'} · {ev.breakdown.status}</div>}
          {e.batch && <div>Batch {e.batch}</div>}<Summary e={e} products={products} /> <VoiceLinks e={e} onOpen={onVoice} />
        </td>
        <td>{e.enteredBy}<br /><span className="muted">{plantTime(e.enteredAt)}</span></td>
        <td>{e.signatures.map((s) => <div key={s.meaning}>{MEANING_LABEL[s.meaning]}: {s.printedName}, {plantTime(s.signedAt)}{!s.valid && ' (INVALID)'}{s.training && ` (${s.training})`}</div>)}
          {unsignedOlder(e) && <div className="muted">{UNSIGNED_OLDER}</div>}</td>
      </tr>
    );
  }
  if (ev.kind === 'review') {
    const r = ev.review;
    return (
      <tr>
        <td>{plantTime(ev.at)}</td>
        <td>QA review</td>
        <td>Period {plantTime(r.periodFrom)} – {plantTime(r.periodTo)}{r.superseded && ' · superseded: entries changed after the review'}</td>
        <td>{r.reviewedBy}</td>
        <td>Reviewed: {r.reviewedBy}, {plantTime(r.reviewedAt)}{!r.valid && ' (INVALID)'}</td>
      </tr>
    );
  }
  if (ev.kind === 'truebatch') {
    const u = ev.use;
    return (
      <tr className="truebatch">
        <td>{plantTime(u.startedAt)}<br />to {u.endedAt ? plantTime(u.endedAt) : 'not ended yet'}</td>
        <td>{TYPE_LABEL.equipment_use}<br /><span className="muted">from {u.source} (read only)</span></td>
        <td><div>{useOf(u.source) === 'analysis' ? 'Analysis' : 'Batch'} {u.batch}{u.productCode && ` · ${u.productCode}`}</div>{u.step && <div>{u.step}</div>}</td>
        <td>{u.source}</td>
        <td className="muted">Signed in {u.source}</td>
      </tr>
    );
  }
  if (ev.kind === 'exception') {
    const x = ev.exception;
    const d = x.decision;
    return (
      <tr className={d ? 'exception' : 'exception breakdown'}>
        <td>{plantTime(x.dueAt)}</td>
        <td>Missed limit (exception)<br /><span className="muted">{x.label}</span></td>
        <td><div>{x.title}</div>
          <div>{d ? `${d.label} ${d.by ? `by ${d.by}` : 'automatically'}, ${plantTime(d.at)}` : 'Waiting for a decision: close it here or send it to DIVE (Exception register)'}</div>
          {d?.kind === 'sent' && <div>{x.deviation ? <>Deviation <strong>{x.deviation.number}</strong></> : <span className="muted">Deviation number: not filed in DIVE yet</span>}</div>}
          {d?.reason && <div><strong>Reason:</strong> {d.reason}</div>}</td>
        <td>{d?.by ?? 'LEAD (automatic)'}</td>
        <td>{d?.signedBy && <div>{MEANING_LABEL.closed}: {d.signedBy}, {plantTime(d.at)}</div>}</td>
      </tr>
    );
  }
  if (ev.kind === 'cycle') {
    const c = ev.cycle;
    return (
      <tr className={c.result === 'fail' ? 'truebatch breakdown' : 'truebatch'}>
        <td>{plantTime(c.startedAt)}{c.endedAt && <><br />to {plantTime(c.endedAt)}</>}</td>
        <td>{TYPE_LABEL.steriliser_cycle}<br /><span className="muted">from {c.source}, batch {c.batchNumber} (read only)</span></td>
        <td>{c.lines.map((l) => <div key={l}>{l}</div>)}</td>
        <td>{c.source}</td>
        <td className="muted">Signed in {c.source}{c.signed.length > 0 && ` (${c.signed.join(', ')})`}</td>
      </tr>
    );
  }
  return (
    <tr className="masterdata">
      <td>{plantTime(ev.at)}</td>
      <td>{ITEM_ACTION_LABEL[ev.action] ?? ev.action}</td>
      <td>
        {ev.reason && <div><strong>Reason:</strong> {ev.reason}</div>}
        {ev.lines.map((l) => <div key={l}>{l}</div>)}
        {ev.lines.length === 0 && <div className="muted">No field changed.</div>}
      </td>
      <td>{ev.actor ?? 'system'}</td>
      <td />
    </tr>
  );
}

// Admin edits the details; the server keeps every version (D-25).
function DetailsDialog({ equipmentId, current, onCancel, onDone }: {
  equipmentId: number;
  current: EquipmentCard['details'];
  onCancel: () => void;
  onDone: () => void;
}) {
  // Only today's fields: make, model and serial of older versions stay in those versions (D-29 3).
  const [d, setD] = useState<Details>(Object.fromEntries(Object.entries(EMPTY_DETAILS).map(([k, v]) => [k, current?.details[k as keyof Details] ?? v])) as unknown as Details);
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const set = <K extends keyof Details>(k: K, v: Details[K]) => setD({ ...d, [k]: v });
  const text = (k: 'assetNumber' | 'capacity' | 'supplier', label: string) => (
    <label>{label}<input value={d[k]} onChange={(e) => set(k, e.target.value)} /></label>
  );
  const step = (k: 'iq' | 'oq' | 'pq', label: string) => (
    <div className="row">
      <label>{label} date<input type="date" value={d[k].date ?? ''} onChange={(e) => set(k, { ...d[k], date: e.target.value || null })} /></label>
      <label>{label} document<input value={d[k].ref} onChange={(e) => set(k, { ...d[k], ref: e.target.value })} /></label>
    </div>
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setProblems([]);
    try {
      await api('PUT', `/api/equipment/${equipmentId}/details`, { details: d, reason, expectedVersion: current?.version ?? 0 });
      onDone();
    } catch (err) {
      const msg: Record<string, string> = { no_change: 'Nothing was changed.', changed_meanwhile: 'Someone changed the details meanwhile: close and reopen.' };
      setProblems(refusalLines(err, msg));
    }
  };
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog wide" onSubmit={submit}>
        <h2>Equipment details</h2>
        {text('assetNumber', 'Asset number')}
        {text('capacity', 'Capacity / size')}
        <label>Installation date<input type="date" value={d.installationDate ?? ''} onChange={(e) => set('installationDate', e.target.value || null)} /></label>
        {text('supplier', 'Supplier')}
        <label>
          Qualification status
          <select value={d.qualificationStatus} onChange={(e) => set('qualificationStatus', e.target.value as Details['qualificationStatus'])}>
            {Object.entries(QUALIFICATION_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        {step('iq', 'IQ')}
        {step('oq', 'OQ')}
        {step('pq', 'PQ')}
        <label>Last requalification<input type="date" value={d.lastRequalification ?? ''} onChange={(e) => set('lastRequalification', e.target.value || null)} /></label>
        <label>Product-contact parts / MOC<textarea value={d.productContactMoc} onChange={(e) => set('productContactMoc', e.target.value)} /></label>
        <SopPicker label="SOP references" value={d.sopRefs} onChange={(v) => set('sopRefs', v)} />
        <div className="row">
          <label>Calibration tolerance (+/-)<input inputMode="decimal" value={d.calTolerance ?? ''} onChange={(e) => { const v = e.target.value.trim().replace(',', '.'); set('calTolerance', v === '' ? null : Number(v)); }} /></label>
          <label>Tolerance unit<input value={d.calUnit ?? ''} maxLength={20} onChange={(e) => set('calUnit', e.target.value)} /></label>
        </div>
        <label>Reason for the change<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        {problems.length > 0 && <ul className="error">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        <div className="actions">
          <button type="button" onClick={onCancel}>Cancel</button>
          <button className="primary" type="submit">Save</button>
        </div>
      </form>
    </div>
  );
}
