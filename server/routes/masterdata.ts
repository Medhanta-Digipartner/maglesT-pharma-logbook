import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { audit } from '../audit.js';
import { parseId, requirePermission } from '../auth.js';
import { addToLogbook, needsCalibrationOf, placeOf, logbookItem, logbookItems, logbookProducts, retiredRoute, type LogbookItem, type MasterItem } from '../master.js';
import { classify } from '../../shared/taxonomy.js';

const siteBody = z.object({ name: z.string().trim().min(1).max(120), code: z.string().trim().min(1).max(20), reason: z.string().trim().min(1).max(500) });

// The Logbook's own settings of an item (D-29 3): only whether it is sterile and in a classified room. Its ID, name,
// location, hold times, frequencies and calibration are master data's (platform D-24); its qualification is the
// Qualification product's. The Logbook keeps no copy.
const itemSettings = z.object({
  sterile: z.boolean().optional(),
  classified: z.boolean().optional(),
  reason: z.string().trim().min(1).max(500),
});
// Owner 2026-11-12 (point 4): an item is added by choosing its ID; everything else is pulled.
const addBody = z.object({
  itemId: z.string().uuid(),
  sterile: z.boolean().default(false),
  classified: z.boolean().default(false),
  reason: z.string().trim().min(1).max(500),
});
const QUALIFIED = ['qualified', 'qualified_conditions'];

export function masterDataRoutes(app: FastifyInstance, sql: Sql) {
  const anyUser = { preHandler: requirePermission() };
  const admin = { preHandler: requirePermission('logbook.site.manage') };
  app.get('/api/site', anyUser, async () => (await sql`select name, code from site where id = 1`)[0] ?? null);

  app.put('/api/site', admin, async (req, reply) => {
    const body = siteBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    const { name, code, reason } = body.data;
    await sql.begin(async (tx) => {
      const [before] = await tx`select name, code from site where id = 1 for update`;
      await tx`insert into site (id, name, code) values (1, ${name}, ${code})
               on conflict (id) do update set name = excluded.name, code = excluded.code`;
      await audit(tx, { actorId: req.user!.id, action: before ? 'site.updated' : 'site.created', objectType: 'site', objectId: 1,
        old: before ?? undefined, new: { name, code }, reason });
    });
    return { name, code };
  });

  // Items and products are read live from master data (D-29); a cut link answers "connection off".
  // Owner 2026-11-14 (D-42): `type`, `paths`, `facilities` and `grade` place the item in the classification
  // (shared/taxonomy.ts) for the Logbooks page's filter; a bench instrument stands where its room is and an item takes
  // its room's facility, so the rooms (area, name) are passed along.
  type Rooms = Map<string, { area: string | null; name: string }>;
  const roomsOf = (all: MasterItem[]): Rooms => new Map(all.filter((m) => m.kind === 'area').map((m) => [m.code, { area: m.area ?? null, name: m.name }]));
  // D-91: an item's QR link opens its logbook after sign-in. Built from the configured public base URL (never a
  // hard-coded address), so the printed QR lands on this same Logbook.
  const qrUrlOf = (token: string) => `${app.publicBaseUrl}/e/${token}`;
  const view = (i: LogbookItem, rooms: Rooms = new Map()) => {
    const room = i.room ? rooms.get(i.room) : undefined;
    return { id: i.id, itemId: i.itemId, code: i.code, name: i.name, kind: i.kind, location: i.place, room: i.room ?? '',
      make: i.make, model: i.model, serial: i.serial, version: i.version, active: i.active, sterile: i.sterile, classified: i.classified,
      qrUrl: qrUrlOf(i.qrToken),
      ...i.care, needsCalibration: needsCalibrationOf(i),
      ...classify({ kind: i.kind, type: i.type, name: i.name, grade: i.grade, equipmentClass: i.equipmentClass ?? null, roomArea: room?.area ?? null, roomName: room?.name ?? null }) };
  };
  app.get('/api/equipment', anyUser, async () => {
    const all = await app.master.items();
    const rooms = roomsOf(all);
    const items = await logbookItems(sql, app.master, all);
    // Keep the stored qr_url convenience column current with the configured base URL (as careByLocalId keeps
    // needs_calibration): one update for the rows missing it or out of date, nothing when they all match.
    const urls = items.map((i) => ({ id: i.id, url: qrUrlOf(i.qrToken) }));
    if (urls.length) {
      await sql`update equipment e set qr_url = f.url
        from jsonb_to_recordset(${sql.json(urls as never)}) as f(id bigint, url text)
        where e.id = f.id and e.qr_url is distinct from f.url`;
    }
    return items.map((i) => view(i, rooms));
  });
  // D-84: the active rooms of master data, for a move to another room (picked, never typed).
  app.get('/api/rooms', anyUser, async () => (await app.master.items()).filter((i) => i.kind === 'area' && i.active)
    .map((i) => ({ code: i.code, name: i.name })).sort((a, b) => a.code.localeCompare(b.code)));

  // The master items that can be added: not in the Logbook yet, active, and (with the Qualification link) qualified.
  // D-53: an instrument is calibrated, not qualified (the Qualification product holds equipment and rooms only): it is
  // added without a qualification, and its calibration decides its status.
  app.get('/api/equipment/candidates', admin, async () => {
    const [items, inLogbook] = await Promise.all([app.master.items(),
      sql<{ item_id: string }[]>`select item_id::text from equipment where item_id is not null`]);
    const have = new Set(inLogbook.map((r) => r.item_id));
    const qual = app.qualification ? await app.qualification.statuses() : null;
    const rooms = new Map(items.filter((m) => m.kind === 'area').map((m) => [m.code.toLowerCase(), m.name]));
    return {
      qualificationLinked: qual !== null,
      items: items.filter((m) => m.active && !have.has(m.itemId)).map((m) => {
        const q = qual?.get(m.itemId);
        return { itemId: m.itemId, code: m.code, name: m.name, kind: m.kind, location: placeOf(m.room, rooms), make: m.make, model: m.model, serial: m.serial,
          ...m.care, qualification: q?.status ?? (qual ? 'not_in_qualification' : null), nextReviewDue: q?.nextReviewDue ?? null,
          selectable: !qual || m.kind === 'instrument' || QUALIFIED.includes(q?.status ?? '') };
      }).sort((a, b) => a.code.localeCompare(b.code)),
    };
  });

  app.post('/api/equipment', admin, async (req, reply) => {
    const body = addBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: 'Choose the item and give the reason.' });
    const m = (await app.master.items()).find((x) => x.itemId === body.data.itemId);
    if (!m) return reply.code(404).send({ error: 'not_found', message: 'This item is not in master data.' });
    if (!m.active) return reply.code(409).send({ error: 'inactive_item', message: `${m.code} is not active in master data.` });
    if (app.qualification && m.kind !== 'instrument') {
      const q = (await app.qualification.statuses()).get(m.itemId);
      if (!q || !QUALIFIED.includes(q.status)) {
        return reply.code(409).send({ error: 'not_qualified', message: `${m.code} is not qualified in EQUIP${q ? ` (${q.status.replaceAll('_', ' ')})` : ''}: it cannot be added.` });
      }
    }
    const id = await sql.begin(async (tx) => {
      const added = await addToLogbook(tx, m, { sterile: body.data.sterile, classified: body.data.classified });
      if (added === null) return null;
      await audit(tx, { actorId: req.user!.id, action: 'equipment.added', objectType: 'equipment', objectId: added,
        new: { itemId: m.itemId, code: m.code, sterile: body.data.sterile, classified: body.data.classified }, reason: body.data.reason });
      return added;
    });
    if (id === null) return reply.code(409).send({ error: 'code_taken', message: `${m.code} is in the Logbook already.` });
    return reply.code(201).send(view((await logbookItem(sql, app.master, id))!));
  });

  // Owner 2026-11-12: the item's protocols in the Qualification system, for a requalification entry pulled from one.
  app.get<{ Params: { id: string } }>('/api/equipment/:id/protocols', anyUser, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return reply.code(400).send({ error: 'invalid_request' });
    const item = await logbookItem(sql, app.master, id);
    if (!item) return reply.code(404).send({ error: 'not_found' });
    if (!app.qualification) return { linked: false, protocols: [] };
    return { linked: true, protocols: await app.qualification.protocols(item.itemId) };
  });

  app.patch<{ Params: { id: string } }>('/api/equipment/:id', admin, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = itemSettings.safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const item = await logbookItem(sql, app.master, id);
    if (!item) return reply.code(404).send({ error: 'not_found' });
    const { reason, ...changes } = body.data;
    const updated = await sql.begin(async (tx) => {
      const [before] = await tx<{ sterile: boolean; classified: boolean }[]>`select sterile, classified from equipment where id = ${id} for update`;
      const next = { ...before!, ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) };
      const [after] = await tx<{ sterile: boolean; classified: boolean }[]>`
        update equipment set sterile = ${next.sterile}, classified = ${next.classified} where id = ${id} returning sterile, classified`;
      await audit(tx, { actorId: req.user!.id, action: 'equipment.updated', objectType: 'equipment', objectId: id, old: before, new: after, reason });
      return after!;
    });
    return view({ ...item, ...updated });
  });

  // LB-14 (fix round 3 Dec 2026): products of the retired Batchwright demo route (D-68) stay in master data and in the
  // records made with them, but are not offered in pick lists (`pickable` false).
  app.get('/api/products', anyUser, async () =>
    (await logbookProducts(sql, app.master)).map((p) => ({ id: p.id, itemId: p.itemId, code: p.code, name: p.name, active: p.active, pickable: p.active && !retiredRoute(p.name) })));
}
