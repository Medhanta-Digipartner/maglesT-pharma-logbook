import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, nDays, useOf, UNSIGNED_OLDER, unsignedOlder, cleaningText, daysLeft, joinParts, type Due, can, ApiError, MEANING_LABEL, plantDay, plantTime, TYPE_LABEL, VOICE_LANGUAGE_LABEL, type VoiceConfig, type Entry, type Equipment, type EquipmentStatus, type LogbookTypeInfo, type Me, type Product, type Settings } from '../api.js';
import { SignDialog } from '../components/SignDialog.js';
import { ReasonDialog } from '../components/ReasonDialog.js';
import { StatusChip } from '../components/StatusChip.js';
import { Help } from '../components/Help.js';
import { MACHINE_HELP, stateHelp, TIMELINE_HELP } from '../help.js';
import { EntryForm } from './EntryForm.js';
import { HistoryCard } from './HistoryCard.js';
import { VoiceNoteDialog } from '../components/VoiceNote.js';
import { AdviceDialog } from '../components/AdviceDialog.js';
import { SnapshotDialog } from '../components/Snapshot.js';
import { CalibrationPanel } from '../components/Calibration.js';
import { Fields } from '../fields.js';
import { Reservations } from '../components/Reservations.js';
import { RaiseDialog, WorkOrderPage, WorkOrdersTab, type WorkOrder } from './WorkOrders.js';
import { MachineCondition } from './Maintenance.js';
import { inSelection, LogbookFilter, rememberSelection, rememberedSelection } from '../components/LogbookFilter.js';
import { QrLabelDialog } from '../components/QrLabel.js';
import type { Selection } from '../../../shared/taxonomy.js';
import { serverNow } from '../clock.js';
import { CalibrationCard, DetailsCard, healthCards, HealthRow, heroState, LatestCard, MachineHealthCard, SchedulesCard, SectionHead, SignatureList, Timeline } from './MachineView.js';
import { toast, useSlidingTab } from '../motion.js';
import { ItemFigure } from '../assets/figures/Figure.js';
import { CleaningTimeBars, hasCleaningCycle, MachineCycle } from '../components/Diagrams.js';

const CORE_TYPES = ['equipment_use', 'equipment_cleaning', 'change_over', 'maintenance', 'calibration', 'requalification', 'area_cleaning', 'general_log',
  'steriliser_cycle', 'steriliser_test', 'glove_integrity', 'pressure_reading', 'room_move'];
// Owner 2026-11-12 (slide 3): one "New entry" with an Activity dropdown. Breakdown and preventive maintenance are both
// the maintenance logbook, opened with the kind chosen.
const ACTIVITIES: { key: string; label: string; type: string; preset?: Record<string, unknown> }[] = [
  { key: 'operation', label: 'Operation (use)', type: 'equipment_use' },
  { key: 'cleaning', label: 'Cleaning', type: 'equipment_cleaning' },
  { key: 'area_cleaning', label: 'Cleaning', type: 'area_cleaning' },
  { key: 'change_over', label: 'Change over', type: 'change_over' },
  { key: 'breakdown', label: 'Breakdown', type: 'maintenance', preset: { kind: 'breakdown' } },
  { key: 'pm', label: 'Preventive maintenance', type: 'maintenance', preset: { kind: 'preventive' } },
  { key: 'calibration', label: 'Calibration', type: 'calibration' },
  { key: 'requalification', label: 'Requalification', type: 'requalification' },
  { key: 'others', label: 'Others (general log)', type: 'general_log' },
  { key: 'steriliser_cycle', label: 'Sterilisation cycle', type: 'steriliser_cycle' },
  { key: 'steriliser_test', label: 'Steriliser test (leak, air removal)', type: 'steriliser_test' },
  { key: 'glove_integrity', label: 'Glove integrity', type: 'glove_integrity' },
  { key: 'pressure_reading', label: 'Pressure reading', type: 'pressure_reading' },
  // D-84: a move to another room (reason and e-signature).
  { key: 'room_move', label: 'Move to another room', type: 'room_move' },
];
type View = 'overview' | 'log' | 'predictive' | 'details' | 'history' | 'reservations' | 'workorders';
const VIEWS: { key: View; label: string }[] = [
  { key: 'overview', label: 'Overview' }, { key: 'log', label: 'What happened' }, { key: 'predictive', label: 'Predictive' }, { key: 'details', label: 'Details' },
  { key: 'history', label: 'History card' }, { key: 'reservations', label: 'Reservations' }, { key: 'workorders', label: 'Work orders' },
];
// A link (#open=<id>&tab=<tab>) names the tab; read once at start, before the app tidies the URL.
const INITIAL_TAB = typeof window === 'undefined' ? undefined : /(?:^#|&)tab=(\w+)/.exec(window.location.hash)?.[1];
const STERILE_TYPES = new Set(['steriliser_cycle', 'steriliser_test', 'glove_integrity', 'pressure_reading']);
const APPLIES: Record<string, Equipment['kind'][]> = {
  equipment_use: ['equipment', 'instrument', 'area'],
  equipment_cleaning: ['equipment', 'instrument'],
  maintenance: ['equipment', 'instrument', 'area'],
  change_over: ['equipment', 'instrument', 'area'],
  requalification: ['equipment', 'instrument', 'area'],
  calibration: ['equipment', 'instrument'],
  area_cleaning: ['area'],
  general_log: ['equipment', 'instrument', 'area'],
  steriliser_cycle: ['equipment'],
  steriliser_test: ['equipment'],
  glove_integrity: ['equipment'],
  pressure_reading: ['area'],
  room_move: ['equipment', 'instrument'],
};

// What can be recorded on an item: the types switched on for it (approved settings in force, the item's kind, sterile
// types only on sterile items) and, of those, only what this person's codes record (S11). The Logbook page and the
// phone Entries screen (D-109) both use this one rule.
export function entryChoices(equipment: Pick<Equipment, 'kind' | 'sterile'>, types: LogbookTypeInfo[]) {
  const inForce = new Map<string, Settings>();
  for (const t of types) {
    const v = t.versions.find((x) => x.status === 'in force');
    if (v?.settings.enabled) inForce.set(t.key, v.settings);
  }
  const switchedOn = CORE_TYPES.filter((k) => APPLIES[k]!.includes(equipment.kind) && inForce.has(k) && (!STERILE_TYPES.has(k) || equipment.sterile));
  const mayRecord = (k: string) => types.find((t) => t.key === k)?.mayRecord ?? false;
  const available = switchedOn.filter(mayRecord);
  const activities = ACTIVITIES.filter((a) => available.includes(a.type));
  return { inForce, switchedOn, mayRecord, activities };
}

// Equipment list, then one equipment item's logbook (FRS screen 2).
export function EquipmentPage({ me, openId }: { me: Me; openId?: number }) {
  const [items, setItems] = useState<Equipment[]>([]);
  const [filter, setFilter] = useState('');
  // D-42: the classification chosen on the page (kind → dosage form → process → step), remembered in the URL hash.
  const [selection, setSelection] = useState<Selection>(rememberedSelection);
  useEffect(() => rememberSelection(selection), [selection]);
  const [selected, setSelected] = useState<number | undefined>(openId);
  const [statuses, setStatuses] = useState<EquipmentStatus[] | null>(null);
  // D-91: the items whose QR labels are being printed (the filtered list), or null when the dialog is closed.
  const [labels, setLabels] = useState<Equipment[] | null>(null);
  useEffect(() => {
    void api<Equipment[]>('GET', '/api/equipment').then(setItems);
    void api<EquipmentStatus[]>('GET', '/api/equipment/status').then(setStatuses);
  }, [selected]);
  useEffect(() => setSelected(openId), [openId]);

  // Owner 2026-11-14 (speed): statuses by id, and the cards drawn 60 at a time.
  const [limit, setLimit] = useState(60);
  useEffect(() => setLimit(60), [selection, filter]);
  const byId = useMemo(() => new Map((statuses ?? []).map((x) => [x.equipmentId, x])), [statuses]);
  const eq = items.find((i) => i.id === selected);
  if (eq) return <Logbook me={me} equipment={eq} onBack={() => setSelected(undefined)} />;

  const active = items.filter((i) => i.active);
  const chosen = inSelection(active, selection);
  const shown = chosen.filter((i) => `${i.code} ${i.name} ${i.location} ${i.type ?? ''}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <>
      <h1>Equipment and areas</h1>
      <LogbookFilter items={active} value={selection} onChange={setSelection} />
      <input className="search" placeholder="Search by ID, name or location" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Search by ID, name or location" />
      <div className="row between">
        <p className="muted">{shown.length} of {active.length} logbooks{chosen.length !== active.length ? ` (${chosen.length} in the selection)` : ''}</p>
        {shown.length > 0 && <button className="button" onClick={() => setLabels(shown)}>Print QR labels ({shown.length})</button>}
      </div>
      {labels && <QrLabelDialog items={labels.map((i) => ({ code: i.code, name: i.name, qrUrl: i.qrUrl }))} onClose={() => setLabels(null)} />}
      {statuses === null && <p className="muted">Loading status…</p>}
      {/* Plant Logbook check 15 Dec 2026: an empty result says so (it showed nothing at all). */}
      {items.length > 0 && shown.length === 0 && (
        <p className="empty-note">{filter ? `No logbook matches “${filter}”${chosen.length !== active.length ? ' in this selection' : ''}. Check the spelling or clear the search.` : 'No logbook in this selection.'}</p>
      )}
      <div className="tiles">
        {shown.slice(0, limit).map((i) => (
          <button key={i.id} className={`tile with-fig state-${byId.get(i.id)?.state ?? 'loading'}`} onClick={() => setSelected(i.id)}>
            <span className="tile-fig" aria-hidden="true"><ItemFigure equipment={i} /></span>
            <span className="tile-text">
              <strong>{i.code} <StatusChip status={byId.get(i.id)} hours={{ dirty: i.dirtyHoldHours, clean: i.cleanHoldHours }} /></strong>
              <span>{i.name}</span>
              <span className="muted">{i.location}{i.type ? `${i.location ? ' · ' : ''}${i.type}` : ''}</span>
            </span>
          </button>
        ))}
      </div>
      {shown.length > limit && <p className="show-more"><button onClick={() => setLimit(limit + 120)}>Show more ({shown.length - limit} more)</button></p>}
    </>
  );
}

function Logbook({ me, equipment, onBack }: { me: Me; equipment: Equipment; onBack: () => void }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [types, setTypes] = useState<LogbookTypeInfo[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [form, setForm] = useState<{ type: string; correcting?: Entry; completing?: Entry; preset?: Record<string, unknown> } | null>(null);
  const [activity, setActivity] = useState('');
  // LEAD redesign (owner, 17 Dec 2026): the item's content in tabs under the hero and health cards; the open tab is kept in the
  // URL (#open=<id>&tab=<tab>), so a link or a reload opens it.
  const [tab, setTabState] = useState<View>(() => (VIEWS.some((v) => v.key === INITIAL_TAB) ? INITIAL_TAB as View : 'overview'));
  const setTab = (v: View) => {
    setTabState(v);
    try { window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#open=${equipment.id}&tab=${v}`); } catch { /* ignore */ }
  };
  const tabsRef = useSlidingTab(tab);
  const [woOpen, setWoOpen] = useState<number | null>(null);
  // D-106: the Predictive calibration tab where calibration applies: an instrument, an item calibrated on a schedule, or one
  // with calibrations or calibration watches (or machine tags a site engineer may watch).
  const [calData, setCalData] = useState(false);
  const calKnown = equipment.kind === 'instrument' || equipment.needsCalibration || !!equipment.calibrationFrequencyDays;
  useEffect(() => {
    if (calKnown || equipment.kind === 'area') return;
    void api<{ calibrations: unknown[]; watches: unknown[]; tags: unknown[]; maySetUp: boolean }>('GET', `/api/calibration/${equipment.id}`)
      .then((r) => setCalData(r.calibrations.length > 0 || r.watches.length > 0 || (r.maySetUp && r.tags.length > 0)), () => {});
  }, [equipment.id, calKnown, equipment.kind]);
  const calApplies = equipment.kind !== 'area' && (calKnown || calData);
  const predictiveApplies = equipment.kind !== 'area' || calApplies;
  const [wos, setWos] = useState<WorkOrder[]>([]);
  const [raisingFor, setRaisingFor] = useState<Entry | null>(null);
  const [verifying, setVerifying] = useState<Entry | null>(null);
  const [releasing, setReleasing] = useState<Entry | null>(null);
  const [status, setStatus] = useState<EquipmentStatus | null>(null);
  const [history, setHistory] = useState<Entry[] | null>(null);
  const [voice, setVoice] = useState<VoiceConfig | undefined>(undefined);
  const [listening, setListening] = useState<number | null>(null);
  const [advising, setAdvising] = useState<number | null>(null);
  const [snapping, setSnapping] = useState<number | null>(null);
  // D-91: show this item's QR label for printing.
  const [showLabel, setShowLabel] = useState(false);
  useEffect(() => {
    void api<VoiceConfig>('GET', '/api/voice-notes/config').then(setVoice).catch(() => setVoice(undefined));
  }, []);
  const [error, setError] = useState('');
  const [ending, setEnding] = useState<Entry | null>(null);
  // LB-1: a change over is ended with the performer's signature; checked first, so nothing is refused after the password.
  const [endingCo, setEndingCo] = useState<{ entry: Entry; at: string; lateReason?: string } | null>(null);
  const [coLate, setCoLate] = useState<{ entry: Entry; at: string } | null>(null);

  const load = async () => {
    setEntries(await api<Entry[]>('GET', `/api/equipment/${equipment.id}/entries`));
    setStatus(await api<EquipmentStatus>('GET', `/api/equipment/${equipment.id}/status`));
    setWos((await api<{ items: WorkOrder[] }>('GET', `/api/workorders?equipmentId=${equipment.id}`)).items);
  };
  useEffect(() => {
    void load();
    void api<LogbookTypeInfo[]>('GET', '/api/logbook-types').then(setTypes);
    void api<Product[]>('GET', '/api/products').then(setProducts);
  }, [equipment.id]);

  const { inForce, switchedOn, mayRecord, activities } = useMemo(() => entryChoices(equipment, types), [equipment, types]);
  const productName = (id: number | null) => { const p = products.find((x) => x.id === id); return p ? `${p.code} · ${p.name}` : ''; };
  const isVerifier = can(me, 'entry.verify');

  // Ends a use (D-49: with its reason, from its dialog, which shows a refusal) or a change over (at once).
  const complete = async (e: Entry, endReason?: string) => {
    setError('');
    const body = { activityEnd: serverNow().toISOString(), ...(endReason ? { endReason } : {}) };
    try {
      await api('POST', `/api/entries/${e.id}/complete`, body);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'late_reason_required')) throw err;
      setLate({ entry: e, endReason });
    }
  };
  const [late, setLate] = useState<{ entry: Entry; endReason?: string } | null>(null);
  const endLate = async (reason: string) => {
    if (!late) return;
    const body = { activityEnd: serverNow().toISOString(), ...(late.endReason ? { endReason: late.endReason } : {}), lateReason: reason };
    try { await api('POST', `/api/entries/${late.entry.id}/complete`, body); } catch (err) { throw new Error(err instanceof ApiError && err.problems.length ? err.problems.join(' ') : (err as Error).message); }
    setLate(null);
    await load();
  };
  const endChangeOver = async (e: Entry, lateReason?: string, at = serverNow().toISOString()) => {
    setError('');
    try {
      await api('POST', `/api/entries/${e.id}/complete`, { activityEnd: at, check: true, ...(lateReason ? { lateReason } : {}) });
      setEndingCo({ entry: e, at, lateReason });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'late_reason_required' && !lateReason) setCoLate({ entry: e, at });
      else setError(err instanceof ApiError && err.problems.length ? err.problems.join(' ') : (err as Error).message);
    }
  };
  // LB-9: a release that would be refused (work order not closed, own repair) says so before the password window.
  const startRelease = async (e: Entry) => {
    setError('');
    try {
      await api('POST', `/api/entries/${e.id}/release?check=1`, {});
      setReleasing(e);
    } catch (err) {
      setError(err instanceof ApiError && err.problems.length ? err.problems.join(' ') : (err as Error).message);
    }
  };
  const endUse = async (e: Entry, endReason: string) => {
    await complete(e, endReason);
    setEnding(null);
    toast('Use ended');
    await load();
  };

  // LEAD redesign (owner, 17 Dec 2026): the item page as the approved mock-up. The buttons each entry offers are the old
  // table's, with the same rules; the details keep every field, signature, voice note and correction.
  const entryActions = (e: Entry) => {
    const breakdown = e.logbookType === 'maintenance' && e.data.kind === 'breakdown';
    const wo = breakdown ? wos.find((w) => w.entryId === e.entryId) : undefined;
    const buttons = [
      e.inProgress && e.logbookType === 'equipment_use' && <Help key="end" text={TIMELINE_HELP.endUse}><button onClick={() => setEnding(e)}>End use</button></Help>,
      e.inProgress && e.logbookType === 'change_over' && mayRecord('change_over') && <button key="endco" onClick={() => void endChangeOver(e)}>End change over</button>,
      e.inProgress && e.logbookType === 'maintenance' && mayRecord('maintenance') && <button key="repair" onClick={() => setForm({ type: 'maintenance', completing: e })}>Complete repair</button>,
      e.awaitingVerification && isVerifier && !e.inProgress && <Help key="verify" text={TIMELINE_HELP.verify}><button className="primary" onClick={() => setVerifying(e)}>Verify</button></Help>,
      breakdown && can(me, 'breakdown.release') && e.signatures.some((g) => g.meaning === 'verified') && !e.signatures.some((g) => g.meaning === 'released') &&
        <button key="release" className="primary" onClick={() => void startRelease(e)}>Release to service</button>,
      breakdown && <button key="snap" onClick={() => setSnapping(e.id)}>📈 Machine readings</button>,
      breakdown && can(me, 'advice.ask') && inForce.has('breakdown_advice') && <button key="advice" onClick={() => setAdvising(e.id)}>💡 Suggest from history</button>,
      breakdown && can(me, 'workorder.raise') && (wo
        ? <button key="wo" onClick={() => { setWoOpen(wo.id); setTab('workorders'); }}>Work order {wo.number}</button>
        : <button key="wo" onClick={() => setRaisingFor(e)}>Raise work order</button>),
      e.mayCorrect && !e.inProgress && <Help key="correct" text={TIMELINE_HELP.correct}><button onClick={() => setForm({ type: e.logbookType, correcting: e })}>Correct</button></Help>,
      e.version > 1 && <Help key="history" text={TIMELINE_HELP.history}><button onClick={async () => setHistory(await api<Entry[]>('GET', `/api/entries/${e.id}/versions`))}>History</button></Help>,
    ].filter(Boolean);
    return buttons.length ? <>{buttons}</> : null;
  };
  const entryDetails = (e: Entry) => (
    <div className="tl-details">
      <p className="muted small">{TYPE_LABEL[e.logbookType]} · {plantTime(e.activityStart)}{e.activityEnd && e.activityEnd !== e.activityStart && <> to {plantTime(e.activityEnd)}</>}
        {' · '}entered by {e.enteredBy}, {plantTime(e.enteredAt)} · version {e.version}</p>
      {e.batch && <p className="small">{joinParts([productName(e.productId), `batch ${e.batch}`])}</p>}
      <Summary e={e} full products={products} />
      <VoiceLinks e={e} onOpen={setListening} />
      {e.late && <p className="small">Late because: {e.lateReason}</p>}
      {e.change === 'corrected' && <p className="muted small">Corrected (version {e.version}): {e.correctionReason}</p>}
      <SignatureList e={e} />
      {unsignedOlder(e) && <p className="muted small">{UNSIGNED_OLDER}</p>}
    </div>
  );
  const breakdownActivity = activities.find((a) => a.key === 'breakdown');
  const hero = status ? heroState(status) : null;
  const lastBatchText = lastBatch(status, entries);
  const lastUse = entries.filter((x) => x.logbookType === 'equipment_use' && x.productId).sort((a, b) => b.activityStart.localeCompare(a.activityStart))[0];
  const placeLine = joinParts([equipment.type, status?.room ?? equipment.location, equipment.sterile ? 'Sterile' : '', equipment.classified ? 'Classified room' : '',
    equipment.grade ? `Grade ${equipment.grade}` : '']);

  return (
    <div className="mp">
      <nav className="mp-crumb" aria-label="Back"><button className="link dark" onClick={onBack}>← All equipment</button>{equipment.location && <span> · {equipment.location}</span>}</nav>
      {showLabel && <QrLabelDialog items={[{ code: equipment.code, name: equipment.name, qrUrl: equipment.qrUrl }]} onClose={() => setShowLabel(false)} />}
      <section className="mp-hero" aria-label="Item">
        <div className="mp-icon"><ItemFigure equipment={equipment} idle /></div>
        <div className="mp-title">
          <h1><span className="mp-code">{equipment.code}</span> {equipment.name}{!equipment.active && <> <span className="chip chip-bad">Retired</span></>}</h1>
          {placeLine && <p className="mp-place">{placeLine}</p>}
        </div>
        <div className="mp-right">
          <div className="mp-state statusbar">
            {hero && status && <>
              <Help text={stateHelp(status.state, { dirty: equipment.dirtyHoldHours, clean: equipment.cleanHoldHours }) || MACHINE_HELP.hero}><span className={`mp-big tone-${hero.tone}`}><i aria-hidden="true" />{hero.text}</span></Help>
              {hero.until && <span className="mp-until">{hero.until}</span>}
              {!status.inUse && status.lastTrueBatchUse && <span className="mp-until">Last used by {useOf(status.lastTrueBatchUse.source)} {status.lastTrueBatchUse.batch} in {status.lastTrueBatchUse.source}{status.lastTrueBatchUse.step && ` (${status.lastTrueBatchUse.step})`}, ended {plantTime(status.lastTrueBatchUse.endedAt)}</span>}
              {status.calibrationDue && <span className="mp-until">Calibration due {plantDay(status.calibrationDue)}</span>}
              {[...status.blockers, ...status.warnings].map((b) => <span key={b} className="mp-reason">{b}</span>)}
            </>}
          </div>
          <div className="mp-acts">
            {!equipment.active && <p className="muted">Retired: not active in master data. No new entries (no cleaning or use) are taken.</p>}
            {equipment.active && switchedOn.length === 0 && <p className="muted">No logbook types are switched on for this item yet.</p>}
            {equipment.active && breakdownActivity && (
              <button type="button" className="mp-btn-sec" onClick={() => setForm({ type: breakdownActivity.type, preset: breakdownActivity.preset })}>Report breakdown</button>
            )}
            {equipment.active && activities.length > 0 && (
              <form className="mp-new" onSubmit={(ev) => { ev.preventDefault(); const a = ACTIVITIES.find((x) => x.key === activity); if (a) setForm({ type: a.type, preset: a.preset }); }}>
                <select value={activity} onChange={(ev) => setActivity(ev.target.value)} aria-label="Activity">
                  <option value="">Choose the activity…</option>
                  {activities.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
                </select>
                <button className="primary" type="submit" disabled={!activity}>+ New entry</button>
              </form>
            )}
          </div>
        </div>
      </section>
      {status && <HealthRow cards={healthCards(equipment, status, entries)} />}
      <div className="mp-views" role="group" aria-label="Item views" ref={tabsRef}>
        {VIEWS.filter((v) => v.key !== 'predictive' || predictiveApplies).map((v) => (
          <Help key={v.key} text={MACHINE_HELP.tabs[v.key]}><button aria-pressed={tab === v.key} className={tab === v.key ? 'on' : ''}
            onClick={() => { if (v.key === 'workorders') setWoOpen(null); setTab(v.key); }}>{v.label}{v.key === 'workorders' ? woCount(wos) : ''}</button></Help>
        ))}
      </div>
      {error && <p className="error">{error}</p>}
      {tab === 'overview' && (
        <div className="mp-grid">
          <div className="mp-col">
            {status && hasCleaningCycle(equipment) && (
              <section className="mp-card" aria-label="Cleaning cycle">
                <SectionHead icon="cycle" title="Cleaning cycle" sub="Where this item is now, and how much time is left" help={MACHINE_HELP.cycleSection} />
                <MachineCycle equipment={equipment} status={status} entries={entries} />
                <CleaningTimeBars equipment={equipment} status={status} />
              </section>
            )}
            <LatestCard entries={entries} onAll={() => setTab('log')} />
          </div>
          <div className="mp-col">
            {equipment.kind !== 'area' && <MachineHealthCard equipment={equipment} onOpen={() => setTab('predictive')} />}
            {calApplies && <CalibrationCard equipment={equipment} onOpen={() => setTab('predictive')} />}
            {equipment.kind === 'area' && !calApplies && <DetailsCard equipment={equipment} status={status} lastBatchText={lastBatchText} lastProduct={lastUse ? productName(lastUse.productId) : ''}
              onPrint={equipment.active ? () => setShowLabel(true) : null} />}
          </div>
        </div>
      )}
      {tab === 'predictive' && (
        <div className="mp-stack">
          {equipment.kind !== 'area' && (
            <section className="mp-card" aria-label="Predictive maintenance">
              <SectionHead icon="pm" title="Predictive maintenance" sub="Machine data and wear trends, what to do and by when" help={MACHINE_HELP.predictiveMaintenance} />
              <MachineCondition equipment={equipment} me={me} onOpenWorkOrder={(id) => { setWoOpen(id); setTab('workorders'); }} empty />
            </section>
          )}
          {calApplies && (
            <section className="mp-card" aria-label="Predictive calibration">
              <SectionHead icon="cal" title="Predictive calibration" sub="Drift against the tolerance, and when it may go out of tolerance" help={MACHINE_HELP.predictiveCalibration} />
              <CalibrationPanel equipmentId={equipment.id} onOpenWorkOrder={(id) => { setWoOpen(id); setTab('workorders'); }} />
            </section>
          )}
        </div>
      )}
      {tab === 'details' && (
        <div className="mp-grid">
          <DetailsCard equipment={equipment} status={status} lastBatchText={lastBatchText} lastProduct={lastUse ? productName(lastUse.productId) : ''}
            onPrint={equipment.active ? () => setShowLabel(true) : null} />
          <SchedulesCard equipment={equipment} />
        </div>
      )}
      {tab === 'history' && <HistoryCard me={me} equipment={equipment} products={products} />}
      {tab === 'reservations' && <Reservations me={me} equipment={equipment} onChange={load} />}
      {tab === 'workorders' && (woOpen !== null
        ? <WorkOrderPage me={me} id={woOpen} onBack={() => { setWoOpen(null); void load(); }} onOpenItem={() => { setWoOpen(null); setTab('log'); }} />
        : <WorkOrdersTab me={me} equipment={equipment} dues={status?.dues ?? []} onOpen={setWoOpen} />)}
      {tab === 'log' && <Timeline entries={entries} productName={productName} actions={entryActions} details={entryDetails} />}

      {form && inForce.get(form.type) && (
        <EntryForm
          type={form.type}
          equipment={equipment}
          settings={inForce.get(form.type)!}
          products={products}
          correcting={form.correcting}
          completing={form.completing}
          preset={form.preset}
          me={me}
          workOrder={form.completing ? wos.find((w) => w.entryId === form.completing!.entryId) : undefined}
          lastBatch={lastBatch(status, entries)}
          lastEntry={entries.find((x) => x.logbookType === form.type && x.change !== 'corrected' && !x.inProgress) ?? entries.find((x) => x.logbookType === form.type)}
          dirtyUntil={status?.dirtyUntil ?? null}
          voice={voice}
          onCancel={() => setForm(null)}
          onDone={async () => {
            setForm(null);
            toast('Saved and signed');
            await load();
          }}
        />
      )}
      {late && <ReasonDialog title="This is a late entry" label="Reason" onSubmit={endLate} onCancel={() => setLate(null)} />}
      {coLate && <ReasonDialog title="This is a late entry" label="Reason" onSubmit={async (reason) => { const x = coLate; setCoLate(null); await endChangeOver(x.entry, reason, x.at); }} onCancel={() => setCoLate(null)} />}
      {endingCo && (
        <SignDialog
          meaning="performed"
          trainingFor="change_over"
          what={`End the change over on ${equipment.code}, started ${plantTime(endingCo.entry.activityStart)}`}
          onCancel={() => setEndingCo(null)}
          onSign={async (c) => {
            await api('POST', `/api/entries/${endingCo.entry.id}/complete`, { activityEnd: endingCo.at, signature: { proof: c.proof },
              ...(c.trainedTyped ? { trainedTyped: true } : {}), ...(endingCo.lateReason ? { lateReason: endingCo.lateReason } : {}) });
            setEndingCo(null);
            toast('Change over ended and signed');
            await load();
          }}
        >
          <div className="summary-box"><Summary e={endingCo.entry} full products={products} /></div>
        </SignDialog>
      )}
      {raisingFor && (
        <RaiseDialog equipment={[equipment]} onCancel={() => setRaisingFor(null)}
          preset={{ equipmentId: equipment.id, kind: 'breakdown', entryId: raisingFor.entryId, title: String(raisingFor.data.description ?? '').slice(0, 120) || 'Breakdown',
            description: [raisingFor.data.description, raisingFor.data.rootCause && `Root cause: ${String(raisingFor.data.rootCause)}`].filter(Boolean).join('. ') }}
          onDone={(id) => { setRaisingFor(null); setWoOpen(id); setTab('workorders'); void load(); }} />
      )}
      {ending && (
        <EndUseDialog entry={ending} what={`${equipment.code} · batch ${ending.batch}, in use since ${plantTime(ending.activityStart)}`}
          onEnd={(reason) => endUse(ending, reason)} onCancel={() => setEnding(null)} />
      )}
      {verifying && (
        <SignDialog
          meaning="verified"
          trainingFor={verifying.logbookType}
          what={`${TYPE_LABEL[verifying.logbookType]} on ${equipment.code}, ${plantTime(verifying.activityStart)}, entered by ${verifying.enteredBy}`}
          onCancel={() => setVerifying(null)}
          onSign={async (c) => {
            await api('POST', `/api/entries/${verifying.id}/verify`, { ...c, contentHash: verifying.contentHash });
            setVerifying(null);
            toast('Verified and signed');
            await load();
          }}
        >
          <div className="summary-box"><Summary e={verifying} full products={products} /></div>
        </SignDialog>
      )}
      {releasing && (
        <SignDialog
          meaning="released"
          what={`Return ${equipment.code} to service after the breakdown of ${plantTime(releasing.activityStart)}`}
          onCancel={() => setReleasing(null)}
          onSign={async (c) => {
            await api('POST', `/api/entries/${releasing.id}/release`, { ...c, contentHash: releasing.contentHash });
            setReleasing(null);
            toast('Released to service');
            await load();
          }}
        >
          <div className="summary-box"><Summary e={releasing} full products={products} /></div>
        </SignDialog>
      )}
      {listening !== null && <VoiceNoteDialog id={listening} onClose={() => setListening(null)} />}
      {snapping !== null && <SnapshotDialog versionId={snapping} code={equipment.code} onClose={() => setSnapping(null)} />}
      {advising !== null && <AdviceDialog versionId={advising} code={equipment.code} onClose={() => setAdvising(null)} />}
      {history && (
        <div className="overlay" role="dialog" aria-modal="true">
          <div className="card dialog wide">
            <h2>History</h2>
            {history.map((v) => (
              <div key={v.id} className="version">
                <strong>Version {v.version}</strong> · {v.change} by {v.enteredBy}, entered {plantTime(v.enteredAt)}
                {v.correctionReason && <> · reason: {v.correctionReason}</>}
                <div><Summary e={v} full products={products} /> <VoiceLinks e={v} onOpen={setListening} /></div>
                <div className="muted">{v.signatures.map((s) => `${MEANING_LABEL[s.meaning]}: ${s.printedName}, ${plantTime(s.signedAt)}${s.training ? ` (${s.training})` : ''}`).join(' · ')}</div>
              </div>
            ))}
            <div className="actions"><button onClick={() => setHistory(null)}>Close</button></div>
          </div>
        </div>
      )}
    </div>
  );
}

// D-26: the signed text is shown in the entry; the original voice note opens from here.
export function VoiceLinks({ e, onOpen }: { e: Entry; onOpen: (id: number) => void }) {
  if (!e.voiceNotes?.length) return null;
  return (
    <>
      {e.voiceNotes.map((v) => (
        <button key={v.id} type="button" className="link dark" onClick={() => onOpen(v.id)}>
          🎤 Voice note ({VOICE_LANGUAGE_LABEL[v.language ?? ''] ?? v.language}, {v.field})
        </button>
      ))}
    </>
  );
}

// D-49: "End use" always offers a reason, picked or typed; it is required when the batch is from another product's
// batch records (the server says which: endReasonFrom).
const END_REASONS = ['The batch is done with it', 'Batch finished', 'Batch stopped or cancelled', 'Batch record withdrawn'];
export function EndUseDialog({ entry, what, onEnd, onCancel }: { entry: Entry; what: string; onEnd: (reason: string) => Promise<void>; onCancel: () => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const from = entry.endReasonFrom ?? null;
  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (from && !reason.trim()) { setError('Give the reason the use ends.'); return; }
    setBusy(true);
    setError('');
    try {
      await onEnd(reason.trim());
    } catch (err) {
      setError(err instanceof ApiError && err.problems.length ? err.problems.join(' ') : (err as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog" onSubmit={submit}>
        <h2>End use</h2>
        <p>{what}</p>
        <label>Why the use ends{from ? '' : ' (optional)'}
          <input list="end-reasons" value={reason} onChange={(ev) => setReason(ev.target.value)} maxLength={500} required={Boolean(from)} aria-label="Why the use ends" />
        </label>
        <datalist id="end-reasons">{END_REASONS.map((r) => <option key={r} value={r} />)}</datalist>
        {from && <p className="muted">Required: batch {entry.batch} is from the batch records of {from}.</p>}
        {error && <p className="error">{error}</p>}
        <div className="actions">
          <button type="button" onClick={onCancel}>Cancel</button>
          <button className="primary" type="submit" disabled={busy}>End use</button>
        </div>
      </form>
    </div>
  );
}

export function Summary({ e, full = false, products }: { e: Entry; full?: boolean; products?: Product[] }) {
  const checklist = Object.entries((e.data.checklist ?? {}) as Record<string, boolean>).filter(([, v]) => v).map(([k]) => k);
  return <Fields data={e.data} products={products} extra={full && checklist.length ? [['Checklist confirmed', checklist.join('; ')]] : []} />;
}

// Owner 2026-11-12 (slide 4): what is checked before use, when the item is scanned or opened.
export function UseCheck({ status: s, requalEveryMonths }: { status: EquipmentStatus; requalEveryMonths?: number | null }) {
  const due = (k: Due['kind']) => s.dues.find((d) => d.kind === k);
  const has = (re: RegExp) => s.blockers.some((b) => re.test(b));
  // Nothing to check (no schedule in master data): a dash, never a green tick.
  const line = (label: string, bad: boolean, warn: boolean, text: string, none = false) => {
    const k = bad ? 'bad' : warn ? 'warn' : none ? 'none' : 'ok';
    return <li className={k}><span aria-hidden="true">{{ bad: '✕', warn: '!', none: '–', ok: '✓' }[k]}</span><b>{label}</b><span>{text}</span></li>;
  };
  const dueText = (d: Due | undefined, none: string) => (d ? `${d.overdue ? 'Overdue since' : 'Due'} ${plantDay(d.due)} (${daysLeft(d.due)})` : none);
  const pm = due('pm');
  const cal = due('calibration');
  const rq = due('requalification');
  const cleaningBad = has(/^(Dirty|Clean-hold|Cleaning overdue)/);
  const calBad = has(/^(Calibration|Not calibrated|Re-calibration)/);
  // PL-08: a retired item is not for use and nothing is due on it: no cleaning or other check is asked.
  if (s.state === 'retired') return <ul className="use-check" aria-label="Before use">{line('Status', true, false, 'Retired: not active in master data, not for use. No cleaning or other activity is due.')}</ul>;
  return (
    <ul className="use-check" aria-label="Before use">
      {line('Cleaning status', cleaningBad, Boolean(s.deadline?.soon), cleaningBad ? s.blockers.find((b) => /^(Dirty|Clean-hold|Cleaning overdue)/.test(b))!
        : s.deadline ? `${s.deadline.kind === 'dirty_hold' ? 'Dirty hold ends' : s.schedule === 'frequency' ? 'Next cleaning due' : 'Clean until'} ${plantTime(s.deadline.at)}` : 'Clean')}
      {line('Preventive maintenance', Boolean(pm?.overdue), Boolean(pm?.soon), dueText(pm, 'No PM schedule in master data'), !pm)}
      {line('Calibration', calBad, Boolean(cal?.soon), calBad ? s.blockers.find((b) => /^(Calibration|Not calibrated|Re-calibration)/.test(b))! : dueText(cal, 'No calibration schedule in master data'), !calBad && !cal)}
      {line('Requalification', Boolean(rq?.overdue) || has(/^(Not qualified|Requalification needed)/), Boolean(rq?.soon) || (!rq && Boolean(requalEveryMonths)),
        has(/^(Not qualified|Requalification needed)/) ? s.blockers.find((b) => /^(Not qualified|Requalification needed)/.test(b))! : dueText(rq, requalEveryMonths
          ? `Every ${requalEveryMonths} months, but no requalification is recorded yet (Logbook entry, item details or EQUIP)`
          : 'No requalification schedule in master data'),
        !rq && !has(/^(Not qualified|Requalification needed)/))}
      {/* LB-3: said as it is signed: "Released" by whoever holds the release right (QA by default). */}
      {line('Breakdown (released)', has(/^Out of service/), false, has(/^Out of service/) ? 'A breakdown is not released to service yet' : 'No open breakdown')}
    </ul>
  );
}

// LB-12: the item line under the title: room, sterile, classified, cleaning and frequencies joined with " · ".
export function itemLine(e: Equipment): string {
  return [e.location, e.sterile ? 'Sterile' : '', e.classified ? 'Classified room' : '',
    // No hold times and no schedule (an instrument): no "Cleaning: —" in the line.
    cleaningText(e) === '—' ? '' : `Cleaning: ${cleaningText(e)}`,
    e.pmFrequencyDays ? `PM every ${nDays(e.pmFrequencyDays)}` : '', e.calibrationFrequencyDays ? `calibration every ${nDays(e.calibrationFrequencyDays)}` : '',
    e.requalificationFrequencyMonths ? `requalification every ${e.requalificationFrequencyMonths} months` : ''].filter(Boolean).join(' · ');
}

// LB-19: open work orders are those not done yet; a done one waits for its closing.
export function woCount(wos: Pick<WorkOrder, 'status'>[]): string {
  const open = wos.filter((w) => w.status === 'open' || w.status === 'in_progress').length;
  const toClose = wos.filter((w) => w.status === 'done').length;
  const parts = [open ? `${open} open` : '', toClose ? `${toClose} to close` : ''].filter(Boolean);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

// LB-11: the batch that used the item last: a use in TrueBatch (or another product) after the Logbook's, else the
// Logbook's last use (or the batch a change over went to).
export function lastBatch(status: Pick<EquipmentStatus, 'lastTrueBatchUse'> | null, entries: Pick<Entry, 'logbookType' | 'batch' | 'data' | 'activityStart' | 'activityEnd'>[]): string | null {
  const own = entries.filter((e) => (e.logbookType === 'equipment_use' && e.batch) || (e.logbookType === 'change_over' && e.data.toBatch))
    .sort((a, b) => (b.activityEnd ?? b.activityStart).localeCompare(a.activityEnd ?? a.activityStart))[0];
  const tb = status?.lastTrueBatchUse ?? null;
  const ownAt = own ? (own.activityEnd ?? own.activityStart) : null;
  if (tb && (!ownAt || tb.endedAt >= ownAt)) return tb.batch;
  if (!own) return null;
  return own.logbookType === 'equipment_use' ? own.batch : String(own.data.toBatch);
}
