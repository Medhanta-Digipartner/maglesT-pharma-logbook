import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql, Tx } from '../db.js';
import { audit } from '../audit.js';
import { parseId, requirePermission } from '../auth.js';
import { ConnectionOff, logbookItems, logbookProducts, type Master } from '../master.js';
import { SignError, authenticateSigner, canonical, contentHash, sign, signBody } from '../signatures.js';
import { ENTRY_COLS, hashOf, present, type EntryRow } from './entries.js';
import { PLANT_TZ } from '../status.js';
import { plainIssues } from '../problems.js';

// Periods are whole plant-local days, at most MAX_PERIOD_DAYS long (review S5-3/6).
export const MAX_PERIOD_DAYS = 400;
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const periodQuery = z
  .object({ fromDay: isoDay, toDay: isoDay })
  .refine((p) => p.toDay >= p.fromDay, 'toDay must not be before fromDay')
  .refine((p) => (Date.parse(p.toDay) - Date.parse(p.fromDay)) / 86_400_000 < MAX_PERIOD_DAYS, 'period too long');

// From 00:00 plant time on fromDay to 00:00 plant time after toDay.
export async function plantRange(q: Sql | Tx, fromDay: string, toDay: string): Promise<{ from: Date; to: Date }> {
  const [r] = await q<{ from: Date; to: Date }[]>`
    select (${fromDay}::date)::timestamp at time zone ${PLANT_TZ} as from,
           (${toDay}::date + 1)::timestamp at time zone ${PLANT_TZ} as to`;
  return r!;
}

export interface AuditRow {
  id: number;
  at: Date;
  actor: string | null;
  action: string;
  objectType: string;
  objectId: string | null;
  oldValue: unknown;
  newValue: unknown;
  reason: string | null;
  // What the row is about, in words people know: machine, logbook, entry number, user, settings version.
  subject: { code?: string; name?: string; logbookType?: string; entryId?: number; username?: string; version?: number } | null;
}

const AUDIT_SELECT = (q: Sql | Tx) => q`
  select a.id::int, a.at, u.full_name as actor, a.action, a.object_type as "objectType", a.object_id as "objectId",
    a.old_value as "oldValue", a.new_value as "newValue", a.reason,
    case a.object_type
      when 'entry' then (select json_build_object('code', q.code, 'name', q.name, 'logbookType', e.logbook_type, 'entryId', e.entry_id)
        from entries e join equipment q on q.id = e.equipment_id where e.id = o.id)
      when 'voice_note' then (select json_build_object('code', q.code, 'name', q.name, 'logbookType', v.logbook_type)
        from voice_notes v join equipment q on q.id = v.equipment_id where v.id = o.id)
      when 'equipment' then (select json_build_object('code', q.code, 'name', q.name) from equipment q where q.id = o.id)
      when 'review' then (select json_build_object('code', q.code, 'name', q.name) from reviews r join equipment q on q.id = r.equipment_id where r.id = o.id)
      when 'product' then (select json_build_object('code', p.code, 'name', p.name) from products p where p.id = o.id)
      when 'user' then (select json_build_object('username', x.username, 'name', x.full_name) from users x where x.id = o.id)
      when 'settings' then (select json_build_object('logbookType', g.logbook_type, 'version', g.version) from logbook_settings g where g.id = o.id)
    end as subject
  from audit_log a left join users u on u.id = a.actor_id
  cross join lateral (select case when a.object_id ~ '^[0-9]{1,18}$' then a.object_id::bigint end as id) o`;

// Every version of the entries with any version starting in the period, so an entry corrected into
// another period still shows in its original one (review S5-1).
export async function periodVersions(q: Sql | Tx, equipmentId: number, from: Date, to: Date): Promise<EntryRow[]> {
  return q.unsafe<EntryRow[]>(
    `select ${ENTRY_COLS} from entries where entry_id in (
       select l.entry_id from entries l where l.equipment_id = $1 and l.activity_start >= $2 and l.activity_start < $3)
     order by activity_start, entry_id, version`,
    [equipmentId, from, to] as never[],
  );
}

// Every version of every entry that ever carried this batch number.
export async function batchVersions(q: Sql | Tx, batch: string): Promise<EntryRow[]> {
  return q.unsafe<EntryRow[]>(
    `select ${ENTRY_COLS} from entries where entry_id in (select entry_id from entries where lower(batch) = lower($1))
     order by activity_start, entry_id, version`,
    [batch] as never[],
  );
}

// Names in the subjects are master data, read live by code (D-29); the code never changes.
async function named(q: Sql | Tx, master: Master, rows: AuditRow[]): Promise<AuditRow[]> {
  if (!rows.some((r) => r.subject?.code)) return rows;
  let items, products;
  try {
    [items, products] = await Promise.all([logbookItems(q, master), logbookProducts(q, master)]);
  } catch (e) {
    // The audit trail stays readable when the link is cut; names then show as last stored, codes are exact.
    if (e instanceof ConnectionOff) return rows;
    throw e;
  }
  const items_ = new Map(items.map((i) => [i.code, i.name]));
  const products_ = new Map(products.map((p) => [p.code, p.name]));
  return rows.map((r) => r.subject?.code
    ? { ...r, subject: { ...r.subject, name: (r.objectType === 'product' ? products_ : items_).get(r.subject.code) ?? r.subject.name } }
    : r);
}

// Audit rows of the given entry versions and reviews.
export async function auditFor(q: Sql | Tx, master: Master, versions: EntryRow[], reviewIds: number[] = []): Promise<AuditRow[]> {
  const ids = versions.map((v) => String(v.id));
  const rids = reviewIds.map(String);
  if (!ids.length && !rids.length) return [];
  return named(q, master, await q<AuditRow[]>`${AUDIT_SELECT(q)}
    where (a.object_type = 'entry' and a.object_id = any(${ids})) or (a.object_type = 'review' and a.object_id = any(${rids}))
    order by a.at, a.id`);
}

const isLatest = (v: EntryRow, all: EntryRow[]) => !all.some((x) => x.supersedes === v.id);

// What a review signature covers: the latest versions in the period, by id and content hash (LB-25).
function reviewContent(equipmentId: number, from: Date, to: Date, versions: EntryRow[]) {
  return {
    equipmentId,
    from,
    to,
    versions: versions.filter((v) => isLatest(v, versions)).map((v) => ({ id: v.id, hash: hashOf(v) })).sort((a, b) => a.id - b.id),
  };
}

export function reviewRoutes(app: FastifyInstance, sql: Sql) {
  const reviewers = { preHandler: requirePermission('logbook.review.read') };

  // A logbook period as QA reviews it: entries with history, open items, audit trail, earlier reviews.
  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>('/api/equipment/:id/period', reviewers, async (req, reply) => {
    const id = parseId(req.params.id);
    const q = periodQuery.safeParse(req.query);
    if (id === null || !q.success) return reply.code(400).send({ error: 'invalid_request', problems: plainIssues(q.error?.issues, req.query) });
    const { from, to } = await plantRange(sql, q.data.fromDay, q.data.toDay);
    const versions = await periodVersions(sql, id, from, to);
    const latest = versions.filter((v) => isLatest(v, versions));
    const open = await sql<{ id: number }[]>`
      select e.id::int from entries e join logbook_settings s on s.id = e.settings_id
      where e.id = any(${latest.map((v) => v.id)}::bigint[])
        and ((e.logbook_type = 'equipment_use' and e.activity_end is null)
          or ((e.logbook_type in ('equipment_cleaning', 'maintenance', 'calibration', 'area_cleaning', 'steriliser_cycle', 'steriliser_test')
               or coalesce((s.settings->>'verificationRequired')::boolean, false))
              and not exists (select 1 from signatures g where g.object_type = 'entry' and g.object_id = e.id and g.meaning = 'verified')))`;
    const openIds = new Set(open.map((o) => o.id));
    const presented = await present(sql, versions);
    // D-71: entries with a signature whose training was typed by hand (Recruitment not linked or not reachable).
    const typedTraining = new Set(presented.filter((p) => p.signatures.some((s) => s.trainingTyped)).map((p) => p.entryId));
    const content = reviewContent(id, from, to, versions);
    const reviews = await reviewsFor(sql, id, from, to);
    return {
      from,
      to,
      entries: presented.map((p) => ({
        ...p,
        latest: latest.some((l) => l.id === p.id),
        open: openIds.has(p.id),
      })),
      // LB-25 / C4 4.27: the things QA must look at.
      openItems: {
        notFinishedOrNotVerified: openIds.size,
        late: latest.filter((v) => v.late).length,
        corrected: versions.filter((v) => v.change === 'corrected').length,
        failedCalibrations: latest.filter((v) => v.logbook_type === 'calibration' && v.data.result === 'fail').length,
        // D-69, D-70: entries made without a link: a batch typed by hand, a use with the qualification not checked;
        // D-71: a signer's training typed by hand.
        typedByHand: latest.filter((v) => v.data.batchTyped || v.data.qualNotChecked || v.data.batchNotChecked || typedTraining.has(v.entry_id)).length,
      },
      audit: await auditFor(sql, app.master, versions, reviews.map((r) => r.id)),
      contentHash: contentHash('review', 0, content),
      reviews,
    };
  });

  // LB-25: QA signs "Reviewed" for exactly the versions shown.
  app.post<{ Params: { id: string } }>('/api/equipment/:id/reviews', { preHandler: requirePermission('logbook.review.sign') }, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = signBody.and(periodQuery).safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const { from, to } = await plantRange(sql, body.data.fromDay, body.data.toDay);
    try {
      // A failed attempt is logged against the logbook being reviewed (review S5-5).
      const signer = await authenticateSigner(sql, app.proofKey, req.user!, body.data, { objectType: 'equipment', objectId: id, meaning: 'reviewed', needs: ['logbook.review.sign'] });
      const reviewId = await sql.begin(async (tx) => {
        // Lock the logbook so no entry lands between reading and signing.
        const [eq] = await tx`select 1 from equipment where id = ${id} for update`;
        if (!eq) throw new SignError('not_allowed');
        const content = reviewContent(id, from, to, await periodVersions(tx, id, from, to));
        if (contentHash('review', 0, content) !== body.data.contentHash) throw new SignError('content_changed');
        const [r] = await tx<{ id: number }[]>`
          insert into reviews (equipment_id, period_from, period_to, content, created_by)
          values (${id}, ${from}, ${to}, ${tx.json(content as never)}, ${req.user!.id}) returning id::int`;
        await audit(tx, { actorId: req.user!.id, action: 'review.created', objectType: 'review', objectId: r!.id, new: content });
        await sign(tx, { signer, objectType: 'review', objectId: r!.id, meaning: 'reviewed', content, shownHash: contentHash('review', r!.id, content) });
        return r!.id;
      });
      return reply.code(201).send({ id: reviewId });
    } catch (e) {
      if (e instanceof SignError) {
        const status = e.code === 'wrong_credentials' ? 401 : e.code === 'not_allowed' ? 403 : 409;
        return reply.code(status).send({ error: e.code });
      }
      throw e;
    }
  });

  app.get<{ Params: { id: string } }>('/api/equipment/:id/reviews', reviewers, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return reply.code(400).send({ error: 'invalid_request' });
    return reviewsFor(sql, id, null, null);
  });

  // Batch view (LB-22, CP-05): every entry that references a batch, all versions, with its audit trail.
  app.get<{ Params: { batch: string } }>('/api/batches/:batch', reviewers, async (req) => {
    const versions = await batchVersions(sql, req.params.batch);
    const codes = await sql<{ id: number; code: string }[]>`
      select id::int, code from equipment where id = any(${[...new Set(versions.map((v) => v.equipment_id))]}::bigint[])`;
    const presented = await present(sql, versions);
    return {
      batch: req.params.batch,
      entries: presented.map((p) => ({ ...p, equipmentCode: codes.find((c) => c.id === p.equipmentId)?.code, latest: isLatest(versions.find((v) => v.id === p.id)!, versions) })),
      audit: await auditFor(sql, app.master, versions),
    };
  });

  // Audit-trail viewer (LB-18, A11 9): filter by object, user and time.
  app.get<{ Querystring: Record<string, string> }>('/api/audit', { preHandler: requirePermission('logbook.audit.read') }, async (req, reply) => {
    const f = z
      .object({
        objectType: z.string().max(40).optional(),
        objectId: z.string().max(60).optional(),
        user: z.string().max(40).optional(),
        from: z.coerce.date().optional(),
        to: z.coerce.date().optional(),
      })
      .safeParse(req.query);
    if (!f.success) return reply.code(400).send({ error: 'invalid_request' });
    const { objectType, objectId, user, from, to } = f.data;
    return named(sql, app.master, await sql<AuditRow[]>`${AUDIT_SELECT(sql)}
      where ${objectType ? sql`a.object_type = ${objectType}` : sql`true`}
        and ${objectId ? sql`a.object_id = ${objectId}` : sql`true`}
        and ${user ? sql`a.actor_id = (select id from users where username = ${user.toLowerCase()})` : sql`true`}
        and ${from ? sql`a.at >= ${from}` : sql`true`}
        and ${to ? sql`a.at < ${to}` : sql`true`}
      order by a.at desc, a.id desc limit 1000`);
  });
}

// Reviews of a logbook overlapping a range (all when null). A review is superseded when the versions
// in its period changed after signing, and its signature is checked against the stored content.
export async function reviewsFor(q: Sql | Tx, equipmentId: number, from: Date | null, to: Date | null) {
  const rows = await q<{ id: number; period_from: Date; period_to: Date; content: { versions: { id: number; hash: string }[] }; printed_name: string | null; signed_at: Date | null; content_hash: string | null }[]>`
    select r.id::int, r.period_from, r.period_to, r.content, g.printed_name, g.signed_at, g.content_hash
    from reviews r left join signatures g on g.object_type = 'review' and g.object_id = r.id and g.meaning = 'reviewed'
    where r.equipment_id = ${equipmentId}
      and ${from && to ? q`r.period_from < ${to} and r.period_to > ${from}` : q`true`}
    order by r.period_from desc`;
  const out = [];
  // One at a time: each recomputes its period (review S5-7).
  for (const r of rows) {
    const now = reviewContent(equipmentId, r.period_from, r.period_to, await periodVersions(q, equipmentId, r.period_from, r.period_to));
    out.push({
      id: r.id,
      periodFrom: r.period_from,
      periodTo: r.period_to,
      reviewedBy: r.printed_name,
      reviewedAt: r.signed_at,
      superseded: canonical(now.versions) !== canonical(r.content.versions),
      // LB-19: the review signature still matches the stored review content (review S5-8).
      valid: r.content_hash === contentHash('review', r.id, r.content),
    });
  }
  return out;
}
