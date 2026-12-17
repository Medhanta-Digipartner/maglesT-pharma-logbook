import { useCallback, useEffect, useRef, useState } from 'react';
import { api, can, ApiError, DUE_LABEL, plantDay, plantTime, type Equipment, type EquipmentStatus, type Me } from './api.js';
import { Login } from './pages/Login.js';
import { Home } from './pages/Home.js';
import { ExceptionRegister } from './components/Exceptions.js';
import { MasterData } from './pages/MasterData.js';
import { LogbookSettings } from './pages/LogbookSettings.js';
import { EquipmentPage } from './pages/EquipmentPage.js';
import { Breakdowns } from './pages/Breakdowns.js';
import { WorkOrders } from './pages/WorkOrders.js';
import { MachineDataPage } from './pages/Maintenance.js';
import { Entries } from './pages/Entries.js';
import { setServerTime } from './clock.js';
import { onSessionEnd, remember, returnAfterSignIn } from './session.js';
import { Toaster } from './motion.js';
import { Help } from './components/Help.js';
import { NAV_HELP } from './help.js';

// LEAD redesign (owner, 17 Dec 2026): 'home' is shown as "Logbook analytics"; missed limits have their own page, the Exception register.
type Page = 'home' | 'exceptions' | 'masterdata' | 'settings' | 'equipment' | 'breakdowns' | 'workorders' | 'machinedata';
const PAGES: Page[] = ['home', 'exceptions', 'masterdata', 'settings', 'equipment', 'breakdowns', 'workorders', 'machinedata'];
// P-12: the page a session ended on is kept in the hash (#page=…), so signing in comes back to it.
const hashPage = () => PAGES.find((p) => p === /(?:^#|&)page=(\w+)/.exec(window.location.hash)?.[1]);
// D-109: /entries is the toned-down phone screen (scan, record, sign); every other path is the full Logbook.
export const isEntriesPath = (path: string) => /^\/entries\/?$/.test(path);
const ENTRIES = typeof window !== 'undefined' && isEntriesPath(window.location.pathname);

// D-109: /entries installs as a home-screen app (Android, iPhone): its own manifest and the iPhone web-app tags, added
// only on this page so the full Logbook is not offered as the installed app.
function installableEntries() {
  const add = (tag: string, attrs: Record<string, string>) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    document.head.appendChild(el);
  };
  add('link', { rel: 'manifest', href: '/entries.webmanifest' });
  add('meta', { name: 'apple-mobile-web-app-capable', content: 'yes' });
  add('meta', { name: 'mobile-web-app-capable', content: 'yes' });
  add('meta', { name: 'apple-mobile-web-app-status-bar-style', content: 'default' });
  add('meta', { name: 'apple-mobile-web-app-title', content: 'LEAD Entries' });
  document.title = 'LEAD Entries';
}
if (ENTRIES) installableEntries();

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  // D-91: a QR scan lands on /#open=<id> (the server sent the browser here after sign-in); open that item's logbook.
  const scanned = (() => { const m = /(?:^#|&)open=(\d+)/.exec(window.location.hash); return m ? Number(m[1]) : undefined; })();
  // A reload keeps the page: the Logbooks filter lives in the URL hash (#logbooks=…), so that hash opens Logbooks.
  const [page, setPage] = useState<Page>(() => (scanned !== undefined || /(?:^#|&)logbooks=/.test(window.location.hash) ? 'equipment' : hashPage() ?? 'home'));
  const [openId, setOpenId] = useState<number | undefined>(scanned);
  // Plant Logbook check 15 Dec 2026: "Logbooks" in the menu always goes back to the list, also from an item opened
  // from that list (its own state, so clearing openId alone changed nothing): each click starts the page afresh.
  const [listVisit, setListVisit] = useState(0);
  // D-101: a work order opened from a machine's predictive-maintenance tab.
  const [woId, setWoId] = useState<number | undefined>(undefined);
  // P-12: an API call answered 401: the sign-in screen shows, saying the session ended (only if a signed-in screen showed).
  const [ended, setEnded] = useState(false);
  const shown = useRef<{ me: Me | null | undefined; page: Page }>({ me: undefined, page });
  shown.current = { me, page };
  useEffect(() => onSessionEnd(() => {
    const was = shown.current;
    if (!was.me) return;
    if (was.page !== 'home' && was.page !== 'equipment') {
      try { window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#page=${was.page}`); } catch { /* ignore */ }
      remember();
    }
    setEnded(true);
    setMe(null);
  }), []);
  // Phone width: the links fold behind one Menu button (desktop shows them as before).
  const [menuOpen, setMenuOpen] = useState(false);
  // A plant on the simulation clock says so on every screen, the sign-in screen too (GET /api/health needs no
  // session); its server time sets the screens' "now" (due dates, today, default dates).
  const [simulated, setSimulated] = useState(false);
  useEffect(() => {
    void api<{ simulated?: boolean; serverTime?: string }>('GET', '/api/health', undefined, true)
      .then((h) => { setServerTime(h.serverTime); setSimulated(!!h.simulated); }, () => {});
  }, []);
  // D-104: the Machine data page (machine connections, tags, wear watches) only when LEAD runs its own collector.
  const [ownData, setOwnData] = useState(false);
  useEffect(() => {
    if (!me || !can(me, 'site.manage')) return;
    void api<{ mode: string }>('GET', '/api/maintenance/model').then((m) => setOwnData(m.mode === 'own'), () => {});
  }, [me]);
  const banner = simulated && <div className="sim-banner" role="note">Simulated demo data · fictional plant</div>;
  // D-109 app lock: on the phone screen the session is checked when the app comes back to the front and every minute
  // (as a background call, so it never keeps an idle session alive): once the platform session has ended, it shows
  // Sign in.
  useEffect(() => {
    if (!ENTRIES) return;
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      void api<{ me: Me | null }>('GET', '/api/session', undefined, true).then((r) => { if (!r.me) { setEnded(true); setMe(null); } }, () => {});
    };
    const timer = setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', check); };
  }, []);

  // The scanned item is now open in state: drop #open= from the URL so a later navigation or reload stays clean.
  useEffect(() => {
    if (scanned === undefined) return;
    try { window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`); } catch { /* ignore */ }
    // Run once on mount for the scanned link.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = useCallback(async () => {
    try {
      const now = (await api<{ me: Me | null }>('GET', '/api/session')).me;
      setMe(now);
      if (now) {
        setEnded(false);
        returnAfterSignIn();
        // A page kept in the hash (same document, so no reload) opens here.
        const p = /(?:^#|&)logbooks=/.test(window.location.hash) ? 'equipment' : hashPage();
        if (p) setPage(p);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setMe(null);
      else throw e;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Leaving Logbooks drops its filter hash, so a reload on another page stays there.
  useEffect(() => {
    if (page !== 'equipment' && window.location.hash) {
      try { window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`); } catch { /* ignore */ }
    }
  }, [page]);

  if (me === undefined) return <>{banner}<main className="page">Loading…</main></>;
  if (me === null) return <>{banner}<Login ended={ended} next={ENTRIES ? '/entries' : undefined} /></>;

  // Ends the core session too (shared terminals): the browser goes to core's sign-out page.
  const logout = async () => {
    const r = await api<{ logoutUrl: string | null }>('POST', '/api/logout');
    setMe(null);
    if (r.logoutUrl) window.location.assign(r.logoutUrl);
  };

  if (ENTRIES) {
    return (
      <div className="entries">
        {banner}
        <header className="bar">
          <span className="brand"><img src="/brand/lead-mark.svg" alt="" /><span><b>LEAD Entries</b></span></span>
          <span className="who"><span className="who-name" title={me.fullName}>{me.fullName}</span><button className="link" onClick={logout}>Log out</button></span>
        </header>
        <main className="page">
          <Entries me={me} />
        </main>
      </div>
    );
  }

  return (
    <>
      {banner}
      <header className="bar" onKeyDown={(e) => { if (e.key === 'Escape') setMenuOpen(false); }}>
        <span className="brand"><img src="/brand/lead-mark.svg" alt="" /><span><b>Medhanta LEAD</b></span></span>
        <button type="button" className="menu-btn" aria-expanded={menuOpen} aria-controls="top-menu" onClick={() => setMenuOpen(!menuOpen)}>
          <span className="menu-icon" aria-hidden="true" />Menu
        </button>
        <div id="top-menu" className={menuOpen ? 'menu-panel open' : 'menu-panel'}
          onClick={(e) => { if ((e.target as HTMLElement).closest('nav button')) setMenuOpen(false); }}>
        <nav>
          <Help text={NAV_HELP.home}><button className={page === 'home' ? 'tab on' : 'tab'} onClick={() => setPage('home')}>Logbook analytics</button></Help>
          <Help text={NAV_HELP.exceptions}><button className={page === 'exceptions' ? 'tab on' : 'tab'} onClick={() => setPage('exceptions')}>Exception register</button></Help>
          <Help text={NAV_HELP.equipment}><button className={page === 'equipment' ? 'tab on' : 'tab'} onClick={() => { setOpenId(undefined); setListVisit((n) => n + 1); setPage('equipment'); }}>Logbooks</button></Help>
          <Help text={NAV_HELP.breakdowns}><button className={page === 'breakdowns' ? 'tab on' : 'tab'} onClick={() => setPage('breakdowns')}>Breakdowns</button></Help>
          <Help text={NAV_HELP.workorders}><button className={page === 'workorders' ? 'tab on' : 'tab'} onClick={() => { setWoId(undefined); setPage('workorders'); }}>Work orders</button></Help>
          {ownData && <Help text={NAV_HELP.machinedata}><button className={page === 'machinedata' ? 'tab on' : 'tab'} onClick={() => setPage('machinedata')}>Machine data</button></Help>}
          <Help text={NAV_HELP.masterdata}><button className={page === 'masterdata' ? 'tab on' : 'tab'} onClick={() => setPage('masterdata')}>Master data</button></Help>
          {(can(me, 'settings.draft') || can(me, 'settings.approve')) && (
            <Help text={NAV_HELP.settings}><button className={page === 'settings' ? 'tab on' : 'tab'} onClick={() => setPage('settings')}>Logbook settings</button></Help>
          )}
        </nav>
        <ScanBox onOpen={(id) => { setOpenId(id); setPage('equipment'); setMenuOpen(false); }} />
        <span className="who">
          {me.fullName}
          <button className="link" onClick={logout}>Log out</button>
        </span>
        </div>
      </header>
      <PendingBanner onOpen={(id) => { setOpenId(id); setPage('equipment'); }} />
      <main className="page">
        {page === 'home' && <Home me={me} onOpen={(id) => { setOpenId(id); setPage('equipment'); }} onExceptions={() => setPage('exceptions')} />}
        {page === 'exceptions' && <ExceptionRegister onOpen={(id) => { setOpenId(id); setPage('equipment'); }} />}
        {page === 'equipment' && <EquipmentPage key={listVisit} me={me} openId={openId} />}
        {page === 'breakdowns' && <Breakdowns onOpen={(id) => { setOpenId(id); setPage('equipment'); }} />}
        {page === 'workorders' && <WorkOrders key={woId ?? 0} me={me} openId={woId} onOpenItem={(id) => { setOpenId(id); setPage('equipment'); }} />}
        {page === 'machinedata' && ownData && <MachineDataPage me={me} />}
        {page === 'masterdata' && <MasterData me={me} />}
        {page === 'settings' && <LogbookSettings me={me} />}
      </main>
      <Toaster />
    </>
  );
}

// Owner 2026-11-12 (slide 4): a barcode scanner types the item's ID and presses Enter; the item opens with its check
// before use. The ID can also be typed.
function ScanBox({ onOpen }: { onOpen: (id: number) => void }) {
  const [code, setCode] = useState('');
  const [miss, setMiss] = useState(false);
  const go = async () => {
    const want = code.trim().toLowerCase();
    if (!want) return;
    const items = await api<Equipment[]>('GET', '/api/equipment');
    const hit = items.find((i) => i.code.toLowerCase() === want);
    setMiss(!hit);
    if (hit) { onOpen(hit.id); setCode(''); }
  };
  return (
    <form className="scan" onSubmit={(e) => { e.preventDefault(); void go(); }}>
      <Help text={NAV_HELP.scan}><input value={code} onChange={(e) => { setCode(e.target.value); setMiss(false); }} placeholder="Scan or type ID" aria-label="Scan or type the item ID" /></Help>
      {miss && <span className="error" role="alert">Not in the Logbook</span>}
    </form>
  );
}

// Owner 2026-11-12 (point 8): everything pending, shown as soon as someone signs in: PM, calibration and requalification
// overdue or due (85 % of the allowed time passed, D-41), and cleanings overdue. Hidden for the session on request.
function PendingBanner({ onOpen }: { onOpen: (id: number) => void }) {
  const [rows, setRows] = useState<{ id: number; text: string; overdue: boolean; sort: string }[]>([]);
  const [hidden, setHidden] = useState(() => { try { return sessionStorage.getItem('pending-hidden') === '1'; } catch { return false; } });
  const [open, setOpen] = useState(false);
  useEffect(() => {
    // LB-18: the same reads as Home at sign-in, so both share one request each (not background polls).
    void Promise.all([api<EquipmentStatus[]>('GET', '/api/equipment/status'), api<Equipment[]>('GET', '/api/equipment')])
      .then(([statuses, items]) => setRows(pendingRows(statuses, items))).catch(() => {});
  }, []);
  if (hidden || rows.length === 0) return null;
  const overdue = rows.filter((r) => r.overdue).length;
  return (
    <section className={overdue ? 'pending-banner' : 'pending-banner soon'} aria-label="Pending activities">
      <div className="pb-head">
        <strong>⚠ Pending activities: {overdue > 0 && `${overdue} overdue`}{overdue > 0 && rows.length > overdue && ', '}{rows.length > overdue && `${rows.length - overdue} due`}</strong>
        <button className="link dark" onClick={() => setOpen(!open)}>{open ? 'Hide the list' : 'Show the list'}</button>
        <button className="link" onClick={() => { setHidden(true); try { sessionStorage.setItem('pending-hidden', '1'); } catch { /* private window */ } }}>Dismiss for this session</button>
      </div>
      {open && (
        <ul>
          {rows.map((r, i) => <li key={i} className={r.overdue ? 'overdue' : ''}><button className="link dark" onClick={() => onOpen(r.id)}>{r.text}</button></li>)}
        </ul>
      )}
    </section>
  );
}

// LB-6 (fix round 3 Dec 2026): what the banner counts is what Home's Dues count: PM, calibration and requalification
// overdue or due, and cleaning deadlines overdue or due soon (dirty hold, clean hold, scheduled cleaning).
export function pendingRows(statuses: EquipmentStatus[], items: Equipment[]): { id: number; text: string; overdue: boolean; sort: string }[] {
  const byId = new Map(items.filter((i) => i.active).map((i) => [i.id, i]));
  const cleaning = (k: string) => (k === 'frequency' ? 'Scheduled cleaning' : k === 'dirty_hold' ? 'Cleaning (dirty hold)' : 'Cleaning (clean hold)');
  return statuses.flatMap((s) => {
    const eq = byId.get(s.equipmentId);
    if (!eq || s.state === 'retired') return [];
    const out = s.dues.filter((d) => d.overdue || d.soon).map((d) => ({ id: eq.id, overdue: d.overdue, sort: d.due,
      text: `${eq.code} · ${DUE_LABEL[d.kind]} ${d.overdue ? 'overdue since' : 'due'} ${plantDay(d.due)}` }));
    if (s.deadline && (s.deadline.overdue || s.deadline.soon)) out.push({ id: eq.id, overdue: s.deadline.overdue, sort: s.deadline.at.slice(0, 10),
      text: `${eq.code} · ${cleaning(s.deadline.kind)} ${s.deadline.overdue ? 'overdue' : `due by ${plantTime(s.deadline.at)}`}` });
    return out;
  }).sort((a, b) => Number(b.overdue) - Number(a.overdue) || a.sort.localeCompare(b.sort));
}
