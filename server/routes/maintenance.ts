import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { audit } from '../audit.js';
import { parseId, requirePermission } from '../auth.js';
import { logbookItem, logbookItems, type LogbookItem } from '../master.js';
import { settingsInForce } from './settings.js';
import type { LogbookSettings } from '../logbook-types.js';
import { authenticateSigner, contentHash, sign, signBody, SignError } from '../signatures.js';
import { HistorianOff, remainingText, signalText, type HistorianRec } from '../historian.js';
import { FAILURE_MODES, modeByKey } from '../../shared/failure-modes.js';
import { WO_STATUS_LABEL } from '../labels.js';
import { insertWorkOrder, workOrderPeople } from './workorders.js';
import { analyzeWatch, machineDataMode, parseRegisterMap, watchCols, watchContent, watchFrom, type PdmResult, type WatchRow } from '../machine-data.js';
import { applyDedupe, historianKey, recommendFromWear, refreshHistory, syncOutcomes } from '../pdm.js';
import { historyChart, signalChart, tagForSignal, type PdmChart } from '../pdm-charts.js';
import { MlOff } from '../ml.js';
import { refreshCalibration } from '../calibration.js';
import { impactReader } from './calibration.js';

// D-101 (owner 15 Dec 2026): recommendations (one list of recommendations from LEAD's machine data, LEAD's
// history and the Historian; plan as a work order in one click, dismiss with a reason), the machine's condition (wear
// trend, remaining life, live values) and the machine-data set-up when LEAD is sold alone (connections, browse, pick
// tags, wear watches approved by a second person). Advice only: no item status, due date or interval is changed here.

const DECIDE = 'logbook.maintenance.decide' as const;
const SETUP = 'logbook.site.manage' as const;
const PRIORITY_ORDER: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

export async function pdmEnabled(sql: Sql): Promise<boolean> {
  return Boolean(((await settingsInForce(sql, 'predictive_maintenance'))?.settings as LogbookSettings | undefined)?.enabled);
}

interface RecRow {
  id: number; equipment_id: number; source: 'sensor' | 'history' | 'calibration'; rule: string; mode_key: string; watch_id: number | null; status: string; priority: string;
  due_date: string; confidence: string; reasons: string[]; evidence: Record<string, unknown>; work_order_id: number | null; superseded_by: string | null;
  created_at: Date; updated_at: Date; closed_at: Date | null; closed_by_name: string | null; close_note: string | null;
  wo_number: string | null; wo_status: string | null;
}

const connectionBody = z.object({
  name: z.string().trim().min(1).max(60),
  kind: z.enum(['opcua', 'modbus', 'mqtt']),
  endpoint: z.string().trim().min(3).max(300),
  settings: z.object({
    publish_ms: z.number().int().min(100).max(60000).optional(),
    unit: z.number().int().min(0).max(255).optional(),
    poll_ms: z.number().int().min(250).max(600000).optional(),
    register_csv: z.string().max(200000).optional(),
    heartbeat: z.string().max(100).optional(),
    topic: z.string().max(200).optional(),
    format: z.enum(['sparkplug', 'json']).optional(),
  }).default({}),
});
const endpointOk = (kind: string, ep: string) => (kind === 'opcua' ? /^opc\.tcp:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/.*)?$/.test(ep) : /^(modbus:\/\/|mqtt:\/\/)?[A-Za-z0-9.-]+(:\d{1,5})?$/.test(ep));
/** Connection settings as stored (the collector's format): a Modbus register map parsed and checked (read functions only). */
function storedSettings(kind: string, s: z.infer<typeof connectionBody>['settings']) {
  if (kind === 'modbus') {
    if (!s.register_csv) throw new Error('A Modbus connection needs its register map (CSV: address,name,type,scale,unit,function,description).');
    const map = parseRegisterMap(s.register_csv);
    if (s.heartbeat && !map.some((e) => e.name === s.heartbeat)) throw new Error(`Heartbeat register "${s.heartbeat}" is not in the map.`);
    return { unit: s.unit ?? 1, poll_ms: s.poll_ms ?? 2000, map, ...(s.heartbeat ? { heartbeat: s.heartbeat } : {}) };
  }
  if (kind === 'mqtt') return { topic: s.topic ?? 'spBv1.0/#', format: s.format ?? 'sparkplug' };
  return { publish_ms: s.publish_ms ?? 1000 };
}

const watchBody = z.object({
  tagId: z.number().int().positive(),
  covariateTagId: z.number().int().positive().nullable().default(null),
  modeKey: z.enum(FAILURE_MODES.map((m) => m.key) as [string, ...string[]]),
  threshold: z.number().finite().nullable().default(null),
  thresholdRel: z.number().positive().max(10).nullable().default(null),
  direction: z.enum(['up', 'down']).default('up'),
  stat: z.enum(['median', 'cv']).default('median'),
  warnDays: z.number().min(0.5).max(60).default(7),
  alarmDays: z.number().min(0.1).max(30).default(2),
});

export function maintenanceRoutes(app: FastifyInstance, sql: Sql) {
  const refuse = (reply: FastifyReply, problems: string[], code = 409) => reply.code(code).send({ error: 'check_failed', problems });
  const invalid = (reply: FastifyReply, what = 'Some information is missing or not valid.') => reply.code(400).send({ error: 'invalid_request', problems: [what] });

  // The history rules, outcomes and dedupe run on every read of the list, at most once a minute (and by the job).
  let lastRefresh = 0;
  let refreshing: Promise<unknown> | null = null;
  const refresh = async (items: LogbookItem[], force = false) => {
    if (refreshing) return refreshing;
    if (!force && Date.now() - lastRefresh < 60_000) return;
    refreshing = (async () => {
      await syncOutcomes(sql);
      if (await pdmEnabled(sql)) {
        await refreshHistory(sql, items);
        await refreshCalibration(sql, items, impactReader(app, sql));
      }
      await applyDedupe(sql, app.historian);
      lastRefresh = Date.now();
    })().finally(() => { refreshing = null; });
    return refreshing;
  };
  app.decorate('pdmRefresh', async () => refresh(await logbookItems(sql, app.master), true));

  const recRows = (where: ReturnType<Sql>) => sql<RecRow[]>`
    select r.id::int, r.equipment_id::int, r.source, r.rule, r.mode_key, r.watch_id::int, r.status, r.priority, r.due_date::text, r.confidence, r.reasons, r.evidence,
      r.work_order_id::int, r.superseded_by, r.created_at, r.updated_at, r.closed_at, r.closed_by_name, r.close_note, w.number as wo_number, w.status as wo_status
    from pdm_recommendations r left join work_orders w on w.id = r.work_order_id where ${where}
    order by r.due_date, r.id`;
  const presentOwn = (r: RecRow, byId: Map<number, LogbookItem>) => {
    const item = byId.get(r.equipment_id);
    const mode = modeByKey(r.mode_key);
    const e = r.evidence;
    return {
      ref: `logbook:rec:${r.id}`, id: r.id, source: r.source, sourceLabel: r.source === 'sensor' ? 'LEAD machine data' : r.source === 'calibration' ? 'LEAD calibration' : 'LEAD logbook history',
      rule: r.rule, equipmentId: r.equipment_id, code: item?.code ?? '', name: item?.name ?? '', place: item?.place ?? '',
      modeKey: r.mode_key, modeName: String(e.mode_name ?? mode.name), action: String(e.action ?? mode.action), checks: String(e.checks ?? mode.checks), effect: String(e.effect ?? mode.effect),
      priority: r.priority, dueDate: r.due_date, status: r.status, confidence: r.confidence, reasons: r.reasons, evidence: e,
      workOrder: r.work_order_id ? { id: r.work_order_id, number: r.wo_number, status: r.wo_status, statusLabel: WO_STATUS_LABEL[r.wo_status ?? ''] } : null,
      supersededBy: r.superseded_by, closedAt: r.closed_at, closedBy: r.closed_by_name, closeNote: r.close_note, createdAt: r.created_at, machineUrl: null as string | null,
    };
  };
  const presentHist = (h: HistorianRec, eq: { id: number; code: string; name: string; place: string } | undefined, wo: { id: number; number: string; status: string } | undefined) => {
    const key = historianKey(h);
    const reasons = [
      h.signal ? `Historian signal: ${signalText(h)}${h.progressPct != null ? ` (${Math.round(h.progressPct)} % of the way to the threshold)` : ''}.` : '',
      h.remainingDays != null ? `Remaining life: ${remainingText(h)}.` : '',
      h.effect ? `If ignored: ${h.effect}` : '',
    ].filter(Boolean);
    const range = h.remainingDays != null && h.remainingDaysLow != null && h.remainingDaysHigh != null && h.remainingDays > 0 ? (h.remainingDaysHigh - h.remainingDaysLow) / h.remainingDays : null;
    return {
      ref: h.sourceRef, id: h.recommendationId, source: 'historian' as const, sourceLabel: 'Historian', rule: 'wear', equipmentId: eq?.id ?? null, code: eq?.code ?? '',
      name: eq?.name ?? '', place: eq?.place ?? '', modeKey: key, modeName: h.failureMode, action: h.action, checks: h.checks, effect: h.effect, priority: h.priority,
      dueDate: h.plannedFor ?? h.dueDate, status: h.status, confidence: h.remainingDays === 0 ? 'high' : range != null && range <= 1 ? 'high' : h.remainingDays != null ? 'medium' : 'low',
      reasons, evidence: { signal: h.signal, value: h.signalValue, baseline: h.signalBaseline, threshold: h.signalThreshold, progress_pct: h.progressPct, rul_days: h.remainingDays,
        rul_range_days: [h.remainingDaysLow, h.remainingDaysHigh] },
      workOrder: wo ? { id: wo.id, number: wo.number, status: wo.status, statusLabel: WO_STATUS_LABEL[wo.status] } : null,
      supersededBy: null, closedAt: null, closedBy: null, closeNote: null, createdAt: h.createdAt, machineUrl: h.machineUrl,
    };
  };

  /** One list: LEAD's open, planned and covered recommendations plus the Historian's open and planned ones. */
  const merged = async (items: LogbookItem[], equipmentId: number | null) => {
    const byId = new Map(items.map((i) => [i.id, i]));
    const own = (await recRows(sql`r.status in ('open', 'planned', 'superseded') and ${equipmentId ? sql`r.equipment_id = ${equipmentId}` : sql`true`}`)).map((r) => presentOwn(r, byId));
    let hist: ReturnType<typeof presentHist>[] = [];
    let raw: HistorianRec[] = [];
    let historianOff: string | null = null;
    if (app.historian) {
      const local = await sql<{ id: number; item_id: string }[]>`select id::int, item_id::text from equipment where item_id is not null
        and ${equipmentId ? sql`id = ${equipmentId}` : sql`true`}`;
      const byItem = new Map(local.map((l) => [l.item_id, byId.get(l.id)]));
      try {
        const recs = local.length ? await app.historian.openFor(local.map((l) => l.item_id)) : [];
        const wos = new Map((recs.length ? await sql<{ id: number; number: string; status: string; source_ref: string }[]>`
          select id::int, number, status, source_ref from work_orders where source_ref = any(${recs.map((r) => r.sourceRef)}::text[])` : []).map((w) => [w.source_ref, w]));
        hist = recs.map((h) => presentHist(h, byItem.get(h.equipmentId), wos.get(h.sourceRef)));
        raw = recs;
      } catch (e) {
        if (e instanceof HistorianOff) historianOff = e.message; else throw e;
      }
    }
    const all = [...hist, ...own];
    const active = all.filter((x) => x.status !== 'superseded')
      .sort((a, b) => (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9) || a.dueDate.localeCompare(b.dueDate));
    return { items: active, covered: all.filter((x) => x.status === 'superseded'), historianOff, raw };
  };

  // D-108: the chart of each recommendation on the item's tab (read only). Historian: the signal's hourly values from its
  // published tag_hourly_v1 (already read for D-102 / D-103), else its own figures. LEAD history: the item's breakdowns and
  // closed work of the last year. A Historian link that drops while reading gives no chart, not an error.
  const chartsFor = async (equipmentId: number, items: { ref: string; source: string; rule: string; modeKey: string; dueDate: string; evidence: Record<string, unknown> }[],
    raw: HistorianRec[]) => {
    const out = new Map<string, PdmChart>();
    const hist = items.filter((x) => x.source === 'historian');
    if (hist.length && app.historian) {
      try {
        const byRef = new Map(raw.map((r) => [r.sourceRef, r]));
        const itemIds = [...new Set(hist.map((x) => byRef.get(x.ref)?.equipmentId).filter((x): x is string => !!x))];
        const tags = await app.historian.tags(itemIds);
        const to = new Date(), from = new Date(to.getTime() - 60 * 86400_000);
        for (const x of hist) {
          const r = byRef.get(x.ref);
          if (!r) continue;
          const tag = tagForSignal(tags.filter((t) => t.equipmentId === r.equipmentId), r.signal);
          const hourly = tag ? await app.historian.hourly([tag.tagId], from, to) : [];
          out.set(x.ref, signalChart({ ...r, dueDate: x.dueDate }, tag?.unit ?? '', hourly));
        }
      } catch (e) { if (!(e instanceof HistorianOff)) throw e; }
    }
    const repeats = items.filter((x) => x.source === 'history' && x.rule === 'repeat');
    if (repeats.length) {
      const rows = await sql<{ entry_id: number; occurred_at: Date; data: Record<string, unknown> }[]>`
        select b.entry_id::int, b.occurred_at, e.data from breakdown_downtime b join entries e on e.id = b.version_id
        where b.equipment_id = ${equipmentId} and b.occurred_at > now() - interval '365 days' order by b.occurred_at`;
      const breakdowns = rows.map((b) => ({ entryId: b.entry_id, occurredAt: b.occurred_at, description: String(b.data.description ?? ''),
        text: [b.data.description, b.data.rootCause, b.data.workDone].filter(Boolean).join('. ') }));
      const work = (await sql<{ id: number; number: string; done_at: Date; title: string }[]>`
        select id::int, number, coalesce(done_at, closed_at) as done_at, title from work_orders
        where equipment_id = ${equipmentId} and status = 'closed' and kind <> 'breakdown' and coalesce(done_at, closed_at) > now() - interval '365 days'
        order by done_at`).map((w) => ({ id: w.id, number: w.number, doneAt: w.done_at, title: w.title }));
      for (const x of repeats) {
        const ids = ((x.evidence.entries as { entryId?: number }[] | undefined) ?? []).map((e) => Number(e.entryId)).filter(Number.isFinite);
        out.set(x.ref, historyChart(x.modeKey, ids, breakdowns, work, x.dueDate));
      }
    }
    return out;
  };

  // Data health: what the predictions can stand on, shown honestly.
  const health = async () => {
    const [h] = await sql<Record<string, number>[]>`select
      (select count(*)::int from breakdown_downtime where occurred_at > now() - interval '180 days') as breakdowns180,
      (select count(distinct equipment_id)::int from breakdown_downtime where occurred_at > now() - interval '180 days') as machines180,
      (select count(*)::int from md_tags where active) as tags,
      (select count(distinct equipment_id)::int from md_tags where active) as machines_with_tags,
      (select count(*)::int from md_watches w where retired_at is null and exists (select from signatures g where g.object_type = 'wear_watch' and g.object_id = w.id and g.meaning = 'approved')) as watches,
      (select count(*)::int from md_watches w where retired_at is null and not exists (select from signatures g where g.object_type = 'wear_watch' and g.object_id = w.id and g.meaning = 'approved')) as watches_waiting,
      (select extract(epoch from now() - max(seen_at))::int from md_collector_status) as collector_seen_s,
      (select count(*)::int from md_rollup_10m where bucket > now() - interval '1 day') as means_day`;
    return h;
  };

  app.get<{ Querystring: { equipmentId?: string } }>('/api/maintenance', { preHandler: requirePermission() }, async (req) => {
    const items = await logbookItems(sql, app.master);
    await refresh(items);
    const eqId = req.query.equipmentId ? parseId(req.query.equipmentId) : null;
    const m = await merged(items, eqId);
    const byId = new Map(items.map((i) => [i.id, i]));
    const closed = (await recRows(sql`r.status in ('done', 'dismissed', 'resolved') and r.updated_at > now() - interval '90 days'
      and ${eqId ? sql`r.equipment_id = ${eqId}` : sql`true`}`)).map((r) => presentOwn(r, byId)).reverse().slice(0, 50);
    return { enabled: await pdmEnabled(sql), mode: machineDataMode(app), historianLinked: !!app.historian, historianOff: m.historianOff,
      mayDecide: req.user!.permissions.includes(DECIDE), maySetUp: req.user!.permissions.includes(SETUP),
      items: m.items, covered: m.covered, closed, health: await health(), modes: FAILURE_MODES.map(({ words: _w, ...f }) => f) };
  });

  // Plan as a work order (one click): a preventive work order for the machine with everything pulled from the
  // recommendation; only the person and the date may be changed. One work order per recommendation.
  app.post<{ Params: { id: string } }>('/api/maintenance/:id/plan', { preHandler: requirePermission(DECIDE) }, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = z.object({ targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), assignedTo: z.number().int().positive().nullable().optional() }).safeParse(req.body ?? {});
    if (id === null || !body.success) return invalid(reply);
    const [r] = await recRows(sql`r.id = ${id}`);
    if (!r) return reply.code(404).send({ error: 'not_found' });
    if (r.status !== 'open') return refuse(reply, [r.work_order_id ? `This recommendation is planned already: work order ${r.wo_number}.` : `This recommendation is ${r.status}: only open ones are planned.`]);
    const item = await logbookItem(sql, app.master, r.equipment_id);
    if (!item) return refuse(reply, ['The machine is not in the Logbook.'], 404);
    if (!item.active) return refuse(reply, [`${item.code} is not active in master data.`]);
    const list = await workOrderPeople(sql);
    const assignedTo = body.data.assignedTo ?? null;
    const assignee = assignedTo === null ? null : list.find((p) => p.id === assignedTo) ?? null;
    if (assignedTo !== null && !assignee) return refuse(reply, ['Pick a person from the list.'], 400);
    const mode = modeByKey(r.mode_key);
    const e = r.evidence;
    const description = [
      `Action: ${String(e.action ?? mode.action)}`,
      e.checks || mode.checks ? `Checks: ${String(e.checks || mode.checks)}` : '',
      `Why: ${r.reasons.join(' ')}`,
      `If not done: ${String(e.effect ?? mode.effect)}`,
      `LEAD recommendation ${r.id} (${r.source === 'sensor' ? 'machine data' : r.source === 'calibration' ? 'calibration' : 'logbook history'}, ${r.priority} priority, ${r.confidence} confidence). Advice only.`,
    ].filter(Boolean).join('\n').slice(0, 2000);
    const user = req.user!;
    try {
      const woId = await sql.begin(async (tx) => {
        const [lock] = await tx<{ status: string }[]>`select status from pdm_recommendations where id = ${id} for update`;
        if (lock?.status !== 'open') throw Object.assign(new Error('x'), { problems: ['This recommendation is no longer open.'] });
        const cal = r.source === 'calibration';
        const w = await insertWorkOrder(tx, user, { equipmentId: r.equipment_id, kind: cal ? (r.rule === 'cal_oot' ? 'other' : 'calibration') : 'preventive',
          title: `${cal ? `${String(e.mode_name ?? 'Calibration')}${r.rule === 'cal_oot' ? ': batch impact check' : ': unscheduled calibration'}` : mode.name}${r.rule === 'repeat' ? ' (repeat failure)' : ''}`.slice(0, 200),
          description, targetDate: body.data.targetDate !== undefined && body.data.targetDate !== null ? body.data.targetDate : r.due_date, assignee, sourceRef: `logbook:rec:${r.id}` });
        await tx`update pdm_recommendations set status = 'planned', work_order_id = ${w}, updated_at = now() where id = ${id}`;
        await audit(tx, { actorId: user.id, action: 'maintenance.planned', objectType: 'maintenance', objectId: id, new: { workOrderId: w } });
        return w;
      });
      const [wo] = await sql<{ number: string }[]>`select number from work_orders where id = ${woId}`;
      return reply.code(201).send({ id: woId, number: wo!.number });
    } catch (err) {
      const p = (err as { problems?: string[] }).problems;
      if (p) return refuse(reply, p);
      if ((err as { code?: string }).code === '23505') return refuse(reply, ['This recommendation is planned already.']);
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/maintenance/:id/dismiss', { preHandler: requirePermission(DECIDE) }, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (id === null || !body.success) return invalid(reply, 'Give a reason (3 characters or more).');
    const user = req.user!;
    return sql.begin(async (tx) => {
      const [r] = await tx<{ status: string }[]>`select status from pdm_recommendations where id = ${id} for update`;
      if (!r) return reply.code(404).send({ error: 'not_found' });
      if (r.status !== 'open' && r.status !== 'superseded') return refuse(reply, [`This recommendation is ${r.status}: only open ones are dismissed.`]);
      await tx`update pdm_recommendations set status = 'dismissed', closed_at = now(), closed_by_name = ${user.fullName}, close_note = ${body.data.reason}, updated_at = now() where id = ${id}`;
      await audit(tx, { actorId: user.id, action: 'maintenance.dismissed', objectType: 'maintenance', objectId: id, old: { status: r.status }, reason: body.data.reason });
      return { ok: true };
    });
  });

  // ---------------------------------------------------------------- the machine's condition
  const watches = (where: ReturnType<Sql>) => sql<(WatchRow & { analysed_at: Date | null; result: PdmResult | null })[]>`
    select ${watchCols(sql)}, x.analysed_at, x.result from ${watchFrom(sql)} left join md_watch_results x on x.watch_id = w.id where ${where} order by w.id`;
  const presentWatch = (w: WatchRow & { analysed_at: Date | null; result: PdmResult | null }, me: { id: number; permissions: readonly string[] }) => ({
    id: w.id, equipmentId: w.equipment_id, tagId: w.tag_id, tag: w.tag_name, unit: w.tag_unit, covariateTagId: w.covariate_tag_id, modeKey: w.mode_key,
    modeName: modeByKey(w.mode_key).name, threshold: w.threshold, thresholdRel: w.threshold_rel, direction: w.direction, stat: w.stat, warnDays: w.warn_days,
    alarmDays: w.alarm_days, createdBy: w.created_by_name, createdAt: w.created_at, approvedBy: w.approved_by, approvedAt: w.approved_at, retiredAt: w.retired_at,
    analysedAt: w.analysed_at, result: w.result, contentHash: contentHash('wear_watch', w.id, watchContent(w)),
    mayApprove: !w.approved_by && !w.retired_at && me.permissions.includes(DECIDE) && w.created_by !== me.id,
  });
  const liveTags = (where: ReturnType<Sql>) => sql<Record<string, unknown>[]>`
    select t.id::int, t.equipment_id::int as "equipmentId", t.connection_id::int as "connectionId", c.name as connection, t.source_ref as "sourceRef", t.name, t.unit,
      t.data_type as "dataType", t.role, t.active, last.ts as "lastTs", last.value as "lastValue", last.text_value as "lastText", last.quality as "lastQuality"
    from md_tags t join md_connections c on c.id = t.connection_id
    left join lateral (select ts, value, text_value, quality from md_samples s where s.tag_id = t.id and s.ts > now() - interval '2 days' order by ts desc limit 1) last on true
    where ${where} order by t.name`;

  app.get<{ Params: { id: string } }>('/api/maintenance/machine/:id', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    if (id === null) return invalid(reply);
    const items = await logbookItems(sql, app.master);
    if (!items.some((i) => i.id === id)) return reply.code(404).send({ error: 'not_found' });
    const m = await merged(items, id);
    const charts = await chartsFor(id, m.items, m.raw);
    return { mode: machineDataMode(app), enabled: await pdmEnabled(sql), mayDecide: req.user!.permissions.includes(DECIDE), historianOff: m.historianOff,
      items: m.items.map((x) => ({ ...x, chart: charts.get(x.ref) ?? null })), covered: m.covered,
      watches: (await watches(sql`w.equipment_id = ${id} and w.retired_at is null`)).map((w) => presentWatch(w, req.user!)),
      tags: await liveTags(sql`t.equipment_id = ${id} and t.active`) };
  });

  // ---------------------------------------------------------------- machine data set-up (LEAD alone)
  const ownOnly = (reply: FastifyReply) => {
    const mode = machineDataMode(app);
    if (mode === 'own') return false;
    void refuse(reply, [mode === 'historian' ? 'The Historian is linked: machine data is set up in the Historian, and LEAD shows its recommendations.'
      : 'Machine data is not set up on this server (no analysis worker). Ask your administrator.']);
    return true;
  };

  app.get('/api/machine-data', { preHandler: requirePermission() }, async (req) => {
    const mode = machineDataMode(app);
    const collectors = await sql<Record<string, unknown>[]>`select c.id::int, c.name, s.seen_at as "seenAt", s.version, s.buffer_rows as "bufferRows", s.buffer_oldest as "bufferOldest"
      from md_collectors c left join md_collector_status s on s.collector_id = c.id where c.active order by c.id`;
    const connections = await sql<Record<string, unknown>[]>`select c.id::int, c.name, c.kind, c.endpoint, c.settings, c.active, c.version,
      s.state, s.since, s.last_error as "lastError", s.last_value_at as "lastValueAt", s.detail,
      (select count(*)::int from md_tags t where t.connection_id = c.id and t.active) as tags
      from md_connections c left join md_connection_status s on s.connection_id = c.id order by c.id`;
    const items = await logbookItems(sql, app.master);
    return { mode, maySetUp: req.user!.permissions.includes(SETUP), mayDecide: req.user!.permissions.includes(DECIDE), collectors, connections,
      tags: await liveTags(sql`true`), modes: FAILURE_MODES.map(({ words: _w, ...f }) => f),
      watches: (await watches(sql`w.retired_at is null`)).map((w) => presentWatch(w, req.user!)),
      machines: items.filter((i) => i.active && i.kind !== 'area').map((i) => ({ id: i.id, code: i.code, name: i.name })) };
  });

  app.post('/api/machine-data/connections', { preHandler: requirePermission(SETUP) }, async (req, reply) => {
    if (ownOnly(reply)) return reply;
    const b = connectionBody.safeParse(req.body);
    if (!b.success) return invalid(reply, 'Give a name, the kind and the address.');
    const d = b.data;
    if (!endpointOk(d.kind, d.endpoint)) return invalid(reply, d.kind === 'opcua' ? 'Address like opc.tcp://host:4840/path' : 'Address like host:port');
    let settings;
    try { settings = storedSettings(d.kind, d.settings); } catch (e) { return invalid(reply, (e as Error).message); }
    const [col] = await sql<{ id: number }[]>`select id::int from md_collectors where active order by id limit 1`;
    if (!col) return refuse(reply, ['No collector is registered yet: it registers itself when machine data starts. Ask your administrator.']);
    const user = req.user!;
    const id = await sql.begin(async (tx) => {
      const [c] = await tx<{ id: number }[]>`insert into md_connections (collector_id, name, kind, endpoint, settings, created_by)
        values (${col.id}, ${d.name}, ${d.kind}, ${d.endpoint}, ${tx.json(settings as never)}, ${user.id}) returning id::int`;
      await audit(tx, { actorId: user.id, action: 'machine_data.connection_added', objectType: 'md_connection', objectId: c!.id, new: { name: d.name, kind: d.kind, endpoint: d.endpoint, settings } });
      return c!.id;
    });
    return reply.code(201).send({ id });
  });

  app.patch<{ Params: { id: string } }>('/api/machine-data/connections/:id', { preHandler: requirePermission(SETUP) }, async (req, reply) => {
    if (ownOnly(reply)) return reply;
    const id = parseId(req.params.id);
    const b = connectionBody.partial().extend({ active: z.boolean().optional(), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (id === null || !b.success) return invalid(reply, 'Give a reason for the change.');
    const user = req.user!;
    return sql.begin(async (tx) => {
      const [old] = await tx<{ kind: string; name: string; endpoint: string; settings: Record<string, unknown>; active: boolean }[]>`
        select kind, name, endpoint, settings, active from md_connections where id = ${id} for update`;
      if (!old) return reply.code(404).send({ error: 'not_found' });
      const d = b.data;
      if (d.endpoint && !endpointOk(old.kind, d.endpoint)) return invalid(reply, 'The address is not valid.');
      let settings = old.settings;
      if (d.settings) { try { settings = storedSettings(old.kind, d.settings); } catch (e) { return invalid(reply, (e as Error).message); } }
      const next = { name: d.name ?? old.name, endpoint: d.endpoint ?? old.endpoint, settings, active: d.active ?? old.active };
      await tx`update md_connections set name = ${next.name}, endpoint = ${next.endpoint}, settings = ${tx.json(settings as never)}, active = ${next.active}, version = version + 1 where id = ${id}`;
      await audit(tx, { actorId: user.id, action: 'machine_data.connection_changed', objectType: 'md_connection', objectId: id, old, new: next, reason: d.reason });
      return { ok: true };
    });
  });

  // Browse: the collector does it (it is near the machines) and posts the list; the screen polls for it.
  app.post<{ Params: { id: string } }>('/api/machine-data/connections/:id/browse', { preHandler: requirePermission(SETUP) }, async (req, reply) => {
    if (ownOnly(reply)) return reply;
    const id = parseId(req.params.id);
    if (id === null) return invalid(reply);
    const [j] = await sql<{ id: number }[]>`insert into md_browse_jobs (connection_id, requested_by) select ${id}, ${req.user!.id}
      where exists (select from md_connections where id = ${id} and active) returning id::int`;
    if (!j) return reply.code(404).send({ error: 'not_found' });
    return { jobId: j.id };
  });
  app.get<{ Params: { id: string } }>('/api/machine-data/browse/:id', { preHandler: requirePermission(SETUP) }, async (req, reply) => {
    const id = parseId(req.params.id);
    const [j] = id ? await sql<{ connection_id: number; done_at: Date | null; error: string | null; result: { ref: string }[] | null; age: number }[]>`
      select connection_id::int, done_at, error, result, extract(epoch from now() - requested_at)::int as age from md_browse_jobs where id = ${id}` : [];
    if (!j) return reply.code(404).send({ error: 'not_found' });
    if (!j.done_at) return { done: false, waited: j.age, problems: j.age > 30 ? ['The collector has not answered yet. Is it running?'] : [] };
    const have = new Map((await sql<{ source_ref: string; equipment_id: number }[]>`select source_ref, equipment_id::int from md_tags where connection_id = ${j.connection_id} and active`)
      .map((e) => [e.source_ref, e.equipment_id]));
    return { done: true, error: j.error, items: (j.result ?? []).map((it) => ({ ...it, pickedFor: have.get(it.ref) ?? null })) };
  });

  // Pick tags for a machine from the connection's latest browse result: names, units and types come from the machine
  // (pull, don't type); a reference that is not in that result is refused.
  app.post('/api/machine-data/tags', { preHandler: requirePermission(SETUP) }, async (req, reply) => {
    if (ownOnly(reply)) return reply;
    const b = z.object({ connectionId: z.number().int().positive(), equipmentId: z.number().int().positive(), role: z.enum(['signal', 'run']).default('signal'),
      scanMs: z.number().int().min(250).max(3600000).default(5000), refs: z.array(z.string().min(1).max(300)).min(1).max(500) }).safeParse(req.body);
    if (!b.success) return invalid(reply, 'Pick a machine and at least one tag.');
    const d = b.data;
    const item = await logbookItem(sql, app.master, d.equipmentId);
    if (!item?.active) return refuse(reply, ['Pick an active machine of the Logbook.']);
    const [job] = await sql<{ result: { ref: string; name: string; unit?: string; dataType?: string }[] }[]>`select result from md_browse_jobs
      where connection_id = ${d.connectionId} and done_at is not null and error is null order by id desc limit 1`;
    if (!job) return refuse(reply, ['Browse the connection first, then pick its tags.']);
    const found = new Map((job.result ?? []).map((r) => [r.ref, r]));
    const missing = d.refs.filter((r) => !found.has(r));
    if (missing.length) return refuse(reply, [`Not in the connection's tag list (browse again): ${missing.slice(0, 5).join(', ')}.`]);
    const user = req.user!;
    const made = await sql.begin(async (tx) => {
      const out: { id: number; name: string }[] = [];
      for (const ref of d.refs) {
        const it = found.get(ref)!;
        const [t] = await tx<{ id: number }[]>`insert into md_tags (connection_id, equipment_id, source_ref, name, unit, data_type, role, scan_ms, created_by)
          values (${d.connectionId}, ${d.equipmentId}, ${ref}, ${String(it.name).slice(0, 200)}, ${String(it.unit ?? '').slice(0, 40)},
            ${['number', 'bool', 'text'].includes(String(it.dataType)) ? String(it.dataType) : 'number'}, ${d.role}, ${d.scanMs}, ${user.id})
          on conflict (connection_id, source_ref) do update set equipment_id = excluded.equipment_id, role = excluded.role, active = true where md_tags.active = false
          returning id::int`;
        if (t) out.push({ id: t.id, name: it.name });
      }
      await audit(tx, { actorId: user.id, action: 'machine_data.tags_added', objectType: 'md_connection', objectId: d.connectionId, new: { item: item.code, role: d.role, tags: out } });
      return out;
    });
    return reply.code(201).send({ created: made.length, tags: made });
  });

  app.patch<{ Params: { id: string } }>('/api/machine-data/tags/:id', { preHandler: requirePermission(SETUP) }, async (req, reply) => {
    if (ownOnly(reply)) return reply;
    const id = parseId(req.params.id);
    const b = z.object({ active: z.boolean().optional(), role: z.enum(['signal', 'run']).optional(), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (id === null || !b.success) return invalid(reply, 'Give a reason for the change.');
    const user = req.user!;
    return sql.begin(async (tx) => {
      const [old] = await tx<{ active: boolean; role: string }[]>`select active, role from md_tags where id = ${id} for update`;
      if (!old) return reply.code(404).send({ error: 'not_found' });
      const next = { active: b.data.active ?? old.active, role: b.data.role ?? old.role };
      await tx`update md_tags set active = ${next.active}, role = ${next.role} where id = ${id}`;
      await audit(tx, { actorId: user.id, action: 'machine_data.tag_changed', objectType: 'md_tag', objectId: id, old, new: next, reason: b.data.reason });
      return { ok: true };
    });
  });

  // The trend of one tag (10-minute means, plant days on the screen), for the set-up and the machine page.
  app.get<{ Params: { id: string }; Querystring: { days?: string } }>('/api/machine-data/tags/:id/trend', { preHandler: requirePermission() }, async (req, reply) => {
    const id = parseId(req.params.id);
    const days = Math.min(400, Math.max(1, Number(req.query.days ?? 30) || 30));
    if (id === null) return invalid(reply);
    const rows = await sql<{ t: number; v: number | null; lo: number | null; hi: number | null }[]>`select extract(epoch from bucket)::float8 as t, avg as v, min as lo, max as hi
      from md_rollup_10m where tag_id = ${id} and bucket > now() - make_interval(days => ${days}) and n > 0 order by bucket`;
    return { t: rows.map((r) => r.t), value: rows.map((r) => r.v), min: rows.map((r) => r.lo), max: rows.map((r) => r.hi) };
  });

  // ---------------------------------------------------------------- wear watches
  app.post('/api/machine-data/watches', { preHandler: requirePermission(DECIDE) }, async (req, reply) => {
    if (ownOnly(reply)) return reply;
    const b = watchBody.safeParse(req.body);
    if (!b.success) return invalid(reply, 'Pick the tag and the failure mode, and give the failure threshold.');
    const d = b.data;
    if ((d.threshold == null) === (d.thresholdRel == null)) return invalid(reply, 'Give a failure threshold: a value, or a % rise over normal.');
    const [t] = await sql<{ equipment_id: number; data_type: string; role: string; name: string }[]>`select equipment_id::int, data_type, role, name from md_tags where id = ${d.tagId} and active`;
    if (!t || t.data_type !== 'number' || t.role !== 'signal') return refuse(reply, ['Pick a numeric signal tag of a machine.']);
    if (d.covariateTagId) {
      const [c] = await sql<{ equipment_id: number }[]>`select equipment_id::int from md_tags where id = ${d.covariateTagId} and active and data_type = 'number'`;
      if (c?.equipment_id !== t.equipment_id || d.covariateTagId === d.tagId) return refuse(reply, ['The load tag must be another numeric tag of the same machine.']);
    }
    const user = req.user!;
    const id = await sql.begin(async (tx) => {
      const [w] = await tx<{ id: number }[]>`insert into md_watches (equipment_id, tag_id, covariate_tag_id, mode_key, threshold, threshold_rel, direction, stat, warn_days, alarm_days, created_by, created_by_name)
        values (${t.equipment_id}, ${d.tagId}, ${d.covariateTagId}, ${d.modeKey}, ${d.threshold}, ${d.thresholdRel}, ${d.direction}, ${d.stat}, ${d.warnDays}, ${d.alarmDays}, ${user.id}, ${user.fullName})
        returning id::int`;
      await audit(tx, { actorId: user.id, action: 'wear_watch.created', objectType: 'wear_watch', objectId: w!.id, new: { ...d, tag: t.name } });
      return w!.id;
    });
    return reply.code(201).send({ id });
  });

  // A second person approves a watch with an e-signature; only then does it make recommendations.
  app.post<{ Params: { id: string } }>('/api/machine-data/watches/:id/approve', { preHandler: requirePermission(DECIDE) }, async (req, reply) => {
    const id = parseId(req.params.id);
    const body = signBody.safeParse(req.body);
    if (id === null || !body.success) return invalid(reply);
    const user = req.user!;
    try {
      const signer = await authenticateSigner(sql, app.proofKey, user, body.data, { objectType: 'wear_watch', objectId: id, meaning: 'approved', needs: [DECIDE] });
      const problems = await sql.begin(async (tx) => {
        const [w] = await tx<WatchRow[]>`select ${watchCols(tx)} from ${watchFrom(tx)} where w.id = ${id} for update of w`;
        if (!w) return ['No such wear watch.'];
        if (w.retired_at) return ['This wear watch is retired.'];
        if (w.created_by === user.id) return ['A second person approves a wear watch: not the person who set it up.'];
        await sign(tx, { signer, objectType: 'wear_watch', objectId: id, meaning: 'approved', content: watchContent(w), shownHash: body.data.contentHash });
        return null;
      });
      if (problems) return refuse(reply, problems);
      void analyseOne(id).catch(() => {});
      return { ok: true };
    } catch (err) {
      if (err instanceof SignError) return reply.code(err.code === 'wrong_credentials' ? 401 : err.code === 'not_allowed' ? 403 : 409).send({ error: err.code });
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/machine-data/watches/:id/retire', { preHandler: requirePermission(DECIDE) }, async (req, reply) => {
    const id = parseId(req.params.id);
    const b = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (id === null || !b.success) return invalid(reply, 'Give a reason (3 characters or more).');
    const user = req.user!;
    return sql.begin(async (tx) => {
      const [w] = await tx<{ retired_at: Date | null }[]>`select retired_at from md_watches where id = ${id} for update`;
      if (!w) return reply.code(404).send({ error: 'not_found' });
      if (w.retired_at) return refuse(reply, ['This wear watch is retired already.']);
      await tx`update md_watches set retired_at = now(), retired_by_name = ${user.fullName}, retire_reason = ${b.data.reason} where id = ${id}`;
      await audit(tx, { actorId: user.id, action: 'wear_watch.retired', objectType: 'wear_watch', objectId: id, reason: b.data.reason });
      return { ok: true };
    });
  });

  // Analyse one approved watch now (otherwise the job does it every 10 minutes).
  const analyseOne = async (id: number) => {
    if (!app.ml || machineDataMode(app) !== 'own') throw new MlOff();
    const [w] = await sql<(WatchRow & { code: string })[]>`select ${watchCols(sql)}, q.code from ${watchFrom(sql)} join equipment q on q.id = w.equipment_id
      where w.id = ${id} and w.retired_at is null`;
    if (!w) return null;
    const r = await analyzeWatch(sql, app.ml, w);
    if (w.approved_by && (await pdmEnabled(sql))) { await recommendFromWear(sql, w, r); await applyDedupe(sql, app.historian); }
    return r;
  };
  app.decorate('pdmAnalyse', analyseOne);
  app.post<{ Params: { id: string } }>('/api/machine-data/watches/:id/analyse', { preHandler: requirePermission(DECIDE) }, async (req, reply) => {
    if (ownOnly(reply)) return reply;
    const id = parseId(req.params.id);
    if (id === null) return invalid(reply);
    try {
      const r = await analyseOne(id);
      return r ? { result: r } : reply.code(404).send({ error: 'not_found' });
    } catch (e) {
      if (e instanceof MlOff) return reply.code(503).send({ error: 'connection_off', message: e.message });
      throw e;
    }
  });

  // How predictions work (model card): what is used, the limits, and the live counts.
  app.get('/api/maintenance/model', { preHandler: requirePermission() }, async () => {
    const [c] = await sql<Record<string, number>[]>`select
      (select count(*)::int from pdm_recommendations) as made,
      (select count(*)::int from pdm_recommendations where status = 'done') as done,
      (select count(*)::int from pdm_recommendations where status = 'dismissed') as dismissed,
      (select count(*)::int from pdm_recommendations where status = 'resolved') as resolved,
      (select count(*)::int from pdm_recommendations where status = 'superseded') as superseded,
      (select count(*)::int from pdm_recommendations r where r.status in ('open', 'planned') and exists (select from breakdown_downtime b
         where b.equipment_id = r.equipment_id and b.occurred_at > r.created_at)) as failed_while_open`;
    return { mode: machineDataMode(app), enabled: await pdmEnabled(sql), historianLinked: !!app.historian, workerUp: app.ml ? await app.ml.health() : false, counts: c,
      modes: FAILURE_MODES.map(({ words: _w, ...f }) => f) };
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    pdmRefresh: () => Promise<unknown>;
    pdmAnalyse: (watchId: number) => Promise<PdmResult | null>;
  }
}
