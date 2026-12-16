// The app's only local page. First launch: ask the site address and remember it (on the phone, in this app only).
// Then every launch goes straight to the product page; the Android Back key on the product's first page comes back
// here (?menu=1) to open it again or change the site.
(function () {
  const app = window.MEDHANTA_APPS[window.MEDHANTA_APP] || window.MEDHANTA_APPS.lead;
  const KEY = 'medhanta.site';
  const $ = (id) => document.getElementById(id);
  const saved = localStorage.getItem(KEY);
  const menu = /[?&]menu=1/.test(location.search);
  document.title = app.name;
  $('icon').src = app.icon;
  $('name').textContent = app.name;
  $('what').textContent = app.what;
  if (saved && !menu) { location.replace(MedhantaSite.pageUrl(saved, app)); return; }

  const show = (id) => { for (const s of ['setup', 'menu']) $(s).hidden = s !== id; };
  if (saved) {
    $('current').textContent = saved;
    $('page').textContent = MedhantaSite.pageUrl(saved, app);
    $('open').onclick = () => location.replace(MedhantaSite.pageUrl(saved, app));
    $('change').onclick = () => { $('base').value = saved; show('setup'); $('base').focus(); };
    show('menu');
  } else {
    show('setup');
  }
  // Reachable at all? A plain request (no data read) tells a typing mistake or a closed network from a working site.
  const reachable = (url) => Promise.race([
    fetch(url, { mode: 'no-cors', cache: 'no-store' }).then(() => true, () => false),
    new Promise((r) => setTimeout(() => r(false), 10000)),
  ]);
  $('setup-form').onsubmit = async (e) => {
    e.preventDefault();
    const err = $('error');
    err.textContent = '';
    const r = MedhantaSite.parseBase($('base').value);
    if (r.error) { err.textContent = r.error; return; }
    const target = MedhantaSite.pageUrl(r.base, app);
    $('go').disabled = true;
    $('go').textContent = 'Checking…';
    const ok = await reachable(new URL(target).origin + '/');
    $('go').disabled = false;
    $('go').textContent = 'Continue';
    if (!ok) { err.textContent = 'Cannot reach ' + new URL(target).host + '. Check the address and that the phone is on the plant network.'; return; }
    localStorage.setItem(KEY, r.base);
    location.replace(target);
  };
})();
