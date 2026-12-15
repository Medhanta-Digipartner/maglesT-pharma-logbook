// D-107 (owner 15 Dec 2026): each row of Home's "Open exceptions and abnormalities" explained in plain words: what
// happened, why it matters, what to do, and a short analysis of that row only (repeats, the batch's other problems).
// Fixed, explainable text by the record's type and parameter name. Advice only: the batch record and the Historian are the
// evidence. Ported by hand from the Logbook's first dashboard design (14 Nov 2026, Batchwright) to the TrueBatch and
// Historian rows (D-105).

export interface AbRow {
  key: string; kind: string; severity: 'critical' | 'major' | 'minor'; open: boolean; batch: string | null; product: string | null; where: string | null;
  what: string; value: number | null; unit: string | null; low: number | null; high: number | null; at: string; status: string; sources: string[];
}
export interface Explained { problem: string; happened: string; why: string; todo: string; analysis: string[] }

const ADVICE: [RegExp, string, string][] = [
  [/hard|breaking/i, 'Tablets that are too soft can break or crumble; too hard can dissolve slowly.', 'Check the compression force and punch settings, then re-test hardness and friability on fresh samples.'],
  [/weight|fill/i, 'A wrong weight or fill means a wrong dose.', 'Check the fill depth or dosing and the feeder; re-check the weight of 20 units after adjusting.'],
  [/thick/i, 'A wrong thickness affects packing and can point to a force or weight problem.', 'Check compression force and weight together.'],
  [/friab/i, 'High friability means tablets may break in packing and transport.', 'Check hardness and granule moisture.'],
  [/disinteg|dissol/i, 'The product may not release the drug as intended.', 'Check hardness, lubrication time and coating; ask QC whether a dissolution test is needed.'],
  [/lod|moist|water|drying/i, 'Moisture outside its range affects flow, compression and stability.', 'Check the drying time and inlet temperature, then re-test the loss on drying before the next step.'],
  [/speed|impeller|chopper|rpm/i, 'A speed outside its range changes granule size and density, and so the later steps.', 'Check the machine set point against the master record; check the granules (size, density) before going on.'],
  [/chamber|steril|f0|lethal/i, 'The sterilisation may not have reached the validated conditions: sterility of the load is not assured.', 'Do not release the load. Check the cycle record and the probes; re-sterilise or reject the load, and raise a deviation.'],
  [/temp/i, 'A temperature outside its range can harm the product or the seal.', 'Check the heater, its set point and the probe; check the units made at that time.'],
  [/press|vacuum|dp\b/i, 'A pressure outside its range can give poor seals, poor product or a cross-contamination risk.', 'Check the machine setting and the gauge calibration.'],
  [/leak|seal/i, 'A failed leak or seal check means packs may not protect the product.', 'Stop the line, check the sealing temperature and dwell time, test fresh packs, and segregate the packs made since the last good check.'],
  [/filter|integrity/i, 'A failed filter integrity test means the filtration may not have been sterile.', 'Do not release the batch. Re-test the filter, investigate, and raise a deviation.'],
  [/inspect|defect|reject/i, 'Too many defects can mean a process problem and a risk of defects reaching patients.', 'Check the reject classes, the machine and the inspector qualification; QA decides on re-inspection.'],
  [/flow|air/i, 'An airflow outside its range changes drying or coating, and so the product.', 'Check the fan, filters and set point; check the product made at that time.'],
];
const advice = (name: string) => ADVICE.find(([re]) => re.test(name)) ?? [null, 'The product made at that time may not meet its specification.', 'Check the machine setting, re-test, and decide with QA whether a deviation is needed.'];
const fig = (v: number | null, unit: string | null) => (v === null ? '—' : `${Math.round(v * 1000) / 1000}${unit ? ` ${unit}` : ''}`);
function side(r: AbRow) {
  if (r.value === null) return 'outside its limits';
  if (r.low !== null && r.value < r.low) return `below the lower limit ${fig(r.low, r.unit)}`;
  if (r.high !== null && r.value > r.high) return `above the upper limit ${fig(r.high, r.unit)}`;
  return 'outside its limits';
}
const inBatch = (r: AbRow) => (r.batch ? ` in batch ${r.batch}${r.product ? ` (${r.product})` : ''}` : '');
const fromWhere = (r: AbRow) => (r.sources.length > 1 ? `the batch record (${r.sources[0]}) and the Historian's live data` : r.sources[0] === 'Historian (live data)' ? "the Historian's live data" : `the batch record (${r.sources[0]})`);

export function explain(r: AbRow, all: AbRow[], when: (iso: string) => string): Explained {
  const [, why, todo] = advice(`${r.what} ${r.where ?? ''}`);
  const analysis: string[] = [];
  const same = all.filter((x) => x.what === r.what && x.kind === r.kind);
  const sameBatches = new Set(same.map((x) => x.batch).filter(Boolean));
  if (r.kind !== 'deviation' && same.length >= 3) analysis.push(`Repeat: "${r.what}" ${same.length} times in the last 30 days, in ${sameBatches.size} batch(es). A repeat usually has a common cause: check the instrument, the set-up or the instruction rather than this batch alone.`);
  else if (r.kind !== 'deviation') analysis.push(`Not a repeat: "${r.what}" ${same.length === 1 ? 'only this once' : `${same.length} times`} in the last 30 days.`);
  const others = r.batch ? all.filter((x) => x.batch === r.batch && x.key !== r.key) : [];
  if (others.length) analysis.push(`Batch ${r.batch} has ${others.length} other problem(s) (${[...new Set(others.map((x) => KIND_WORD[x.kind] ?? x.kind))].join(', ')}): open the batch to see them together before it is reviewed.`);
  if (r.sources.length > 1) analysis.push('Seen by both the batch record and the Historian: the same event, shown once.');
  switch (r.kind) {
    case 'reading':
      return { problem: `${r.what} out of limits`, analysis,
        happened: `${r.what} measured ${fig(r.value, r.unit)}, ${side(r)} (limits ${fig(r.low, r.unit)} to ${fig(r.high, r.unit)})${r.where ? ` at "${r.where}"` : ''}${inBatch(r)}, recorded ${when(r.at)}. Source: ${fromWhere(r)}.${r.sources.length > 1 ? ` ${r.status.split('; ').slice(1).join('; ')}.` : ''}`,
        why, todo: `${todo} If it is not explained, raise a deviation; record the decision in the batch record.` };
    case 'check':
      return { problem: `${r.what}: failed`, analysis,
        happened: `${r.what}${r.where ? ` at "${r.where}"` : ''}${inBatch(r)} did not pass (${r.status}${r.value !== null ? `, ${fig(r.value, r.unit)}` : ''}), ${when(r.at)}. Source: ${fromWhere(r)}.`,
        why, todo };
    case 'deviation':
      return { problem: r.open ? 'Deviation note waiting for a decision' : 'Deviation note (decided)', analysis,
        happened: `"${r.what}"${r.where ? ` written at "${r.where}"` : ''}${inBatch(r)}, ${when(r.at)}. Source: ${fromWhere(r)}.`,
        why: r.open ? 'Something did not go as the master record says. Until QA decides, the note holds up the batch review and release.' : `QA has decided: ${r.status.replace(/^decided: /, '')}.`,
        todo: r.open ? 'QA reads the note and records the decision in the batch record: no deviation (with the reason), or raise a deviation in Deviations.' : 'Nothing more, unless the decision was a deviation: follow it in Deviations.' };
    case 'excursion': {
      const lim = r.high ?? r.low;
      return { problem: `${r.what}: ${r.status.startsWith('action') ? 'action' : 'alert'} limit crossed`, analysis,
        happened: `${r.what}${r.where ? ` on ${r.where}` : ''} went ${r.high !== null ? 'above' : 'below'} its ${r.status.startsWith('action') ? 'action' : 'alert'} limit ${fig(lim, r.unit)} (worst ${fig(r.value, r.unit)})${inBatch(r)}, from ${when(r.at)}; ${r.status}. Source: ${fromWhere(r)}.`,
        why: `${r.status.startsWith('action') ? 'An action limit means the process left its normal range and someone must act. ' : 'An alert limit is an early warning before the action limit. '}${why}`,
        todo: `Acknowledge it in the Historian with a comment. ${todo} Compare with the batch record's readings at that time.` };
    }
    case 'spc':
      return { problem: `${r.what}: outside the validated range`, analysis,
        happened: `During batch ${r.batch ?? '—'}${r.product ? ` (${r.product})` : ''}, ${r.what}${r.where ? ` on ${r.where}` : ''} reached ${fig(r.value, r.unit)}, outside its validated range ${fig(r.low, r.unit)} to ${fig(r.high, r.unit)} (batch started ${when(r.at)}). Source: ${fromWhere(r)}.`,
        why: 'Outside the validated range the process is not covered by the process validation (continued process verification). It may still be in specification, but QA must judge it.',
        todo: 'Check the set-up and the batch record at that step; review the parameter in the Historian\'s CPV report; QA decides whether a deviation is needed.' };
    default:
      return { problem: r.what, analysis, happened: `${r.what}${r.where ? ` on ${r.where}` : ''}${inBatch(r)}, ${when(r.at)}. Source: ${fromWhere(r)}.`,
        why: 'The Historian found a change from the normal behaviour (drift or anomaly) that may lead to a problem.', todo: 'Look at the finding in the Historian and decide whether the machine or process needs a check.' };
  }
}

export const KIND_WORD: Record<string, string> = { reading: 'readings out of limits', check: 'failed checks', deviation: 'deviation notes', excursion: 'live excursions',
  spc: 'outside the validated range', finding: 'Historian findings' };
