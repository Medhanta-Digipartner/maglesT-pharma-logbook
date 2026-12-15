// D-101: client of the ML worker. LEAD runs the Medhanta Historian's own worker image (compose service logbook-ml; CPU
// only, internal network, no database): the same wear-trend and remaining-life analysis (/pdm) as the Historian, not a
// copy. Without ML_URL (or while the worker does not answer) LEAD's machine-data watches show "not analysed" and make
// no recommendations; everything else works.

export interface MlClient {
  call<T = unknown>(path: string, body: unknown, timeoutMs?: number): Promise<T>;
  health(): Promise<boolean>;
}

export class MlOff extends Error {
  statusCode = 503;
  constructor(msg = 'The analysis worker is not set up or not answering. Ask your administrator.') { super(msg); }
}

// The worker is CPU-bound: at most 2 calls at a time from this app, the others wait their turn.
const MAX_PARALLEL = 2;
let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(f: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => waiting.push(r));
  running++;
  try { return await f(); } finally { running--; waiting.shift()?.(); }
}

export function httpMlClient(base: string): MlClient {
  const root = base.replace(/\/$/, '');
  return {
    call: <T>(path: string, body: unknown, timeoutMs = 120_000) => slot(async () => {
      let res: Response;
      try {
        res = await fetch(`${root}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      } catch {
        throw new MlOff();
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let detail = text;
        try { detail = JSON.stringify((JSON.parse(text) as { detail?: unknown }).detail ?? text); } catch { /* plain text */ }
        throw Object.assign(new Error(`Analysis worker: ${detail.slice(0, 300)}`), { statusCode: res.status >= 500 ? 502 : 400 });
      }
      return (await res.json()) as T;
    }),
    health: async () => {
      try { return (await fetch(`${root}/health`, { signal: AbortSignal.timeout(5000) })).ok; } catch { return false; }
    },
  };
}
