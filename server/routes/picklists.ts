import type { FastifyInstance } from 'fastify';
import type { Sql } from '../db.js';
import { requirePermission } from '../auth.js';

// LB-7 (fix round 4 Dec 2026), pull, don't type: what an entry form offers to pick in its free-text boxes. A typed value
// is still allowed (the boxes stay text boxes; the list only suggests).
// - deviationRef: the deviations of the Deviations product (open ones, and those of the last 180 days), when linked.
// - agent, disinfectantLot: the cleaning agents and disinfectant lots recorded in the last 180 days, newest first.
export interface Choice { value: string; label: string }
export interface PickLists { deviationsLinked: boolean; deviationRef: Choice[]; agent: Choice[]; disinfectantLot: Choice[] }

const CLEANINGS = ['area_cleaning', 'equipment_cleaning'];

export function pickListRoutes(app: FastifyInstance, sql: Sql) {
  app.get('/api/pick-lists', { preHandler: requirePermission() }, async (): Promise<PickLists> => {
    const [devs, used] = await Promise.all([
      app.deviations?.recent ? app.deviations.recent().catch(() => null) : Promise.resolve(null),
      sql<{ field: string; value: string }[]>`
        select field, value from (
          select f.field, f.value, max(e.activity_start) as last
          from entries e cross join lateral (values ('agent', e.data->>'agent'), ('disinfectantLot', e.data->>'disinfectantLot')) f(field, value)
          where e.logbook_type in ${sql(CLEANINGS)} and e.activity_start > now() - interval '180 days' and coalesce(btrim(f.value), '') <> ''
          group by f.field, f.value) v
        order by last desc limit 400`,
    ]);
    const of = (field: string) => used.filter((u) => u.field === field).map((u) => ({ value: u.value, label: u.value }));
    return {
      deviationsLinked: devs !== null,
      deviationRef: (devs ?? []).map((d) => ({ value: d.number, label: [d.number, d.title, d.status].filter(Boolean).join(' · ') })),
      agent: of('agent'),
      disinfectantLot: of('disinfectantLot'),
    };
  });
}
