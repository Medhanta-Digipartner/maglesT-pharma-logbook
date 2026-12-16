import { useEffect, useRef, useState } from 'react';
import { dayText } from '../../../server/dates.js';
import type { HistoryChart, PdmChart, SignalChart } from '../../../server/pdm-charts.js';
import { serverNowMs } from '../clock.js';

// D-108 (owner 16 Dec 2026): the chart of each recommendation on the item's "Predictive maintenance" tab. The numbers come
// from the server (server/pdm-charts.ts); here they are only drawn. The drawing is as wide as the card (no shrunken text on
// a phone), in the wear chart's colours: readings blue, the expected rise orange dashed, the limit red, the normal level
// green, the plan-by date amber.

const DAY = 86400_000;
const fig = (v: number | null | undefined) => (v == null ? '—' : String(Math.round(v * 10) / 10));
const short = (t: number) => dayText(new Date(t), { withYear: false });
const long = (t: number) => dayText(new Date(t));
const dueMs = (day: string) => Date.parse(`${day}T12:00:00+05:30`);
const days = (d: number) => `${Math.round(d)} day${Math.round(d) === 1 ? '' : 's'}`;

/** The width of the box the chart sits in (so 12 px text stays 12 px on a phone). */
function useWidth(): [React.RefObject<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const set = () => setW(Math.max(300, Math.min(760, Math.round(el.clientWidth || 640))));
    set();
    if (typeof ResizeObserver === 'undefined') return;
    const o = new ResizeObserver(set);
    o.observe(el);
    return () => o.disconnect();
  }, []);
  return [ref, w];
}

/** A label kept inside the drawing: anchored at its start near the left edge, at its end near the right. */
const anchor = (x: number, L: number, R: number): 'start' | 'middle' | 'end' => (x - L < 50 ? 'start' : R - x < 50 ? 'end' : 'middle');

export function PdmChartView({ c }: { c: PdmChart }) {
  return c.kind === 'signal' ? <SignalChartView c={c} /> : <HistoryChartView c={c} />;
}

/** A Historian recommendation: the signal's readings, its normal level and limit, the expected rise and its range. */
export function SignalChartView({ c }: { c: SignalChart }) {
  const [ref, W] = useWidth();
  const now = serverNowMs();
  const due = dueMs(c.due);
  const pts = c.points;
  const unit = c.unit ? ` ${c.unit}` : '';
  const x0 = pts.length ? pts[0]![0] : Math.min(c.at, now) - 14 * DAY;
  const reachEnd = Math.max(c.at, now, due, c.reachAt ?? 0, c.reachLow ?? 0);
  // The latest end of the range may be far off: the chart shows half again the span, then the range runs off its edge.
  const x1raw = c.reachHigh != null ? Math.min(c.reachHigh, reachEnd + 0.5 * (reachEnd - x0)) : reachEnd;
  const x1 = Math.max(x1raw, x0 + DAY) + (Math.max(x1raw, x0 + DAY) - x0) * 0.03;
  const ys = [...pts.map((p) => p[1]), ...[c.baseline, c.threshold, c.current].filter((v): v is number => v != null)];
  if (!ys.length) return <p className="muted">No figures to draw for this recommendation.</p>;
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y1 === y0) { y0 -= 1; y1 += 1; }
  const pad = (y1 - y0) * 0.12;
  y0 -= pad; y1 += pad;
  const H = 230, L = 52, R = 12, T = 30, B = 28;
  const x = (t: number) => L + ((t - x0) / (x1 - x0)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
  const thr = c.threshold, cur = c.current;
  const forecast = thr != null && cur != null && c.reachAt != null;
  // The likely range: between the earliest and the latest line to the limit, cut at the chart's right edge.
  let range = '';
  if (thr != null && cur != null && c.reachLow != null && c.reachHigh != null) {
    const xe = x1;
    const hiAt = Math.min(c.reachHigh, xe);
    const hiVal = c.reachHigh <= xe ? thr : cur + (thr - cur) * ((xe - c.at) / (c.reachHigh - c.at));
    const loAt = Math.min(c.reachLow, xe);
    const loVal = c.reachLow <= xe ? thr : cur + (thr - cur) * ((xe - c.at) / (c.reachLow - c.at));
    const poly: [number, number][] = [[c.at, cur], [loAt, loVal]];
    if (c.reachLow <= xe) poly.push([hiAt, thr]);
    if (c.reachHigh > xe) poly.push([xe, hiVal]);
    range = poly.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('') + 'Z';
  }
  const inX = (t: number | null) => t != null && t >= x0 && t <= x1;
  const label = `${c.signal} readings with the normal level, the limit and the expected rise to the limit`;
  return (
    <div ref={ref} className="pdm-chart">
      <svg className="wear-chart pdm-signal" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={label}>
        <line x1={L} y1={T} x2={L} y2={H - B} className="axis" />
        <line x1={L} y1={H - B} x2={W - R} y2={H - B} className="axis" />
        <text x={L - 6} y={T + 4} textAnchor="end" className="tick">{fig(y1)}</text>
        <text x={L - 6} y={H - B} textAnchor="end" className="tick">{fig(y0)}</text>
        <text x={L} y={H - 8} className="tick">{short(x0)}</text>
        <text x={W - R} y={H - 8} textAnchor="end" className="tick">{short(x1)}</text>
        {range && <path d={range} className="range" />}
        {c.baseline != null && <><line x1={L} x2={W - R} y1={y(c.baseline)} y2={y(c.baseline)} className="baseline" />
          <text x={W - R - 4} y={y(c.baseline) + (thr != null && thr < c.baseline ? -5 : 14)} textAnchor="end" className="tick ok">Normal {fig(c.baseline)}{unit}</text></>}
        {thr != null && <><line x1={L} x2={W - R} y1={y(thr)} y2={y(thr)} className="threshold" />
          <text x={L + 4} y={y(thr) - 5} className="tick bad">Limit {fig(thr)}{unit}</text></>}
        {inX(now) && <><line x1={x(now)} x2={x(now)} y1={T} y2={H - B} className="today-line" />
          <text x={x(now)} y={T - 18} textAnchor={anchor(x(now), L, W - R)} className="tick">Today</text></>}
        {inX(due) && <><line x1={x(due)} x2={x(due)} y1={T - 2} y2={H - B} className="due-line" />
          <text x={x(due)} y={T - 6} textAnchor={anchor(x(due), L, W - R)} className="tick warn">Plan by {short(due)}</text></>}
        {inX(c.onsetAt) && <line x1={x(c.onsetAt!)} x2={x(c.onsetAt!)} y1={H - B - 8} y2={H - B} className="onset"><title>{`Wear started ${long(c.onsetAt!)}`}</title></line>}
        {pts.length > 1 && <path d={path} className={c.drawnFrom === 'readings' ? 'series' : 'series figures'} />}
        {forecast && <path d={`M${x(c.at).toFixed(1)},${y(cur!).toFixed(1)}L${x(Math.min(c.reachAt!, x1)).toFixed(1)},${y(c.reachAt! <= x1 ? thr! : cur! + (thr! - cur!) * ((x1 - c.at) / (c.reachAt! - c.at))).toFixed(1)}`} className="forecast" />}
        {forecast && inX(c.reachAt) && <circle cx={x(c.reachAt!)} cy={y(thr!)} r={4.5} className="reach"><title>{`Expected to reach the limit around ${long(c.reachAt!)}`}</title></circle>}
        {cur != null && inX(c.at) && <circle cx={x(c.at)} cy={y(cur)} r={4} className="now-pt"><title>{`Last value ${fig(cur)}${unit}`}</title></circle>}
      </svg>
      <p className="pdm-legend muted small">
        <span className="sw sw-series" />{c.drawnFrom === 'readings' ? `readings (${c.hoursPerPoint <= 1 ? 'hourly' : `${c.hoursPerPoint}-hour`} averages)` : 'from the Historian\'s figures'}
        <span className="sw sw-forecast" />expected rise <span className="sw sw-range" />likely range <span className="sw sw-limit" />limit <span className="sw sw-normal" />normal level
        {c.onsetAt != null && c.onsetAt >= x0 && <><span className="sw sw-onset" />wear started</>}
      </p>
      <ul className="plain pdm-facts">
        <li>{c.signal} {c.drawnFrom === 'readings' ? <>last reading <strong>{fig(cur)}{unit}</strong> ({long(c.at)})</> : <>now <strong>{fig(cur)}{unit}</strong></>}
          {c.baseline != null && <>, normal {fig(c.baseline)}</>}{thr != null && <>, limit {fig(thr)}</>}.{c.onsetAt != null && <> The wear started on {long(c.onsetAt)}.</>}</li>
        {c.reachAt == null && cur != null && thr != null && c.baseline != null && (cur - thr) * Math.sign(thr - c.baseline) >= 0 ? <li><strong>At or past the limit.</strong></li>
          : c.reachAt != null && <li>At this rate it reaches the limit around <strong>{long(c.reachAt)}</strong>
            {c.reachLow != null && c.reachHigh != null && <> (between {long(c.reachLow)} and {long(c.reachHigh)})</>}.</li>}
        <li>Plan the work by <strong>{long(due)}</strong>.</li>
        {c.restartedAt != null && <li className="muted">Readings before {long(c.restartedAt)} are left out: the signal stepped back then (part changed), so the trend starts again there.</li>}
        {c.drawnFrom === 'figures' && <li className="muted">No readings of this signal from the Historian: the line joins the Historian's own figures (the normal level when the wear started and the value now).</li>}
      </ul>
    </div>
  );
}

/** A LEAD repeat-failure recommendation: the item's breakdowns and work on a timeline, the gap and the next one expected. */
export function HistoryChartView({ c }: { c: HistoryChart }) {
  const [ref, W] = useWidth();
  const now = serverNowMs();
  const due = dueMs(c.due);
  const same = c.events.filter((e) => e.kind === 'same');
  const others = c.events.filter((e) => e.kind === 'other').length;
  const work = c.events.filter((e) => e.kind === 'work').length;
  const ts = [...c.events.map((e) => e.at), now, due, ...(c.nextAt != null ? [c.nextAt] : [])];
  const span0 = Math.min(...ts), span1 = Math.max(...ts);
  const padT = Math.max(7 * DAY, (span1 - span0) * 0.05);
  const x0 = span0 - padT, x1 = span1 + padT;
  const H = 136, L = 14, R = 14, Y = 84;
  const x = (t: number) => L + ((t - x0) / (x1 - x0)) * (W - L - R);
  const last = same[same.length - 1];
  return (
    <div ref={ref} className="pdm-chart">
      <svg className="wear-chart pdm-history" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img"
        aria-label={`Breakdowns of this machine on a timeline, with the next ${c.modeName.toLowerCase()} expected`}>
        <line x1={L} x2={W - R} y1={Y} y2={Y} className="axis" />
        <line x1={L} x2={L} y1={Y - 5} y2={Y + 5} className="axis" />
        <line x1={W - R} x2={W - R} y1={Y - 5} y2={Y + 5} className="axis" />
        <text x={L} y={H - 4} className="tick">{short(x0)}</text>
        <text x={W - R} y={H - 4} textAnchor="end" className="tick">{short(x1)}</text>
        <line x1={x(now)} x2={x(now)} y1={36} y2={Y + 10} className="today-line" />
        <text x={x(now)} y={16} textAnchor={anchor(x(now), L, W - R)} className="tick">Today</text>
        <line x1={x(due)} x2={x(due)} y1={34} y2={Y + 10} className="due-line" />
        <text x={x(due)} y={30} textAnchor={anchor(x(due), L, W - R)} className="tick warn">Plan by {short(due)}</text>
        {same.slice(1).map((e, i) => {
          const a = x(same[i]!.at), b = x(e.at);
          return <g key={`gap-${e.ref}`}><path d={`M${a},${Y - 10}Q${(a + b) / 2},${Y - 34} ${b},${Y - 10}`} className="gap" />
            <text x={(a + b) / 2} y={Y - 26} textAnchor="middle" className="tick">{days((e.at - same[i]!.at) / DAY)}</text></g>;
        })}
        {last && c.nextAt != null && <g><path d={`M${x(last.at)},${Y - 10}Q${(x(last.at) + x(c.nextAt)) / 2},${Y - 34} ${x(c.nextAt)},${Y - 10}`} className="gap next" />
          <circle cx={x(c.nextAt)} cy={Y} r={7} className="ev-next"><title>{`Next one expected around ${long(c.nextAt)} if the cause stays`}</title></circle>
          <text x={x(c.nextAt)} y={Y + 24} textAnchor={anchor(x(c.nextAt), L, W - R)} className="tick bad">Next? {short(c.nextAt)}</text></g>}
        {c.events.map((e) => e.kind === 'work'
          ? <rect key={e.ref} x={x(e.at) - 4.5} y={Y - 4.5} width={9} height={9} className="ev-work"><title>{`${long(e.at)}: ${e.label}`}</title></rect>
          : <circle key={e.ref} cx={x(e.at)} cy={Y} r={e.kind === 'same' ? 7 : 5} className={e.kind === 'same' ? 'ev-same' : 'ev-other'}><title>{`${long(e.at)}: ${e.label}`}</title></circle>)}
        {same.map((e) => <text key={`d-${e.ref}`} x={x(e.at)} y={Y + 24} textAnchor={anchor(x(e.at), L, W - R)} className="tick">{short(e.at)}</text>)}
      </svg>
      <p className="pdm-legend muted small">
        <span className="sw sw-same" />{c.modeName.toLowerCase()} <span className="sw sw-other" />other breakdown <span className="sw sw-work" />work order done
        <span className="sw sw-next" />next one expected
      </p>
      <ul className="plain pdm-facts">
        <li><strong>{same.length}</strong> breakdown{same.length === 1 ? '' : 's'} of this kind in the last year{same.length ? `: ${same.map((e) => long(e.at)).join(', ')}` : ''}.</li>
        {c.gapDays != null && <li>Average time between them (MTBF for this failure): <strong>{days(c.gapDays)}</strong>.</li>}
        {c.nextAt != null && <li>If the cause is not removed, the next one may come around <strong>{long(c.nextAt)}</strong>{c.nextAt < now ? ' (that date has passed: it is overdue)' : ''}.
          {same.length < 4 && <span className="muted"> A rough guess from {same.length} breakdowns.</span>}</li>}
        <li>Plan the root-cause check by <strong>{long(due)}</strong>.</li>
        {(others > 0 || work > 0) && <li className="muted">Also on the line: {[others ? `${others} other breakdown${others === 1 ? '' : 's'}` : '', work ? `${work} work order${work === 1 ? '' : 's'} done` : ''].filter(Boolean).join(' and ')}.</li>}
      </ul>
    </div>
  );
}
