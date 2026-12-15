import type postgres from 'postgres';
import type { Sql } from './db.js';
import { isCut } from './batches.js';
import type { TrueBatchName } from './truebatch-providers.js';

// D-105 (owner 15 Dec 2026): Home's third part, "Open exceptions and abnormalities", back (D-41 part 3, removed with
// Batchwright in D-68). It reads, live and read only, the published views the products already have:
// - every linked TrueBatch product: readings outside their limits (reading_v1: process parameters and in-process checks),
//   failed checks (line_check_v1, inspection_v1, filter_integrity_v1, steriliser_cycle_v1) and deviation notes
//   (deviation_note_v1; open until a decision is recorded);
// - the Historian, when linked: limit excursions during batches (excursion_v1: its alarms, action = high, alert = low),
//   critical parameters outside the validated range in a batch (cpv_parameter_v1: the CPV/SPC signal) and its open
//   findings (finding_v1: drift, anomaly).
// A reading of a batch that the Historian also saw as an excursion of the same parameter around the same time is one row
// with both sources. A view a product does not publish is skipped; a link that is down is named, the rest still shows.

export const ABNORMAL_DAYS = 30;
export type AbnormalKind = 'reading' | 'check' | 'deviation' | 'excursion' | 'spc' | 'finding';
export type Severity = 'critical' | 'major' | 'minor';
export interface AbnormalRow {
  key: string;
  kind: AbnormalKind;
  severity: Severity;
  open: boolean;
  batch: string | null;
  product: string | null;
  where: string | null;          // the step, or the machine
  what: string;                  // the parameter, check, tag or note
  value: number | null;
  unit: string | null;
  low: number | null;
  high: number | null;
  at: string;                    // ISO time
  status: string;
  sources: string[];             // 'TrueBatch Injectables', 'Historian (live data)'
  /** Matching key for the Historian (field or parameter), not shown. */
  match?: string;
}
export interface AbnormalResult { rows: AbnormalRow[]; off: string[]; sources: string[] }
export interface AbnormalReader {
  /** The linked products read, in words. */
  sources: string[];
  read(days: number, equipmentCode: (itemId: string) => string | null): Promise<AbnormalResult>;
}
export const HISTORIAN_SOURCE = 'Historian (live data)';

type Q = Sql;
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
/** One view's read in its own savepoint: a view the product does not publish is skipped, the others still read. */
async function each(tx: postgres.TransactionSql, f: (tx: postgres.TransactionSql) => Promise<void>) {
  try { await tx.savepoint(async (sp) => { await f(sp as unknown as postgres.TransactionSql); }); } catch (e) { if (!missing(e)) throw e; }
}
const missing = (e: unknown) => (e as { code?: string })?.code === '42P01' || (e as { code?: string })?.code === '42703';

async function trueBatchRows(q: Q, name: string, days: number, schema: string): Promise<AbnormalRow[]> {
  const rows: AbnormalRow[] = [];
  const since = new Date(Date.now() - days * 86_400_000);
  await q.begin('read only', async (tx) => {
    await tx`set local statement_timeout = '15s'`;
    await each(tx, async (tx) => {
      for (const r of await tx`select reading_id, batch_number, product_code, step_name, parameter, field, value, coalesce(unit, limit_unit) as unit,
          low_limit, high_limit, recorded_at from ${tx(`${schema}.reading_v1`)}
        where recorded_at > ${since} and (value < low_limit or value > high_limit) order by recorded_at desc limit 300`) {
        rows.push({ key: `${name}:r:${r.reading_id}`, kind: 'reading', severity: 'major', open: false, batch: r.batch_number, product: r.product_code,
          where: r.step_name, what: r.parameter, value: num(r.value), unit: r.unit, low: num(r.low_limit), high: num(r.high_limit),
          at: iso(r.recorded_at), status: 'out of limits', sources: [name], match: `${r.field ?? ''}|${r.parameter ?? ''}` });
      }
    });
    await each(tx, async (tx) => {
      for (const r of await tx`select batch_number, product_code, check_type, step_name, round, checked_at, out_of_limit_checks from ${tx(`${schema}.line_check_v1`)}
        where checked_at > ${since} and within_limits = false order by checked_at desc limit 200`) {
        rows.push({ key: `${name}:lc:${r.batch_number}:${r.step_name}:${r.round}:${iso(r.checked_at)}`, kind: 'check', severity: 'major', open: false,
          batch: r.batch_number, product: r.product_code, where: r.step_name, what: `${r.check_type}${r.out_of_limit_checks ? `: ${r.out_of_limit_checks}` : ''}`,
          value: null, unit: null, low: null, high: null, at: iso(r.checked_at), status: 'out of limits', sources: [name] });
      }
    });
    await each(tx, async (tx) => {
      for (const r of await tx`select batch_number, product_code, inspection_type, step_name, round, units_rejected, inspected_at from ${tx(`${schema}.inspection_v1`)}
        where inspected_at > ${since} and within_limits = false order by inspected_at desc limit 200`) {
        rows.push({ key: `${name}:in:${r.batch_number}:${r.step_name}:${r.round}`, kind: 'check', severity: 'major', open: false, batch: r.batch_number,
          product: r.product_code, where: r.step_name, what: `${r.inspection_type} inspection`, value: num(r.units_rejected), unit: 'rejected', low: null, high: null,
          at: iso(r.inspected_at), status: 'out of limits', sources: [name] });
      }
    });
    await each(tx, async (tx) => {
      for (const r of await tx`select batch_number, product_code, step_name, round, filter_id, test_point, result_value, result_unit, tested_at from ${tx(`${schema}.filter_integrity_v1`)}
        where tested_at > ${since} and (integrity_passed = false or within_limits = false) order by tested_at desc limit 200`) {
        rows.push({ key: `${name}:fi:${r.batch_number}:${r.step_name}:${r.round}:${r.test_point}`, kind: 'check', severity: 'critical', open: false, batch: r.batch_number,
          product: r.product_code, where: r.step_name, what: `Filter integrity ${r.filter_id ?? ''} (${r.test_point ?? 'test'})`, value: num(r.result_value), unit: r.result_unit,
          low: null, high: null, at: iso(r.tested_at), status: 'failed', sources: [name] });
      }
    });
    await each(tx, async (tx) => {
      for (const r of await tx`select cycle_id, batch_number, product_code, step_name, equipment_code, ended_at, started_at from ${tx(`${schema}.steriliser_cycle_v1`)}
        where coalesce(ended_at, started_at) > ${since} and (within_recipe = false or lethality_within_limit = false) order by started_at desc limit 200`) {
        rows.push({ key: `${name}:sc:${r.cycle_id}`, kind: 'check', severity: 'critical', open: false, batch: r.batch_number, product: r.product_code,
          where: r.equipment_code ?? r.step_name, what: `Sterilisation cycle ${r.cycle_id} outside its recipe`, value: null, unit: null, low: null, high: null,
          at: iso(r.ended_at ?? r.started_at), status: 'failed', sources: [name] });
      }
    });
    await each(tx, async (tx) => {
      for (const r of await tx`select note_id, batch_number, product_code, step, note, decision, noted_at from ${tx(`${schema}.deviation_note_v1`)}
        where decision is null or noted_at > ${since} order by noted_at desc limit 300`) {
        rows.push({ key: `${name}:d:${r.note_id}`, kind: 'deviation', severity: r.decision ? 'minor' : 'major', open: !r.decision, batch: r.batch_number,
          product: r.product_code, where: r.step, what: r.note, value: null, unit: null, low: null, high: null, at: iso(r.noted_at),
          status: r.decision ? `decided: ${String(r.decision).replaceAll('_', ' ')}` : 'open', sources: [name] });
      }
    });
  });
  return rows;
}

async function historianRows(q: Q, days: number, equipmentCode: (itemId: string) => string | null, schema: string): Promise<AbnormalRow[]> {
  const rows: AbnormalRow[] = [];
  const since = new Date(Date.now() - days * 86_400_000);
  await q.begin('read only', async (tx) => {
    await tx`set local statement_timeout = '15s'`;
    await each(tx, async (tx) => {
      for (const r of await tx`select excursion_id, equipment_id::text, tag, unit, level, direction, limit_value, start_ts, end_ts, worst, acknowledged_at, batch_number
        from ${tx(`${schema}.excursion_v1`)} where start_ts > ${since} or end_ts is null order by start_ts desc limit 300`) {
        const hi = r.direction === 'hi';
        rows.push({ key: `h:x:${r.excursion_id}`, kind: 'excursion', severity: r.level === 'action' ? 'major' : 'minor', open: r.end_ts === null || r.acknowledged_at === null,
          batch: r.batch_number || null, product: null, where: equipmentCode(r.equipment_id) ?? null, what: r.tag, value: num(r.worst), unit: r.unit,
          low: hi ? null : num(r.limit_value), high: hi ? num(r.limit_value) : null, at: iso(r.start_ts),
          status: `${r.level === 'action' ? 'action' : 'alert'} limit${r.end_ts ? '' : ', still outside'}${r.acknowledged_at ? ', acknowledged' : ''}`,
          sources: [HISTORIAN_SOURCE], match: `${iso(r.start_ts)}|${r.end_ts ? iso(r.end_ts) : ''}` });
      }
    });
    await each(tx, async (tx) => {
      for (const r of await tx`select parameter_row_id, product_code, batch_number, equipment_id::text, tag, unit, batch_start, batch_end, min, max, valid_lo, valid_hi
        from ${tx(`${schema}.cpv_parameter_v1`)} where in_range = false and batch_start > ${since} order by batch_start desc limit 300`) {
        const low = num(r.valid_lo), high = num(r.valid_hi), mn = num(r.min), mx = num(r.max);
        rows.push({ key: `h:c:${r.parameter_row_id}`, kind: 'spc', severity: 'major', open: false, batch: r.batch_number, product: r.product_code,
          where: equipmentCode(r.equipment_id) ?? null, what: r.tag, value: high !== null && mx !== null && mx > high ? mx : mn, unit: r.unit, low, high,
          at: iso(r.batch_start), status: 'outside the validated range', sources: [HISTORIAN_SOURCE], match: `${iso(r.batch_start)}|${r.batch_end ? iso(r.batch_end) : ''}` });
      }
    });
    await each(tx, async (tx) => {
      for (const r of await tx`select finding_id, equipment_id::text, kind, severity, title, start_ts, closed_at, batch_number from ${tx(`${schema}.finding_v1`)}
        where closed_at is null or start_ts > ${since} order by start_ts desc limit 200`) {
        rows.push({ key: `h:f:${r.finding_id}`, kind: 'finding', severity: /crit/i.test(r.severity ?? '') ? 'critical' : /high|major/i.test(r.severity ?? '') ? 'major' : 'minor',
          open: r.closed_at === null, batch: r.batch_number || null, product: null, where: equipmentCode(r.equipment_id) ?? null, what: `${r.title} (${r.kind})`,
          value: null, unit: null, low: null, high: null, at: iso(r.start_ts), status: r.closed_at ? 'closed' : 'open', sources: [HISTORIAN_SOURCE] });
      }
    });
  });
  return rows;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** The Historian tag's own name (after the machine code): "EQ-FBD-01.LOD" -> "lod". */
const tagName = (tag: string) => norm(tag.split('.').pop() ?? tag);
const sameParameter = (match: string, tag: string) => {
  const t = tagName(tag);
  if (t.length < 3) return false;
  return match.split('|').map(norm).filter((m) => m.length >= 3).some((m) => m === t || t.includes(m) || m.includes(t));
};

/** One row when a TrueBatch reading and a Historian excursion or CPV signal are the same event: same batch, same parameter,
 * the reading recorded from 30 minutes before the Historian's window to 60 minutes after it. */
export function mergeSameEvents(rows: AbnormalRow[]): AbnormalRow[] {
  const live = rows.filter((r) => (r.kind === 'excursion' || r.kind === 'spc') && r.batch);
  const used = new Set<string>();
  for (const r of rows) {
    if (r.kind !== 'reading' || !r.batch || !r.match) continue;
    const at = Date.parse(r.at);
    const m = live.find((x) => !used.has(x.key) && x.batch === r.batch && sameParameter(r.match!, x.what) && (() => {
      const [from, to] = x.match!.split('|');
      const start = Date.parse(from!), end = to ? Date.parse(to) : Date.now();
      return at >= start - 30 * 60_000 && at <= end + 60 * 60_000;
    })());
    if (!m) continue;
    used.add(m.key);
    r.sources = [...r.sources, HISTORIAN_SOURCE];
    r.status = `${r.status}; Historian: ${m.what} ${m.status}`;
    if (m.severity === 'critical') r.severity = 'critical';
  }
  return rows.filter((r) => !used.has(r.key)).map(({ match: _m, ...r }) => r);
}

export function abnormalReader(trueBatch: { name: TrueBatchName; q: Q; schema?: string }[], historian: Q | null, historianSchema = 'report'): AbnormalReader | null {
  if (!trueBatch.length && !historian) return null;
  const sources = [...trueBatch.map((t) => t.name), ...(historian ? ['Historian'] : [])];
  return {
    sources,
    read: async (days, equipmentCode) => {
      const off: string[] = [];
      const guard = async (name: string, f: () => Promise<AbnormalRow[]>) => {
        try { return await f(); } catch (e) { if (isCut(e)) { off.push(name); return []; } throw e; }
      };
      const parts = await Promise.all([
        ...trueBatch.map((t) => guard(t.name, () => trueBatchRows(t.q, t.name, days, t.schema ?? 'report'))),
        ...(historian ? [guard('Historian', () => historianRows(historian, days, equipmentCode, historianSchema))] : []),
      ]);
      const rows = mergeSameEvents(parts.flat()).sort((a, b) => b.at.localeCompare(a.at));
      return { rows, off, sources };
    },
  };
}

const KIND_WORDS: Record<AbnormalKind, string> = {
  reading: 'readings out of limits', check: 'failed checks', deviation: 'deviation notes', excursion: 'live excursions (Historian alarms)',
  spc: 'parameters outside the validated range (CPV)', finding: 'Historian findings (drift, anomaly)',
};
export const kindWords = (k: AbnormalKind) => KIND_WORDS[k];

/** Fixed, explainable rules over the abnormal records: counts, repeats, ageing and what to look at. Advice only. */
export function analyse(rows: AbnormalRow[], now = Date.now()) {
  const count = <T>(list: T[], key: (x: T) => string | null) => Object.entries(list.reduce<Record<string, number>>((m, x) => {
    const k = key(x); if (k) m[k] = (m[k] ?? 0) + 1; return m; }, {})).map(([k, n]) => ({ key: k, n })).sort((x, y) => y.n - x.n);
  const open = rows.filter((r) => r.open);
  const bySeverity = count(rows, (r) => r.severity);
  const byKind = count(rows, (r) => r.kind);
  const bySource = count(rows.flatMap((r) => r.sources), (s) => s);
  const byBatch = count(rows, (r) => r.batch).slice(0, 5);
  const both = rows.filter((r) => r.sources.length > 1).length;
  const insights: { level: 'high' | 'medium' | 'info'; text: string }[] = [];
  const critical = rows.filter((r) => r.severity === 'critical');
  if (critical.length) insights.push({ level: 'high', text: `${critical.length} critical: ${critical.slice(0, 3).map((r) => `${r.batch ?? r.where ?? ''} ${r.what}`.trim()).join('; ')}. Decide the product impact before the batch moves on.` });
  const openDev = open.filter((r) => r.kind === 'deviation');
  const oldDev = openDev.filter((r) => now - Date.parse(r.at) > 3 * 86_400_000).sort((a, b) => a.at.localeCompare(b.at));
  if (openDev.length) insights.push({ level: oldDev.length ? 'high' : 'medium', text: `${openDev.length} deviation note(s) without a decision${oldDev.length ? `, ${oldDev.length} older than 3 days (oldest ${oldDev[0]!.batch ?? ''})` : ''}. Open notes hold up batch review and release.` });
  const readings = rows.filter((r) => r.kind === 'reading');
  if (readings.length) insights.push({ level: 'medium', text: `${readings.length} reading(s) outside their limits in the batch records${both ? `; ${both} also seen live by the Historian` : ''}.` });
  const exc = rows.filter((r) => r.kind === 'excursion');
  const excOpen = exc.filter((r) => r.open);
  if (exc.length) insights.push({ level: excOpen.length ? 'high' : 'medium', text: `${exc.length} live excursion(s) during batches (Historian)${excOpen.length ? `, ${excOpen.length} not yet acknowledged or still outside` : ''}.` });
  const spc = rows.filter((r) => r.kind === 'spc');
  if (spc.length) insights.push({ level: 'medium', text: `${spc.length} critical parameter(s) left the validated range in a batch (Historian CPV): check the set-up and the CPV trend.` });
  const repeats = count(rows.filter((r) => r.kind !== 'deviation'), (r) => r.what).filter((x) => x.n >= 3).slice(0, 3);
  for (const r of repeats) {
    const batches = [...new Set(rows.filter((x) => x.what === r.key && x.batch).map((x) => x.batch!))];
    insights.push({ level: 'medium', text: `Repeat: "${r.key}" ${r.n} times in ${batches.length} batch(es) (${batches.slice(0, 4).join(', ')}). A repeat usually has a common cause: check the instrument, the set-up or the instruction.` });
  }
  if (!insights.length) insights.push({ level: 'info', text: 'Nothing abnormal needs attention in the batch records or the live data.' });
  return { total: rows.length, open: open.length, critical: critical.length, both, bySeverity, byKind, bySource, byBatch, insights };
}
