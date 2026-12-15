import Fastify, { type FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Sql, Tx } from './db.js';
import { BACKGROUND_HEADER, SESSION_COOKIE, loadSession } from './auth.js';
import { authRoutes } from './routes/auth.js';
import { qrRoutes } from './routes/qr.js';
import { masterDataRoutes } from './routes/masterdata.js';
import { settingsRoutes } from './routes/settings.js';
import { entryRoutes } from './routes/entries.js';
import { reviewRoutes } from './routes/review.js';
import { exportRoutes } from './routes/exports.js';
import { integrityRoutes } from './routes/integrity.js';
import { historyRoutes } from './routes/history.js';
import { voiceRoutes } from './routes/voice.js';
import { adviceRoutes } from './routes/advice.js';
import type { SpeechProvider } from './voice.js';
import type { AdviceProvider } from './advice.js';
import type { SignOn } from './signon.js';
import { ConnectionOff, type Master } from './master.js';
import type { Qualification } from './qualification.js';
import type { Deviations } from './overdue.js';
import type { BatchRecords, TrueBatchUses } from './batches.js';
import type { SterileCycles } from './cycles.js';
import type { AbnormalReader } from './abnormal.js';
import type { Training } from './training.js';
import type { Sops } from './sops.js';
import type { Historian } from './historian.js';
import type { Erp } from './erp.js';
import type { MlClient } from './ml.js';
import { edgeRoutes, type MachineDataOptions } from './machine-data.js';
import { maintenanceRoutes } from './routes/maintenance.js';
import { calibrationRoutes } from './routes/calibration.js';
import { trainingRoutes } from './routes/training.js';
import { batchRoutes } from './routes/batches.js';
import { reservationRoutes } from './routes/reservations.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { overdueRoutes } from './routes/overdue.js';
import { workOrderRoutes } from './routes/workorders.js';
import { allStatuses, statusContext, type EquipmentStatus, type StatusContext } from './status.js';
import { refreshStatus } from './item-status.js';
import { hasEncodedUnreserved, isApiUrl } from './path-gate.js';
import { pickListRoutes } from './routes/picklists.js';

// D-45: a write that can change an item's status (a new entry, completing, correcting, verifying or releasing one).
// D-85: a reservation made or cancelled is published at once too.
const STATUS_WRITE = /^\/api\/(?:equipment\/(\d+)\/(?:entries|reservations(?:\/\d+\/cancel)?)|entries\/(\d+)\/(?:complete|correct|verify|release))(?:\?|$)/;

export const VERSION = '0.5.0';

export interface AppOptions {
  // Connection running as the restricted application role.
  sql: Sql;
  // Sign-on through Medhanta core (D-29); tests pass a stand-in.
  signOn: SignOn;
  // Key for the short signing proofs made after core's re-authentication (B1-4); random per process by default.
  proofKey?: Buffer;
  // Master data read live from master_data's views (D-29); tests pass a stand-in.
  master: Master;
  // Owner 2026-11-12: the Qualification product's views (status, requalification due, protocols); null without the link.
  qualification?: Qualification | null;
  // D-37: the Deviations product's deviation_v1 (numbers of the deviations raised for missed limits); null without the link.
  deviations?: Deviations | null;
  // D-45: the TrueBatch products' batch records (batch_fact_v1, equipment_use_v1), merged; null without a link (batch typed).
  batches?: BatchRecords | null;
  // D-46: TrueBatch's machine and room uses (equipment_use_v1), counted in the status, and TrueBatch Packing's (D-47);
  // empty without either link.
  trueBatchUses?: TrueBatchUses[];
  // D-78: TrueBatch Injectables' sterilisation cycles (steriliser_cycle_v1), shown read only in the history; null without its link
  // (standalone: every cycle is recorded in the Logbook).
  cycles?: SterileCycles | null;
  // D-71: the Recruitment product's training records (training_v1); null without the link (signers state their training).
  training?: Training | null;
  // D-79: QMS' effective SOPs (document_v1), picked for SOP references; null without the link (SOP references typed).
  sops?: Sops | null;
  // D-96: the Historian's maintenance recommendations (maintenance_recommendation_v1), planned as work orders; null without its link.
  historian?: Historian | null;
  // D-108: the ERP's maintenance orders (the ERP Connector's erp_pm_order_v1), raised as work orders; null without its link.
  erp?: Erp | null;
  // D-105: Home's open exceptions and abnormalities (the TrueBatch products' and the Historian's views); null without any link.
  abnormal?: AbnormalReader | null;
  // D-101: the shared analysis worker (the Historian's ML worker image, ML_URL); null: LEAD's machine-data watches are not analysed.
  ml?: MlClient | null;
  // D-101: LEAD's own machine data (the bundled collector's share folder and name); used only while the Historian is not linked.
  machineData?: MachineDataOptions;
  logger?: boolean;
  webRoot?: string;
  // Secure flag on the session cookie; off only for plain-HTTP development.
  cookieSecure?: boolean;
  // Speech service for voice notes (D-26); null when no API key is configured.
  speech?: SpeechProvider | null;
  // Language model for breakdown suggestions (D-27); null when no API key is configured.
  advisor?: AdviceProvider | null;
  // D-91: the Logbook's own public base URL, for the QR links printed on item labels (<base>/e/<token>). Empty in
  // tests: the link is then the same-origin path /e/<token>.
  publicBaseUrl?: string;
  // LB-18 (fix round 3 Dec 2026): how long the list of every item's status (Home, Logbooks) may be reused, in ms; any
  // write in the Logbook drops it at once. 0 (tests): worked out for each request, as before.
  statusCacheMs?: number;
  // A plant install running on the simulation clock (MEDHANTA_SIMULATED=1): every screen says the data is simulated.
  simulated?: boolean;
}

/** A browser page address (the single-page app answers it). Dotfiles (/.env, /.git/config) and file-like paths (*.map, *.js) are not pages: they get a plain 404. */
const isPagePath = (url: string): boolean => {
  const p = url.split(/[?#]/)[0] ?? '';
  return !/\/\./.test(p) && !/\.[a-z0-9]*[a-z][a-z0-9]*$/i.test(p);
};

export async function buildApp({ sql, signOn, master, qualification = null, deviations = null, batches = null, trueBatchUses = [], cycles = null, training = null, sops = null, historian = null, erp = null, abnormal = null, ml = null, machineData = { share: null, collectorName: 'plant-edge', demo: false }, proofKey = randomBytes(32), logger = false, webRoot, cookieSecure = true, speech = null, advisor = null, publicBaseUrl = '', statusCacheMs = 0, simulated = false }: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger, trustProxy: true });
  app.decorate('cookieSecure', cookieSecure);
  app.decorate('publicBaseUrl', publicBaseUrl.replace(/\/+$/, ''));
  app.decorate('proofKey', proofKey);
  app.decorate('master', master);
  app.decorate('qualification', qualification);
  app.decorate('deviations', deviations);
  app.decorate('batches', batches);
  app.decorate('trueBatchUses', trueBatchUses);
  app.decorate('cycles', cycles);
  app.decorate('abnormal', abnormal);
  app.decorate('training', training);
  app.decorate('sops', sops);
  app.decorate('historian', historian);
  app.decorate('erp', erp);
  app.decorate('ml', ml);
  app.decorate('machineData', machineData);
  app.decorate('statusContext', (q: Sql | Tx = sql) => statusContext(q, master, qualification, trueBatchUses));
  // LB-18: one working-out of all statuses serves the requests that arrive while it runs, and is reused for
  // statusCacheMs unless something was written in the Logbook since (a write bumps `written`). Entries are always
  // checked against a fresh status (statusOf); this list is for display only.
  let written = 0;
  let cached: { at: number; written: number; done: boolean; list: Promise<EquipmentStatus[]> } | null = null;
  app.decorate('allStatuses', () => {
    const now = Date.now();
    if (cached && cached.written === written && (!cached.done || now - cached.at < statusCacheMs)) return cached.list;
    const entry: NonNullable<typeof cached> = { at: now, written, done: false,
      list: statusContext(sql, master, qualification, trueBatchUses).then((ctx) => allStatuses(sql, ctx)) };
    entry.list.then(() => { entry.done = true; }, () => { if (cached === entry) cached = null; });
    cached = entry;
    return entry.list;
  });
  // A cut master-data link stops the feature with one message (platform D-02, PL-08).
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ConnectionOff) return reply.code(503).send({ error: 'connection_off', message: err.message });
    return reply.send(err);
  });
  await app.register(fastifyCookie);
  // D-45: the published status (report.equipment_status_v1) follows each written entry at once; the minute check
  // (recordOverdue) covers everything else, such as time running out or a changed setting.
  app.addHook('onResponse', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && reply.statusCode < 300) { written++; cached = null; }
    const m = req.method === 'POST' && reply.statusCode < 300 ? STATUS_WRITE.exec(req.url) : null;
    if (!m) return;
    await refreshStatus(sql, () => statusContext(sql, master, qualification, trueBatchUses), m[1] ? { equipmentId: Number(m[1]) } : { entryId: Number(m[2]) })
      .catch((e: Error) => req.log.warn(`status not published: ${e.message}`));
  });

  app.addHook('onRequest', async (req, reply) => {
    if (hasEncodedUnreserved(req.url)) return reply.code(400).send({ error: 'bad_path' });
    if (!isApiUrl(req.url)) return;
    // Writes must be JSON: together with SameSite=Strict cookies this blocks cross-site form posts.
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.headers['content-type']?.startsWith('application/json')) {
      return reply.code(415).send({ error: 'json_required' });
    }
    const sid = req.cookies[SESSION_COOKIE];
    // Logout reads the stored session itself: an idle or refused session still yields core's logout hint.
    if (sid && req.url !== '/api/logout') req.user = (await loadSession(sql, signOn, sid, !req.headers[BACKGROUND_HEADER])) ?? undefined;
  });

  app.get('/api/health', async (_req, reply) => {
    try {
      const [row] = await sql<{ now: Date }[]>`select now() as now`;
      // serverTime: the screens count due dates and "today" from the server's clock, which a simulated plant moves.
      return { status: 'ok', db: 'ok', serverTime: row!.now.toISOString(), ...(simulated ? { simulated: true } : {}) };
    } catch {
      return reply.code(503).send({ status: 'error', db: 'unreachable' });
    }
  });

  authRoutes(app, sql, signOn);
  qrRoutes(app, sql, signOn);
  masterDataRoutes(app, sql);
  settingsRoutes(app, sql);
  entryRoutes(app, sql);
  reviewRoutes(app, sql);
  exportRoutes(app, sql);
  integrityRoutes(app, sql);
  historyRoutes(app, sql);
  voiceRoutes(app, sql, speech);
  adviceRoutes(app, sql, advisor);
  overdueRoutes(app, sql);
  batchRoutes(app, sql);
  reservationRoutes(app, sql);
  workOrderRoutes(app, sql);
  edgeRoutes(app, sql, machineData);
  maintenanceRoutes(app, sql);
  calibrationRoutes(app, sql);
  dashboardRoutes(app, sql);
  trainingRoutes(app, sql);
  pickListRoutes(app, sql);

  // In production the built web UI is served from the same process.
  const root = webRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
  if (existsSync(path.join(root, 'index.html'))) {
    await app.register(fastifyStatic, { root, allowedPath: (p) => !p.endsWith('.map') });
    app.setNotFoundHandler((req, reply) =>
      isApiUrl(req.url) ? reply.code(404).send({ error: 'not found' }) : (isPagePath(req.url) ? reply.sendFile('index.html') : reply.code(404).send({ error: 'not found' })),
    );
  }

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    cookieSecure: boolean;
    // D-91: the public base URL for QR links (no trailing slash); empty means same-origin paths.
    publicBaseUrl: string;
    proofKey: Buffer;
    master: Master;
    qualification: Qualification | null;
    deviations: Deviations | null;
    batches: BatchRecords | null;
    trueBatchUses: TrueBatchUses[];
    cycles: SterileCycles | null;
    training: Training | null;
    sops: Sops | null;
    historian: Historian | null;
    erp: Erp | null;
    abnormal: AbnormalReader | null;
    ml: MlClient | null;
    machineData: MachineDataOptions;
    // What every status needs from master data and the Qualification product (platform D-24).
    statusContext: (q?: Sql | Tx) => Promise<StatusContext>;
    // LB-18: every item's status for display (Home, Logbooks), shared by concurrent requests and briefly reused.
    allStatuses: () => Promise<EquipmentStatus[]>;
  }
}
