// The app's only local page. The site is the one this person chose (kept on the phone), else the build's default
// (MEDHANTA_SITE at build time). With a site, every launch goes straight to the product page (its sign-in); a site
// that does not answer shows "Can't reach the server" with Retry. Without one (a generic build), the first launch
// asks the address. The Android Back key on the product's first page comes back here (?menu=1): open again or change
// the site address.
(function () {
  const app = window.MEDHANTA_APPS[window.MEDHANTA_APP] || window.MEDHANTA_APPS.lead;
  const KEY = 'medhanta.site';
  const $ = (id) => document.getElementById(id);
  const fallback = MedhantaSite.parseBase(window.MEDHANTA_DEFAULT_SITE || '').base || null;
  const site = localStorage.getItem(KEY) || fallback;
  const menu = /[?&]menu=1/.test(location.search);
  document.title = app.name;
  $('icon').src = app.icon;
  $('name').textContent = app.name;
  $('what').textContent = app.what;
  const show = (id) => { for (const s of ['setup', 'offline', 'menu']) $(s).hidden = s !== id; };
  // Reachable at all? A plain request (no data read) tells a closed network or a typing mistake from a working site.
  const reachable = (url) => Promise.race([
    fetch(url, { mode: 'no-cors', cache: 'no-store' }).then(() => true, () => false),
    new Promise((r) => setTimeout(() => r(false), 10000)),
  ]);
  const answers = (base) => reachable(new URL(MedhantaSite.pageUrl(base, app)).origin + '/');
  const go = (base) => location.replace(MedhantaSite.pageUrl(base, app));

  if (site && !menu) {
    const tryOpen = async () => {
      $('retry').disabled = true;
      $('retry').textContent = 'Connecting…';
      if (await answers(site)) { go(site); return; }
      show('offline');
      $('retry').disabled = false;
      $('retry').textContent = 'Retry';
    };
    $('retry').onclick = tryOpen;
    void tryOpen();
    return;
  }
  if (site) {
    $('current').textContent = site;
    $('page').textContent = MedhantaSite.pageUrl(site, app);
    $('open').onclick = () => go(site);
    $('change').onclick = () => { $('base').value = site; show('setup'); $('base').focus(); };
    show('menu');
  } else {
    show('setup');
  }
  $('setup-form').onsubmit = async (e) => {
    e.preventDefault();
    const err = $('error');
    err.textContent = '';
    const r = MedhantaSite.parseBase($('base').value);
    if (r.error) { err.textContent = r.error; return; }
    $('go').disabled = true;
    $('go').textContent = 'Checking…';
    if (await answers(r.base)) { localStorage.setItem(KEY, r.base); go(r.base); return; }
    err.textContent = 'Cannot reach ' + new URL(MedhantaSite.pageUrl(r.base, app)).host + '. Check the address and that the phone is on the plant network.';
    $('go').disabled = false;
    $('go').textContent = 'Continue';
  };
})();
