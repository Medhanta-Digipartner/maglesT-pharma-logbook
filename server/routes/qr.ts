import type { FastifyInstance } from 'fastify';
import type { Sql } from '../db.js';
import { SESSION_COOKIE, loadSession } from '../auth.js';
import type { SignOn } from '../signon.js';

// D-91: the QR link printed on an item's label. The QR holds only this URL (no item data); the token is looked up,
// never decoded. The page it opens always needs sign-in: a signed-out scanner is sent through the normal Medhanta
// login and brought back here (the login carries ?next), so the browser never lands on a public data page.

// A token is base64url (A-Za-z0-9_-). Anything else is simply "not found": the lookup decides, nothing is revealed.
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

const page = (status: number, title: string, text: string) => ({ status, title, text });
const render = ({ title, text }: { title: string; text: string }) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Medhanta LEAD</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#333}a{color:#e8590c}</style>
</head><body><h1>${title}</h1><p>${text}</p><p><a href="/">Go to Medhanta LEAD</a></p></body></html>`;

export function qrRoutes(app: FastifyInstance, sql: Sql, signOn: SignOn) {
  app.get<{ Params: { token: string } }>('/e/:token', async (req, reply) => {
    const { token } = req.params;
    const notFound = page(404, 'Item not found', 'This QR code does not match any item in the Logbook. It may have been removed, or the code may be damaged. Check with your administrator.');
    if (!TOKEN.test(token)) {
      return reply.code(notFound.status).type('text/html').send(render(notFound));
    }
    // This path is not under /api, so the request hook does not load the session: do it here, as /sign does.
    const sid = req.cookies[SESSION_COOKIE];
    const user = sid ? await loadSession(sql, signOn, sid) : null;
    if (!user) {
      // Send the scanner through the normal login, then back to this same link (the equipment page, never a public one).
      return reply.redirect(`/login?next=${encodeURIComponent(`/e/${token}`)}`);
    }
    const [row] = await sql<{ id: number }[]>`select id::int from equipment where qr_token = ${token}`;
    if (!row) return reply.code(notFound.status).type('text/html').send(render(notFound));
    // Open the item's existing logbook page in the single-page app (the same page the scan box and Home open).
    return reply.redirect(`/#open=${row.id}`);
  });
}
