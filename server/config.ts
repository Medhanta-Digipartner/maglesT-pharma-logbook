import { z } from 'zod';
import { TRUEBATCH_PROVIDERS, trueBatchUrlKey, type TrueBatchUrlKey } from './truebatch-providers.js';

// A platform link's URL: set only while the link is on (an empty value, e.g. an unset compose variable, means not set).
const linkUrl = z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional());
const trueBatchUrls = Object.fromEntries(TRUEBATCH_PROVIDERS.map((p) => [trueBatchUrlKey(p), linkUrl])) as Record<TrueBatchUrlKey, typeof linkUrl>;

const schema = z.object({
  // The app connects as the restricted role logbook_app (LB-18); migrations use MIGRATION_DATABASE_URL.
  DATABASE_URL: z.string().url(),
  MIGRATION_DATABASE_URL: z.string().url().optional(),
  // Set only when DATABASE_URL logs in as the owner (local development): the app then switches role.
  DB_APP_ROLE: z.string().optional(),
  // master_data's views, read with the Logbook's own login while the link is on (D-29).
  MASTER_DATA_DATABASE_URL: z.string().url(),
  // Owner 2026-11-12: the Qualification product's database through the platform link (qualification_v1, protocol_v1).
  QUAL_DATABASE_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  // D-37: the Deviations product's database through the platform link (deviation_v1: numbers of raised deviations).
  DEVIATIONS_DATABASE_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  // D-45, D-47, D-52, D-54, D-75: each TrueBatch product's database through its platform link (TRUEBATCH_DATABASE_URL,
  // TRUEBATCH_PACKING_DATABASE_URL, ..., TRUEBATCH_API_DATABASE_URL: one per product of TRUEBATCH_PROVIDERS); unset: not read.
  ...trueBatchUrls,
  // D-76: Medhanta LIMS' database through the platform link (instrument_use_v1: lab instrument uses); unset: not read.
  LIMS_DATABASE_URL: linkUrl,
  // D-71: the Recruitment product's database through the platform link (training_v1: who is trained in what, until when).
  // D-79: QMS' database through the platform link (document_v1: its effective SOPs, picked for SOP references); unset: typed.
  QMS_DATABASE_URL: linkUrl,
  // D-96: the Medhanta Historian's database through the platform link (maintenance_recommendation_v1); unset: not read.
  HISTORIAN_DATABASE_URL: linkUrl,
  // D-108: the ERP Connector's database through the platform link (erp_pm_order_v1: the ERP's maintenance orders); unset: not read.
  ERP_DATABASE_URL: linkUrl,
  // D-101: the shared analysis worker (the Historian's ML worker image, compose service logbook-ml); unset: LEAD's own
  // machine-data watches are not analysed. EDGE_SHARE: the folder shared with the bundled collector (logbook-edge), where
  // LEAD writes its key; MD_COLLECTOR_NAME its name; MACHINE_DATA_DEMO=1 (demo and test stacks only) lets it run the
  // Historian's simulated plant and back-fill its history. All unused while the Historian is linked.
  ML_URL: linkUrl,
  EDGE_SHARE: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  MD_COLLECTOR_NAME: z.string().regex(/^[A-Za-z0-9._-]{2,40}$/).default('plant-edge'),
  MACHINE_DATA_DEMO: z.enum(['0', '1']).default('0'),
  RECRUITMENT_DATABASE_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  // Sign-on through Medhanta core (D-29), written by the platform's apply.
  OIDC_ISSUER: z.string().url(),
  OIDC_CLIENT_ID: z.string().default('logbook'),
  OIDC_CLIENT_SECRET: z.string().min(1),
  OIDC_REDIRECT_URI: z.string().url(),
  // D-91: the Logbook's own public base URL, used to build each item's QR link (<base>/e/<token>). Set by the
  // platform's apply (the product's URL); when unset it falls back to the origin of OIDC_REDIRECT_URI, which is this
  // same app. Never a hard-coded address.
  PUBLIC_BASE_URL: linkUrl,
  // Set to false only for plain-HTTP development; production runs behind TLS.
  COOKIE_SECURE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  // Plant-local display time zone (register LB-19); storage is always UTC.
  DISPLAY_TZ: z.string().default('Asia/Kolkata'),
  // Voice notes (D-26): the speech service key stays on the server. Without it voice notes are off.
  // An empty value (e.g. an unset compose variable) means "not configured".
  SARVAM_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  SARVAM_BASE_URL: z.string().url().default('https://api.sarvam.ai'),
  SARVAM_MODEL: z.string().default('saaras:v3'),
  SARVAM_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // Breakdown suggestions (D-27): Google Gemini. gemini-pro-latest is Google's newest Pro model; the
  // exact model version that answered is kept in the audit trail with each suggestion.
  GEMINI_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  GEMINI_BASE_URL: z.string().url().default('https://generativelanguage.googleapis.com'),
  GEMINI_MODEL: z.string().default('gemini-pro-latest'),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().positive().default(90_000),
  // A voice-note translation waits at most this long before Sarvam's own translation is used.
  GEMINI_TRANSLATE_TIMEOUT_MS: z.coerce.number().int().positive().default(25_000),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // On the Medhanta platform (D-29) apply names the product's own database LOGBOOK_DATABASE_URL.
  return schema.parse({ ...env, DATABASE_URL: env.DATABASE_URL ?? env.LOGBOOK_DATABASE_URL });
}

// D-91: the public base URL for QR links (no trailing slash). The configured value, else the origin of the sign-in
// redirect URI (this same app). Read from config only, never a hard-coded address.
export function publicBaseUrl(config: Config): string {
  return (config.PUBLIC_BASE_URL ?? new URL(config.OIDC_REDIRECT_URI).origin).replace(/\/+$/, '');
}
