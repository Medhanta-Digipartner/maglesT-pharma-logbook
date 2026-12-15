import { runCalWatches } from './calibration.js';
import type { FastifyInstance } from 'fastify';
import type { Sql } from './db.js';
import { ensureCollector, machineDataMode, retention, rollup, watchCols, watchFrom, type WatchRow } from './machine-data.js';
import { pdmEnabled } from './routes/maintenance.js';

// D-101: the background work of predictive maintenance. Every minute: the 10-minute means of new machine values. Every
// 10 minutes: the approved wear watches are analysed by the shared worker (LEAD alone, switched on) and the list is
// refreshed (repeat failures, outcomes of planned work orders, dedupe with the Historian). Every hour: old values are
// thinned out. On start: the bundled collector's key (LEAD alone) or its removal (Historian linked).

type Log = (msg: string) => void;

export async function runWatches(app: FastifyInstance, sql: Sql, log: Log = () => {}) {
  if (!app.ml || machineDataMode(app) !== 'own' || !(await pdmEnabled(sql))) return 0;
  const list = await sql<WatchRow[]>`select ${watchCols(sql)} from ${watchFrom(sql)} where w.retired_at is null and g.id is not null order by w.id`;
  let n = 0;
  for (const w of list) {
    try { await app.pdmAnalyse(w.id); n++; } catch (e) { log(`wear watch ${w.id} not analysed: ${(e as Error).message}`); }
  }
  return n;
}

export function schedulePdm(app: FastifyInstance, sql: Sql, log: Log): () => void {
  const timers: NodeJS.Timeout[] = [];
  const guard = (name: string, f: () => Promise<unknown>) => {
    let busy = false;
    return () => {
      if (busy) return;
      busy = true;
      f().catch((e: Error) => log(`${name}: ${e.message}`)).finally(() => { busy = false; });
    };
  };
  void ensureCollector(sql, app.machineData, machineDataMode(app))
    .then((id) => { if (id) log(`machine data: bundled collector ${app.machineData.collectorName} ready`); })
    .catch((e: Error) => log(`machine data: collector key not written: ${e.message}`));
  const roll = guard('rollup', async () => { while ((await rollup(sql)) >= 5000) { /* catch up after a back-fill */ } });
  const thin = guard('retention', () => retention(sql));
  const watch = guard('wear watches', async () => { await runWatches(app, sql, log); await runCalWatches(app, sql); await app.pdmRefresh(); });
  timers.push(setInterval(roll, 60_000), setInterval(thin, 3600_000), setInterval(watch, 600_000));
  setTimeout(watch, 30_000).unref?.();
  for (const t of timers) t.unref?.();
  return () => timers.forEach(clearInterval);
}
