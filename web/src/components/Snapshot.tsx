import { useEffect, useState } from 'react';
import { api, ApiError, plantTime } from '../api.js';

// D-103: the machine's readings of the 30 minutes before a breakdown, frozen with the record (read only).
export interface SnapshotTag { name: string; unit: string; min: number | null; max: number | null; last: number | null; points: [number, number][] }
export interface Snapshot {
  source: 'historian' | 'own' | 'none'; resolution: string; from: string; to: string; tags: SnapshotTag[];
  alarms: { tag: string; level: string; direction: string; limit: number | null; start: string; end: string | null; worst: number | null }[] | null;
  note: string; sha256: string; takenAt: string; intact: boolean;
}

/** A small line of values (no axes): for a table cell. */
export function Spark({ points, w = 140, h = 32 }: { points: [number, number][]; w?: number; h?: number }) {
  if (points.length < 2) return <span className="muted">{points.length ? 'one value' : 'no values'}</span>;
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const sx = (x: number) => (x1 === x0 ? w / 2 : ((x - x0) / (x1 - x0)) * (w - 4) + 2);
  const sy = (y: number) => (y1 === y0 ? h / 2 : h - 3 - ((y - y0) / (y1 - y0)) * (h - 6));
  return (
    <svg className="spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label="trend">
      <polyline fill="none" stroke="currentColor" strokeWidth="1.5" points={points.map((p) => `${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join(' ')} />
    </svg>
  );
}

const SOURCE: Record<string, string> = { historian: 'the Historian', own: 'LEAD\'s machine data', none: 'no machine data' };

export function SnapshotView({ s }: { s: Snapshot }) {
  return (
    <div className="snapshot">
      <p className="muted">From {SOURCE[s.source]}{s.resolution ? ` (${s.resolution})` : ''}: {plantTime(s.from)} to {plantTime(s.to)}. Taken {plantTime(s.takenAt)} and frozen
        {s.intact ? ' (unchanged since: check sum matches)' : ''}.</p>
      {!s.intact && <p className="error">The stored copy does not match its check sum.</p>}
      {s.note && <p className="muted">{s.note}</p>}
      {s.tags.length > 0 && (
        <div className="table-wrap"><table className="snap-table">
          <thead><tr><th>Reading</th><th>Trend</th><th className="num">Min</th><th className="num">Max</th><th className="num">Last</th></tr></thead>
          <tbody>{s.tags.map((t) => (
            <tr key={t.name}><td>{t.name}{t.unit && <span className="muted"> ({t.unit})</span>}</td><td><Spark points={t.points} /></td>
              <td className="num">{t.min ?? '-'}</td><td className="num">{t.max ?? '-'}</td><td className="num">{t.last ?? '-'}</td></tr>
          ))}</tbody>
        </table></div>
      )}
      <h3>Alarms in the window</h3>
      {s.alarms === null ? <p className="muted">No alarm list from this source (LEAD's own collector keeps no limits).</p>
        : s.alarms.length === 0 ? <p className="muted">No alarms.</p>
        : <ul>{s.alarms.map((a, i) => <li key={i}>{a.tag}: {a.level} {a.direction} limit {a.limit ?? '-'} (worst {a.worst ?? '-'}), from {plantTime(a.start)}{a.end ? ` to ${plantTime(a.end)}` : ', still open'}</li>)}</ul>}
      <p className="muted small">Check sum (SHA-256): <code>{s.sha256}</code></p>
    </div>
  );
}

export function SnapshotDialog({ versionId, code, onClose }: { versionId: number; code: string; onClose: () => void }) {
  const [s, setS] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<Snapshot>('GET', `/api/entries/${versionId}/snapshot`)
      .then(setS)
      .catch((e: Error) => setError(e instanceof ApiError && e.status === 404 ? 'No machine readings were taken for this breakdown (recorded before this feature, or not a breakdown).' : e.message));
  }, [versionId]);
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <div className="card dialog wider">
        <h2>Machine readings before the breakdown · {code}</h2>
        {!s && !error && <p className="muted">Loading…</p>}
        {error && <p className="muted">{error}</p>}
        {s && <SnapshotView s={s} />}
        <div className="actions"><button onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}
