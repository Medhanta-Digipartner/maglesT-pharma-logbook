import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, nDays, ApiError, pickable, LEAK_UNITS, refusalLines, getSignProof, joinParts, plantDay, FAILURE_CATEGORIES, localInputValue, fromLocalInput, PERFORMER_SIGNS, TYPE_LABEL, VOICE_LANGUAGE_LABEL, type Entry, type Equipment, type EquipmentCard, type Me, type Part, type BatchChoice, type Product, type Settings, type VoiceConfig, type VoiceDraft } from '../api.js';
import { TrainingLine } from '../components/TrainingLine.js';
import type { WorkOrder } from './WorkOrders.js';
import { VoiceButton } from '../components/VoiceNote.js';
import { OUTCOME_LABEL, STAGE_LABEL } from '../fields.js';
import { choices, FAILURE_CATEGORY_LABEL } from '../../../server/labels.js';
import { serverNow } from '../clock.js';

type Data = Record<string, unknown>;

// Defaults for a new entry of each type.
const EMPTY: Record<string, Data> = {
  equipment_use: { stage: '', remarks: '' },
  equipment_cleaning: { cleaningType: 'batch_to_batch', checklist: {}, remarks: '' },
  maintenance: {
    kind: 'preventive', description: '', workDone: '', impactAssessment: '', reportedBy: '', failureCategory: '', rootCause: '', parts: [],
    partsNone: false, toolsUsed: '', doneBy: '', vendorName: '', serviceReportRef: '', workOrderRef: '', deviationRef: '', postRepairChecks: '', recalibrationNeeded: false,
  },
  calibration: { result: 'pass', certificateRef: '', nextDue: '', asFound: '', asLeft: '', remarks: '', comment: '', deviationRef: '' },
  area_cleaning: { cleaningType: 'daily', agent: '', sporicidal: false, disinfectantLot: '', checklist: {}, remarks: '' },
  general_log: { checklist: {}, notes: '' },
  // Owner 2026-11-12: change over and requalification.
  change_over: { fromProduct: '', fromBatch: '', toProduct: '', toBatch: '', checklist: {}, remarks: '' },
  requalification: { source: 'protocol', protocolNumber: '', stage: '', outcome: 'pass', nextDue: '', doneBy: 'in_house', vendorName: '', reportRef: '', remarks: '', comment: '', deviationRef: '' },
  steriliser_cycle: { cycleType: 'steam', cycleId: '', programme: '', load: '', result: 'pass', controllerRecordRef: '', indicators: '', remarks: '', comment: '', deviationRef: '' },
  steriliser_test: { test: 'air_removal', result: 'pass', cycleId: '', controllerRecordRef: '', testPackLot: '', leakRate: '', remarks: '', comment: '', deviationRef: '' },
  room_move: { toRoom: '', reason: '' },
  glove_integrity: { port: '', method: '', result: 'pass', remarks: '', comment: '', deviationRef: '' },
  pressure_reading: { point: '', value: '', comment: '', deviationRef: '' },
};

const OPTIONS: Record<string, Record<string, [string, string][]>> = {
  // D-60: the words come from one list (server/labels.ts), so screens and printed copies say the same.
  equipment_cleaning: { cleaningType: choices('cleaningType', ['batch_to_batch', 'product_change', 'major']) },
  maintenance: { kind: choices('kind', ['preventive', 'breakdown', 'repair']) },
  calibration: { result: choices('result', ['pass', 'fail']) },
  area_cleaning: { cleaningType: choices('cleaningType', ['daily', 'weekly', 'batch_to_batch', 'product_change', 'other']) },
  steriliser_cycle: { cycleType: choices('cycleType', ['steam', 'dry_heat', 'sip', 'vhp']), result: choices('result', ['pass', 'fail']) },
  steriliser_test: { test: choices('test', ['air_removal', 'leak']), result: choices('result', ['pass', 'fail']) },
  glove_integrity: { result: choices('result', ['pass', 'fail']) },
};

const TEXT_FIELDS: Record<string, [string, string, boolean?][]> = {
  equipment_use: [['stage', 'Stage'], ['remarks', 'Remarks', true]],
  equipment_cleaning: [['remarks', 'Remarks', true]],
  // Maintenance has its own field layout (MaintenanceFields, S9).
  maintenance: [],
  calibration: [['certificateRef', 'Certificate / report reference'], ['remarks', 'Remarks', true], ['comment', 'Comment (needed if failed)', true], ['deviationRef', 'Deviation reference (needed if failed)']],
  area_cleaning: [['agent', 'Cleaning / disinfecting agent'], ['disinfectantLot', 'Disinfectant lot'], ['remarks', 'Remarks', true]],
  general_log: [['notes', 'Notes', true]],
  change_over: [['fromProduct', 'From product'], ['fromBatch', 'From batch'], ['toProduct', 'To product'], ['toBatch', 'To batch'], ['remarks', 'Remarks', true]],
  // Requalification has its own field layout (RequalificationFields).
  requalification: [['remarks', 'Remarks', true], ['comment', 'Comment (needed if failed)', true], ['deviationRef', 'Deviation reference (needed if failed)']],
  steriliser_cycle: [['cycleId', 'Cycle number'], ['programme', 'Programme'], ['load', 'Load', true], ['controllerRecordRef', 'Controller printout / record reference'], ['indicators', 'Indicators (BI/CI) used'], ['remarks', 'Remarks', true], ['comment', 'Comment (needed if failed)', true], ['deviationRef', 'Deviation reference (needed if failed)']],
  steriliser_test: [['cycleId', 'Test cycle number'], ['controllerRecordRef', 'Controller printout / record reference'], ['remarks', 'Remarks', true], ['comment', 'Comment (needed if failed)', true], ['deviationRef', 'Deviation reference (needed if failed)']],
  room_move: [['reason', 'Why it is moved', true]],
  glove_integrity: [['port', 'Glove port'], ['method', 'Test method'], ['remarks', 'Remarks', true], ['comment', 'Comment (needed if failed)', true], ['deviationRef', 'Deviation reference (needed if failed)']],
  pressure_reading: [['comment', 'Comment (needed if out of limits)', true], ['deviationRef', 'Deviation reference (needed if out of limits)']],
};

const OPTION_LABEL: Record<string, string> = { kind: 'Type', result: 'Result', cleaningType: 'Cleaning type', cycleType: 'Cycle type', test: 'Test' };

const HAS_CHECKLIST = new Set(['equipment_cleaning', 'area_cleaning', 'general_log', 'change_over']);
const HAS_END = new Set(['equipment_cleaning', 'maintenance', 'area_cleaning', 'steriliser_cycle']);

const BREAKDOWN_ONLY = ['occurredAt', 'reportedBy', 'failureCategory', 'rootCause'];

// D-83: a steriliser test as the server takes it: the leak rate as a number (decimal comma accepted), only for a leak
// test; the unit only where no approved limit fixes it; the server works out the result against the limit.
function sterileTestPayload(data: Data, settings: Settings): Data {
  const { leakMax: _limit, ...out } = data;
  const raw = String(out.leakRate ?? '').trim();
  if (out.test === 'leak' && raw !== '') out.leakRate = Number(raw.replace(',', '.')); else delete out.leakRate;
  if (out.test !== 'leak' || settings.leakLimit || out.leakRate === undefined) delete out.leakUnit;
  if (out.test === 'leak') out.testPackLot = '';
  return out;
}

// D-102: a calibration as the server takes it: as found / as left as numbers (decimal comma accepted), empty ones left
// out; the tolerance, its unit and the out-of-tolerance flag are the server's.
function calibrationPayload(data: Data): Data {
  const { tolerance: _t, unit: _u, asFoundOot: _o, ...out } = data;
  for (const k of ['asFound', 'asLeft']) {
    const raw = String(out[k] ?? '').trim();
    if (raw === '') delete out[k]; else out[k] = Number(raw.replace(',', '.'));
  }
  return out;
}

// Maintenance data as the server takes it: empty choices left out, quantities as numbers. An
// occurrence time the user did not touch is sent exactly as stored (review S9).
function maintenancePayload(data: Data, occurredLocal: string, storedOccurred: { local: string; iso: unknown }): Data {
  const out: Data = { ...data, parts: ((data.parts ?? []) as Part[]).map((p) => ({ ...p, quantity: Number(String(p.quantity).replace(',', '.')) })) };
  if (data.kind === 'breakdown' && storedOccurred.iso && occurredLocal === storedOccurred.local) out.occurredAt = storedOccurred.iso;
  else if (data.kind === 'breakdown' && occurredLocal) out.occurredAt = fromLocalInput(occurredLocal).toISOString();
  else delete out.occurredAt;
  for (const k of ['failureCategory', 'doneBy']) if (!out[k]) delete out[k];
  if (out.doneBy !== 'vendor') Object.assign(out, { vendorName: '', serviceReportRef: '' });
  if (data.kind !== 'breakdown') for (const k of BREAKDOWN_ONLY) delete out[k];
  return out;
}

// One form for every core logbook type. With `correcting`, it edits a copy of that version and
// asks for a reason; the server stores a new version (LB-17). With `completing`, it finishes an
// open breakdown repair: the reported part stays as reported (D-25).
export function EntryForm({
  type,
  equipment,
  settings,
  products,
  correcting,
  completing,
  preset,
  me,
  workOrder,
  lastBatch = null,
  lastEntry,
  dirtyUntil = null,
  voice,
  onDone,
  onCancel,
}: {
  type: string;
  // Pull, don't type (fix round 3 Dec 2026): who is signed in (a new breakdown is "reported by" them, LB-7), the work
  // order of the breakdown being completed (LB-8), the batch that used the item last (LB-11), and the item's last entry
  // of this type (a room's cleaning agent and lot, LB-7).
  me?: Pick<Me, 'fullName'>;
  workOrder?: Pick<WorkOrder, 'number' | 'status' | 'workDone' | 'parts'>;
  lastBatch?: string | null;
  lastEntry?: Pick<Entry, 'data'>;
  // Owner 2026-11-12: the activity chosen fixes some data, e.g. the maintenance kind (breakdown or preventive).
  preset?: Data;
  equipment: Equipment;
  settings: Settings;
  products: Product[];
  correcting?: Entry;
  completing?: Entry;
  // D-46: when the item's dirty hold runs out; a cleaning ending later says why it is late.
  dirtyUntil?: string | null;
  // D-26: voice notes, when the site has them switched on.
  voice?: VoiceConfig;
  onDone: () => void;
  onCancel: () => void;
}) {
  const source = correcting ?? completing;
  const [data, setData] = useState<Data>(() => source
    ? { ...EMPTY[type], ...source.data, ...(completing ? fromWorkOrder(source.data, workOrder) : {}) }
    : { ...EMPTY[type], ...preset, ...pulled(type, { ...EMPTY[type], ...preset }, { me, lastEntry, lastBatch }) });
  // A new breakdown defaults to now; one recorded before S9 has no occurrence time, and none is invented.
  const storedOccurred = { iso: source?.data.occurredAt, local: source?.data.occurredAt ? localInputValue(String(source.data.occurredAt)) : '' };
  const [occurredLocal, setOccurredLocal] = useState(source ? storedOccurred.local : localInputValue());
  // A new breakdown may be reported before the repair has ended.
  const [repairEnded, setRepairEnded] = useState(true);
  const [start, setStartRaw] = useState(localInputValue(source?.activityStart ?? serverNow()));
  // LB-7: a new calibration's next due follows its date and the item's calibration interval (master data) until the
  // person changes it.
  const [nextDueTouched, setNextDueTouched] = useState(false);
  const calEvery = equipment.calibrationFrequencyDays ?? null;
  // D-102: the item's calibration tolerance (details), shown with as found / as left.
  const [tol, setTol] = useState<{ value: number; unit: string } | null>(null);
  useEffect(() => {
    if (type !== 'calibration') return;
    void api<EquipmentCard>('GET', `/api/equipment/${equipment.id}/details`).then((c) => {
      const d = c.details?.details;
      setTol(d?.calTolerance != null ? { value: d.calTolerance, unit: d.calUnit ?? '' } : null);
    }).catch(() => setTol(null));
  }, [type, equipment.id]);
  const setStart = (v: string) => {
    setStartRaw(v);
    if (type === 'calibration' && !correcting && !nextDueTouched && calEvery) setData((d) => ({ ...d, nextDue: addDays(v.slice(0, 10), calEvery) }));
  };
  useEffect(() => {
    if (type === 'calibration' && !correcting && calEvery && !data.nextDue) setData((d) => ({ ...d, nextDue: addDays(start.slice(0, 10), calEvery) }));
    // Once, when the form opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [initialEnd] = useState(localInputValue(correcting?.activityEnd ?? serverNow()));
  const [end, setEnd] = useState(initialEnd);
  const [productId, setProductId] = useState<number | ''>(correcting?.productId ?? '');
  const [batch, setBatch] = useState(correcting?.batch ?? '');
  const [lateReason, setLateReason] = useState('');
  // Owner 2026-11-12: batches come from the batch records (TrueBatch, D-45) when the site links it; null until known.
  // D-69: a linked product that does not answer is named in a note; a batch not in the list is typed by hand.
  const [batchList, setBatchList] = useState<{ linked: boolean; batches: BatchChoice[]; notes?: string[]; error?: string } | null>(null);
  const [batchTyped, setBatchTyped] = useState(Boolean(correcting?.data.batchTyped));
  useEffect(() => {
    if (type !== 'equipment_use' && type !== 'change_over') return;
    api<{ linked: boolean; batches: BatchChoice[]; notes: string[] }>('GET', `/api/equipment/${equipment.id}/batches`)
      .then(setBatchList)
      .catch((e) => setBatchList({ linked: true, batches: [], error: e instanceof Error ? e.message : String(e) }));
  }, [type, equipment.id]);
  // D-84: the active rooms of master data, for a move.
  const [rooms, setRooms] = useState<{ code: string; name: string }[]>([]);
  useEffect(() => {
    if (type === 'room_move') void api<{ code: string; name: string }[]>('GET', '/api/rooms').then(setRooms).catch(() => setRooms([]));
  }, [type]);
  // D-78: with TrueBatch Injectables linked, cycles for its batches are recorded there; this form is for the others.
  const [cyclesFrom, setCyclesFrom] = useState<string | null>(null);
  useEffect(() => {
    if (type !== 'steriliser_cycle') return;
    api<{ from: string | null }>('GET', '/api/cycles-link').then((r) => setCyclesFrom(r.from)).catch(() => setCyclesFrom(null));
  }, [type]);
  const linkedBatches = batchList?.linked && !batchTyped ? batchList.batches : null;
  const productLabels = products.filter(pickable).map((p) => `${p.code} · ${p.name}`);
  const chosen = linkedBatches?.find((b) => b.batchNumber === batch) ?? null;
  const typedListed = Boolean(batchList?.batches.some((b) => b.batchNumber.toLowerCase() === batch.trim().toLowerCase()));
  // LB-11: a new change over comes from the batch that used the item last, when the batch records list it.
  useEffect(() => {
    if (type !== 'change_over' || correcting || !lastBatch || !batchList?.linked) return;
    // LB-11 (fix round 4 Dec 2026): the item's last batch is picked whether or not the batch records' recent list has it.
    setData((d) => (d.fromBatch ? d : { ...d, fromBatch: lastBatch }));
  }, [batchList, lastBatch, type, correcting]);
  // LB-7 (fix round 4 Dec 2026): deviation numbers from DIVE and the agents / lots recorded before, offered in the boxes.
  const [picks, setPicks] = useState<Record<string, { value: string; label: string }[]>>({});
  const pickFields = Object.keys(EMPTY[type] ?? {}).filter((k) => PICK_FIELDS.includes(k));
  useEffect(() => {
    if (!pickFields.length) return;
    api<Record<string, { value: string; label: string }[]>>('GET', '/api/pick-lists').then(setPicks).catch(() => setPicks({}));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type]);
  const listFor = (k: string) => (picks[k]?.length ? `pick-${k}` : undefined);
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  // Voice-note drafts per field, with the text the field had before; signed on save (D-26).
  const [drafts, setDrafts] = useState<Record<string, VoiceDraft & { previous: string }>>({});
  const [needLateReason, setNeedLateReason] = useState(false);

  const signs = Boolean(correcting) || PERFORMER_SIGNS.has(type);
  // D-71: Recruitment not linked or not reachable: the performer states the training the settings ask for.
  const [trainedTyped, setTrainedTyped] = useState(false);
  const voiceDrafts = Object.entries(drafts);
  // The voice-note button, or the draft notice once a voice note filled the field.
  const voiceSlot = (k: string): ReactNode => {
    const d = drafts[k];
    if (d) {
      return (
        <div className="voice-draft" role="status">
          <strong>Draft from a voice note ({VOICE_LANGUAGE_LABEL[d.detectedLanguage ?? ''] ?? d.detectedLanguage ?? 'detected language'}).</strong>{' '}
          Read and correct the English text above; it becomes part of the entry only when you sign below.
          <div className="muted" lang={d.detectedLanguage ?? undefined}>You said: {d.transcript}</div>
          <button type="button" onClick={() => {
            setData({ ...data, [k]: d.previous });
            const { [k]: _gone, ...rest } = drafts;
            setDrafts(rest);
          }}>Discard voice note</button>
        </div>
      );
    }
    if (!voice?.enabled || !(voice.fields[type] ?? []).includes(k)) return null;
    return (
      <VoiceButton config={voice} equipmentId={equipment.id} logbookType={type} field={k}
        onDraft={(v) => {
          setData((current) => ({ ...current, [k]: v.translation }));
          setDrafts((current) => ({ ...current, [k]: { ...v, previous: String(data[k] ?? '') } }));
        }} />
    );
  };
  const openBreakdown = type === 'maintenance' && data.kind === 'breakdown' && !correcting && !completing && !repairEnded;
  // A correction keeps an open repair open (D-25).
  const showEnd = completing ? true : correcting ? Boolean(correcting.activityEnd) : HAS_END.has(type) && !openBreakdown;
  const set = (k: string, v: unknown) => setData({ ...data, [k]: v });
  const checklist = (data.checklist ?? {}) as Record<string, boolean>;
  // D-46: "clean, verify and record why": a cleaning that ends after the dirty hold ran out gives the reason.
  const isCleaning = type === 'equipment_cleaning' || type === 'area_cleaning';
  const cleaningLate = isCleaning && !correcting && dirtyUntil !== null && fromLocalInput(showEnd ? end : start).getTime() > new Date(dirtyUntil).getTime();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setProblems([]);
    if (correcting && !reason.trim()) return setProblems(['Give the reason for the correction.']);
    const body: Record<string, unknown> = {
      activityStart: fromLocalInput(start).toISOString(),
      // The server decides whether a reading is out of limits.
      data: type === 'maintenance' ? maintenancePayload(data, occurredLocal, storedOccurred) : type === 'pressure_reading'
        ? {
            point: data.point,
            // An empty field is sent as missing, never as 0; a decimal comma is accepted (review S6-3).
            value: String(data.value ?? '').trim() === '' ? null : Number(String(data.value).trim().replace(',', '.')),
            comment: data.comment,
            deviationRef: data.deviationRef,
          }
        : type === 'steriliser_test' ? sterileTestPayload(data, settings) : type === 'calibration' ? calibrationPayload(data) : data,
    };
    // Completing with the end left as offered means "now", to the second, as "End use" does (review S9).
    if (showEnd) body.activityEnd = completing && end === initialEnd ? serverNow().toISOString() : fromLocalInput(end).toISOString();
    if (type === 'equipment_use') Object.assign(body, { productId: productId || undefined, batch: batch || undefined });
    if (batchList?.linked && batchTyped && !completing) body.batchTyped = true;
    try {
      // LB-2 (fix round 3 Dec 2026): the save is checked first, without a signature, so what is missing is said before
      // the password window opens.
      if (signs && !correcting) {
        const checkBody = { ...body, check: true, ...(trainedTyped ? { trainedTyped: true } : {}),
          ...(voiceDrafts.length ? { voiceNotes: voiceDrafts.map(([field, d]) => ({ id: d.id, field, finalText: String(data[field] ?? ''), shownHash: d.shownHash })) } : {}) };
        if (completing) await api('POST', `/api/entries/${completing.id}/complete`, { activityEnd: body.activityEnd, data: body.data, lateReason: lateReason || undefined, check: true,
          trainedTyped: checkBody.trainedTyped, voiceNotes: checkBody.voiceNotes });
        else await api('POST', `/api/equipment/${equipment.id}/entries`, { ...checkBody, logbookType: type, lateReason: lateReason || undefined });
      }
      // One password entry at core covers both signatures of this save (performed / corrected, voice note confirmed).
      const proof = signs || voiceDrafts.length
        ? await getSignProof([...(signs ? [correcting ? 'corrected' : 'performed'] : []), ...(voiceDrafts.length ? ['voice_confirmed'] : [])])
        : '';
      if (signs) body.signature = { proof };
      if (signs && !correcting && trainedTyped) body.trainedTyped = true;
      if (voiceDrafts.length) {
        body.voiceNotes = voiceDrafts.map(([field, d]) => ({ id: d.id, field, finalText: String(data[field] ?? ''), shownHash: d.shownHash }));
        body.voiceSignature = { proof };
      }
      if (completing) {
        await api('POST', `/api/entries/${completing.id}/complete`, { activityEnd: body.activityEnd, data: body.data, signature: body.signature,
          voiceNotes: body.voiceNotes, voiceSignature: body.voiceSignature, lateReason: lateReason || undefined, trainedTyped: body.trainedTyped });
      } else if (correcting) {
        await api('POST', `/api/entries/${correcting.id}/correct`, { ...body, reason });
      } else {
        await api('POST', `/api/equipment/${equipment.id}/entries`, { ...body, logbookType: type, lateReason: lateReason || undefined });
      }
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'late_reason_required') setNeedLateReason(true);
      const msg: Record<string, string> = {
        wrong_credentials: 'Your password was not confirmed for this signature. Try again.',
        late_reason_required: 'This is a late entry: give the reason below.',
        future_time: 'A time cannot be in the future.',
        type_not_configured: 'This logbook type has no approved settings yet.',
        not_fit_for_use: 'This equipment is not fit for use:',
        in_use: 'The equipment is in use.',
        forbidden: correcting ? 'Only the person who made this entry, or a supervisor, may correct it. QA reviews and verifies but does not correct.' : 'You may not make this entry.',
        invalid_request: 'Some information is missing or not valid:',
        invalid_data: 'Some information is missing or not valid:',
        training_confirmation_required: 'Confirm your training below:',
        voice_signature_required: 'Sign to confirm the voice-note text.',
        voice_confirmation_required: 'Confirm the voice-note text with your signature first.',
        voice_check_failed: 'The voice note cannot be confirmed:',
      };
      setProblems(refusalLines(err, msg));
    }
  };

  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog wide" onSubmit={submit}>
        <h2>{completing ? 'Complete repair' : correcting ? 'Correct' : 'New'}: {TYPE_LABEL[type]} · {equipment.code}</h2>
        {settings.sopRef && <p className="muted">SOP {settings.sopRef}</p>}

        {cyclesFrom && <p className="reason" role="status">Only cycles not made for a batch (e.g. empty chamber, non-batch loads). A cycle for a batch is recorded in its batch record in {cyclesFrom} and shown in the history card read only.</p>}
        {batchList?.error && <p className="error" role="alert">{batchList.error}</p>}
        {(batchList?.notes ?? []).map((n) => <p key={n} className="reason" role="status">{n}</p>)}
        {(type === 'equipment_use' || type === 'change_over') && batchList?.linked && (
          <label className="check"><input type="checkbox" checked={batchTyped} onChange={(e) => setBatchTyped(e.target.checked)} />
            Batch not in the list: type it by hand (the entry is marked "Typed by hand")</label>
        )}
        {type === 'equipment_use' && batchList?.linked && batchTyped && batch.trim() && (
          // LB-10: a typed batch is told at once whether the batch records list it.
          <p className={typedListed ? 'error' : 'reason'} role="status">{typedListed
            ? `Batch ${batch.trim()} is in the batch records: untick "type it by hand" and choose it from the list.`
            : `Batch ${batch.trim()} is not in the batch records: it is saved as "Typed by hand", with the product you pick.`}</p>
        )}
        {type === 'equipment_use' && linkedBatches && (
          <>
            <BatchSelect label="Batch (from the batch records)" value={batch} onChange={setBatch} batches={linkedBatches} inProductionOnly
              product={linkedBatches.find((b) => b.batchNumber === lastBatch)?.productCode ?? null} />
            <p className="muted batch-product">Product: <strong>{chosen ? joinParts([chosen.productCode, chosen.productName]) || '—' : '—'}</strong>
              {chosen && joinParts([chosen.strength, chosen.status.replaceAll('_', ' ').toLowerCase()]).replace(/^(?=.)/, ' · ')}</p>
          </>
        )}
        {type === 'change_over' && linkedBatches && (
          <>
            {/* LB-11: the batches that used this item or its room, newest first; the last one is picked already. */}
            <BatchSelect label="From batch" value={String(data.fromBatch ?? '')} onChange={(v) => set('fromBatch', v)} usedOnly batches={linkedBatches} last={lastBatch} />
            <BatchSelect label="To batch" value={String(data.toBatch ?? '')} onChange={(v) => set('toBatch', v)} batches={linkedBatches} inProductionOnly
              product={linkedBatches.find((b) => b.batchNumber === data.fromBatch)?.productCode ?? null} />
          </>
        )}
        {type === 'change_over' && batchList?.linked && batchTyped && (
          <>
            {([['fromProduct', 'From product'], ['toProduct', 'To product']] as const).map(([k, label]) => (
              <label key={k}>
                {label} (from master data)
                <select value={String(data[k] ?? '')} onChange={(e) => set(k, e.target.value)}>
                  <option value="">Choose…</option>
                  {productLabels.map((l) => <option key={l} value={l}>{l}</option>)}
                </select>
              </label>
            ))}
            <label>From batch<input value={String(data.fromBatch ?? '')} onChange={(e) => set('fromBatch', e.target.value)} /></label>
            <label>To batch<input value={String(data.toBatch ?? '')} onChange={(e) => set('toBatch', e.target.value)} /></label>
          </>
        )}
        {type === 'equipment_use' && batchList && (!batchList.linked || batchTyped) && (
          <>
            <label htmlFor="entry-product">
              Product
              <select id="entry-product" value={productId} onChange={(e) => setProductId(e.target.value ? Number(e.target.value) : '')}>
                <option value="">Choose…</option>
                {products.filter((p) => pickable(p) || p.id === productId).map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
              </select>
            </label>
            <label htmlFor="entry-batch">Batch number<input id="entry-batch" value={batch} onChange={(e) => setBatch(e.target.value)} /></label>
          </>
        )}

        {completing && workOrder && (workOrder.workDone || workOrder.parts.length > 0) && (
          <p className="muted" role="status">Work done and parts filled from work order {workOrder.number} ({workOrder.status.replace('_', ' ')}).</p>
        )}
        {type === 'maintenance' ? (
          <MaintenanceFields data={data} set={set} setData={setData} equipment={equipment} occurredLocal={occurredLocal} setOccurredLocal={setOccurredLocal}
            reportedLocked={Boolean(completing)} start={start} setStart={setStart} end={end} setEnd={setEnd} showEnd={showEnd}
            newEntry={!correcting && !completing} repairEnded={repairEnded} setRepairEnded={setRepairEnded} voiceSlot={voiceSlot} picks={picks} />
        ) : (
          <>
            <label>{type === 'equipment_use' ? 'Start of use' : HAS_END.has(type) ? 'Start' : 'Date and time'}<input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} /></label>
            {showEnd && <label>End<input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} /></label>}
          </>
        )}

        {Object.entries(type === 'maintenance' ? {} : (OPTIONS[type] ?? {}))
          // D-83: a leak test against an approved limit: the server works out the result from the reading.
          .filter(([k]) => !(type === 'steriliser_test' && k === 'result' && data.test === 'leak' && settings.leakLimit)).map(([k, opts]) => (
          <label key={k}>
            {OPTION_LABEL[k] ?? k}
            <select value={String(data[k])} onChange={(e) => set(k, e.target.value)}>
              {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
        ))}
        {type === 'calibration' && (
          <>
            <label htmlFor="entry-next-due">Next due<input id="entry-next-due" type="date" value={String(data.nextDue ?? '').slice(0, 10)} onChange={(e) => { setNextDueTouched(true); set('nextDue', e.target.value); }} /></label>
            {calEvery && !correcting && <p className="muted">Filled from the calibration interval in master data: every {nDays(calEvery)}.</p>}
            <div className="row">
              <label>As found (error before adjustment){tol ? ` (${tol.unit})` : ''}<input inputMode="decimal" value={String(data.asFound ?? '')} onChange={(e) => set('asFound', e.target.value)} /></label>
              <label>As left (error after adjustment){tol ? ` (${tol.unit})` : ''}<input inputMode="decimal" value={String(data.asLeft ?? '')} onChange={(e) => set('asLeft', e.target.value)} /></label>
            </div>
            <p className="muted">{tol ? `Tolerance +/-${tol.value} ${tol.unit} (item details). Leave "as left" empty if nothing was adjusted.` : 'No calibration tolerance in the item\'s details: as found / as left can be recorded once it is set.'}</p>
            {tol && String(data.asFound ?? '').trim() !== '' && Math.abs(Number(String(data.asFound).replace(',', '.'))) > tol.value
              && <p className="reason">As found is outside the tolerance: give a comment and a deviation reference. Batches since the last good calibration will be listed for checking.</p>}
          </>
        )}
        {type === 'requalification' && <RequalificationFields data={data} setData={setData} equipment={equipment} />}
        {type === 'steriliser_test' && data.test === 'leak' && (
          <>
            <label>Leak rate{settings.leakLimit ? ` (${settings.leakLimit.unit})` : ''}
              <input inputMode="decimal" value={String(data.leakRate ?? '')} onChange={(e) => set('leakRate', e.target.value)} />
            </label>
            {settings.leakLimit
              ? <p className="muted">Limit: not more than {settings.leakLimit.max} {settings.leakLimit.unit} (approved settings). The result is worked out from the reading.</p>
              : (
                <label>Unit of the leak rate
                  <select value={String(data.leakUnit ?? '')} onChange={(e) => set('leakUnit', e.target.value || undefined)}>
                    <option value="">Choose…</option>
                    {LEAK_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                </label>
              )}
          </>
        )}
        {type === 'steriliser_test' && data.test === 'air_removal' && (
          <label>Test pack / sheet lot<input value={String(data.testPackLot ?? '')} onChange={(e) => set('testPackLot', e.target.value)} /></label>
        )}
        {type === 'room_move' && (
          <>
            <p className="muted">From room: <strong>{(correcting ? String(correcting.data.fromRoom ?? '') : equipment.location) || 'no room'}</strong></p>
            <label>To room (from master data)
              <select value={String(data.toRoom ?? '')} onChange={(e) => set('toRoom', e.target.value)}>
                <option value="">Choose the room…</option>
                {rooms.filter((r) => correcting || r.code !== (equipment.room ?? equipment.location)).map((r) => <option key={r.code} value={r.code}>{r.code} · {r.name}</option>)}
              </select>
            </label>
          </>
        )}
        {type === 'pressure_reading' && (
          <>
            <label>
              Pressure point
              <select value={String(data.point)} onChange={(e) => set('point', e.target.value)}>
                <option value="">Choose…</option>
                {settings.pressurePoints.map((p) => <option key={p.name} value={p.name}>{p.name} ({p.min}–{p.max} {p.unit})</option>)}
              </select>
            </label>
            <label>Reading (Pa)<input inputMode="decimal" value={String(data.value ?? '')} onChange={(e) => set('value', e.target.value)} /></label>
          </>
        )}
        {type === 'area_cleaning' && (
          <label className="check"><input type="checkbox" checked={Boolean(data.sporicidal)} onChange={(e) => set('sporicidal', e.target.checked)} />Sporicidal agent</label>
        )}
        {HAS_CHECKLIST.has(type) && settings.checklist.length > 0 && (
          <fieldset className="checklist">
            <legend>Checklist</legend>
            {settings.checklist.map((item) => (
              <label key={item} className="check">
                <input type="checkbox" checked={checklist[item] === true} onChange={(e) => set('checklist', { ...checklist, [item]: e.target.checked })} />
                {item}
              </label>
            ))}
          </fieldset>
        )}
        {(TEXT_FIELDS[type] ?? []).filter(([k]) => !(batchList?.linked && type === 'change_over' && ['fromProduct', 'fromBatch', 'toProduct', 'toBatch'].includes(k))).map(([k, label, long]) =>
          type === 'maintenance' && k === 'impactAssessment' && !equipment.sterile ? null : (
            <Fragment key={k}>
              <label>
                {label}
                {long ? <textarea value={String(data[k] ?? '')} onChange={(e) => set(k, e.target.value)} /> : <input value={String(data[k] ?? '')} onChange={(e) => set(k, e.target.value)} list={listFor(k)} />}
              </label>
              <PickList id={listFor(k)} choices={picks[k]} />
              {voiceSlot(k)}
            </Fragment>
          ),
        )}

        {(cleaningLate || (isCleaning && Boolean(data.delayReason))) && (
          <label>Why the cleaning is late (the dirty hold ran out){cleaningLate && ' (required)'}
            <textarea value={String(data.delayReason ?? '')} onChange={(e) => set('delayReason', e.target.value)} required={cleaningLate} />
          </label>
        )}
        {needLateReason && !correcting && (
          <label>Reason for late entry<input value={lateReason} onChange={(e) => setLateReason(e.target.value)} placeholder="e.g. transcribed from paper form no. …" /></label>
        )}
        {correcting && <label>Reason for correction (required)<input value={reason} onChange={(e) => setReason(e.target.value)} required /></label>}

        {signs && (
          <div className="signbox">
            <strong>Sign: {correcting ? 'Corrected' : 'Performed'}</strong>
            <p className="muted">Your electronic signature is the legally binding equivalent of your handwritten signature.</p>
            <p className="muted">“Sign and save” opens a small window where you enter your password again.</p>
          </div>
        )}
        {voiceDrafts.length > 0 && voice && (
          <div className="signbox">
            <strong>Sign: Voice note confirmed</strong>
            <p>“{voice.statement}”</p>
            <p className="muted">This covers the English text of: {voiceDrafts.map(([f]) => f).join(', ')}. The audio and the original-language transcript are kept with the entry.</p>
            <p className="muted">Signed with the same password entry as this save.</p>
          </div>
        )}

        {signs && !correcting && <TrainingLine logbookType={type} typed={trainedTyped} onTyped={setTrainedTyped} />}
        {problems.length > 0 && <ul className="error">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        <div className="actions">
          <button type="button" onClick={onCancel}>Cancel</button>
          <button className="primary" type="submit" disabled={Boolean(correcting) && !reason.trim()}>{signs || voiceDrafts.length ? 'Sign and save' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}


// Maintenance and breakdown fields (S9, D-25): the report (when it occurred, what failed), the repair
// times, and what was done and used.
function MaintenanceFields({
  data, set, setData, equipment, occurredLocal, setOccurredLocal, reportedLocked, start, setStart, end, setEnd, showEnd, newEntry, repairEnded, setRepairEnded, voiceSlot, picks = {},
}: {
  picks?: Record<string, { value: string; label: string }[]>;
  data: Data;
  set: (k: string, v: unknown) => void;
  setData: (d: Data) => void;
  equipment: Equipment;
  occurredLocal: string;
  setOccurredLocal: (v: string) => void;
  reportedLocked: boolean;
  start: string;
  setStart: (v: string) => void;
  end: string;
  setEnd: (v: string) => void;
  showEnd: boolean;
  newEntry: boolean;
  repairEnded: boolean;
  setRepairEnded: (v: boolean) => void;
  voiceSlot: (k: string) => ReactNode;
}) {
  const breakdown = data.kind === 'breakdown';
  const parts = (data.parts ?? []) as Part[];
  const setPart = (i: number, k: keyof Part, v: string) => set('parts', parts.map((p, j) => (j === i ? { ...p, [k]: v } : p)));
  const listFor = (k: string) => (picks[k]?.length ? `pick-${k}` : undefined);
  const text = (k: string, label: string, long = false, locked = false) => (
    <Fragment key={k}>
      <label>
        {label}
        {long
          ? <textarea value={String(data[k] ?? '')} onChange={(e) => set(k, e.target.value)} disabled={locked} />
          : <input value={String(data[k] ?? '')} onChange={(e) => set(k, e.target.value)} disabled={locked} list={locked ? undefined : listFor(k)} />}
      </label>
      {!locked && <PickList id={listFor(k)} choices={picks[k]} />}
      {!locked && voiceSlot(k)}
    </Fragment>
  );
  // Completing a repair: the report stays as reported (D-25).
  const locked = reportedLocked;
  return (
    <>
      <label>
        Type
        <select value={String(data.kind)} onChange={(e) => set('kind', e.target.value)} disabled={locked}>
          {OPTIONS.maintenance!.kind!.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </label>
      {breakdown && (
        <fieldset className="checklist">
          <legend>Breakdown report</legend>
          <label>Breakdown occurred at<input type="datetime-local" value={occurredLocal} onChange={(e) => setOccurredLocal(e.target.value)} disabled={locked} /></label>
          {text('reportedBy', 'Reported by', false, locked)}
          <label>
            Failure category
            <select value={String(data.failureCategory ?? '')} onChange={(e) => set('failureCategory', e.target.value)} disabled={locked}>
              <option value="">Choose…</option>
              {FAILURE_CATEGORIES.map((c) => <option key={c} value={c}>{FAILURE_CATEGORY_LABEL[c]}</option>)}
            </select>
          </label>
          {text('description', 'Failure / symptom', true, locked)}
        </fieldset>
      )}
      {!breakdown && text('description', 'What happened / what is planned', true)}
      <label>{breakdown ? 'Repair start' : 'Start'}<input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} disabled={locked} /></label>
      {breakdown && newEntry && (
        <label className="check"><input type="checkbox" checked={repairEnded} onChange={(e) => setRepairEnded(e.target.checked)} />Repair finished (untick to report an open breakdown)</label>
      )}
      {showEnd && <label>{breakdown ? 'Repair end' : 'End'}<input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} /></label>}
      {breakdown && text('rootCause', 'Root cause', true)}
      {text('workDone', 'Work done', true)}
      <fieldset className="checklist">
        <legend>Parts / spares used</legend>
        {parts.map((p, i) => (
          <div key={i} className="row part">
            <input aria-label={`Part ${i + 1} name`} placeholder="Part name" value={p.name} onChange={(e) => setPart(i, 'name', e.target.value)} />
            <input aria-label={`Part ${i + 1} number`} placeholder="Part number" value={p.partNumber} onChange={(e) => setPart(i, 'partNumber', e.target.value)} />
            <input aria-label={`Part ${i + 1} quantity`} placeholder="Qty" inputMode="decimal" value={String(p.quantity)} onChange={(e) => setPart(i, 'quantity', e.target.value)} />
            <input aria-label={`Part ${i + 1} lot or serial`} placeholder="Lot / serial" value={p.lotSerial} onChange={(e) => setPart(i, 'lotSerial', e.target.value)} />
            <button type="button" onClick={() => set('parts', parts.filter((_, j) => j !== i))}>Remove</button>
          </div>
        ))}
        <div className="row">
          <button type="button" onClick={() => setData({ ...data, partsNone: false, parts: [...parts, { name: '', partNumber: '', quantity: '1', lotSerial: '' }] })}>+ Add part</button>
          <label className="check"><input type="checkbox" checked={Boolean(data.partsNone)} onChange={(e) => set('partsNone', e.target.checked)} />No parts used</label>
        </div>
      </fieldset>
      {text('toolsUsed', 'Tools, consumables or lubricants used')}
      <label>
        Done by
        <select value={String(data.doneBy ?? '')} onChange={(e) => set('doneBy', e.target.value)}>
          <option value="">Choose…</option>
          <option value="in_house">In-house</option>
          <option value="vendor">External vendor</option>
        </select>
      </label>
      {data.doneBy === 'vendor' && <>{text('vendorName', 'Vendor name')}{text('serviceReportRef', 'Service report reference')}</>}
      {/* Work orders are raised in the Logbook now; a reference typed earlier stays visible. */}
      {Boolean(data.workOrderRef) && text('workOrderRef', 'Work order reference (typed earlier)')}
      {text('deviationRef', 'Deviation reference')}
      {text('postRepairChecks', 'Post-repair checks done (e.g. test run)', true)}
      {equipment.kind !== 'area' && (
        <label className="check"><input type="checkbox" checked={Boolean(data.recalibrationNeeded)} onChange={(e) => set('recalibrationNeeded', e.target.checked)} />Re-calibration needed before use</label>
      )}
      {equipment.sterile && text('impactAssessment', 'Impact assessment (sterile equipment)', true)}
    </>
  );
}

// Owner 2026-11-12: a requalification is pulled from the item's approved protocol in the Qualification system (stage,
// result and next due date filled in, read only), or written by hand, e.g. done by a vendor outside it.
interface QualProtocol { number: string; stage: string; step: string; reportOutcome: string | null; nextReviewDueDecided: string | null; reportApprovedAt: string | null }
function RequalificationFields({ data, setData, equipment }: { data: Data; setData: (d: Data) => void; equipment: Equipment }) {
  const [list, setList] = useState<{ linked: boolean; protocols: QualProtocol[]; error?: string } | null>(null);
  useEffect(() => {
    // D-70: while the Qualification link is down a requalification waits for it (the server refuses it).
    void api<{ linked: boolean; protocols: QualProtocol[] }>('GET', `/api/equipment/${equipment.id}/protocols`)
      .then(setList, (e: unknown) => setList({ linked: false, protocols: [], error: e instanceof Error ? e.message : String(e) }));
  }, [equipment.id]);
  const approved = (list?.protocols ?? []).filter((p) => p.reportApprovedAt && p.reportOutcome);
  const set = (patch: Data) => setData({ ...data, ...patch });
  const pick = (number: string) => {
    const p = approved.find((x) => x.number === number);
    set({ protocolNumber: number, stage: p?.stage ?? '', outcome: p?.reportOutcome ?? 'pass', nextDue: p?.nextReviewDueDecided ?? '', reportRef: number });
  };
  return (
    <>
      <fieldset className="checklist">
        <legend>Source</legend>
        <label className="check"><input type="radio" checked={data.source === 'protocol'} disabled={!list?.linked} onChange={() => set({ source: 'protocol' })} />From a protocol in EQUIP</label>
        <label className="check"><input type="radio" checked={data.source === 'manual'} onChange={() => set({ source: 'manual', protocolNumber: '' })} />Written by hand (e.g. done by a vendor)</label>
        {list?.error && <p className="error" role="alert">{list.error}</p>}
        {list && !list.linked && !list.error && <p className="muted">EQUIP is not linked: write the requalification by hand.</p>}
      </fieldset>
      {data.source === 'protocol' ? (
        <>
          <label>Protocol
            <select value={String(data.protocolNumber ?? '')} onChange={(e) => pick(e.target.value)}>
              <option value="">Choose the protocol…</option>
              {approved.map((p) => <option key={p.number} value={p.number}>{p.number} · {STAGE_LABEL[p.stage] ?? p.stage} · {OUTCOME_LABEL[p.reportOutcome ?? ''] ?? p.reportOutcome}</option>)}
            </select>
          </label>
          {approved.length === 0 && list?.linked && <p className="muted">No protocol of {equipment.code} has an approved report yet.</p>}
          {data.protocolNumber ? (
            <dl className="fields pulled">
              <div><dt>Stage</dt><dd>{STAGE_LABEL[String(data.stage)] ?? String(data.stage)}</dd></div>
              <div><dt>Result</dt><dd>{OUTCOME_LABEL[String(data.outcome)] ?? String(data.outcome)}</dd></div>
              <div><dt>Next requalification due</dt><dd>{plantDay(String(data.nextDue || ''))}</dd></div>
            </dl>
          ) : null}
        </>
      ) : (
        <>
          <label>Done by
            <select value={String(data.doneBy)} onChange={(e) => set({ doneBy: e.target.value })}>
              <option value="in_house">In-house</option><option value="vendor">External vendor</option>
            </select>
          </label>
          {data.doneBy === 'vendor' && <label>Vendor name<input value={String(data.vendorName ?? '')} onChange={(e) => set({ vendorName: e.target.value })} /></label>}
          <label>Requalification report number<input value={String(data.reportRef ?? '')} onChange={(e) => set({ reportRef: e.target.value })} /></label>
          <label>Stage<input value={String(data.stage ?? '')} onChange={(e) => set({ stage: e.target.value })} placeholder="e.g. PQ, IQ/OQ" /></label>
          <label>Result
            <select value={String(data.outcome)} onChange={(e) => set({ outcome: e.target.value })}>
              {Object.entries(OUTCOME_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label>Next requalification due<input type="date" value={String(data.nextDue ?? '')} onChange={(e) => set({ nextDue: e.target.value })} /></label>
        </>
      )}
    </>
  );
}

// Owner 2026-11-12: a batch is chosen from the batch records; batches using this item come first.
// LB-11 (fix round 4 Dec 2026): then the batches of `product` (the product the item ran last), then the others, each
// group newest first; `last` (the batch that used the item last) heads the list even when it is older than the list.
export function batchGroups(batches: BatchChoice[], o: { inProductionOnly?: boolean; usedOnly?: boolean; product?: string | null; last?: string | null; value?: string } = {}) {
  const newest = (a: BatchChoice, b: BatchChoice) => (b.issuedAt ?? '').localeCompare(a.issuedAt ?? '') || b.batchNumber.localeCompare(a.batchNumber);
  const shown = batches.filter((b) => (!o.inProductionOnly || b.inProduction) && (!o.usedOnly || b.onThisItem || b.batchNumber === o.last)).sort(newest);
  const last = o.last ? shown.find((b) => b.batchNumber === o.last) ?? null : null;
  const rest = shown.filter((b) => b !== last);
  const groups: { title: string; list: BatchChoice[] }[] = [
    { title: 'Last batch on this item', list: last ? [last] : [] },
    { title: 'Batches using this item', list: rest.filter((b) => b.onThisItem) },
    { title: o.product ? `Other batches of ${o.product}` : '', list: o.product ? rest.filter((b) => !b.onThisItem && b.productCode === o.product) : [] },
    { title: o.inProductionOnly ? 'Other batches in production' : 'Other batches', list: rest.filter((b) => !b.onThisItem && (!o.product || b.productCode !== o.product)) },
  ].filter((g) => g.list.length);
  // A value not in the list (e.g. the last batch, older than the list) stays choosable.
  const extra = o.value && !shown.some((b) => b.batchNumber === o.value) ? o.value : null;
  return { shown, groups, extra };
}

export function BatchSelect({ label, value, onChange, batches, inProductionOnly = false, usedOnly = false, product = null, last = null }: {
  label: string; value: string; onChange: (v: string) => void; batches: BatchChoice[]; inProductionOnly?: boolean;
  // LB-11: only the batches that used this item or its room (the batch a change over comes from).
  usedOnly?: boolean;
  product?: string | null;
  last?: string | null;
}) {
  const { shown, groups, extra } = batchGroups(batches, { inProductionOnly, usedOnly, product, last, value });
  const text = (b: BatchChoice) => joinParts([b.batchNumber, [b.productCode, b.strength].filter(Boolean).join(' '), b.status.replaceAll('_', ' ').toLowerCase()])
    + (b.productId === null ? ' (product not in master data)' : '');
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{shown.length || extra ? 'Choose the batch…' : usedOnly ? 'No batch has used this item in the batch records' : 'No batch in production in the batch records'}</option>
        {extra && <option value={extra}>{extra}{extra === last ? ' (last batch on this item)' : ''}</option>}
        {groups.map((g) => (
          <optgroup key={g.title} label={g.title}>{g.list.map((b) => <option key={b.batchNumber} value={b.batchNumber} disabled={b.productId === null && inProductionOnly}>{text(b)}</option>)}</optgroup>
        ))}
      </select>
    </label>
  );
}

// LB-7 (fix round 4 Dec 2026): the boxes that offer values from DIVE or from earlier entries; typing stays allowed.
export const PICK_FIELDS = ['deviationRef', 'agent', 'disinfectantLot'];
function PickList({ id, choices }: { id: string | undefined; choices: { value: string; label: string }[] | undefined }) {
  if (!id || !choices?.length) return null;
  return <datalist id={id}>{choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</datalist>;
}

// LB-7: a plain day (YYYY-MM-DD) plus whole days.
export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Pull, don't type (fix round 3 Dec 2026, LB-7): what a new entry starts with: a breakdown reported by the person signed in,
// a room's cleaning agent and disinfectant lot as at its last cleaning (changed only when they change).
export function pulled(type: string, data: Data, { me, lastEntry }: { me?: Pick<Me, 'fullName'>; lastEntry?: Pick<Entry, 'data'>; lastBatch?: string | null }): Data {
  const out: Data = {};
  if (type === 'maintenance' && data.kind === 'breakdown' && me && !data.reportedBy) out.reportedBy = me.fullName;
  if (type === 'area_cleaning' && lastEntry) {
    for (const k of ['agent', 'disinfectantLot']) if (!data[k] && lastEntry.data[k]) out[k] = lastEntry.data[k];
    if (!data.sporicidal && lastEntry.data.sporicidal) out.sporicidal = lastEntry.data.sporicidal;
  }
  return out;
}

// LB-8: completing a repair takes the work done and the parts from the breakdown's work order (fields still empty only).
export function fromWorkOrder(data: Data, wo?: Pick<WorkOrder, 'status' | 'workDone' | 'parts'>): Data {
  if (!wo) return {};
  const out: Data = {};
  if (!String(data.workDone ?? '').trim() && wo.workDone) out.workDone = wo.workDone;
  const parts = (data.parts ?? []) as Part[];
  if (!parts.length && !data.partsNone) {
    if (wo.parts.length) out.parts = wo.parts.map((p) => ({ name: p.name, partNumber: p.partNumber ?? '', quantity: String(p.quantity), lotSerial: '' }));
    else if (wo.status === 'done' || wo.status === 'closed') out.partsNone = true;
  }
  if (!data.doneBy && (wo.status === 'done' || wo.status === 'closed')) out.doneBy = 'in_house';
  return out;
}
