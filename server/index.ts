import { buildApp } from './app.js';
import { loadConfig, publicBaseUrl } from './config.js';
import { connect } from './db.js';
import { scheduleIntegrityCheck } from './integrity.js';
import { geminiTranslator, sarvamProvider } from './voice.js';
import { geminiProvider } from './advice.js';
import { oidcSignOn } from './signon.js';
import { createHash } from 'node:crypto';
import { sqlMaster } from './master.js';
import { sqlQualification } from './qualification.js';
import { scheduleOverdue, sqlDeviations } from './overdue.js';
import { sqlLabUses, trueBatchReaders } from './batches.js';
import { sqlCycles } from './cycles.js';
import { TRUEBATCH_PROVIDERS, trueBatchUrlKey } from './truebatch-providers.js';
import { sqlTraining } from './training.js';
import { sqlSops } from './sops.js';
import { sqlHistorian } from './historian.js';
import { sqlErp } from './erp.js';
import { abnormalReader } from './abnormal.js';
import { httpMlClient } from './ml.js';
import { schedulePdm } from './pdm-jobs.js';

const config = loadConfig();
const sql = connect(config.DATABASE_URL, { role: config.DB_APP_ROLE });
const gemini = config.GEMINI_API_KEY
  ? { apiKey: config.GEMINI_API_KEY, baseUrl: config.GEMINI_BASE_URL, model: config.GEMINI_MODEL, timeoutMs: config.GEMINI_TIMEOUT_MS }
  : null;
// D-26: voice notes need the speech service key; without it they stay off and entries are typed.
// D-27: with the Gemini key, Sarvam transcribes and Gemini translates with the entry's context.
const speech = config.SARVAM_API_KEY
  ? sarvamProvider({ apiKey: config.SARVAM_API_KEY, baseUrl: config.SARVAM_BASE_URL, model: config.SARVAM_MODEL, timeoutMs: config.SARVAM_TIMEOUT_MS,
    translator: gemini ? geminiTranslator({ ...gemini, timeoutMs: config.GEMINI_TRANSLATE_TIMEOUT_MS }) : null })
  : null;
// D-27: breakdown suggestions need the language-model key; without it only related breakdowns are listed.
const advisor = gemini ? geminiProvider(gemini) : null;
const signOn = oidcSignOn({ issuer: config.OIDC_ISSUER, clientId: config.OIDC_CLIENT_ID, clientSecret: config.OIDC_CLIENT_SECRET,
  redirectUri: config.OIDC_REDIRECT_URI });
// Signing proofs (B1-4) stay valid across a restart and between instances: the key is derived from the client secret.
const proofKey = createHash('sha256').update(`logbook-signing-proof:${config.OIDC_CLIENT_SECRET}`).digest();
const md = connect(config.MASTER_DATA_DATABASE_URL);
const qual = config.QUAL_DATABASE_URL ? connect(config.QUAL_DATABASE_URL) : null;
const dv = config.DEVIATIONS_DATABASE_URL ? connect(config.DEVIATIONS_DATABASE_URL) : null;
// D-71: Recruitment's training records; without the link a signer states their training (typed by hand).
const rec = config.RECRUITMENT_DATABASE_URL ? connect(config.RECRUITMENT_DATABASE_URL) : null;
// D-79: QMS' effective SOPs (document_v1); without the link SOP references are typed.
const qms = config.QMS_DATABASE_URL ? connect(config.QMS_DATABASE_URL) : null;
// D-96: the Historian's maintenance recommendations; without the link none are shown.
const hist = config.HISTORIAN_DATABASE_URL ? connect(config.HISTORIAN_DATABASE_URL) : null;
// D-108: the ERP's maintenance orders (the ERP Connector's view); without the link none are shown.
const erp = config.ERP_DATABASE_URL ? connect(config.ERP_DATABASE_URL) : null;
// D-45: batches from TrueBatch; D-61: and from every linked TrueBatch product (packing: packing_batch_v1). D-46: TrueBatch's
// machine and room uses count in the status as Logbook uses do; D-47, D-52, D-54: every other TrueBatch product's too.
// D-75: the products are those of TRUEBATCH_PROVIDERS whose link is on (its URL is set).
const tbLinks = TRUEBATCH_PROVIDERS.flatMap((provider) => {
  const url = config[trueBatchUrlKey(provider)];
  return url ? [{ provider, q: connect(url) }] : [];
});
const { batches, uses: tbUses } = trueBatchReaders(tbLinks);
// D-76: and Medhanta LIMS' lab instrument uses (instrument_use_v1), counted as the TrueBatch products' uses are.
const lims = config.LIMS_DATABASE_URL ? connect(config.LIMS_DATABASE_URL) : null;
// D-78: TrueBatch Injectables' sterilisation cycles (steriliser_cycle_v1), through its link (TRUEBATCH_INJECTABLES_DATABASE_URL).
const tiLink = tbLinks.find((l) => l.provider.id === 'truebatch_injectables');
const cycles = tiLink ? sqlCycles(tiLink.q, 'report', tiLink.provider.name) : null;
const trueBatchUses = lims ? [...tbUses, sqlLabUses(lims)] : tbUses;
const master = sqlMaster(md);
const qualification = qual ? sqlQualification(qual) : null;
const app = await buildApp({ sql, signOn, proofKey, master, qualification, deviations: dv ? sqlDeviations(dv) : null, batches, trueBatchUses, cycles, training: rec ? sqlTraining(rec) : null, sops: qms ? sqlSops(qms) : null, historian: hist ? sqlHistorian(hist) : null, erp: erp ? sqlErp(erp) : null,
  abnormal: abnormalReader(tbLinks.map((l) => ({ name: l.provider.name, q: l.q })), hist),
  ml: config.ML_URL ? httpMlClient(config.ML_URL) : null,
  machineData: { share: config.EDGE_SHARE ?? null, collectorName: config.MD_COLLECTOR_NAME, demo: config.MACHINE_DATA_DEMO === '1' }, logger: true, cookieSecure: config.COOKIE_SECURE, speech, advisor, publicBaseUrl: publicBaseUrl(config), statusCacheMs: 15_000,
  simulated: process.env.MEDHANTA_SIMULATED === '1' });

await app.listen({ port: config.PORT, host: config.HOST });
const stopIntegrity = scheduleIntegrityCheck(sql, (msg) => app.log.info(msg));
// D-37: missed limits are recorded for Deviations every minute.
const stopOverdue = scheduleOverdue(sql, master, qualification, (msg) => app.log.info(msg), 60_000, trueBatchUses);
// D-101: predictive maintenance (machine-data means, wear watches, recommendation list).
const stopPdm = schedulePdm(app, sql, (msg) => app.log.info(msg));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    stopIntegrity();
    stopOverdue();
    stopPdm();
    await app.close();
    await sql.end();
    await md.end();
    await qual?.end();
    await dv?.end();
    for (const l of tbLinks) await l.q.end();
    await lims?.end();
    await rec?.end();
    await qms?.end();
    await hist?.end();
    await erp?.end();
    process.exit(0);
  });
}
