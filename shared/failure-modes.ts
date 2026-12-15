// D-101 (owner 15 Dec 2026): predictive maintenance in LEAD. The failure-mode library: what to do for a kind of wear or
// failure, what to check while at it, and what happens if it is ignored. The first five keys and texts are the
// Medhanta Historian's standard library (its migration 0007), so a recommendation from the Historian, from LEAD's own
// machine data and from the logbook history name the same failure mode with the same key (dedupe: same machine + same
// key). The other keys are failure modes that show up in breakdown text. `words` tag breakdown text (M3).

export interface FailureMode {
  key: string;
  name: string;
  action: string;
  checks: string;
  effect: string;
  repairHours: number;
  /** Words and word stems that point at this mode in breakdown text (lower case). */
  words: string[];
}

export const FAILURE_MODES: FailureMode[] = [
  { key: 'bearing', name: 'Pump / motor bearing wear', action: 'Replace the drive-end bearing.',
    checks: 'Check shaft alignment and lubrication; check the non-drive-end bearing too.',
    effect: 'Bearing seizure: the machine trips and stops; a utility loop may need re-sanitisation before use.', repairHours: 8,
    words: ['bearing', 'vibration', 'vibrat', 'noise', 'noisy', 'grinding', 'seiz', 'shaft', 'lubricat'] },
  { key: 'punch', name: 'Punch and die wear (tablet press)', action: 'Inspect, polish or replace the upper and lower punches and the dies of the turret.',
    checks: 'Check punch-tip lubrication and the cam track.', effect: 'Sticking and capping, rejected tablets and an unplanned stop for tooling change mid-batch.',
    repairHours: 6, words: ['punch', 'die', 'dies', 'turret', 'capping', 'sticking', 'ejection', 'cam track', 'tooling'] },
  { key: 'filter', name: 'Filter loading (AHU)', action: 'Replace the pre-filter / fine filter.', checks: 'Check the HEPA filter differential pressure after the change.',
    effect: 'Airflow falls, room pressure cascade is lost: an environmental excursion and a possible deviation.', repairHours: 3,
    words: ['filter', 'hepa', 'clog', 'choke', 'choked', 'differential pressure', 'airflow', 'dp high'] },
  { key: 'cavitation', name: 'Pump cavitation', action: 'Check the suction strainer, the NPSH and the suction valve position.',
    checks: 'Check the tank level and the inlet pipework for air.', effect: 'Impeller erosion and loss of flow in the loop.', repairHours: 4,
    words: ['cavitat', 'impeller', 'suction', 'npsh', 'strainer', 'flow low', 'loss of flow'] },
  { key: 'generic', name: 'Wear (general)', action: 'Inspect the component that drives this signal and plan its replacement.', checks: '',
    effect: 'An unplanned stop when it fails.', repairHours: 4, words: [] },
  // From breakdown text (LEAD history).
  { key: 'sensor', name: 'Sensor or transmitter fault', action: 'Check and replace the sensor (RTD, thermocouple, transmitter); calibrate the loop after the change.',
    checks: 'Check the cable, the connector and the input card; compare with a reference instrument.',
    effect: 'A wrong reading: the process runs out of its set range without an alarm, or the machine stops on a false trip.', repairHours: 3,
    words: ['rtd', 'sensor', 'thermocouple', 'transmitter', 'probe', 'reading stuck', 'stuck at', 'reading', 'pt100', 'signal lost', 'indicat'] },
  { key: 'belt', name: 'Drive belt or coupling wear', action: 'Replace the drive belt (or coupling element) and set its tension.',
    checks: 'Check the pulley alignment and wear; check the motor mounting.', effect: 'The drive slips or stops: the machine runs below set speed or stops mid-batch.',
    repairHours: 3, words: ['belt', 'slipping', 'slip', 'coupling', 'pulley', 'v-belt', 'tension'] },
  { key: 'motor', name: 'Motor or drive trip', action: 'Check the motor windings, the drive (VFD) and the overload setting; replace the failed part.',
    checks: 'Check the supply voltage and current balance; check for mechanical overload.', effect: 'The machine trips and cannot be restarted until the motor or drive is repaired.',
    repairHours: 5, words: ['motor', 'overload', 'tripped', 'trip', 'vfd', 'drive fault', 'winding', 'contactor', 'did not start', 'not start', 'mcb'] },
  { key: 'jam', name: 'Feed or transport jam', action: 'Clear the jam; inspect and adjust the feeder, guides and change parts.',
    checks: 'Check the change parts for wear and the material (cartons, foil, capsules) against its specification.',
    effect: 'Repeated stops, rejects and lost output while the jams continue.', repairHours: 2,
    words: ['jam', 'jams', 'jammed', 'stuck', 'feeder', 'segment', 'misfeed', 'carton', 'blockage', 'blocked'] },
  { key: 'seal', name: 'Seal or gasket leak', action: 'Replace the seal or gasket.', checks: 'Check the mating surfaces and the clamp; leak test after the change.',
    effect: 'Leaks, loss of vacuum or pressure, and a contamination risk.', repairHours: 3,
    words: ['seal', 'gasket', 'leak', 'leaking', 'o-ring', 'oring', 'vacuum loss'] },
  { key: 'heater', name: 'Heater or heating element failure', action: 'Check and replace the heater element or its controller.',
    checks: 'Check the heater current and the over-temperature cut-out.', effect: 'The process does not reach its temperature: longer cycles or a failed batch step.',
    repairHours: 4, words: ['heater', 'heating', 'element', 'not heating', 'temperature low', 'steam trap'] },
  { key: 'pneumatic', name: 'Pneumatic valve or cylinder fault', action: 'Check and replace the solenoid valve, cylinder or air line.',
    checks: 'Check the air pressure, the filter-regulator and for leaks.', effect: 'A valve or actuator does not move: the machine stops or a step is skipped.',
    repairHours: 2, words: ['pneumatic', 'solenoid', 'cylinder', 'actuator', 'air pressure', 'valve'] },
];

export const MODE_KEYS = FAILURE_MODES.map((m) => m.key);
export const modeByKey = (key: string | null | undefined): FailureMode =>
  FAILURE_MODES.find((m) => m.key === key) ?? FAILURE_MODES.find((m) => m.key === 'generic')!;

const norm = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9°%-]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
/** Letter fragments (3-grams) of a text: they catch spellings and word forms the word list misses. */
const grams = (s: string) => {
  const g = new Set<string>();
  const t = norm(s);
  for (let i = 0; i + 3 <= t.length; i++) g.add(t.slice(i, i + 3));
  return g;
};

export interface ModeGuess { key: string; score: number; second: string | null }

/**
 * M3: the failure mode of a breakdown text. Each library word found scores by its length (a longer phrase is more
 * specific; a whole word counts double); texts the engineer already confirmed (`known`) add letter-fragment similarity
 * (Jaccard of 3-grams) to their mode. Below a small score: 'generic'.
 */
export function guessMode(text: string, known: { text: string; key: string }[] = []): ModeGuess {
  const t = norm(text);
  const score = new Map<string, number>();
  for (const m of FAILURE_MODES) {
    let s = 0;
    for (const w of m.words) {
      if (t.includes(` ${w} `)) s += 2 * w.length;
      else if (t.includes(` ${w}`) || t.includes(w)) s += w.length;
    }
    if (s) score.set(m.key, s);
  }
  if (known.length) {
    const g = grams(text);
    for (const k of known) {
      const h = grams(k.text);
      const inter = [...g].filter((x) => h.has(x)).length;
      const sim = inter / Math.max(1, g.size + h.size - inter);
      if (sim > 0.35) score.set(k.key, (score.get(k.key) ?? 0) + Math.round(40 * sim));
    }
  }
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [best, second] = ranked;
  if (!best || best[1] < 4) return { key: 'generic', score: 0, second: null };
  return { key: best[0], score: best[1], second: second?.[0] ?? null };
}
