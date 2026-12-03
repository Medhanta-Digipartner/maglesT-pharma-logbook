import type { FastifyInstance } from 'fastify';
import type { Sql, Tx } from '../db.js';
import { parseId, requirePermission } from '../auth.js';
import { logbookItem, logbookProducts } from '../master.js';
import { batchesOffNote, type Batch, type BatchSource } from '../batches.js';

// Owner 2026-11-12: the batch list of the use and change-over forms, from the TrueBatch products' batch records (platform links, D-45).
export const RECENT_DAYS = 60;

export interface BatchChoice extends Batch { productId: number | null; productName: string | null; onThisItem: boolean }

/** A batch-record batch with the Logbook's product for its product code (null when master data has no such product), or
 * null when no linked product that answered has it; `down`: the linked products that did not answer (D-69). */
export async function batchWithProduct(q: Sql | Tx, app: FastifyInstance, batchNumber: string): Promise<{ found: {
  batch: Batch; productId: number | null; productLabel: string } | null; down: BatchSource[] }> {
  const { batch, down } = await app.batches!.get(batchNumber);
  if (!batch) return { found: null, down };
  const p = (await logbookProducts(q, app.master)).find((x) => x.code === batch.productCode && x.active);
  return { found: { batch, productId: p?.id ?? null, productLabel: p ? `${p.code} · ${p.name}` : batch.productCode }, down };
}

export function batchRoutes(app: FastifyInstance, sql: Sql) {
  // D-78: the product that records the cycles made for its batches (TrueBatch Injectables), or null without its link
  // (standalone: every cycle is recorded here). The cycle form says so.
  app.get('/api/cycles-link', { preHandler: requirePermission() }, async () => ({ from: app.cycles?.source ?? null }));

  app.get<{ Params: { id: string } }>('/api/equipment/:id/batches', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return reply.code(400).send({ error: 'invalid_request' });
    if (!app.batches) return { linked: false, batches: [], notes: [] };
    const item = await logbookItem(sql, app.master, id);
    if (!item) return reply.code(404).send({ error: 'not_found' });
    // LB-11 (fix round 3 Dec 2026): "used on this item" counts the uses recorded in the Logbook too.
    const [{ batches: list, down }, usedThere, usedHere, products] = await Promise.all([
      app.batches.list(RECENT_DAYS), app.batches.usedOn([item.code, ...(item.room ? [item.room] : [])]),
      sql<{ batch: string }[]>`select distinct batch from entries where equipment_id = ${id} and batch is not null
        union select distinct data->>'toBatch' from entries where equipment_id = ${id} and logbook_type = 'change_over' and coalesce(data->>'toBatch', '') <> ''`,
      logbookProducts(sql, app.master)]);
    const used = new Set([...usedThere, ...usedHere.map((r) => r.batch)]);
    const byCode = new Map(products.filter((p) => p.active).map((p) => [p.code, p]));
    const batches: BatchChoice[] = list.map((b) => ({ ...b, productId: byCode.get(b.productCode)?.id ?? null,
      productName: byCode.get(b.productCode)?.name ?? null, onThisItem: used.has(b.batchNumber) }))
      .sort((a, b) => Number(b.inProduction) - Number(a.inProduction) || Number(b.onThisItem) - Number(a.onThisItem)
        || (b.issuedAt ?? '').localeCompare(a.issuedAt ?? '') || a.batchNumber.localeCompare(b.batchNumber));
    // D-69: a linked product that does not answer is named in one line; its batches are not listed (typed by hand instead).
    return { linked: true, batches, notes: down.map(batchesOffNote) };
  });
}
