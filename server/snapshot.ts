import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Sql } from './db.js';
import { alarms, machineSource, machineTags, series, type Alarm, type Point } from './machine-read.js';

// D-103 (owner 15 Dec 2026): when a breakdown is recorded, the machine's readings of the 30 minutes before it occurred
// (all its tags: min, max, last value and a small trend; the alarms in that window) are copied into the record and never
// changed: a later look at the Historian or the collector cannot alter what the breakdown record shows (sha256 kept).
// Source: the linked Historian's published views (hourly values: the hour(s) covering the window) or LEAD's own
// collector (its raw values). It is read only; it feeds the breakdown suggestion (D-27) as extra input.

export const WINDOW_MIN = 30;
export interface SnapshotTag { name: string; unit: string; min: number | null; max: number | null; last: number | null; points: [number, number][] }
export interface Snapshot { source: 'historian' | 'own' | 'none'; resolution: string; from: string; to: string; tags: SnapshotTag[]; alarms: Alarm[] | null; note: string }

const round = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);

export function summarise(name: string, unit: string, pts: Point[]): SnapshotTag {
  const vals = pts.filter((p) => p.avg !== null);
  const mins = pts.map((p) => p.min ?? p.avg).filter((v): v is number => v !== null);
  const maxs = pts.map((p) => p.max ?? p.avg).filter((v): v is number => v !== null);
  // At most 60 points for the small chart.
  const step = Math.max(1, Math.ceil(vals.length / 60));
  return { name, unit, min: round(mins.length ? Math.min(...mins) : null), max: round(maxs.length ? Math.max(...maxs) : null),
    last: round(vals.at(-1)?.avg ?? null), points: vals.filter((_, i) => i % step === 0 || i === vals.length - 1).map((p) => [Math.round(p.t), round(p.avg)!]) };
}

/** The canonical text of a snapshot and its sha256 (what is stored and checked). */
export function hashSnapshot(s: Snapshot) {
  return createHash('sha256').update(JSON.stringify(s)).digest('hex');
}

export async function takeSnapshot(app: FastifyInstance, sql: Sql, equipmentId: number, occurredAt: Date): Promise<Snapshot> {
  const to = occurredAt, from = new Date(occurredAt.getTime() - WINDOW_MIN * 60_000);
  const base = { from: from.toISOString(), to: to.toISOString() };
  const src = machineSource(app);
  if (!src) return { source: 'none', resolution: '', ...base, tags: [], alarms: null, note: 'No machine data on this server (no Historian linked, no collector).' };
  try {
    const tags = await machineTags(app, sql, equipmentId);
    if (!tags.length) return { source: src, resolution: '', ...base, tags: [], alarms: null, note: 'This machine has no linked tags.' };
    // The Historian publishes hourly values: min, max and last come from the hours covering the 30 minutes, the small trend
    // shows the 3 hours before the breakdown so it has a shape. LEAD's own collector: every value of the 30 minutes.
    const trendFrom = src === 'historian' ? new Date(to.getTime() - 3 * 3600_000) : from;
    const values = await series(app, sql, src, tags.map((t) => t.id), trendFrom, to);
    const inWindow = (p: { t: number }) => p.t * 1000 > from.getTime() - 3600_000;
    const out = tags.map((t) => {
      const all = values.get(t.id) ?? [];
      const s = summarise(t.name, t.unit, all.filter(inWindow));
      return { ...s, points: summarise(t.name, t.unit, all).points };
    }).filter((t) => t.min !== null);
    const al = await alarms(app, sql, equipmentId, from, to);
    return { source: src, resolution: src === 'historian' ? 'the Historian\'s hourly values: min, max and last of the hours covering the 30 minutes; trend of the 3 hours before' : 'every value from LEAD\'s collector',
      ...base, tags: out, alarms: al, note: out.length ? '' : 'No values of this machine in the 30 minutes before the breakdown.' };
  } catch (e) {
    return { source: src, resolution: '', ...base, tags: [], alarms: null, note: `Machine data could not be read when the breakdown was recorded (${(e as Error).message.slice(0, 160)}).` };
  }
}

/** Takes and stores the snapshot of a new breakdown entry once (insert-only); a second call keeps the first. */
export async function storeSnapshot(app: FastifyInstance, sql: Sql, entryId: number, equipmentId: number, occurredAt: Date) {
  const s = await takeSnapshot(app, sql, equipmentId, occurredAt);
  await sql`insert into breakdown_snapshots (entry_id, equipment_id, window_from, window_to, source, snapshot, sha256)
    values (${entryId}, ${equipmentId}, ${s.from}, ${s.to}, ${s.source}, ${sql.json(s as never)}, ${hashSnapshot(s)}) on conflict (entry_id) do nothing`;
  return s;
}

export async function snapshotOf(sql: Sql, entryId: number): Promise<(Snapshot & { sha256: string; takenAt: Date; intact: boolean }) | null> {
  const [r] = await sql<{ snapshot: Snapshot; sha256: string; taken_at: Date }[]>`select snapshot, sha256, taken_at from breakdown_snapshots where entry_id = ${entryId}`;
  if (!r) return null;
  // jsonb reorders keys: rebuild in the stored order before hashing.
  const s = r.snapshot;
  const canon: Snapshot = { source: s.source, resolution: s.resolution, from: s.from, to: s.to,
    tags: s.tags.map((t) => ({ name: t.name, unit: t.unit, min: t.min, max: t.max, last: t.last, points: t.points })),
    alarms: s.alarms === null ? null : s.alarms.map((a) => ({ tag: a.tag, level: a.level, direction: a.direction, limit: a.limit, start: a.start, end: a.end, worst: a.worst })), note: s.note };
  return { ...canon, sha256: r.sha256, takenAt: r.taken_at, intact: hashSnapshot(canon) === r.sha256 };
}

/** The snapshot in words, for the breakdown suggestion. */
export function snapshotText(s: Snapshot | null): string {
  if (!s || !s.tags.length) return '';
  const f = (v: number | null) => (v === null ? '-' : String(v));
  let t = `\nMACHINE READINGS IN THE ${WINDOW_MIN} MINUTES BEFORE THE BREAKDOWN (${s.resolution})\n`;
  for (const x of s.tags) t += `${x.name}${x.unit ? ` (${x.unit})` : ''}: min ${f(x.min)}, max ${f(x.max)}, last ${f(x.last)}\n`;
  if (s.alarms?.length) for (const a of s.alarms) t += `Alarm: ${a.tag} ${a.level} ${a.direction} limit ${f(a.limit)}, worst ${f(a.worst)}, from ${a.start}\n`;
  else if (s.alarms) t += 'No alarms in that window.\n';
  return t;
}
