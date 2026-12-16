// The site address rules, shared by the start page and the tests (no browser APIs here).
(function (root) {
  /** The base address typed by the person, checked: https only, a host name with a dot, nothing after it. */
  function parseBase(text) {
    let raw = String(text || '').trim();
    if (!raw) return { error: 'Type the address of your Medhanta site.' };
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
    let u;
    try { u = new URL(raw); } catch (e) { return { error: 'This is not a web address.' }; }
    if (u.protocol !== 'https:') return { error: 'The address must start with https:// (a secure site).' };
    if (u.username || u.password) return { error: 'The address must not contain a user name or password.' };
    if (u.search || u.hash || (u.pathname && u.pathname !== '/')) return { error: 'Type only the site address, without a page (for example https://plant.example.com).' };
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(u.hostname)) return { error: 'This is not a site name (for example plant.example.com).' };
    return { base: 'https://' + u.host.toLowerCase() };
  }
  /** The app's page on that site: https://<product>.<base host><path>; a base that already is the product's host is kept. */
  function pageUrl(base, app) {
    const u = new URL(base);
    const host = u.host.startsWith(app.product + '.') ? u.host : app.product + '.' + u.host;
    return 'https://' + host + app.path;
  }
  const api = { parseBase, pageUrl };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.MedhantaSite = api;
})(typeof window !== 'undefined' ? window : globalThis);
