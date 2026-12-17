// D-49: one date format for the server and the pages (no Node APIs in it).
import { dayText, timeText } from '../../server/dates.js';
import { FAILURE_CATEGORY_LABEL, MEANING_LABEL, PERFORMER_SIGNS, TYPE_LABEL, nDays } from '../../server/labels.js';
import { serverNow, serverNowMs } from './clock.js';
import { sessionEnded } from './session.js';
export { timeText, FAILURE_CATEGORY_LABEL, MEANING_LABEL, PERFORMER_SIGNS, nDays };

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
    // Validation problems listed by the server, shown to the user.
    public problems: string[] = [],
  ) {
    super(message ?? code);
  }
}

/** A server code in words, for an error the server sent without a message ("not_found" → "Not found."). */
export const plainCode = (code: unknown) => (typeof code === 'string' && code
  ? `${code.replaceAll('_', ' ').replace(/^\w/, (c) => c.toUpperCase())}.` : 'Something went wrong. Try again.');
/** The lines a form shows for a refused save: its own words for a known code, then the server's problems; never the bare code. */
export function refusalLines(err: unknown, words: Record<string, string>): string[] {
  if (!(err instanceof ApiError)) return [err instanceof Error ? err.message : String(err)];
  const head = words[err.code];
  return head ? [head, ...err.problems] : err.problems.length ? err.problems : [err.message];
}

// background: polls that must not keep an idle session alive (server checks this header).
// Owner 2026-11-14 (speed): two parts of a screen asking for the same data at the same moment share one request
// (a background poll only shares with another background poll).
const inFlight = new Map<string, Promise<unknown>>();
export function api<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: object, background = false): Promise<T> {
  if (method !== 'GET') return request<T>(method, url, body, background);
  const key = `${background ? 'bg' : 'fg'} ${url}`;
  const running = inFlight.get(key);
  if (running) return running as Promise<T>;
  const p = request<T>(method, url, body, background).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}
async function request<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: object, background = false): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      ...(background ? { 'x-background-poll': '1' } : {}),
    },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  // P-12: an ended session shows Sign in (every call, background polls too); a wrong signing password is not one.
  if (res.status === 401 && data.error !== 'wrong_credentials') sessionEnded();
  if (!res.ok) {
    const problems: string[] = data.problems ?? [];
    // Never a raw code ("check_failed") on a screen: the server's own words, else the problems, else a plain sentence.
    throw new ApiError(res.status, data.error ?? 'error', data.message ?? (problems.length ? problems.join(' ') : plainCode(data.error)), problems);
  }
  return data as T;
}

// This product's permission codes from core (D-30); the server checks every action again.
export interface Me {
  id: number;
  username: string;
  fullName: string;
  permissions: string[];
}
export const can = (me: Me, code: string) => me.permissions.includes(`logbook.${code}`);

export interface Alert {
  id: number;
  kind: string;
  message: string;
  createdAt: string;
}

// LB-19: times are shown in plant time with the zone label. D-49: days in words ("30 Jan 2027"), never ISO. The one
// suite standard (owner, 30 Nov 2026): always the full year, 24-hour, "17 Nov 2026, 21:21 IST", screens and print alike.
export function plantTime(iso: string | null): string {
  return timeText(iso);
}
// A line of parts joined with " · "; empty parts are left out, so no "· ·".
export const joinParts = (parts: (string | null | undefined)[]) => parts.map((p) => (p ?? '').trim()).filter(Boolean).join(' · ');
export function plantDay(day: string | null | undefined): string {
  return dayText(day);
}

export interface Equipment extends Care {
  id: number;
  code: string;
  name: string;
  kind: 'equipment' | 'instrument' | 'area';
  // Owner 2026-11-14: equipment, instrument, area, or an engineering system (utilities), from the classification.
  group?: 'equipment' | 'instrument' | 'area' | 'system';
  // EQ-3: location = room code and name ("RM-604 Wet chemistry"); room = the room code alone.
  location: string;
  room?: string;
  sterile: boolean;
  classified: boolean;
  needsCalibration: boolean;
  active: boolean;
  // Master data (D-29 3).
  make: string | null;
  model: string | null;
  serial: string | null;
  // D-42: the master-data type (rooms: their area) and where it sits in the classification (shared/taxonomy.ts).
  type: string | null;
  paths: string[][];
  facilities: string[];
  grade: string | null;
  // D-91: the item's QR link (<base>/e/<token>); scanned, it opens this same logbook page after sign-in.
  qrUrl: string;
}

// Platform D-24: maintenance, cleaning and requalification parameters, master data's (read only here).
export interface Care {
  cleanHoldHours: number | null;
  dirtyHoldHours: number | null;
  cleaningBasis: 'operation' | 'frequency' | null;
  cleaningFrequencyHours: number | null;
  pmFrequencyDays: number | null;
  calibrationFrequencyDays: number | null;
  requalificationFrequencyMonths: number | null;
}
export interface Candidate extends Care {
  itemId: string; code: string; name: string; kind: Equipment['kind']; location: string; make: string | null; model: string | null; serial: string | null;
  qualification: string | null; nextReviewDue: string | null; selectable: boolean;
}
export const QUAL_LABEL: Record<string, string> = {
  qualified: 'Qualified', qualified_conditions: 'Qualified with conditions', requalification_needed: 'Requalification needed',
  not_qualified: 'Not qualified', not_in_qualification: 'Not in EQUIP',
};
// Cleaning in words: "Dirty hold 8 h · clean hold 72 h", "Every 24 h (frequency-based room)".
export function cleaningText(c: Care & { kind: Equipment['kind'] }): string {
  if (c.kind === 'area' && c.cleaningBasis === 'frequency') return c.cleaningFrequencyHours ? `Every ${c.cleaningFrequencyHours} h (frequency-based room)` : 'Frequency-based room';
  const parts = [c.dirtyHoldHours ? `dirty hold ${c.dirtyHoldHours} h` : '', c.cleanHoldHours ? `clean hold ${c.cleanHoldHours} h` : ''].filter(Boolean).join(' · ');
  const text = parts ? parts.charAt(0).toUpperCase() + parts.slice(1) : '—';
  return c.kind === 'area' ? `${text} (operation-based room)` : text;
}

// Owner 2026-11-12: a batch from the batch records (TrueBatch, D-45), with the Logbook's product for its product code.
export interface BatchChoice {
  batchNumber: string; productCode: string; strength: string | null; status: string; issuedAt: string | null; completedAt: string | null;
  released: boolean; inProduction: boolean; productId: number | null; productName: string | null; onThisItem: boolean;
}
export interface Product {
  id: number;
  code: string;
  name: string;
  active: boolean;
  // LB-14: offered in pick lists (active, and not of the retired Batchwright demo route).
  pickable?: boolean;
}
export const pickable = (p: Product) => p.pickable ?? p.active;

export interface Settings {
  enabled: boolean;
  sopRef: string;
  checklist: string[];
  verificationRequired: boolean;
  limits: Record<string, { min?: number; max?: number; unit: string }>;
  pressurePoints: { name: string; critical: false; ccsRef: string; min: number; max: number; unit: string }[];
  voiceLanguages?: string[];
  // D-71: the training a signer needs (a Recruitment skill); none when left out.
  training?: Skill;
  // D-83: steriliser test settings: the largest allowed vacuum leak rate and its unit.
  leakLimit?: { max: number; unit: string };
}
// D-83: the units a leak test is read in (server/logbook-types.ts LEAK_UNITS).
export const LEAK_UNITS = ['mbar/min', 'kPa/min'];

// D-71: Recruitment's skills, and what signing asks of the signed-in person.
export interface Skill { code: string; title: string }
export interface TrainingSkills { linked: boolean; skills: Skill[]; note: string }

// D-79: QMS' effective SOPs. linked: SOP references are picked from them (none typed); available false: QMS not answering.
export interface QmsSop { number: string; revision: string; title: string; effectiveDate: string | null; nextReviewDue: string | null }
export interface QmsSops { linked: boolean; available: boolean; sops: QmsSop[]; note: string }
export const sopRefsOf = (text: string) => text.split(/[,;\n]/).map((r) => r.trim()).filter(Boolean);
export type TrainingCheck =
  | { needed: null }
  | { needed: Skill; state: 'trained'; note: string }
  | { needed: Skill; state: 'not_trained'; message: string }
  | { needed: Skill; state: 'typed'; why: string; message: string };

export interface SettingsVersion {
  id: number;
  version: number;
  settings: Settings;
  effectiveFrom: string;
  createdBy: string;
  approvedBy: string | null;
  approvedAt: string | null;
  mine?: boolean;
  status: string;
  // Hash of exactly this content; sent back when signing (LB-19).
  contentHash: string;
}

export interface LogbookTypeInfo {
  key: string;
  label: string;
  sterile: boolean;
  alwaysVerified: boolean;
  // Whether the logged-in user may record this type (S11).
  mayRecord: boolean;
  versions: SettingsVersion[];
}


// Date-and-time inputs are in plant time (IST, UTC+05:30, no daylight saving), whatever the browser's own zone: the
// screens show every time as IST, so a browser elsewhere (a visitor, a tablet set to UTC) must not shift the times typed.
const PLANT_OFFSET_MS = 330 * 60_000;
/** Value for a datetime-local input, in plant time. */
export function localInputValue(iso: string | Date = serverNow()): string {
  return new Date(new Date(iso).getTime() + PLANT_OFFSET_MS).toISOString().slice(0, 16);
}
/** A datetime-local input's value (plant time) as a Date. */
export function fromLocalInput(value: string): Date {
  return new Date(`${value.length === 16 ? `${value}:00` : value}+05:30`);
}

export interface EntrySignature {
  printedName: string;
  meaning: string;
  signedAt: string;
  valid: boolean;
  // D-71: the signer's training check ("Trained: ... valid until ...", or typed by hand).
  training?: string;
  trainingTyped?: boolean;
}

export interface Entry {
  id: number;
  entryId: number;
  version: number;
  change: 'created' | 'completed' | 'corrected';
  equipmentId: number;
  logbookType: string;
  activityStart: string;
  activityEnd: string | null;
  productId: number | null;
  batch: string | null;
  data: Record<string, unknown>;
  late: boolean;
  lateReason: string | null;
  correctionReason: string | null;
  enteredBy: string;
  enteredAt: string;
  contentHash: string;
  signatures: EntrySignature[];
  awaitingVerification?: boolean;
  inProgress?: boolean;
  // D-49: on an open use, the products whose batch records the batch is from: "End use" then needs a reason.
  endReasonFrom?: string | null;
  // Whether the logged-in user may correct this entry (D-17), on an equipment logbook (S11).
  mayCorrect?: boolean;
  // D-26: voice notes whose signed English text is in this version.
  voiceNotes?: { id: number; field: string; language: string | null; edited: boolean; carried: boolean }[];
}

export { TYPE_LABEL };

/** An entry of a signed type made before that type was signed (e.g. glove tests before D-63): it has no signature at all.
 *  The screens say so instead of leaving the signature column blank. */
export const unsignedOlder = (e: { logbookType: string; version: number; signatures: unknown[] }) =>
  PERFORMER_SIGNS.has(e.logbookType) && e.version === 1 && e.signatures.length === 0;
export const UNSIGNED_OLDER = 'No signature: recorded before this kind of entry was signed in the Logbook.';

/** D-76: what a use is for, by where it was recorded: an analysis in Medhanta LIMS, else a batch. */
export const useOf = (source: string) => (source === 'Medhanta QLIMS' ? 'analysis' : 'batch');

export interface EquipmentStatus {
  equipmentId: number;
  state: string;
  blockers: string[];
  warnings: string[];
  // D-46: a use open in TrueBatch (D-47: or TrueBatch Packing) has no Logbook entry (entryId null). source: 'Logbook' or the
  // TrueBatch product's name (D-75: one of server/truebatch-providers.ts), or 'Medhanta LIMS' (D-76: batch is the analysis number).
  inUse: { entryId: number | null; productId: number | null; batch: string | null; stage: string; since: string; source: string } | null;
  lastTrueBatchUse: { batch: string; step: string; endedAt: string; source: string } | null;
  cleanUntil: string | null;
  // D-64: each sterile check's last valid plant day (YYYY-MM-DD).
  sterileDues?: SterileDue[];
  calibrationDue: string | null;
  schedule: 'hold' | 'frequency' | null;
  dirtyUntil: string | null;
  deadline: CleaningDeadline | null;
  dues: Due[];
  qualification: string | null;
  // D-73: a sterile barrier's newest approved media fill (of it or its room), from Qualification.
  mediaFill?: { number: string; itemCode: string; outcome: string | null; approvedAt: string; nextDue: string | null; overdue: boolean } | null;
  // D-84: the room the Logbook has the item in (its last move here, else master data's) and that move's time.
  room?: string | null;
  movedAt?: string | null;
  // D-85: the reservation in force now (now: true), else the next one.
  reservation?: { id: number; from: string; until: string; batch: string | null; by: string; purpose: string; now: boolean } | null;
}
// D-85: a reservation of an item, with its cancellation.
export interface Reservation { id: number; from: string; until: string; batch: string | null; purpose: string; by: string; createdAt: string;
  cancelled: { at: string; by: string; reason: string } | null }
// D-73: "Media fill: passed 17 Nov 2026, due 17 May 2027" (the overdue or failed case is in the warnings).
const MEDIA_FILL_OUTCOME: Record<string, string> = { pass: 'passed', pass_conditions: 'passed with conditions', fail: 'failed' };
export const mediaFillLine = (status: Pick<EquipmentStatus, 'mediaFill'>) => {
  const m = status.mediaFill;
  if (!m) return null;
  return `Media fill: ${MEDIA_FILL_OUTCOME[m.outcome ?? ''] ?? m.outcome ?? 'no outcome'} ${plantDay(m.approvedAt)}${m.nextDue ? `, due ${plantDay(m.nextDue)}` : ''} (${m.number}${m.itemCode ? `, ${m.itemCode}` : ''})`;
};
export interface SterileDue { kind: 'steriliser_test' | 'decontamination' | 'glove_test' | 'sip'; until: string; overdue: boolean }
// D-64: the plain line on the item page for a sterile check that is still valid.
export const STERILE_DUE_LABEL: Record<SterileDue['kind'], string> = { steriliser_test: 'Steriliser test valid until', decontamination: 'Decontamination valid until', glove_test: 'Glove test due by', sip: 'SIP valid until' };
// Expired ones are not repeated here: the status shows them as blockers ("... overdue since ...").
export const sterileLines = (status: Pick<EquipmentStatus, 'sterileDues'>) =>
  (status.sterileDues ?? []).filter((d) => !d.overdue).map((d) => `${STERILE_DUE_LABEL[d.kind]} ${plantDay(d.until)}`);
export interface CleaningDeadline { kind: 'dirty_hold' | 'clean_hold' | 'frequency'; at: string; hours: number; soon: boolean; overdue: boolean }
export interface Due { kind: 'pm' | 'calibration' | 'requalification'; due: string; frequency: string; soon: boolean; overdue: boolean; dueFrom?: string }
export const DEADLINE_LABEL: Record<CleaningDeadline['kind'], string> = { dirty_hold: 'Dirty hold', clean_hold: 'Clean hold', frequency: 'Scheduled cleaning' };
export const DUE_LABEL: Record<Due['kind'], string> = { pm: 'Preventive maintenance', calibration: 'Calibration', requalification: 'Requalification' };
// Time left until (or past) a moment, in words: "2 h 15 min", "3 days 4 h".
// A number and its unit never break apart on a narrow card (non-breaking space: "18 days 5 h", never "5" / "h").
export function timeLeft(iso: string, now = serverNowMs()): string {
  const m = Math.round(Math.abs(new Date(iso).getTime() - now) / 60_000);
  if (m < 60) return `${m}\u00a0min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}\u00a0h${m % 60 ? ` ${m % 60}\u00a0min` : ''}`;
  return `${Math.floor(h / 24)}\u00a0days${h % 24 ? ` ${h % 24}\u00a0h` : ''}`;
}
// Days until (or past) a plant date, in words.
export function daysLeft(date: string): string {
  const today = serverNow().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const d = Math.round((Date.parse(date) - Date.parse(today)) / 86_400_000);
  return d === 0 ? 'today' : d > 0 ? `in ${d}\u00a0day${d === 1 ? '' : 's'}` : `${-d}\u00a0day${d === -1 ? '' : 's'} overdue`;
}

export const STATE_LABEL: Record<string, [string, string]> = {
  in_use: ['In use', 'chip-info'],
  in_change_over: ['Change over', 'chip-info'],
  sterile_expired: ['Sterile status expired', 'chip-bad'],
  // Hover help (17 Dec 2026): plain words on the screens; the stored state names and the API stay as they are.
  dirty: ['Needs cleaning', 'chip-warn'],
  dirty_expired: ['Not cleaned in time', 'chip-bad'],
  cleaning_due: ['Cleaning overdue', 'chip-bad'],
  pm_overdue: ['PM overdue', 'chip-bad'],
  requalification_overdue: ['Requalification overdue', 'chip-bad'],
  requalification_needed: ['Requalification needed', 'chip-bad'],
  not_qualified: ['Not qualified', 'chip-bad'],
  clean: ['Clean', 'chip-ok'],
  clean_expired: ['Clean status ran out', 'chip-warn'],
  out_of_service: ['Out of service', 'chip-bad'],
  calibration_overdue: ['Calibration overdue', 'chip-bad'],
  calibration_failed: ['Calibration failed', 'chip-bad'],
  not_calibrated: ['Not calibrated', 'chip-bad'],
  available: ['Available', 'chip-ok'],
  // PL-08: not active in master data: not for use, nothing due (never dirty or due a cleaning).
  retired: ['Retired', 'chip-off'],
};

// S9 (D-25): breakdown history, equipment details and history card.
export const FAILURE_CATEGORIES = ['mechanical', 'electrical', 'utility', 'instrumentation', 'software', 'operator', 'other'] as const;
export const BREAKDOWN_STATUS_LABEL: Record<string, [string, string]> = {
  open: ['Open (repair not finished)', 'chip-bad'],
  awaiting_verification: ['Awaiting verification', 'chip-warn'],
  awaiting_release: ['Awaiting QA release', 'chip-warn'],
  released: ['Released', 'chip-ok'],
};

export interface Part { name: string; partNumber: string; quantity: number | string; lotSerial: string }

export interface BreakdownItem {
  versionId: number;
  entryId: number;
  equipmentId: number;
  code: string;
  name: string;
  location: string;
  occurredAt: string;
  repairStart: string;
  repairEnd: string | null;
  releasedAt: string | null;
  downtimeMinutes: number;
  downtimeFinal: boolean;
  failureCategory: string | null;
  description: string;
  rootCause: string;
  workDone: string;
  partsText: string;
  doneBy: string;
  workOrderRef: string;
  workOrder: { id: number; number: string; status: string } | null;
  status: string;
}

export interface MachineStats { equipmentId: number; code: string; name: string; failures: number; inServiceHours: number; downtimeHours: number; mttrHours: number | null; mtbfHours: number | null }

export interface Register {
  items: BreakdownItem[];
  stats: { machines: MachineStats[]; categories: { category: string; failures: number }[] };
}

export const downtimeText = (b: { downtimeMinutes: number; downtimeFinal: boolean }) =>
  `${Math.floor(b.downtimeMinutes / 60)} h ${b.downtimeMinutes % 60} min${b.downtimeFinal ? '' : ' (so far)'}`;

export interface QualificationStep { date: string | null; ref: string }
export interface Details {
  assetNumber: string;
  capacity: string;
  installationDate: string | null;
  supplier: string;
  qualificationStatus: 'not_qualified' | 'in_qualification' | 'qualified' | 'requalification_due';
  iq: QualificationStep;
  oq: QualificationStep;
  pq: QualificationStep;
  lastRequalification: string | null;
  productContactMoc: string;
  sopRefs: string;
  // D-102: calibration tolerance (+/-) and unit; calibration entries copy them.
  calTolerance?: number | null;
  calUnit?: string;
}
export const EMPTY_DETAILS: Details = {
  assetNumber: '', capacity: '', installationDate: null, supplier: '',
  qualificationStatus: 'not_qualified', iq: { date: null, ref: '' }, oq: { date: null, ref: '' }, pq: { date: null, ref: '' },
  lastRequalification: null, productContactMoc: '', sopRefs: '', calTolerance: null, calUnit: '',
};
export const QUALIFICATION_LABEL: Record<Details['qualificationStatus'], string> = {
  not_qualified: 'Not qualified', in_qualification: 'In qualification', qualified: 'Qualified', requalification_due: 'Requalification due',
};

export interface DetailsVersion { id: number; version: number; details: Details; reason: string; changedBy: string; changedAt: string }

export interface EquipmentCard {
  equipment: Equipment;
  details: DetailsVersion | null;
  detailsVersions: DetailsVersion[];
  locationHistory: { at: string; by: string | null; from: string | null; to: string; reason: string | null }[];
  status: EquipmentStatus;
}

export type HistoryEvent =
  | { kind: 'entry'; at: string; entry: Entry & { latest: boolean }; breakdown?: { downtime: string; parts: string; status: string } }
  | { kind: 'review'; at: string; review: { id: number; periodFrom: string; periodTo: string; reviewedBy: string | null; reviewedAt: string | null; superseded: boolean; valid: boolean } }
  | { kind: 'masterdata'; at: string; actor: string | null; action: string; old: unknown; new: unknown; reason: string | null; lines: string[] }
  // D-72: a use recorded in a TrueBatch product, read only.
  | { kind: 'truebatch'; at: string; use: { batch: string; productCode: string | null; step: string; startedAt: string; endedAt: string | null; source: string } }
  // D-78: a sterilisation cycle recorded in TrueBatch Injectables for one of its batches, read only.
  | { kind: 'cycle'; at: string; cycle: { cycleId: string; batchNumber: string; result: string; startedAt: string; endedAt: string | null; source: string; signed: string[]; lines: string[] } }
  // D-80: a missed limit (exception) with its decision.
  | { kind: 'exception'; at: string; exception: { id: number; label: string; title: string; dueAt: string;
      decision: { kind: 'closed' | 'sent'; label: string; reason: string | null; by: string | null; at: string; signedBy: string | null } | null;
      // LB-5: the deviation number once DIVE has filed a sent one.
      deviation?: { number: string; status: string } | null } };

// S10 voice notes (D-26).
export const VOICE_LANGUAGE_LABEL: Record<string, string> = {
  'hi-IN': 'Hindi', 'mr-IN': 'Marathi', 'gu-IN': 'Gujarati', 'ta-IN': 'Tamil', 'te-IN': 'Telugu', 'kn-IN': 'Kannada', 'ml-IN': 'Malayalam',
  'bn-IN': 'Bengali', 'pa-IN': 'Punjabi', 'od-IN': 'Odia', 'en-IN': 'Indian English', unknown: 'Detect automatically',
};
export interface VoiceConfig { enabled: boolean; switchedOn: boolean; configured: boolean; languages: string[]; fields: Record<string, string[]>; maxClipMs: number; statement: string }
export interface VoiceDraft { id: number; transcript: string; translation: string; detectedLanguage: string | null; shownHash: string }
export interface VoiceNote {
  id: number;
  field: string;
  speaker: string;
  requestedLanguage: string;
  detectedLanguage: string | null;
  audioMime: string;
  audioBytes: number;
  audioSha256: string;
  durationMs: number | null;
  transcript: string;
  translation: string;
  provider: string;
  model: string;
  requestedAt: string;
  statement: string;
  confirmation: { entryVersionId: number; finalText: string; edited: boolean; confirmedAt: string; signedBy: string | null; signedAt: string | null } | null;
}

// S12 breakdown suggestions (D-27).
export interface SimilarBreakdown {
  entryId: number;
  equipmentId: number;
  code: string;
  name: string;
  relation: 'same_machine' | 'same_model' | 'same_type' | 'same_failure_type';
  relationLabel: string;
  occurredAt: string;
  failureCategory: string | null;
  description: string;
  rootCause: string;
  workDone: string;
  partsText: string;
  doneBy: string;
  downtime: string;
  status: string;
}
export interface Advice {
  summary: string;
  likelyCauses: { cause: string; basis: number[] }[];
  checks: { step: string; basis: number[] }[];
  parts: { name: string; partNumber: string; basis: number[] }[];
  preventive: string;
  confidence: 'low' | 'medium' | 'high';
  enoughHistory: boolean;
}
export interface AdviceResponse { entryId: number; similar: SimilarBreakdown[]; advice: Advice | null; adviceNote: string | null; model?: string; generatedAt?: string }

// B1-4 (D-29, PL-05): every signature starts with the person entering their password again at Medhanta core, in a
// small window opened on the Sign click. Core's answer comes back as a short signing proof for this one save.
export function getSignProof(meanings: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const w = window.open(`/sign?meanings=${meanings.join(',')}`, 'medhanta-sign', 'width=480,height=640');
    if (!w) return reject(new Error('Allow pop-up windows for this site to sign.'));
    let settled = false;
    const done = (fn: () => void) => { if (settled) return; settled = true; window.removeEventListener('message', onMessage); clearInterval(timer); fn(); };
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.source !== w) return;
      const m = e.data as { signProof?: string; signError?: string };
      if (m.signProof) done(() => resolve(m.signProof!));
      else if (m.signError) done(() => reject(new Error(m.signError)));
    };
    window.addEventListener('message', onMessage);
    // The sign window posts the proof and then closes itself: a closed window is "cancelled" only if no proof arrives
    // shortly after (the message can land just after the window is seen closed).
    const timer = setInterval(() => {
      if (w.closed) { clearInterval(timer); setTimeout(() => done(() => reject(new Error('Signing was cancelled.'))), 1500); }
    }, 500);
  });
}
