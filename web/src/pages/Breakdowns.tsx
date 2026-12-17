import { useEffect, useState } from 'react';
import { api, BREAKDOWN_STATUS_LABEL, downtimeText, FAILURE_CATEGORIES, FAILURE_CATEGORY_LABEL, plantTime, type Equipment, type Register } from '../api.js';
import { serverNow, plantDayFromNow } from '../clock.js';
import { Help } from '../components/Help.js';
import { BREAKDOWN_HELP } from '../help.js';

const day = (offset: number) => plantDayFromNow(offset);
const hours = (h: number | null) => (h === null ? '—' : `${h} h`);

// Site-wide breakdown register (S9, D-25): one row per breakdown, counts, MTTR and MTBF.
export function Breakdowns({ onOpen }: { onOpen: (equipmentId: number) => void }) {
  const [equipment, setEquipment] = useState<Equipment[]>([]);
  const [f, setF] = useState({ fromDay: day(-90), toDay: day(0), equipmentId: '', location: '', category: '', status: '', sort: 'occurred' });
  const [data, setData] = useState<Register | null>(null);
  const query = () => new URLSearchParams(Object.entries(f).filter(([, v]) => v !== '')).toString();
  const load = async () => setData(await api<Register>('GET', `/api/breakdowns?${query()}`));
  useEffect(() => {
    void api<Equipment[]>('GET', '/api/equipment').then(setEquipment);
    void load();
  }, []);
  const locations = [...new Set(equipment.map((e) => e.location).filter(Boolean))].sort();
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v });

  return (
    <>
      <h1>Breakdown register</h1>
      <div className="card row">
        <label>From<input type="date" value={f.fromDay} onChange={(e) => set('fromDay', e.target.value)} /></label>
        <label>To<input type="date" value={f.toDay} onChange={(e) => set('toDay', e.target.value)} /></label>
        <label>
          Machine
          <select value={f.equipmentId} onChange={(e) => set('equipmentId', e.target.value)}>
            <option value="">All</option>
            {equipment.map((e) => <option key={e.id} value={e.id}>{e.code} · {e.name}</option>)}
          </select>
        </label>
        <label>
          Location
          <select value={f.location} onChange={(e) => set('location', e.target.value)}>
            <option value="">All</option>
            {locations.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        </label>
        <label>
          Failure type
          <select value={f.category} onChange={(e) => set('category', e.target.value)}>
            <option value="">All</option>
            {FAILURE_CATEGORIES.map((c) => <option key={c} value={c}>{FAILURE_CATEGORY_LABEL[c]}</option>)}
          </select>
        </label>
        <label>
          Status
          <select value={f.status} onChange={(e) => set('status', e.target.value)}>
            <option value="">All</option>
            {Object.entries(BREAKDOWN_STATUS_LABEL).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        <label>
          Sort
          <select value={f.sort} onChange={(e) => set('sort', e.target.value)}>
            <option value="occurred">Newest first</option>
            <option value="downtime">Longest downtime first</option>
          </select>
        </label>
        <button className="primary" onClick={load}>Show</button>
        <a className="button" href={`/api/export/breakdowns.pdf?${query()}`}>PDF</a>
        <a className="button" href={`/api/export/breakdowns.csv?${query()}`}>CSV</a>
      </div>

      {data && (
        <>
          <div className="table-wrap">
          <table className="register">
            <thead>
              <tr>{['Machine', 'Occurred', 'Repaired / QA released', 'Downtime', 'Failure type', 'What happened', 'Root cause', 'Work done', 'Parts used', 'Done by', 'WO', 'Status'].map((c) => <Help key={c} text={BREAKDOWN_HELP.head[c]}><th>{c}</th></Help>)}</tr>
            </thead>
            <tbody>
              {data.items.length === 0 && <tr><td colSpan={12} className="muted">No breakdowns in this period.</td></tr>}
              {data.items.map((b) => {
                const [label, cls] = BREAKDOWN_STATUS_LABEL[b.status] ?? [b.status, 'chip-warn'];
                return (
                  <tr key={b.entryId} className="clickable" onClick={() => onOpen(b.equipmentId)}>
                    <td><strong>{b.code}</strong><br /><span className="muted">{b.name}<br />{b.location}</span></td>
                    <td>{plantTime(b.occurredAt)}</td>
                    <td>{plantTime(b.repairEnd)}<br /><span className="muted">QA: {plantTime(b.releasedAt)}</span></td>
                    <td>{downtimeText(b)}</td>
                    <td>{b.failureCategory ? FAILURE_CATEGORY_LABEL[b.failureCategory] ?? b.failureCategory : '—'}</td>
                    <td>{b.description}</td>
                    <td>{b.rootCause || '—'}</td>
                    <td>{b.workDone || '—'}</td>
                    <td>{b.partsText || '—'}</td>
                    <td>{b.doneBy || '—'}</td>
                    <td>{b.workOrder ? <>{b.workOrder.number}<br /><span className="muted">{b.workOrder.status === 'closed' ? 'Closed' : b.workOrder.status === 'done' ? 'Done' : b.workOrder.status === 'in_progress' ? 'In progress' : 'Open'}</span></> : b.workOrderRef}</td>
                    <td><Help text={BREAKDOWN_HELP.status[b.status]}><span className={`chip ${cls}`}>{label}</span></Help></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>

          <h2>Per machine</h2>
          <p className="muted">Downtime runs from the breakdown to the QA release; for a past breakdown recorded after its repair, to the repair end. MTTR: downtime in the period per breakdown. MTBF: operating time in the period (from installation, if later; minus downtime) per breakdown. A breakdown whose repair is not finished counts in failures, downtime and MTTR once its repair ends; until then its time is not operating time.</p>
          <table>
            <thead><tr>{['Machine', 'Failures', 'Downtime', 'MTTR', 'MTBF'].map((c) => <Help key={c} text={BREAKDOWN_HELP.head[c]}><th>{c}</th></Help>)}</tr></thead>
            <tbody>
              {data.stats.machines.map((m) => (
                <tr key={m.equipmentId}><td>{m.code} · {m.name}</td><td>{m.failures}</td><td>{m.downtimeHours} h</td><td>{hours(m.mttrHours)}</td><td>{hours(m.mtbfHours)}</td></tr>
              ))}
            </tbody>
          </table>
          <h2>Per failure category</h2>
          <table>
            <thead><tr>{['Category', 'Failures'].map((c) => <Help key={c} text={BREAKDOWN_HELP.head[c]}><th>{c}</th></Help>)}</tr></thead>
            <tbody>{data.stats.categories.map((c) => <tr key={c.category}><td>{FAILURE_CATEGORY_LABEL[c.category] ?? c.category}</td><td>{c.failures}</td></tr>)}</tbody>
          </table>
        </>
      )}
    </>
  );
}
