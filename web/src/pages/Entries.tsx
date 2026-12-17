import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, can, ApiError, plantTime, TYPE_LABEL, useOf, type Entry, type Equipment, type EquipmentStatus, type LogbookTypeInfo, type Me, type Product, type VoiceConfig } from '../api.js';
import { EntryForm } from './EntryForm.js';
import { EndUseDialog, entryChoices, itemLine, lastBatch, Summary, UseCheck } from './EquipmentPage.js';
import type { WorkOrder } from './WorkOrders.js';
import { SignDialog } from '../components/SignDialog.js';
import { StatusChip } from '../components/StatusChip.js';
import { QrScanner } from '../components/QrScanner.js';
import { ReasonDialog } from '../components/ReasonDialog.js';
import { serverNow } from '../clock.js';
import { Help } from '../components/Help.js';
import { ENTRIES_HELP } from '../help.js';

// D-109 (owner 16 Dec 2026): "Entries", the toned-down phone screen for the shop floor: find the item (scan its QR label
// or pick it), see its status, make an entry or verify one. Nothing else (no reviews, settings, reports). Every part is
// the full Logbook's: the same item status, the same entry form and server rules, the same e-signature.

// A change over and a room move stay in the full Logbook (they end or move with more steps than a phone entry).
const PHONE_ACTIVITIES = new Set(['change_over', 'room_move']);
const RECENT_KEY = 'lead.entries.recent';

/** The item a scan names: a D-91 QR link (…/e/<token>, matched to the item's own qrUrl), else an item ID typed or read. */
export function itemFromScan(text: string, items: Pick<Equipment, 'id' | 'code' | 'qrUrl' | 'active'>[]): number | null {
  const raw = text.trim();
  if (!raw) return null;
  const token = /\/e\/([A-Za-z0-9_-]{16,128})(?:[?#].*)?$/.exec(raw)?.[1];
  const hit = token
    ? items.find((i) => i.qrUrl.endsWith(`/e/${token}`))
    : items.find((i) => i.code.toLowerCase() === raw.toLowerCase());
  return hit?.active ? hit.id : null;
}

/** The list on the first screen: the person's recent items first (newest first), then the rest by ID; a search filters. */
export function orderItems<T extends Pick<Equipment, 'id' | 'code' | 'name' | 'location' | 'active'>>(items: T[], recent: number[], search: string): T[] {
  const q = search.trim().toLowerCase();
  const rank = (i: T) => { const r = recent.indexOf(i.id); return r < 0 ? recent.length : r; };
  return items.filter((i) => i.active && (!q || `${i.code} ${i.name} ${i.location}`.toLowerCase().includes(q)))
    .sort((a, b) => rank(a) - rank(b) || a.code.localeCompare(b.code));
}

const readRecent = (): number[] => { try { return (JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown[]).filter((x): x is number => typeof x === 'number'); } catch { return []; } };
const keepRecent = (id: number) => { try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...readRecent().filter((x) => x !== id)].slice(0, 8))); } catch { /* private window */ } };

type Waiting = { kind: string; id: number; equipmentId: number | null; code: string; name: string; what: string; by: string; since: string };

export function Entries({ me }: { me: Me }) {
  const [items, setItems] = useState<Equipment[]>([]);
  const [statuses, setStatuses] = useState<Map<number, EquipmentStatus>>(new Map());
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [openId, setOpenId] = useState<number | null>(null);
  const [search, setSearch] = useState('');
  const [scanning, setScanning] = useState(false);
  const searchBox = useRef<HTMLInputElement>(null);
  const [miss, setMiss] = useState('');
  const [done, setDone] = useState<{ text: string; id: number } | null>(null);
  const isVerifier = can(me, 'entry.verify');
  const load = useCallback(() => {
    void api<Equipment[]>('GET', '/api/equipment').then(setItems).catch(() => {});
    void api<EquipmentStatus[]>('GET', '/api/equipment/status').then((s) => setStatuses(new Map(s.map((x) => [x.equipmentId, x])))).catch(() => {});
    if (isVerifier) void api<{ forMe: Waiting[] }>('GET', '/api/dashboard/pending').then((p) => setWaiting(p.forMe.filter((w) => w.kind === 'verify'))).catch(() => {});
  }, [isVerifier]);
  useEffect(load, [load]);
  const open = (id: number) => { keepRecent(id); setMiss(''); setDone(null); setOpenId(id); window.scrollTo(0, 0); };
  const itemsNow = useRef(items);
  itemsNow.current = items;
  const scanned = useCallback((text: string) => {
    setScanning(false);
    const id = itemFromScan(text, itemsNow.current);
    if (id === null) setMiss('This QR label or ID is not an active item in the Logbook.');
    else open(id);
  }, []);
  const back = () => { setOpenId(null); setDone(null); load(); };
  const shown = useMemo(() => orderItems(items, readRecent(), search), [items, search, openId]);

  if (done) {
    return (
      <section className="entries-done card" role="status">
        <p className="done-tick" aria-hidden="true">✓</p>
        <h1>Saved</h1>
        <p>{done.text}</p>
        <button className="primary big" onClick={() => { back(); setScanning(true); }}>Scan the next item</button>
        <button className="big" onClick={() => open(done.id)}>Back to this item</button>
        <button className="big" onClick={back}>Item list</button>
      </section>
    );
  }
  const item = items.find((i) => i.id === openId);
  if (item) return <EntryItem me={me} equipment={item} waiting={waiting} onBack={back} onDone={(text) => setDone({ text, id: item.id })} />;

  return (
    <>
      <h1>Make an entry</h1>
      <Help text={ENTRIES_HELP.scan}><button className="primary big scan-btn" onClick={() => setScanning(true)}>Scan QR label</button></Help>
      {scanning && <QrScanner onResult={scanned} onClose={() => { setScanning(false); setTimeout(() => searchBox.current?.focus(), 0); }} />}
      <p className="muted no-label">No label, or the camera does not work? Search by ID or name, or pick the item from the list below.</p>
      <form onSubmit={(e) => { e.preventDefault(); const id = itemFromScan(search, items); if (id !== null) { setSearch(''); open(id); } }}>
        <input ref={searchBox} className="search big-input" value={search} onChange={(e) => { setSearch(e.target.value); setMiss(''); }}
          placeholder="Search by ID, name or room" aria-label="Search by ID, name or room" />
      </form>
      {miss && <p className="error" role="alert">{miss}</p>}
      {waiting.length > 0 && !search && (
        <section className="waiting" aria-label="Waiting for your verification">
          <h2>Waiting for your verification ({waiting.length})</h2>
          {waiting.slice(0, 20).map((w) => w.equipmentId !== null && (
            <button key={w.id} className="pick" onClick={() => open(w.equipmentId!)}>
              <strong>{w.code} · {w.what}</strong><span className="muted">{w.name} · by {w.by}, {plantTime(w.since)}</span>
            </button>
          ))}
        </section>
      )}
      <section aria-label="Items">
        <h2>{search ? 'Items found' : 'Your recent items first'}</h2>
        {items.length === 0 && <p className="muted">Loading the items…</p>}
        {items.length > 0 && shown.length === 0 && <p className="empty-note">No item matches “{search}”.</p>}
        {shown.slice(0, 40).map((i) => (
          <button key={i.id} className={`pick state-${statuses.get(i.id)?.state ?? 'loading'}`} onClick={() => open(i.id)}>
            <strong>{i.code} <StatusChip status={statuses.get(i.id)} hours={{ dirty: i.dirtyHoldHours, clean: i.cleanHoldHours }} /></strong>
            <span>{i.name}</span>
            {i.location && <span className="muted">{i.location}</span>}
          </button>
        ))}
        {shown.length > 40 && <p className="muted">{shown.length - 40} more: search to narrow the list.</p>}
      </section>
    </>
  );
}

// One item: its status and the check before use, the entries this person may make on it, open work they can finish,
// and the entries waiting for their verification.
function EntryItem({ me, equipment, waiting, onBack, onDone }: { me: Me; equipment: Equipment; waiting: Waiting[]; onBack: () => void; onDone: (text: string) => void }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [status, setStatus] = useState<EquipmentStatus | null>(null);
  const [types, setTypes] = useState<LogbookTypeInfo[] | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [voice, setVoice] = useState<VoiceConfig | undefined>(undefined);
  const [wos, setWos] = useState<WorkOrder[]>([]);
  const [form, setForm] = useState<{ type: string; preset?: Record<string, unknown>; completing?: Entry; label: string } | null>(null);
  const [ending, setEnding] = useState<Entry | null>(null);
  const [verifying, setVerifying] = useState<Entry | null>(null);
  const [late, setLate] = useState<{ entry: Entry; endReason: string } | null>(null);
  const [error, setError] = useState('');
  // Ends a use as the Logbook page does: now (the plant clock), with its reason; a late end asks for the late reason.
  const endUse = async (entry: Entry, endReason: string, lateReason?: string) => {
    const body = { activityEnd: serverNow().toISOString(), ...(endReason ? { endReason } : {}), ...(lateReason ? { lateReason } : {}) };
    try {
      await api('POST', `/api/entries/${entry.id}/complete`, body);
    } catch (err) {
      if (!lateReason && err instanceof ApiError && err.code === 'late_reason_required') { setEnding(null); setLate({ entry, endReason }); return; }
      throw new Error(err instanceof ApiError && err.problems.length ? err.problems.join(' ') : (err as Error).message);
    }
    setEnding(null);
    setLate(null);
    onDone(`Use ended · batch ${entry.batch} on ${itemName}`);
  };
  useEffect(() => {
    void api<Entry[]>('GET', `/api/equipment/${equipment.id}/entries`).then(setEntries).catch(() => {});
    void api<EquipmentStatus>('GET', `/api/equipment/${equipment.id}/status`).then(setStatus).catch(() => {});
    void api<LogbookTypeInfo[]>('GET', '/api/logbook-types').then(setTypes).catch(() => setTypes([]));
    void api<Product[]>('GET', '/api/products').then(setProducts).catch(() => {});
    void api<VoiceConfig>('GET', '/api/voice-notes/config').then(setVoice).catch(() => {});
    void api<{ items: WorkOrder[] }>('GET', `/api/workorders?equipmentId=${equipment.id}`).then((r) => setWos(r.items)).catch(() => {});
  }, [equipment.id]);
  const { inForce, mayRecord, activities } = useMemo(() => entryChoices(equipment, types ?? []), [equipment, types]);
  const phone = activities.filter((a) => !PHONE_ACTIVITIES.has(a.type));
  // Verify only what the server lists as waiting for this person (never their own entry); finished entries only.
  const toVerify = entries.filter((e) => e.awaitingVerification && !e.inProgress && waiting.some((w) => w.id === e.id));
  const openUse = entries.filter((e) => e.inProgress && e.logbookType === 'equipment_use');
  const openRepair = entries.filter((e) => e.inProgress && e.logbookType === 'maintenance' && mayRecord('maintenance'));
  const openOther = entries.filter((e) => e.inProgress && !openUse.includes(e) && !openRepair.includes(e));
  const itemName = `${equipment.code} · ${equipment.name}`;

  return (
    <>
      <button className="link dark big-link" onClick={onBack}>← Scan or pick another item</button>
      <h1>{itemName}</h1>
      <p className="muted">{itemLine(equipment)}</p>
      {status && (
        <div className={`statusbar ${status.blockers.length ? 'blocked' : 'fit'}`}>
          <StatusChip status={status} hours={{ dirty: equipment.dirtyHoldHours, clean: equipment.cleanHoldHours }} />
          {status.inUse && <span>{useOf(status.inUse.source) === 'analysis' ? 'Analysis' : 'Batch'} {status.inUse.batch}{status.inUse.source !== 'Logbook' && ` · in ${status.inUse.source}`} since {plantTime(status.inUse.since)}</span>}
          {[...status.blockers, ...status.warnings].map((b) => <span key={b} className="reason">{b}</span>)}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}

      {(openUse.length > 0 || openRepair.length > 0 || openOther.length > 0) && (
        <section aria-label="Open work">
          <h2>Open now</h2>
          {openUse.map((e) => (
            <button key={e.id} className="primary big" onClick={() => setEnding(e)}>End use · batch {e.batch} (since {plantTime(e.activityStart)})</button>
          ))}
          {openRepair.map((e) => (
            <button key={e.id} className="primary big" onClick={() => setForm({ type: 'maintenance', completing: e, label: 'Repair completed' })}>Complete repair (since {plantTime(e.activityStart)})</button>
          ))}
          {openOther.map((e) => <p key={e.id} className="muted">{TYPE_LABEL[e.logbookType]} open since {plantTime(e.activityStart)}: finish it in the full Logbook.</p>)}
        </section>
      )}

      {toVerify.length > 0 && (
        <section aria-label="Waiting for your verification">
          <h2>Waiting for your verification</h2>
          {toVerify.map((e) => (
            <button key={e.id} className="big verify" onClick={() => setVerifying(e)}>
              Verify: {TYPE_LABEL[e.logbookType]}, {plantTime(e.activityStart)}, by {e.enteredBy}
            </button>
          ))}
        </section>
      )}

      {/* Open work and verifications first (they are why the person scanned); the check before use above new entries. */}
      {status && <UseCheck status={status} requalEveryMonths={equipment.requalificationFrequencyMonths} />}
      <section aria-label="New entry">
        <h2>New entry</h2>
        {types === null && <p className="muted">Loading…</p>}
        {types !== null && !equipment.active && <p className="muted">Retired: not active in master data. No new entries are taken.</p>}
        {types !== null && equipment.active && phone.length === 0 && (
          <p className="muted">You have no entry to make on this item: none of its logbooks is one your role records.</p>
        )}
        {equipment.active && (
          <div className="activity-grid">
            {phone.map((a) => (
              <button key={a.key} className="big activity" onClick={() => { setError(''); setForm({ type: a.type, preset: a.preset, label: a.label }); }}>{a.label}</button>
            ))}
          </div>
        )}
      </section>

      {form && inForce.get(form.type) && (
        <EntryForm
          type={form.type}
          equipment={equipment}
          settings={inForce.get(form.type)!}
          products={products}
          completing={form.completing}
          preset={form.preset}
          me={me}
          workOrder={form.completing ? wos.find((w) => w.entryId === form.completing!.entryId) : undefined}
          lastBatch={lastBatch(status, entries)}
          lastEntry={entries.find((x) => x.logbookType === form.type && x.change !== 'corrected' && !x.inProgress) ?? entries.find((x) => x.logbookType === form.type)}
          dirtyUntil={status?.dirtyUntil ?? null}
          voice={voice}
          onCancel={() => setForm(null)}
          onDone={() => { const label = form.label; setForm(null); onDone(`${label} on ${itemName}`); }}
        />
      )}
      {ending && (
        <EndUseDialog entry={ending} what={`${equipment.code} · batch ${ending.batch}, in use since ${plantTime(ending.activityStart)}`}
          onCancel={() => setEnding(null)}
          onEnd={(endReason) => endUse(ending, endReason)} />
      )}
      {late && <ReasonDialog title="This is a late entry" label="Reason" onSubmit={(reason) => endUse(late.entry, late.endReason, reason)} onCancel={() => setLate(null)} />}
      {verifying && (
        <SignDialog
          meaning="verified"
          trainingFor={verifying.logbookType}
          what={`${TYPE_LABEL[verifying.logbookType]} on ${equipment.code}, ${plantTime(verifying.activityStart)}, entered by ${verifying.enteredBy}`}
          onCancel={() => setVerifying(null)}
          onSign={async (c) => {
            await api('POST', `/api/entries/${verifying.id}/verify`, { ...c, contentHash: verifying.contentHash });
            const what = TYPE_LABEL[verifying.logbookType];
            setVerifying(null);
            onDone(`Verified: ${what} on ${itemName}`);
          }}
        >
          <div className="summary-box"><Summary e={verifying} full products={products} /></div>
        </SignDialog>
      )}
    </>
  );
}
