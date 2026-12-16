import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { audit } from '../audit.js';
import { SESSION_COOKIE, asPermissions, loadSession, newSessionId, requirePermission, sessionKey } from '../auth.js';
import { challengeOf, newVerifier, type SignOn } from '../signon.js';
import { MEANINGS, makeProof } from '../signatures.js';

// B1-2 (D-29): sign-on through Medhanta core (platform PL-01). /login sends the browser to core, /cb comes back
// with a code; the Logbook permissions come from core's token only. A person without a Logbook permission is refused.

// A started sign-on lives in a short cookie on this browser only (state + PKCE verifier): /cb accepts only the
// state this browser started (no login CSRF), and nothing is kept on the server.
const PENDING_COOKIE = 'signon';
// D-91: where to send the browser after a QR-scan sign-in; only a same-origin item link /e/<token> is allowed.
const NEXT_COOKIE = 'signon_next';
// D-109: the phone Entries screen (/entries) is the other page a sign-in may come back to.
const SAFE_NEXT = /^\/(?:e\/[A-Za-z0-9_-]{16,128}|entries)$/;
// MED-01: the pending sign-on is HMAC-signed with the proof key, so its start time cannot be forged, and a password
// entered more than 2 minutes ago does not make a signature.
const SIGN_MAX_AGE_MS = 120_000;
const pendingMac = (key: Buffer, value: string) => createHmac('sha256', key).update(value).digest('base64url');
export const sealPending = (key: Buffer, value: string) => `${value}.${pendingMac(key, value)}`;
export function openPending(key: Buffer, cookie = ''): string {
  const at = cookie.lastIndexOf('.');
  const value = cookie.slice(0, at);
  const mac = Buffer.from(cookie.slice(at + 1));
  const want = Buffer.from(pendingMac(key, value));
  return at > 0 && mac.length === want.length && timingSafeEqual(mac, want) ? value : '';
}
const PENDING_SECONDS = 600;
const page = (title: string, text: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#333}a{color:#e8590c}</style>
</head><body><h1>${title}</h1><p>${text}</p><p><a href="/login">Sign in again</a></p></body></html>`;

// Hands the outcome to the sign dialog that opened this window, then closes it.
// The page holds a proof: never cached.
const signPage = (msg: { signProof: string } | { signError: string }) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Cache-Control" content="no-store"><title>Signature</title></head><body><p>${'signError' in msg ? msg.signError : 'Password confirmed.'} You can close this window.</p>
<script>if (window.opener) { window.opener.postMessage(${JSON.stringify(msg).replace(/</g, '\\u003c')}, location.origin); window.close(); }</script>
</body></html>`;

export function authRoutes(app: FastifyInstance, sql: Sql, signOn: SignOn) {
  app.get('/login', async (req, reply) => {
    const q = z.object({ login_hint: z.string().max(40).optional(), next: z.string().max(200).optional() }).parse(req.query);
    const state = newVerifier();
    const verifier = newVerifier();
    // Lax: the cookie must come back on core's top-level redirect to /cb.
    void reply.setCookie(PENDING_COOKIE, sealPending(app.proofKey, `${state}.${verifier}`), { path: '/cb', httpOnly: true, sameSite: 'lax', secure: app.cookieSecure, maxAge: PENDING_SECONDS });
    // D-91: a QR scan of a signed-out person comes here with ?next=/e/<token>; /cb sends the browser back there after
    // sign-in. Only an /e/<token> link or /entries (D-109) is honoured (same-origin paths, so never an open redirect).
    if (q.next && SAFE_NEXT.test(q.next)) {
      void reply.setCookie(NEXT_COOKIE, q.next, { path: '/cb', httpOnly: true, sameSite: 'lax', secure: app.cookieSecure, maxAge: PENDING_SECONDS });
    }
    return reply.redirect(signOn.authUrl({ state, challenge: challengeOf(verifier), loginHint: q.login_hint }));
  });

  // B1-4 (PL-05): a signature starts here, in a small window the sign dialog opens. Core asks the signed-in person
  // for their password again (prompt=login, max_age=0); /cb then hands the dialog a short signing proof.
  app.get('/sign', async (req, reply) => {
    // The meanings the person is about to sign, as the sign dialog shows them; the proof is good for those only.
    const q = z.object({ meanings: z.string().regex(/^[a-z_]+(,[a-z_]+){0,1}$/) }).safeParse(req.query);
    if (!q.success || !q.data.meanings.split(',').every((m) => (MEANINGS as readonly string[]).includes(m))) {
      return reply.code(400).header('cache-control', 'no-store').type('text/html').send(signPage({ signError: 'Unknown signature meaning.' }));
    }
    const sid = req.cookies[SESSION_COOKIE];
    const user = sid ? await loadSession(sql, signOn, sid) : null;
    if (!user) return reply.code(401).header('cache-control', 'no-store').type('text/html').send(signPage({ signError: 'Your session has ended. Sign in again.' }));
    const state = newVerifier();
    const verifier = newVerifier();
    void reply.setCookie(PENDING_COOKIE, sealPending(app.proofKey, `${state}.${verifier}.sign.${Date.now()}.${q.data.meanings}`), { path: '/cb', httpOnly: true, sameSite: 'lax', secure: app.cookieSecure, maxAge: PENDING_SECONDS });
    return reply.redirect(signOn.authUrl({ state, challenge: challengeOf(verifier), prompt: 'login', loginHint: user.username }));
  });

  app.get('/cb', async (req, reply) => {
    const q = z.object({ code: z.string().min(1), state: z.string().min(1) }).safeParse(req.query);
    const [state, verifier, mode, startedAt, meanings] = openPending(app.proofKey, req.cookies[PENDING_COOKIE]).split('.');
    void reply.clearCookie(PENDING_COOKIE, { path: '/cb' });
    if (!q.success || !state || !verifier || state !== q.data.state) {
      return reply.code(400).type('text/html').send(page('Sign-in expired', 'This sign-in link is no longer valid.'));
    }
    let who;
    try {
      who = await signOn.exchange(q.data.code, verifier);
    } catch {
      if (mode === 'sign') return reply.header('cache-control', 'no-store').type('text/html').send(signPage({ signError: 'Your password was not confirmed.' }));
      return reply.code(401).type('text/html').send(page('Sign-in failed', 'The sign-in service did not confirm who you are.'));
    }
    // The signature itself checks that this is the signed-in person, holding the code it needs (authenticateSigner).
    if (mode === 'sign') {
      // PL-05: core must have asked for the password after this signature started (prompt=login, max_age=0 are only
      // a request; the ID token's auth_time shows what core did). One second's leeway: auth_time has whole seconds.
      const started = Number(startedAt);
      if (!startedAt || !Number.isFinite(started) || !who.authTime || who.authTime * 1000 < started - 1000
        || Date.now() - who.authTime * 1000 > SIGN_MAX_AGE_MS) {
        return reply.header('cache-control', 'no-store').type('text/html').send(signPage({ signError: 'Your password was not asked for again. Try again.' }));
      }
      return reply.header('cache-control', 'no-store').type('text/html').send(signPage({ signProof: makeProof(app.proofKey, who, (meanings ?? '').split(',')) }));
    }
    const permissions = asPermissions(who.permissions);
    const name = who.name.trim() || who.login;
    const outcome = await sql.begin(async (tx) => {
      // The id map: one users row per core employee, made at first sign-on (D-29). The login never changes in core.
      // A login the id map cannot take: one a local account not yet moved still holds, or outside its pattern.
      const [taken] = await tx`select 1 from users where username = ${who.login} and employee_id is distinct from ${who.sub}`;
      if (taken || !/^[a-z0-9._-]{3,40}$/.test(who.login)) return { refused: 'login' as const };
      const [u] = await tx<{ id: number }[]>`
        insert into users (employee_id, username, full_name, password_hash, must_change_password)
        values (${who.sub}, ${who.login}, ${name}, '-', false)
        on conflict (employee_id) do update set full_name = excluded.full_name
        returning id::int`;
      if (!u) return { refused: 'login' as const };
      if (!permissions.length) {
        await audit(tx, { actorId: u.id, action: 'login.failed', objectType: 'user', objectId: u.id, reason: 'no Logbook permission' });
        return { refused: 'role' as const };
      }
      const sessionId = newSessionId();
      await tx`insert into sessions (id, user_id, permissions, refresh_token, id_token)
               values (${sessionKey(sessionId)}, ${u.id}, ${permissions}, ${who.refreshToken ?? null}, ${who.idToken ?? null})`;
      await tx`update users set last_login_at = now() where id = ${u.id}`;
      await audit(tx, { actorId: u.id, action: 'login', objectType: 'user', objectId: u.id, new: { permissions } });
      return { sessionId };
    }).catch((e: { code?: string }) => {
      // Two people signing on with one login at once, or a value the id map refuses.
      if (e.code === '23505' || e.code === '23514') return { refused: 'login' as const };
      throw e;
    });
    if ('refused' in outcome) {
      return reply.code(403).type('text/html').send(outcome.refused === 'role'
        ? page('No access', 'You have no right to use Medhanta LEAD. Ask your administrator.')
        : page('Login cannot be used', 'This login cannot be used in Medhanta LEAD. Ask your administrator.'));
    }
    void reply.setCookie(SESSION_COOKIE, outcome.sessionId, { path: '/', httpOnly: true, sameSite: 'strict', secure: app.cookieSecure });
    // D-91: back to the scanned item link if one was started (and only such a link); otherwise the home page.
    const next = req.cookies[NEXT_COOKIE];
    if (next) void reply.clearCookie(NEXT_COOKIE, { path: '/cb' });
    return reply.redirect(next && SAFE_NEXT.test(next) ? next : '/');
  });

  // Ends the Logbook session and returns where the browser goes to end the core session too.
  app.post('/api/logout', async (req, reply) => {
    // Read straight from the stored session (the request hook skips logout), so a session that just went idle or was
    // refused by core still sends the browser to end core's session too (shared terminals, PL-01).
    let idToken: string | null = null;
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) {
      await sql.begin(async (tx) => {
        const [s] = await tx<{ id_token: string | null; user_id: number }[]>`
          delete from sessions where id = ${sessionKey(sid)} returning id_token, user_id::int`;
        if (!s) return;
        idToken = s.id_token;
        await audit(tx, { actorId: s.user_id, action: 'logout', objectType: 'user', objectId: s.user_id });
      });
    }
    void reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true, logoutUrl: signOn.logoutUrl(idToken) };
  });

  // OIDC Back-Channel Logout 1.0: core posts a signed logout token here when the person signs out at core (or core
  // signs them in as someone else on that browser). Every Logbook session of that person ends at once, so a shared
  // terminal never shows the previous person (PL-01). Not under /api: core posts a form, server to server.
  app.register(async (inst) => {
    inst.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, new URLSearchParams(String(body))));
    inst.post('/backchannel-logout', async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      const token = req.body instanceof URLSearchParams ? req.body.get('logout_token') : null;
      let who: { sub: string };
      try {
        if (!token) throw new Error('no logout token');
        who = await signOn.verifyLogoutToken(token);
      } catch {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      await sql.begin(async (tx) => {
        const ended = await tx<{ user_id: number }[]>`
          delete from sessions s using users u where u.id = s.user_id and u.employee_id = ${who.sub} returning s.user_id::int`;
        const userId = ended[0]?.user_id;
        if (userId !== undefined) {
          await audit(tx, { actorId: userId, action: 'logout', objectType: 'user', objectId: userId, reason: `signed out at Medhanta core (${ended.length} session${ended.length === 1 ? '' : 's'} ended)` });
        }
      });
      return reply.code(200).send();
    });
  });

  const meOf = (u: NonNullable<FastifyRequest['user']>) => ({ id: u.id, username: u.username, fullName: u.fullName, permissions: u.permissions });
  app.get('/api/me', { preHandler: requirePermission() }, async (req) => meOf(req.user!));
  // The first screen asks here: signed out is an answer (200, null), not a 401 in the browser console (as core's /api/session).
  app.get('/api/session', async (req) => ({ me: req.user ? meOf(req.user) : null }));
}
