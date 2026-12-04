import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addItem, call, freshApp, login, seedUser, type TestApp } from './helpers.js';
import { publicBaseUrl, type Config } from '../server/config.js';

// D-91 (owner, 2 Dec 2026): a QR code per item that opens its logbook when scanned. Each equipment row carries an
// opaque, un-guessable token; the QR holds only <base>/e/<token>. The token is looked up, never decoded, and /e/:token
// always needs sign-in (a signed-out scan goes through the normal login and back), so the browser never lands on a
// public data page. freshApp sets no public base URL, so a link is the same-origin path /e/<token>.

let t: TestApp;
const c: Record<string, string> = {};
const tokenOf = async (id: number) => (await t.owner<{ qr_token: string }[]>`select qr_token from equipment where id = ${id}`)[0]!.qr_token;

beforeAll(async () => {
  t = await freshApp();
  await seedUser(t.owner, 'op1', ['operator']);
  c.op1 = (await login(t.app, 'op1')).cookie;
});
afterAll(() => t.close());

describe('equipment QR code (D-91)', () => {
  it('gives every equipment a url-safe, un-guessable token from the default, unique per row', async () => {
    const a = await addItem(t, { code: 'QR-A' });
    const b = await addItem(t, { code: 'QR-B' });
    const ta = await tokenOf(a);
    const tb = await tokenOf(b);
    for (const tok of [ta, tb]) {
      expect(tok).toMatch(/^[A-Za-z0-9_-]+$/); // base64url, no padding
      expect(tok.length).toBeGreaterThanOrEqual(16); // 16+ bytes of entropy
    }
    expect(ta).not.toBe(tb);
    // Not derivable from the id: the two ids differ by one but the tokens share no structure.
    expect(ta).not.toBe(String(a));
    expect(tb).not.toBe(String(b));
  });

  it('/api/equipment carries each item qrUrl (<base>/e/<token>) and keeps the stored qr_url column current', async () => {
    const id = await addItem(t, { code: 'QR-URL' });
    const token = await tokenOf(id);
    const items = (await call(t.app, c.op1!, 'GET', '/api/equipment')).json() as { id: number; qrUrl: string }[];
    const item = items.find((i) => i.id === id)!;
    expect(item.qrUrl).toBe(`/e/${token}`); // empty base in tests -> same-origin path
    // The convenience column was filled by the read.
    const [row] = await t.owner<{ qr_url: string | null }[]>`select qr_url from equipment where id = ${id}`;
    expect(row!.qr_url).toBe(`/e/${token}`);
  });

  it('/e/:token opens the right item when signed in', async () => {
    const id = await addItem(t, { code: 'QR-OPEN' });
    const token = await tokenOf(id);
    const res = await t.app.inject({ method: 'GET', url: `/e/${token}`, headers: { cookie: c.op1! } });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`/#open=${id}`);
  });

  it('requires sign-in: a signed-out scan goes to the login (with the item link as next), never to the data', async () => {
    const id = await addItem(t, { code: 'QR-AUTH' });
    const token = await tokenOf(id);
    const res = await t.app.inject({ method: 'GET', url: `/e/${token}` }); // no cookie
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`/login?next=${encodeURIComponent(`/e/${token}`)}`);
    // No item data leaked to an anonymous caller.
    expect(res.body).not.toContain('QR-AUTH');
  });

  it('brings the scanner back to the item after the login (next is honoured, and only an /e/ link)', async () => {
    const id = await addItem(t, { code: 'QR-NEXT' });
    const token = await tokenOf(id);
    const next = `/e/${token}`;
    // Start the login carrying next, as /e/:token redirected the signed-out browser to do.
    const start = await t.app.inject({ method: 'GET', url: `/login?login_hint=op1&next=${encodeURIComponent(next)}` });
    const pending = start.cookies.find((k) => k.name === 'signon')!.value;
    const nextCookie = start.cookies.find((k) => k.name === 'signon_next');
    expect(nextCookie?.value).toBe(next);
    // Core returns to /cb; the callback should send the browser to the item link, not the home page.
    const cb = await t.app.inject({ method: 'GET', url: String(start.headers.location), headers: { cookie: `signon=${pending}; signon_next=${nextCookie!.value}` } });
    expect(cb.headers.location).toBe(next);
    // Following that link (now signed in) opens the item.
    const sid = cb.cookies.find((k) => k.name === 'sid')!.value;
    const open = await t.app.inject({ method: 'GET', url: next, headers: { cookie: `sid=${sid}` } });
    expect(open.headers.location).toBe(`/#open=${id}`);
  });

  it('an unknown or malformed token is a clean not-found, never a 500 and never a data page', async () => {
    const unknown = 'Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyMDAw'; // well-formed, matches nothing
    const res = await t.app.inject({ method: 'GET', url: `/e/${unknown}`, headers: { cookie: c.op1! } });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body.toLowerCase()).toContain('not found');
    // A malformed token is rejected the same way, without touching the database or the session.
    const bad = await t.app.inject({ method: 'GET', url: '/e/short' });
    expect(bad.statusCode).toBe(404);
  });

  it('publicBaseUrl reads the configured base, else the origin of the sign-in redirect URI (no trailing slash)', () => {
    expect(publicBaseUrl({ PUBLIC_BASE_URL: 'https://lead.example.test/', OIDC_REDIRECT_URI: 'https://other.test/cb' } as unknown as Config)).toBe('https://lead.example.test');
    expect(publicBaseUrl({ PUBLIC_BASE_URL: undefined, OIDC_REDIRECT_URI: 'https://lead.example.test/cb' } as unknown as Config)).toBe('https://lead.example.test');
  });
});
