import type { Sql } from './db.js';
import { ConnectionOff } from './master.js';
import { TRUEBATCH_PROVIDERS, type TrueBatchName, type TrueBatchProvider } from './truebatch-providers.js';

// Owner 2026-11-12: the batch of a use or change over is chosen from the batch records, never typed. The Logbook reads
// the batch-record products' report views through the platform links (report.batch_fact_v1: batches with product and
// status; report.equipment_use_v1: which equipment a batch uses), live, with its own login. Nothing is copied or written.
// Without a link the batch is typed as before. D-69: each linked product is read on its own; a batch none of them lists
// may be typed by hand (its product picked from master data), and the entry is marked "Typed by hand".
// D-45 (owner 15 Nov 2026): TrueBatch Tablets publishes these views (TRUEBATCH_DATABASE_URL). D-68: Batchwright is
// retired; its link, its abnormal records (Home, D-41) and their reader are gone.
// D-61: TrueBatch Injectables' batches (its batch_fact_v1) and the packing products' batches (report.packing_batch_v1:
// the same columns without a strength) are in the list too, so a packing line's use or change over picks its TP batch.

export interface Batch {
  batchNumber: string;
  productCode: string;
  strength: string | null;
  status: string;
  issuedAt: string | null;
  completedAt: string | null;
  released: boolean;
  inProduction: boolean;
  /** The TrueBatch product that keeps the batch record. */
  source: BatchSource;
}
// D-75: one of the TrueBatch products of TRUEBATCH_PROVIDERS.
export type BatchSource = TrueBatchName;
export interface Batches {
  /** The linked batch-record products, in words (for messages). */
  source: string;
  /** Batches in production, and those finished in the last `recentDays` days (for "from batch" of a change over). */
  list(recentDays: number): Promise<Batch[]>;
  get(batchNumber: string): Promise<Batch | null>;
  /** Batch numbers the batch records show as using one of these equipment or room codes. */
  usedOn(codes: string[]): Promise<Set<string>>;
}
export const TRUEBATCH_OFF = 'Connection to TrueBatch (batch records) is off. Ask your administrator.';
export class TrueBatchOff extends ConnectionOff {
  constructor(source = 'TrueBatch') { super(); this.message = `Connection to ${source} (batch records) is off. Ask your administrator.`; }
}
export const isCut = (e: unknown) => {
  const code = (e as { code?: string }).code ?? '';
  return ['42501', '42P01', '28000', '57P01', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'CONNECT_TIMEOUT', 'CONNECTION_CLOSED',
    'CONNECTION_ENDED', 'CONNECTION_DESTROYED'].includes(code) || code.startsWith('08');
};

// A batch is in production until its batch record shows it complete, reviewed, released, rejected or cancelled.
const IN_PRODUCTION = `(completed_at is null and not coalesce(released, false)
  and status !~* '(complete|review|releas|reject|cancel|clos|destroy|abort)')`;
const COLS = `batch_number, product_code, strength as strength, status, issued_at::text, completed_at::text, coalesce(released, false) as released,
  ${IN_PRODUCTION} as in_production`;
type Row = { batch_number: string; product_code: string; strength: string | null; status: string; issued_at: string | null; completed_at: string | null; released: boolean; in_production: boolean };
const toBatch = (source: BatchSource) => (r: Row): Batch => ({ batchNumber: r.batch_number, productCode: r.product_code, strength: r.strength,
  status: r.status, issuedAt: r.issued_at, completedAt: r.completed_at, released: r.released, inProduction: r.in_production, source });

/** A TrueBatch product's batch records (a packing product's batches are its `packing_batch_v1`, D-61). */
export function sqlBatches(q: Sql, schema = 'report', source: BatchSource = 'TrueBatch', batchView = 'batch_fact_v1'): Batches {
  const read = async <T>(f: () => Promise<T>) => {
    try { return await f(); } catch (e) { if (isCut(e)) throw new TrueBatchOff(source); throw e; }
  };
  const v = (name: string) => q(`${schema}.${name}`);
  const batch = toBatch(source);
  // A packing batch has no strength of its own.
  const cols = batchView === 'packing_batch_v1' ? COLS.replace('strength as strength', 'null::text as strength') : COLS;
  return {
    source,
    list: (recentDays) => read(async () => (await q<Row[]>`
      select ${q.unsafe(cols)} from ${v(batchView)}
      where ${q.unsafe(IN_PRODUCTION)} or completed_at > now() - make_interval(days => ${recentDays})
      order by issued_at desc nulls last, batch_number limit 500`).map(batch)),
    get: (batchNumber) => read(async () => {
      const [r] = await q<Row[]>`select ${q.unsafe(cols)} from ${v(batchView)} where batch_number = ${batchNumber} limit 1`;
      return r ? batch(r) : null;
    }),
    usedOn: (codes) => read(async () => new Set((await q<{ batch_number: string }[]>`
      select distinct batch_number from ${v('equipment_use_v1')}
      where upper(equipment_code) = any(${codes.map((c) => c.toUpperCase())}) or upper(room_code) = any(${codes.map((c) => c.toUpperCase())})`)
      .map((r) => r.batch_number))),
  };
}

/**
 * D-46 (owner 15 Nov 2026): a machine or room use recorded in TrueBatch (equipment_use_v1), read live for the status as if
 * the use had been entered in the Logbook. The item is TrueBatch's equipment_code (a room's row names the room there).
 * Open while the batch is not done with the item (ended_at null; D-49: since TrueBatch 1.6.0, until the last stage using it
 * closes, or the batch is approved or terminated); an open use counts only while its batch is in production, so a
 * step left open in a finished or cancelled batch never holds an item.
 * D-47: TrueBatch Tablets Packing publishes the same view, read the same way through its own link; its batches are not
 * read (`batchView` null), so an open packing use holds the item until packing ends it.
 * D-48: the step is shown by its readable name (`step_name`, "Stage › Step", a column both products append to the view)
 * when there is one, else by its key (`step`, "stage/step"). Read through the row as JSON, so a view without the column
 * (a product not yet updated) still answers.
 * D-87: a packing product's use also names the room it was in (`room_code`, the line's room; packing records no row of
 * its own for a room). That room counts as used by the batch too, once per batch (from the first of those uses to the
 * last one ended; open while one is open), unless the batch records the room as its own row. A bulk product keeps D-46:
 * its rooms are used by their own rows only (a machine's room column is where master data has the machine).
 */
export type UseSource = TrueBatchName | typeof QLIMS;
/** D-76: Medhanta LIMS (platform provider `lims`): its lab instrument uses (instrument_use_v1) count as TrueBatch's do. */
export const QLIMS = 'Medhanta QLIMS';
/** D-76: what a use is for: a batch in a TrueBatch product, an analysis in LIMS (the analysis number is its batch_number). */
export const useOf = (source: UseSource) => (source === QLIMS ? 'analysis' : 'batch');
// D-67: productCode, the batch's product (from the batch view; null without one, e.g. packing).
// D-88: holds, a holding tank holding its batch's bulk for packing (equipment_use_v1.holds_bulk).
// D-89: bulkGood, bulkUnit, the bulk batch's good quantity and unit (batch_fact_v1.good_quantity, good_unit) on such a use.
export interface TrueBatchUse { code: string; batchNumber: string; step: string; startedAt: Date; endedAt: Date | null; source: UseSource; productCode?: string | null;
  holds?: boolean; bulkGood?: string | null; bulkUnit?: string | null }
/** D-89: a packing batch's issue of a bulk batch (packing_batch_v1): the bulk issued (net of what went back), and when
 * the packing batch was done with it (its filling stage closed, or approved or terminated; null while it fills). */
export interface BulkIssue { bulk: string; batchNumber: string; issued: string | null; unit: string | null; doneAt: Date | null; source: UseSource }
export interface TrueBatchUses {
  /** The product that records the uses (for messages). */
  source: UseSource;
  /** Per item code (upper case): the newest open use and the newest ended use, at most one of each. */
  latest(codes: string[]): Promise<TrueBatchUse[]>;
  /** D-72: every use of one item (its code) that overlaps the period [from, to), oldest first, for the history card. */
  inPeriod(code: string, from: Date, to: Date): Promise<TrueBatchUse[]>;
  /** D-89 (a packing product): its packing batches' issues of these bulk batches; none from a view without the columns,
   * or while the link is off (the hold then stays). */
  bulkIssues?(bulks: string[]): Promise<BulkIssue[]>;
}
/** The uses of one product could not be read: its link is off. */
export class UsesOff extends ConnectionOff {
  constructor(readonly source: UseSource) { super(); this.message = `Connection to ${source} (${source === QLIMS ? 'instrument' : 'machine and room'} uses) is off. Ask your administrator.`; }
}
export function sqlTrueBatchUses(q: Sql, schema = 'report', source: UseSource = 'TrueBatch', batchView: string | null = 'batch_fact_v1',
  view = 'equipment_use_v1', roomsOfUses = false, packingView: string | null = null): TrueBatchUses {
  const v = (name: string) => q(`${schema}.${name}`);
  const stepOf = q`coalesce(nullif(to_jsonb(u)->>'step_name', ''), u.step)`;
  const roomOf = q`upper(nullif(to_jsonb(u)->>'room_code', ''))`;
  // Every use as (code, batch_number, step, started_at, ended_at): the item's own rows, then (D-87) the rooms they name.
  // D-88: a use that holds the batch's bulk (TrueBatch Liquids' holding tank, `holds_bulk`, read through the row as JSON).
  const own = q`select upper(u.equipment_code) as code, u.batch_number, ${stepOf} as step, coalesce(u.started_at, u.data_as_of) as started_at, u.ended_at,
      coalesce(to_jsonb(u)->>'holds_bulk' = 'true', false) as holds
    from ${v(view)} u`;
  const uses = !roomsOfUses ? q`(${own})` : q`(
    ${own}
    union all
    select r.code, r.batch_number, (array_agg(r.step order by r.started_at desc nulls last))[1], min(r.started_at),
      case when bool_or(r.ended_at is null) then null else max(r.ended_at) end, false
    from (select ${roomOf} as code, u.batch_number, ${stepOf} as step, coalesce(u.started_at, u.data_as_of) as started_at, u.ended_at
          from ${v(view)} u where ${roomOf} is distinct from upper(u.equipment_code)) r
    where r.code is not null
      and not exists (select 1 from ${v(view)} o where o.batch_number = r.batch_number and upper(o.equipment_code) = r.code)
    group by r.code, r.batch_number)`;
  return {
    source,
    latest: async (codes) => {
      const inProduction = batchView
        ? q`exists (select 1 from ${v(batchView)} b where b.batch_number = u.batch_number and ${q.unsafe(IN_PRODUCTION)})` : q`true`;
      try {
        const product = batchView ? q`(select b.product_code from ${v(batchView)} b where b.batch_number = u.batch_number limit 1)` : q`null::text`;
        // D-89: the good quantity of a held bulk (through the row as JSON: a view without it gives none).
        const good = batchView ? q`(select jsonb_build_object('q', to_jsonb(b)->>'good_quantity', 'u', to_jsonb(b)->>'good_unit') from ${v(batchView)} b
          where u.holds and b.batch_number = u.batch_number limit 1)` : q`null::jsonb`;
        // D-88: an open use that holds the bulk counts after its batch is done (the bulk waits in it for packing).
        return (await q<{ code: string; batch_number: string; step: string; started_at: Date; ended_at: Date | null; product_code: string | null; holds: boolean;
          good: { q: string | null; u: string | null } | null }[]>`
          select distinct on (u.code, u.ended_at is null) u.code, u.batch_number, u.step, u.started_at, u.ended_at, ${product} as product_code, u.holds, ${good} as good
          from ${uses} u
          where u.code = any(${codes.map((c) => c.toUpperCase())})
            and (u.ended_at is not null or u.holds or ${inProduction})
          order by u.code, u.ended_at is null, coalesce(u.ended_at, u.started_at) desc nulls last`)
          .map((r) => ({ code: r.code, batchNumber: r.batch_number, step: r.step ?? '', startedAt: r.started_at, endedAt: r.ended_at, source,
            productCode: r.product_code, ...(r.holds ? { holds: true, bulkGood: r.good?.q ?? null, bulkUnit: r.good?.u ?? null } : {}) }));
      } catch (e) { if (isCut(e)) throw new UsesOff(source); throw e; }
    },
    inPeriod: async (code, from, to) => {
      try {
        const product = batchView ? q`(select b.product_code from ${v(batchView)} b where b.batch_number = u.batch_number limit 1)` : q`null::text`;
        // Fix round 3 (1 Dec 2026): a held bulk with its good quantity, so the history card ends the hold as the status
        // does (D-89, status.ts holdEnds).
        const good = batchView ? q`(select jsonb_build_object('q', to_jsonb(b)->>'good_quantity', 'u', to_jsonb(b)->>'good_unit') from ${v(batchView)} b
          where u.holds and b.batch_number = u.batch_number limit 1)` : q`null::jsonb`;
        return (await q<{ code: string; batch_number: string; step: string | null; started_at: Date; ended_at: Date | null; product_code: string | null; holds: boolean;
          good: { q: string | null; u: string | null } | null }[]>`
          select u.code, u.batch_number, u.step, u.started_at, u.ended_at, ${product} as product_code, u.holds, ${good} as good
          from ${uses} u
          where u.code = ${code.toUpperCase()}
            and u.started_at < ${to} and (u.ended_at is null or u.ended_at >= ${from})
          order by 4, u.batch_number limit 5000`)
          .map((r) => ({ code: r.code, batchNumber: r.batch_number, step: r.step ?? '', startedAt: r.started_at, endedAt: r.ended_at, source,
            productCode: r.product_code, ...(r.holds ? { holds: true, bulkGood: r.good?.q ?? null, bulkUnit: r.good?.u ?? null } : {}) }));
      } catch (e) { if (isCut(e)) throw new UsesOff(source); throw e; }
    },
    ...(packingView ? {
      bulkIssues: async (bulks: string[]) => {
        try {
          return (await q<{ bulk: string; batch_number: string; issued: string | null; unit: string | null; done_at: Date | null }[]>`
            select p.j->>'bulk_batch_number' as bulk, p.j->>'batch_number' as batch_number, nullif(p.j->>'bulk_issued', '') as issued,
              nullif(p.j->>'bulk_unit', '') as unit, (p.j->>'bulk_done_at')::timestamptz as done_at
            from (select to_jsonb(x) as j from ${v(packingView)} x) p
            where upper(p.j->>'bulk_batch_number') = any(${bulks.map((b) => b.toUpperCase())})`)
            .map((r) => ({ bulk: r.bulk, batchNumber: r.batch_number, issued: r.issued, unit: r.unit, doneAt: r.done_at, source }));
        } catch (e) {
          // Not published (no such view) or the link is off: no issues known, so the hold stays.
          if (isCut(e)) return [];
          throw e;
        }
      },
    } : {}),
  };
}

/**
 * D-76 (owner, 19 Nov 2026): the lab instrument uses recorded in Medhanta LIMS (report.instrument_use_v1, the columns of
 * equipment_use_v1; batch_number is the analysis number). Read as a packing product's uses: no batch view, so no "batch in
 * production" filter; LIMS ends a use itself (every step naming the instrument signed done, or the analysis stopped or
 * reviewed; a balance's use ends when the weighing is recorded).
 */
export const sqlLabUses = (q: Sql, schema = 'report') => sqlTrueBatchUses(q, schema, QLIMS, null, 'instrument_use_v1');

/** The batch records of every linked product, read each on its own (D-69): a product that does not answer is left out. */
export interface BatchRecords {
  /** The linked batch-record products, in words (for messages). */
  source: string;
  /** The batches of the products that answered, and the products that did not. */
  list(recentDays: number): Promise<{ batches: Batch[]; down: BatchSource[] }>;
  /** The batch, from the first product (in the order given) that has it; and the products that did not answer. */
  get(batchNumber: string): Promise<{ batch: Batch | null; down: BatchSource[] }>;
  /** Batch numbers the products that answered show as using one of these equipment or room codes. */
  usedOn(codes: string[]): Promise<Set<string>>;
}
/** D-69: the one-line note for a batch-record product that does not answer. */
export const batchesOffNote = (source: string) => `Connection to ${source} is off: its batches are not listed.`;

/**
 * D-45: the batch records of every linked product as one (null when none is linked). A batch number is looked up in
 * each; the first product (in the order given) that has it wins.
 * D-69 (owner 17 Nov 2026, G2): each product is read on its own. One that does not answer is skipped and named in
 * `down` (the picker says so in one line); the others still answer, so one link down never stops every use.
 */
export function mergeBatches(sources: (Batches | null)[]): BatchRecords | null {
  const all = sources.filter((s): s is Batches => s !== null);
  if (!all.length) return null;
  // Every product's answer, or null for one whose link is off; any other error stops as before.
  const each = async <T>(f: (s: Batches) => Promise<T>) => {
    const got = await Promise.allSettled(all.map(f));
    const down: BatchSource[] = [];
    const values: T[] = [];
    got.forEach((g, i) => {
      if (g.status === 'fulfilled') values.push(g.value);
      else if (g.reason instanceof TrueBatchOff) down.push(all[i]!.source as BatchSource);
      else throw g.reason;
    });
    return { values, down };
  };
  return {
    source: all.map((s) => s.source).join(', '),
    list: async (recentDays) => {
      const { values, down } = await each((s) => s.list(recentDays));
      const seen = new Set<string>();
      return { batches: values.flat().filter((b) => !seen.has(b.batchNumber) && seen.add(b.batchNumber)), down };
    },
    get: async (batchNumber) => {
      const { values, down } = await each((s) => s.get(batchNumber));
      return { batch: values.find((b) => b !== null) ?? null, down };
    },
    usedOn: async (codes) => new Set((await each((s) => s.usedOn(codes))).values.flatMap((u) => [...u])),
  };
}

/** D-75: a linked TrueBatch product: its provider (TRUEBATCH_PROVIDERS) and the database its link gives. */
export interface TrueBatchLink { provider: TrueBatchProvider; q: Sql; schema?: string }
/**
 * D-75: the batch records and the uses of every linked TrueBatch product, read as D-45 to D-61 say for its kind: a bulk
 * product's batches are its batch_fact_v1 and its uses are read with them; a packing product's batches are its
 * packing_batch_v1 and its uses are read without them. Batches: the bulk products first, then the packing ones; uses: in
 * the order of TRUEBATCH_PROVIDERS. No link: no batch records (null) and no uses.
 */
export function trueBatchReaders(links: TrueBatchLink[]): { batches: BatchRecords | null; uses: TrueBatchUses[] } {
  const ordered = [...links].sort((a, b) => TRUEBATCH_PROVIDERS.indexOf(a.provider) - TRUEBATCH_PROVIDERS.indexOf(b.provider));
  const batchesOf = (packing: boolean) => ordered.filter((l) => l.provider.packing === packing)
    .map((l) => sqlBatches(l.q, l.schema ?? 'report', l.provider.name, packing ? 'packing_batch_v1' : 'batch_fact_v1'));
  return {
    batches: mergeBatches([...batchesOf(false), ...batchesOf(true)]),
    uses: ordered.map((l) => sqlTrueBatchUses(l.q, l.schema ?? 'report', l.provider.name, l.provider.packing ? null : 'batch_fact_v1',
      'equipment_use_v1', l.provider.packing, l.provider.packing ? 'packing_batch_v1' : null)),
  };
}
