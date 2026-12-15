// Server "now": a simulated plant's server clock may differ from the browser's; the offset follows it.
let offset = 0;
export function setServerTime(iso: string | undefined) { const t = iso ? Date.parse(iso) : NaN; if (!Number.isNaN(t)) offset = t - Date.now(); }
export const serverNowMs = () => Date.now() + offset;
export const serverNow = () => new Date(serverNowMs());
/** The plant's calendar day (IST) `offset` days from now, as YYYY-MM-DD, whatever the browser's own zone. */
export const plantDayFromNow = (offset = 0) => new Date(serverNowMs() + offset * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
