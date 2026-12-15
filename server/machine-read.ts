import type { FastifyInstance } from 'fastify';
import type { Sql } from './db.js';
import { HistorianOff } from './historian.js';
import { machineDataMode } from './machine-data.js';

// D-102 / D-103: one way to read a machine's tags and values, wherever they are kept: the linked Historian's published
// views (hourly values, limit excursions) or LEAD's own collector (raw values 14 days, 10-minute means).

export type MachineSource = 'historian' | 'own';
export interface MachineTag { source: MachineSource; id: number; name: string; unit: string; dataType: string }
export interface Point { t: number; avg: number | null; min: number | null; max: number | null }   // t: epoch seconds
export interface Alarm { tag: string; level: string; direction: string; limit: number | null; start: string; end: string | null; worst: number | null }

/** Where this server reads machine data from (null: nowhere). */
export function machineSource(app: FastifyInstance): MachineSource | null {
  const m = machineDataMode(app);
  return m === 'historian' ? 'historian' : m === 'own' ? 'own' : null;
}

const itemIdOf = async (sql: Sql, equipmentId: number) =>
  (await sql<{ item_id: string | null }[]>`select item_id::text from equipment where id = ${equipmentId}`)[0]?.item_id ?? null;

/** The machine's tags (numbers and on/off), from the Historian or LEAD's own collector. */
export async function machineTags(app: FastifyInstance, sql: Sql, equipmentId: number): Promise<MachineTag[]> {
  const src = machineSource(app);
  if (src === 'historian') {
    const item = await itemIdOf(sql, equipmentId);
    if (!item) return [];
    return (await app.historian!.tags([item])).filter((t) => t.active && t.dataType !== 'text')
      .map((t) => ({ source: 'historian' as const, id: t.tagId, name: t.name, unit: t.unit, dataType: t.dataType }));
  }
  if (src === 'own') {
    return (await sql<{ id: number; name: string; unit: string; data_type: string }[]>`select id::int, name, unit, data_type from md_tags
      where equipment_id = ${equipmentId} and active and data_type <> 'text' order by name`).map((t) => ({ source: 'own' as const, id: t.id, name: t.name, unit: t.unit, dataType: t.data_type }));
  }
  return [];
}

/** Values of tags in [from, to]: raw values (own, window up to 2 hours), 10-minute means (own) or hourly values (Historian). */
export async function series(app: FastifyInstance, sql: Sql, source: MachineSource, tagIds: number[], from: Date, to: Date): Promise<Map<number, Point[]>> {
  const out = new Map<number, Point[]>(tagIds.map((id) => [id, []]));
  if (!tagIds.length) return out;
  if (source === 'historian') {
    for (const r of await app.historian!.hourly(tagIds, from, to)) out.get(r.tagId)?.push({ t: r.hour.getTime() / 1000, avg: r.avg, min: r.min, max: r.max });
    return out;
  }
  if (to.getTime() - from.getTime() <= 2 * 3600_000) {
    const rows = await sql<{ tag_id: number; t: number; value: number | null }[]>`select tag_id::int, extract(epoch from ts)::float8 as t, value from md_samples
      where tag_id = any(${tagIds}::bigint[]) and ts >= ${from} and ts <= ${to} and quality = 0 and value is not null order by tag_id, ts limit 50000`;
    for (const r of rows) out.get(r.tag_id)?.push({ t: r.t, avg: r.value, min: r.value, max: r.value });
    return out;
  }
  const rows = await sql<{ tag_id: number; t: number; avg: number | null; min: number | null; max: number | null }[]>`
    select tag_id::int, extract(epoch from bucket)::float8 as t, avg, min, max from md_rollup_10m
    where tag_id = any(${tagIds}::bigint[]) and bucket >= ${from} and bucket <= ${to} and n > 0 order by tag_id, bucket limit 200000`;
  for (const r of rows) out.get(r.tag_id)?.push({ t: r.t, avg: r.avg, min: r.min, max: r.max });
  return out;
}

/** Limit excursions (alarms) of the machine overlapping [from, to]: the Historian's; LEAD's own collector keeps no limits. */
export async function alarms(app: FastifyInstance, sql: Sql, equipmentId: number, from: Date, to: Date): Promise<Alarm[] | null> {
  if (machineSource(app) !== 'historian') return null;
  const item = await itemIdOf(sql, equipmentId);
  if (!item) return [];
  return (await app.historian!.excursions([item], from, to)).map((x) => ({ tag: x.tag, level: x.level, direction: x.direction, limit: x.limitValue,
    start: x.start.toISOString(), end: x.end?.toISOString() ?? null, worst: x.worst }));
}

/** Hourly means of a tag over [from, to] from either source (own: 10-minute means averaged per hour). */
export async function hourlyMeans(app: FastifyInstance, sql: Sql, source: MachineSource, tagIds: number[], from: Date, to: Date): Promise<Map<number, Point[]>> {
  if (source === 'historian') return series(app, sql, source, tagIds, from, to);
  const out = new Map<number, Point[]>(tagIds.map((id) => [id, []]));
  const rows = await sql<{ tag_id: number; t: number; avg: number | null; min: number | null; max: number | null }[]>`
    select tag_id::int, extract(epoch from date_trunc('hour', bucket))::float8 as t, sum(avg * n) / nullif(sum(n), 0) as avg, min(min) as min, max(max) as max
    from md_rollup_10m where tag_id = any(${tagIds}::bigint[]) and bucket >= ${from} and bucket <= ${to} and n > 0 group by 1, 2 order by 1, 2`;
  for (const r of rows) out.get(r.tag_id)?.push({ t: r.t, avg: r.avg, min: r.min, max: r.max });
  return out;
}

export const isOff = (e: unknown) => e instanceof HistorianOff;
