import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { audit } from '../audit.js';
import { parseId, requirePermission } from '../auth.js';
import { logbookItem, logbookItems, needsCalibrationOf } from '../master.js';
import { authenticateSigner, contentHash, sign, signBody, SignError } from '../signatures.js';
import { analyseDrift, calHistory, calWatchContent, lastOot, runCalWatches, type CalWatchRow, type ImpactReader, type ImpactUse } from '../calibration.js';
import { machineSource, machineTags } from '../machine-read.js';
import { HistorianOff } from '../historian.js';
import { trueBatchHistory } from './history.js';
import { snapshotOf } from '../snapshot.js';

// D-102: predictive calibration screens. QA (logbook.review.sign) decides an interval proposal with an e-signature;
// an engineer (logbook.maintenance.decide) sets up calibration watches on machine data, picked from the machine's tags.

const QA = 'logbook.review.sign' as const;
const DECIDE = 'logbook.maintenance.decide' as const;

/** The uses of an item in a period: LEAD entries with a batch, and the uses recorded in TrueBatch and LIMS (read live). */
export const impactReader = (app: FastifyInstance, sql: Sql): ImpactReader => async (equipmentId, from, to) => {
  const own = await sql<{ at: Date; batch: string; product: string | null; type: string }[]>`
    select e.activity_start as at, e.batch, p.code as product, e.logbook_type as type from entries e left join products p on p.id = e.product_id
    where e.equipment_id = ${equipmentId} and e.batch is not null and e.activity_start >= ${from} and e.activity_start <= ${to}
      and not exists (select 1 from entries x where x.supersedes = e.id) order by e.activity_start`;
  const uses: ImpactUse[] = own.map((u) => ({ at: u.at.toISOString(), batch: u.batch, product: u.product, step: u.type.replace(/_/g, ' '), source: 'LEAD' }));
  const tb = await trueBatchHistory(sql, app.trueBatchUses, app.batches, equipmentId, from, to);
  for (const ev of tb.events) if (ev.kind === 'truebatch') uses.push({ at: ev.use.startedAt.toISOString(), batch: ev.use.batch, product: ev.use.productCode, step: ev.use.step, source: ev.use.source });
  const seen = new Set<string>();
  const list = uses.sort((a, b) => a.at.localeCompare(b.at)).filter((u) => { const k = `${u.source}:${u.batch}:${u.step}:${u.at}`; return seen.has(k) ? false : (seen.add(k), true); });
  return { uses: list, notes: tb.notes };
};

const proposalContent = (p: { id: number; equipment_id: number; current_days: number; suggested_days: number; direction: string; reasons: string[] }) =>
  ({ id: Number(p.id), equipmentId: Number(p.equipment_id), currentDays: p.current_days, suggestedDays: p.suggested_days, direction: p.direction, reasons: p.reasons });

export function calibrationRoutes(app: FastifyInstance, sql: Sql) {
  const refuse = (reply: FastifyReply, problems: string[], code = 409) => reply.code(code).send({ error: 'check_failed', problems });

  // Instruments with calibrations: drift summary, open proposal, as found out of tolerance.
  app.get('/api/calibration', { preHandler: requirePermission() }, async () => {
    const items = await logbookItems(sql, app.master);
    const withCals = new Set((await sql<{ id: number }[]>`select distinct equipment_id::int as id from entries where logbook_type = 'calibration'`).map((r) => r.id));
    const proposals = await sql<{ equipment_id: number; id: number; suggested_days: number; current_days: number; direction: string }[]>`
      select equipment_id::int, id::int, suggested_days, current_days, direction from cal_interval_proposals where status = 'open'`;
    const byEq = new Map(proposals.map((p) => [p.equipment_id, p]));
    const out = [];
    for (const i of items.filter((x) => withCals.has(x.id) || needsCalibrationOf(x))) {
      const cals = withCals.has(i.id) ? await calHistory(sql, i.id) : [];
      const d = analyseDrift(cals, i.care.calibrationFrequencyDays);
      const o = lastOot(cals);
      out.push({ id: i.id, code: i.code, name: i.name, place: i.place, kind: i.kind, calibrations: cals.length, withAsFound: d.points,
        tolerance: d.tolerance, unit: d.unit, ratePer30: d.ratePer30, errorToday: d.errorToday, pctOfTolerance: d.pctOfTolerance, ootDate: d.ootDate,
        nextDue: d.nextDue, currentDays: d.currentDays, confidence: d.confidence, ootFound: o ? o.oot.day : null, proposal: byEq.get(i.id) ?? null });
    }
    out.sort((a, b) => Number(!!b.proposal) - Number(!!a.proposal) || Number(!!b.ootFound) - Number(!!a.ootFound)
      || (a.ootDate ?? '9999').localeCompare(b.ootDate ?? '9999') || a.code.localeCompare(b.code));
    return { items: out, machineData: machineSource(app), mayApprove: false };
  });

  app.get<{ Params: { id: string } }>('/api/calibration/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return reply.code(400).send({ error: 'invalid_request' });
    const item = await logbookItem(sql, app.master, id);
    if (!item) return reply.code(404).send({ error: 'not_found' });
    const cals = await calHistory(sql, id);
    const drift = analyseDrift(cals, item.care.calibrationFrequencyDays);
    const o = lastOot(cals);
    let impact = null;
    if (o) {
      const from = o.lastGood?.at ?? new Date(o.oot.at.getTime() - 365 * 864e5);
      const r = await impactReader(app, sql)(id, from, o.oot.at);
      impact = { ootDay: o.oot.day, asFound: o.oot.asFound, tolerance: o.oot.tolerance, unit: o.oot.unit, lastGood: o.lastGood?.day ?? null, uses: r.uses, notes: r.notes };
    }
    const proposals = (await sql<{ id: number; equipment_id: number; current_days: number; suggested_days: number; direction: string; reasons: string[]; status: string;
      created_at: Date; decided_at: Date | null; decided_by_name: string | null; decision_note: string | null }[]>`
      select id::int, equipment_id::int, current_days, suggested_days, direction, reasons, status, created_at, decided_at, decided_by_name, decision_note
      from cal_interval_proposals where equipment_id = ${id} order by id desc limit 20`)
      .map((p) => ({ id: p.id, currentDays: p.current_days, suggestedDays: p.suggested_days, direction: p.direction, reasons: p.reasons, status: p.status,
        createdAt: p.created_at, decidedAt: p.decided_at, decidedBy: p.decided_by_name, note: p.decision_note, contentHash: contentHash('cal_interval', p.id, proposalContent(p)) }));
    const watches = (await sql<CalWatchRow[]>`select * from cal_watches where equipment_id = ${id} and retired_at is null order by id`)
      .map((w) => ({ id: Number(w.id), kind: w.kind, source: w.source, tagA: w.tag_a_name, tagB: w.tag_b_name, unit: w.unit, limit: w.limit_value,
        createdBy: w.created_by_name, createdAt: w.created_at, result: w.last_result, analysedAt: w.analysed_at }));
    const perms = req.user!.permissions;
    let tags: Awaited<ReturnType<typeof machineTags>> = [];
    let machineOff: string | null = null;
    try { tags = await machineTags(app, sql, id); } catch (e) { if (e instanceof HistorianOff) machineOff = e.message; else throw e; }
    return { item: { id, code: item.code, name: item.name, place: item.place, kind: item.kind, calibrationFrequencyDays: item.care.calibrationFrequencyDays },
      calibrations: cals.map((c) => ({ ...c, at: c.at.toISOString() })), drift, impact, proposals, watches, machineData: machineSource(app), machineOff,
      tags: tags.map((t) => ({ id: t.id, name: t.name, unit: t.unit })), mayApprove: perms.includes(QA), maySetUp: perms.includes(DECIDE) };
  });

  // QA approves the interval proposal with an e-signature; master data's owner then changes the interval.
  app.post<{ Params: { id: string } }>('/api/calibration/proposals/:id/approve', { preHandler: requirePermission(QA) }, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = signBody.extend({ note: z.string().trim().max(500).default('') }).safeParse(req.body);
    if (id === null || !body.success) return reply.code(400).send({ error: 'invalid_request' });
    const user = req.user!;
    try {
      const signer = await authenticateSigner(sql, app.proofKey, user, body.data, { objectType: 'cal_interval', objectId: id, meaning: 'approved', needs: [QA] });
      const problems = await sql.begin(async (tx) => {
        const [p] = await tx<{ id: number; equipment_id: number; current_days: number; suggested_days: number; direction: string; reasons: string[]; status: string }[]>`
          select id::int, equipment_id::int, current_days, suggested_days, direction, reasons, status from cal_interval_proposals where id = ${id} for update`;
        if (!p) return ['No such proposal.'];
        if (p.status !== 'open') return [`This proposal is ${p.status}.`];
        await sign(tx, { signer, objectType: 'cal_interval', objectId: id, meaning: 'approved', content: proposalContent(p), shownHash: body.data.contentHash });
        await tx`update cal_interval_proposals set status = 'approved', decided_at = now(), decided_by_name = ${user.fullName},
          decision_note = ${body.data.note || `Change the calibration interval in master data to ${p.suggested_days} days.`}, updated_at = now() where id = ${id}`;
        await audit(tx, { actorId: user.id, action: 'cal_interval.approved', objectType: 'cal_interval', objectId: id, new: { suggestedDays: p.suggested_days } });
        return null;
      });
      return problems ? refuse(reply, problems) : { ok: true };
    } catch (err) {
      if (err instanceof SignError) return reply.code(err.code === 'wrong_credentials' ? 401 : err.code === 'not_allowed' ? 403 : 409).send({ error: err.code });
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/calibration/proposals/:id/reject', { preHandler: requirePermission(QA) }, async (req, reply) => {
    const id = parseId(req.params.id);
    const b = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (id === null || !b.success) return reply.code(400).send({ error: 'invalid_request', problems: ['Give a reason (3 characters or more).'] });
    const user = req.user!;
    return sql.begin(async (tx) => {
      const [p] = await tx<{ status: string }[]>`select status from cal_interval_proposals where id = ${id} for update`;
      if (!p) return reply.code(404).send({ error: 'not_found' });
      if (p.status !== 'open') return refuse(reply, [`This proposal is ${p.status}.`]);
      await tx`update cal_interval_proposals set status = 'rejected', decided_at = now(), decided_by_name = ${user.fullName}, decision_note = ${b.data.reason}, updated_at = now() where id = ${id}`;
      await audit(tx, { actorId: user.id, action: 'cal_interval.rejected', objectType: 'cal_interval', objectId: id, reason: b.data.reason });
      return { ok: true };
    });
  });

  // A calibration watch: its tags are picked from the machine's tags (never typed).
  app.post('/api/calibration/watches', { preHandler: requirePermission(DECIDE) }, async (req, reply) => {
    const b = z.object({ equipmentId: z.number().int().positive(), kind: z.enum(['pair', 'device', 'shift']), tagA: z.number().int().positive(),
      tagB: z.number().int().positive().nullable().default(null), limit: z.number().positive().finite().nullable().default(null) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'invalid_request', problems: ['Some information is missing or not valid.'] });
    const d = b.data;
    const src = machineSource(app);
    if (!src) return refuse(reply, ['No machine data on this server: link the Historian or set up LEAD\'s collector.']);
    const tags = await machineTags(app, sql, d.equipmentId);
    const a = tags.find((t) => t.id === d.tagA);
    const t2 = d.tagB ? tags.find((t) => t.id === d.tagB) : null;
    const problems: string[] = [];
    if (!a) problems.push('Pick the tag from the machine\'s tags.');
    if (d.kind === 'pair' && (!t2 || d.tagB === d.tagA)) problems.push('Pick a second, different tag of the machine for the pair.');
    if (d.kind !== 'pair' && d.tagB) problems.push('Only a pair has a second tag.');
    if (d.kind !== 'device' && !d.limit) problems.push('Give the largest allowed difference (or shift).');
    if (problems.length) return refuse(reply, problems, 400);
    const user = req.user!;
    const [w] = await sql<{ id: number }[]>`insert into cal_watches (equipment_id, kind, source, tag_a, tag_a_name, tag_b, tag_b_name, unit, limit_value, created_by, created_by_name)
      values (${d.equipmentId}, ${d.kind}, ${src}, ${a!.id}, ${a!.name}, ${t2?.id ?? null}, ${t2?.name ?? null}, ${a!.unit}, ${d.kind === 'device' ? null : d.limit},
        ${user.id}, ${user.fullName}) returning id::int`;
    const [row] = await sql<CalWatchRow[]>`select * from cal_watches where id = ${w!.id}`;
    await audit(sql, { actorId: user.id, action: 'cal_watch.created', objectType: 'cal_watch', objectId: w!.id, new: calWatchContent(row!) });
    await runCalWatches(app, sql).catch(() => 0);
    return reply.code(201).send({ id: w!.id });
  });

  app.post<{ Params: { id: string } }>('/api/calibration/watches/:id/retire', { preHandler: requirePermission(DECIDE) }, async (req, reply) => {
    const id = parseId(req.params.id);
    const b = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (id === null || !b.success) return reply.code(400).send({ error: 'invalid_request', problems: ['Give a reason (3 characters or more).'] });
    const user = req.user!;
    const rows = await sql`update cal_watches set retired_at = now(), retired_by_name = ${user.fullName}, retire_reason = ${b.data.reason} where id = ${id} and retired_at is null returning id`;
    if (!rows.length) return refuse(reply, ['No such calibration watch, or it is retired already.']);
    await audit(sql, { actorId: user.id, action: 'cal_watch.retired', objectType: 'cal_watch', objectId: id, reason: b.data.reason });
    return { ok: true };
  });

  // D-103: the frozen machine snapshot of a breakdown entry (any version's id or the entry number).
  app.get<{ Params: { id: string } }>('/api/entries/:id/snapshot', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return reply.code(400).send({ error: 'invalid_request' });
    const [e] = await sql<{ entry_id: number }[]>`select entry_id::int from entries where id = ${id}`;
    const s = e ? await snapshotOf(sql, e.entry_id) : null;
    return s ?? reply.code(404).send({ error: 'not_found' });
  });
}
