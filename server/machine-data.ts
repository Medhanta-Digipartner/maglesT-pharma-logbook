import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Sql, Tx } from './db.js';
import type { MlClient } from './ml.js';

// D-101 (owner 15 Dec 2026): LEAD reads live machine data when it is sold alone. It speaks the Medhanta Historian's
// collector protocol (GET /edge/v1/config, POST /edge/v1/samples, POST /edge/v1/status, GET /edge/v1/jobs, POST
// /edge/v1/jobs/:id), so the Historian's own collector image runs unchanged next to LEAD (compose service logbook-edge):
// it connects OUT to LEAD, pulls its connection and tag list, reads the machines (read only), buffers on disk and
// pushes values with their source time and quality. LEAD keeps raw values 14 days and 10-minute means 400 days.
//
// It runs only while the Historian is NOT linked: with the Historian linked, LEAD reads the Historian's recommendations
// (D-96) and the bundled collector stays idle (no key is written for it). The collector's key is made here; only its
// hash is stored, the key itself is written to the folder shared with the collector (EDGE_SHARE), never to the config.

export interface MachineDataOptions {
  /** The folder shared with the bundled collector (edge.json: its key); null: no bundled collector. */
  share: string | null;
  /** The collector's name (its COLLECTOR_NAME). */
  collectorName: string;
  /** Demo / test installs only: the collector also runs the Historian's simulated plant and back-fills its history. */
  demo: boolean;
}

export const RAW_DAYS = 14;
export const ROLLUP_DAYS = 400;
export const BUCKET_S = 600;

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

/** Machine data in this install: 'historian' (linked: read from the Historian), 'own' (LEAD's own collector and the
 * shared analysis worker), 'off' (no analysis worker configured). */
export type MachineDataMode = 'historian' | 'own' | 'off';
export const machineDataMode = (app: Pick<FastifyInstance, 'historian' | 'ml'>): MachineDataMode =>
  app.historian ? 'historian' : app.ml ? 'own' : 'off';

/**
 * Makes sure the bundled collector has a key: its row (hash only) and the share file edge.json {name, key, demo}. A
 * missing or different file gets a new key (the old one stops working). With the Historian linked the file is removed.
 */
export async function ensureCollector(sql: Sql, o: MachineDataOptions, mode: MachineDataMode): Promise<number | null> {
  if (!o.share) return null;
  const file = path.join(o.share, 'edge.json');
  if (mode !== 'own') {
    rmSync(file, { force: true });
    return null;
  }
  let have: { name?: string; key?: string } = {};
  try { have = JSON.parse(readFileSync(file, 'utf8')) as typeof have; } catch { /* none yet */ }
  const [row] = await sql<{ id: number; key_hash: string }[]>`select id::int, key_hash from md_collectors where name = ${o.collectorName}`;
  if (row && have.key && have.name === o.collectorName && hashKey(have.key) === row.key_hash) return row.id;
  const key = randomBytes(24).toString('base64url');
  const [c] = await sql<{ id: number }[]>`insert into md_collectors (name, key_hash) values (${o.collectorName}, ${hashKey(key)})
    on conflict (name) do update set key_hash = excluded.key_hash, active = true returning id::int`;
  mkdirSync(o.share, { recursive: true });
  writeFileSync(`${file}.new`, JSON.stringify({ name: o.collectorName, key, demo: o.demo }), { mode: 0o644 });
  renameSync(`${file}.new`, file);
  return c!.id;
}

export async function collectorOf(sql: Sql, req: FastifyRequest): Promise<{ id: number; name: string } | null> {
  const m = /^Bearer ([A-Za-z0-9._-]{2,40}):([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization ?? '');
  if (!m) return null;
  const [c] = await sql<{ id: number; name: string }[]>`select id::int, name from md_collectors where name = ${m[1]!} and key_hash = ${hashKey(m[2]!)} and active`;
  return c ?? null;
}

/** What the collector reads: its active connections, each with its active tags (connection and tag lists only). */
export async function edgeConfig(sql: Sql, collectorId: number) {
  const conns = await sql<{ id: number; name: string; kind: string; endpoint: string; settings: unknown; version: number }[]>`
    select id::int, name, kind, endpoint, settings, version from md_connections where collector_id = ${collectorId} and active order by id`;
  const tags = await sql<{ id: number; connection_id: number; source_ref: string; scan_ms: number; deadband: number; deadband_pct: boolean; data_type: string }[]>`
    select t.id::int, t.connection_id::int, t.source_ref, t.scan_ms, t.deadband, t.deadband_pct, t.data_type
    from md_tags t join md_connections c on c.id = t.connection_id
    where c.collector_id = ${collectorId} and c.active and t.active order by t.id`;
  const body = conns.map((c) => ({ ...c, tags: tags.filter((t) => t.connection_id === c.id).map(({ connection_id: _c, ...t }) => t) }));
  const version = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
  return { version, connections: body };
}

/** Demo only (the Historian's rule): back-fill simulated history once every connection has its tags and none is stored. */
export async function seedUntil(sql: Sql, collectorId: number, demo: boolean): Promise<number | null> {
  if (!demo) return null;
  const [r] = await sql<{ conns: number; tagged: number; oldest: Date | null }[]>`
    select (select count(*)::int from md_connections where collector_id = ${collectorId} and active) as conns,
      (select count(distinct t.connection_id)::int from md_tags t join md_connections c on c.id = t.connection_id
         where c.collector_id = ${collectorId} and c.active and t.active) as tagged,
      (select least((select min(ts) from md_samples s join md_tags t on t.id = s.tag_id join md_connections c on c.id = t.connection_id where c.collector_id = ${collectorId}),
                    (select min(bucket) from md_rollup_10m r join md_tags t on t.id = r.tag_id join md_connections c on c.id = t.connection_id where c.collector_id = ${collectorId}))) as oldest`;
  if (!r || r.conns === 0 || r.tagged < r.conns) return null;
  if (r.oldest && Date.now() - r.oldest.getTime() > 2 * 86400_000) return null;
  return r.oldest ? r.oldest.getTime() - 1000 : Date.now();
}

const sampleRow = z.tuple([z.number().int().positive(), z.number().int(), z.number().nullable(), z.string().max(500).nullable(),
  z.union([z.literal(0), z.literal(1), z.literal(2)]), z.number().int().min(0).max(4294967295).nullable()]);
export type SampleRow = z.infer<typeof sampleRow>;

/** Stores values (idempotent: a replayed buffer adds nothing twice; only the collector's own active tags) and marks
 * their 10-minute buckets for the rollup. */
export async function ingest(sql: Sql, collectorId: number | null, rows: SampleRow[]) {
  if (!rows.length) return { accepted: 0 };
  const cols = { tag: [] as number[], ts: [] as string[], v: [] as (number | null)[], txt: [] as (string | null)[], q: [] as number[] };
  for (const r of rows) {
    cols.tag.push(r[0]); cols.ts.push(new Date(r[1]).toISOString()); cols.v.push(r[2] != null && Number.isFinite(r[2]) ? r[2] : null);
    cols.txt.push(r[3]); cols.q.push(r[4]);
  }
  const owned = collectorId == null ? sql`true` : sql`t.connection_id in (select id from md_connections where collector_id = ${collectorId})`;
  const [res] = await sql<{ n: number }[]>`
    with u as (
      select * from unnest(${cols.tag}::bigint[], ${cols.ts}::timestamptz[], ${cols.v}::float8[], ${cols.txt}::text[], ${cols.q}::int2[]) as u(tag_id, ts, value, text_value, quality)
    ), ins as (
      insert into md_samples (tag_id, ts, value, text_value, quality)
      select distinct on (u.tag_id, u.ts) u.tag_id, u.ts, u.value, u.text_value, u.quality from u join md_tags t on t.id = u.tag_id
      where t.active and ${owned} and u.ts > now() - make_interval(days => ${ROLLUP_DAYS}) and u.ts < now() + interval '1 day'
      order by u.tag_id, u.ts
      on conflict (tag_id, ts) do nothing
      returning tag_id, ts
    ), dirty as (
      insert into md_rollup_dirty (tag_id, bucket) select distinct tag_id, date_bin(interval '10 minutes', ts, '2000-01-01'::timestamptz) from ins
      on conflict do nothing
    )
    select count(*)::int as n from ins`;
  return { accepted: res!.n };
}

/** Works out the 10-minute means of marked buckets (good-quality numbers only), at most `limit` buckets per call. */
export async function rollup(sql: Sql, limit = 20000): Promise<number> {
  return sql.begin(async (tx) => {
    const todo = await tx<{ tag_id: number; bucket: Date }[]>`select tag_id::int, bucket from md_rollup_dirty order by bucket limit ${limit} for update skip locked`;
    if (!todo.length) return 0;
    const tags = todo.map((d) => d.tag_id);
    const buckets = todo.map((d) => d.bucket.toISOString());
    await tx`
      with d as (select * from unnest(${tags}::bigint[], ${buckets}::timestamptz[]) as d(tag_id, bucket)),
      agg as (
        select d.tag_id, d.bucket, count(s.value)::int as n, avg(s.value) as avg, min(s.value) as min, max(s.value) as max
        from d left join md_samples s on s.tag_id = d.tag_id and s.ts >= d.bucket and s.ts < d.bucket + interval '10 minutes' and s.quality = 0 and s.value is not null
        group by d.tag_id, d.bucket
      )
      insert into md_rollup_10m (tag_id, bucket, n, avg, min, max) select tag_id, bucket, n, avg, min, max from agg
      on conflict (tag_id, bucket) do update set n = excluded.n, avg = excluded.avg, min = excluded.min, max = excluded.max`;
    await tx`delete from md_rollup_dirty d using unnest(${tags}::bigint[], ${buckets}::timestamptz[]) as x(tag_id, bucket)
      where d.tag_id = x.tag_id and d.bucket = x.bucket`;
    return todo.length;
  });
}

/** Thins out old values: raw values after RAW_DAYS (once their 10-minute mean is worked out), means after ROLLUP_DAYS. */
export async function retention(sql: Sql) {
  const raw = await sql`delete from md_samples s where s.ts < now() - make_interval(days => ${RAW_DAYS})
    and not exists (select from md_rollup_dirty d where d.tag_id = s.tag_id and d.bucket = date_bin(interval '10 minutes', s.ts, '2000-01-01'::timestamptz))`;
  const means = await sql`delete from md_rollup_10m where bucket < now() - make_interval(days => ${ROLLUP_DAYS})`;
  return { raw: raw.count, means: means.count };
}

const HOLD_S = 6 * 3600;
/** Fills gaps of an on/off series with the last known value (at most HOLD_S seconds old), as the Historian does. */
export function holdLast(t: number[], v: (number | null)[], holdS = HOLD_S): (number | null)[] {
  let last: { t: number; v: number } | null = null;
  return t.map((x, i) => {
    if (v[i] != null) { last = { t: x, v: v[i]! }; return v[i]!; }
    return last && x - last.t <= holdS ? last.v : null;
  });
}

export interface WatchRow {
  id: number; equipment_id: number; tag_id: number; covariate_tag_id: number | null; mode_key: string; threshold: number | null; threshold_rel: number | null;
  direction: string; stat: string; warn_days: number; alarm_days: number; created_by: number; created_by_name: string; created_at: Date;
  retired_at: Date | null; tag_name: string; tag_unit: string; approved_by: string | null; approved_at: Date | null;
}
export const watchCols = (q: Sql | Tx) => q`w.id::int, w.equipment_id::int, w.tag_id::int, w.covariate_tag_id::int, w.mode_key, w.threshold, w.threshold_rel, w.direction,
  w.stat, w.warn_days, w.alarm_days, w.created_by::int, w.created_by_name, w.created_at, w.retired_at, t.name as tag_name, t.unit as tag_unit,
  g.printed_name as approved_by, g.signed_at as approved_at`;
export const watchFrom = (q: Sql | Tx) => q`md_watches w join md_tags t on t.id = w.tag_id
  left join signatures g on g.object_type = 'wear_watch' and g.object_id = w.id and g.meaning = 'approved'`;
/** What the approver signs: the watch as set up. */
export const watchContent = (w: WatchRow) => ({ id: w.id, equipmentId: w.equipment_id, tagId: w.tag_id, tag: w.tag_name, covariateTagId: w.covariate_tag_id,
  modeKey: w.mode_key, threshold: w.threshold, thresholdRel: w.threshold_rel, direction: w.direction, stat: w.stat, warnDays: w.warn_days, alarmDays: w.alarm_days });

const DAY = 86400_000;
const safe = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60) || 'signal';

/** The worker's input for a watch: 10-minute means of the signal (and its load covariate) over 60 days, and the machine's
 * running flag (its tag with role 'run'), exactly as the Historian sends it (its server/routes/ml.ts analyzePdm). */
export async function watchData(sql: Sql, w: WatchRow, to = new Date(), days = 60) {
  const from = new Date(to.getTime() - days * DAY);
  const [run] = await sql<{ id: number }[]>`select id::int from md_tags where equipment_id = ${w.equipment_id} and role = 'run' and active order by id limit 1`;
  const ids = [w.tag_id, ...(w.covariate_tag_id ? [w.covariate_tag_id] : []), ...(run ? [run.id] : [])];
  const rows = await sql<{ tag_id: number; b: number; v: number | null }[]>`
    select tag_id::int, extract(epoch from bucket)::float8 as b, avg as v from md_rollup_10m
    where tag_id = any(${ids}::bigint[]) and bucket >= ${from} and bucket < ${to} and n > 0 order by bucket`;
  const times = [...new Set(rows.map((r) => r.b))].sort((a, b) => a - b);
  const idx = new Map(times.map((t, i) => [t, i]));
  const col = (id: number) => {
    const a: (number | null)[] = new Array(times.length).fill(null);
    for (const r of rows) if (r.tag_id === id) a[idx.get(r.b)!] = r.v;
    return a;
  };
  const sig = safe(w.tag_name);
  const tags: Record<string, (number | null)[]> = { [sig]: col(w.tag_id) };
  const covariates: string[] = [];
  if (w.covariate_tag_id) { const [c] = await sql<{ name: string }[]>`select name from md_tags where id = ${w.covariate_tag_id}`; const n = `${safe(c?.name ?? 'load')}_load`; tags[n] = col(w.covariate_tag_id); covariates.push(n); }
  const running = run ? holdLast(times, col(run.id)).map((v) => (v == null ? null : v >= 0.5 ? 1 : 0)) : null;
  return { t: times, tags, running, signal: sig, covariates };
}

export interface PdmResult {
  status: string; rul_days?: number | null; rul_range_days?: (number | null)[] | null; rate_days?: number | null; onset?: number | null; threshold?: number | null;
  baseline?: { median?: number } | null; current?: number | null; progress?: number | null; series_corrected?: boolean; reset_at?: number | null; note?: string;
  series?: { t: number[]; value: (number | null)[] }; curve?: { t: number[]; value: (number | null)[] };
}

/** Runs the shared wear analysis for one watch and keeps its answer (the machine page shows it). */
export async function analyzeWatch(sql: Sql, ml: MlClient, w: WatchRow): Promise<PdmResult> {
  const d = await watchData(sql, w);
  let r: PdmResult;
  if (d.t.length < 24) r = { status: 'insufficient_data', note: 'Not enough machine data yet (at least 4 hours of values are needed).' };
  else {
    const [pc] = await sql<{ at: Date }[]>`select at from md_part_changes where watch_id = ${w.id} order by at desc limit 1`;
    r = await ml.call<PdmResult>('/pdm', {
      ...(pc ? { reset_after: pc.at.getTime() / 1000 } : {}),
      t: d.t, tags: d.tags, running: d.running, signal: d.signal, covariates: d.covariates, threshold: w.threshold, threshold_rel: w.threshold_rel,
      direction: w.direction, stat: w.stat, warn_days: w.warn_days, alarm_days: w.alarm_days, series_days: 30,
    });
  }
  await sql`insert into md_watch_results (watch_id, analysed_at, result) values (${w.id}, now(), ${sql.json(r as never)})
    on conflict (watch_id) do update set analysed_at = now(), result = excluded.result`;
  return r;
}

/** The collector protocol (same paths and bodies as the Historian's server/routes/edge.ts). */
export function edgeRoutes(app: FastifyInstance, sql: Sql, o: MachineDataOptions) {
  type WithCollector = FastifyRequest & { collector?: { id: number; name: string } };
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/edge/')) return;
    // With the Historian linked LEAD does not collect: the Historian's collector reports to the Historian.
    const c = machineDataMode(app) === 'own' ? await collectorOf(sql, req) : null;
    if (!c) return reply.code(401).send({ error: 'unknown collector or key' });
    (req as WithCollector).collector = c;
  });
  const cid = (req: FastifyRequest) => (req as WithCollector).collector!.id;

  app.get('/edge/v1/config', async (req) => ({ ...(await edgeConfig(sql, cid(req))), seedUntil: await seedUntil(sql, cid(req), o.demo) }));

  app.post('/edge/v1/samples', { bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ samples: z.array(sampleRow).max(20000) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid samples' });
    return ingest(sql, cid(req), b.data.samples);
  });

  app.post('/edge/v1/status', async (req, reply) => {
    const b = z.object({
      version: z.string().max(40), bufferRows: z.number().int().min(0), bufferOldest: z.number().int().nullable(),
      connections: z.array(z.object({ id: z.number().int(), state: z.enum(['connected', 'connecting', 'error']), since: z.number().int(),
        lastError: z.string().max(500).nullable(), lastValueAt: z.number().int().nullable(), detail: z.record(z.string(), z.unknown()).default({}) })).max(500),
    }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid status' });
    const id = cid(req);
    const d = b.data;
    await sql`insert into md_collector_status (collector_id, seen_at, version, buffer_rows, buffer_oldest)
      values (${id}, now(), ${d.version}, ${d.bufferRows}, ${d.bufferOldest ? new Date(d.bufferOldest) : null})
      on conflict (collector_id) do update set seen_at = now(), version = excluded.version, buffer_rows = excluded.buffer_rows, buffer_oldest = excluded.buffer_oldest`;
    for (const c of d.connections) {
      await sql`insert into md_connection_status (connection_id, state, since, last_error, last_value_at, detail)
        select ${c.id}, ${c.state}, ${new Date(c.since)}, ${c.lastError}, ${c.lastValueAt ? new Date(c.lastValueAt) : null}, ${sql.json(c.detail as never)}
        where exists (select from md_connections where id = ${c.id} and collector_id = ${id})
        on conflict (connection_id) do update set state = excluded.state, since = excluded.since, last_error = excluded.last_error,
          last_value_at = excluded.last_value_at, detail = excluded.detail`;
    }
    return { ok: true };
  });

  app.get('/edge/v1/jobs', async (req) => sql`select b.id::int, b.connection_id::int as "connectionId" from md_browse_jobs b
    join md_connections c on c.id = b.connection_id
    where c.collector_id = ${cid(req)} and b.done_at is null and b.requested_at > now() - interval '10 minutes' order by b.id`);

  app.post<{ Params: { id: string } }>('/edge/v1/jobs/:id', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ error: z.string().max(500).nullable().default(null), items: z.array(z.object({
      ref: z.string().max(300), name: z.string().max(200), path: z.string().max(500).default(''), unit: z.string().max(40).default(''),
      dataType: z.enum(['number', 'bool', 'text']).default('number'), description: z.string().max(300).default(''),
      sample: z.union([z.number(), z.string(), z.boolean(), z.null()]).optional(),
    })).max(20000).default([]) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid result' });
    const r = await sql`update md_browse_jobs set done_at = now(), error = ${b.data.error}, result = ${sql.json(b.data.items as never)}
      where id = ${Number(req.params.id)} and done_at is null and connection_id in (select id from md_connections where collector_id = ${cid(req)}) returning id`;
    return { ok: r.length === 1 };
  });
}

/** A Modbus register map from CSV (address,name,type,scale,unit,function,description), read functions 3/4 only, as the
 * collector's edge/modbus.py expects it. Throws a message in words. */
export function parseRegisterMap(csv: string) {
  const TYPES = ['int16', 'uint16', 'int32', 'uint32', 'float32', 'bool'];
  const lines = csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) throw new Error('The register map is empty.');
  const head = lines[0]!.toLowerCase().split(',').map((x) => x.trim());
  const at = (k: string) => head.indexOf(k);
  if (at('address') < 0 || at('name') < 0 || at('type') < 0) throw new Error('The register map needs the columns address, name and type.');
  const out: { address: number; name: string; type: string; scale: number; unit: string; function: number; description: string }[] = [];
  lines.slice(1).forEach((l, i) => {
    const c = l.split(',').map((x) => x.trim());
    const n = i + 2;
    const address = Number(c[at('address')]);
    const type = c[at('type')] ?? '';
    const fn = at('function') >= 0 && c[at('function')] ? Number(c[at('function')]) : 3;
    if (!Number.isInteger(address) || address < 0 || address > 65535) throw new Error(`Row ${n}: the address must be 0 to 65535.`);
    if (!c[at('name')] || !/^[A-Za-z0-9_.-]{1,60}$/.test(c[at('name')]!)) throw new Error(`Row ${n}: give a name (letters, digits, _ . -).`);
    if (!TYPES.includes(type)) throw new Error(`Row ${n}: the type must be one of ${TYPES.join(', ')}.`);
    if (fn !== 3 && fn !== 4) throw new Error(`Row ${n}: only read functions 3 and 4 are allowed.`);
    const scale = at('scale') >= 0 && c[at('scale')] ? Number(c[at('scale')]) : 1;
    if (!Number.isFinite(scale)) throw new Error(`Row ${n}: the scale must be a number.`);
    out.push({ address, name: c[at('name')]!, type, scale, unit: at('unit') >= 0 ? c[at('unit')] ?? '' : '', function: fn,
      description: at('description') >= 0 ? c.slice(at('description')).join(',') : '' });
  });
  if (new Set(out.map((e) => e.name)).size !== out.length) throw new Error('Each register needs its own name.');
  return out;
}
