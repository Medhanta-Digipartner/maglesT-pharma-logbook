// Server "now": a simulated plant's server clock may differ from the browser's; the offset follows it.
let offset = 0;
export function setServerTime(iso: string | undefined) { const t = iso ? Date.parse(iso) : NaN; if (!Number.isNaN(t)) offset = t - Date.now(); }
export const serverNowMs = () => Date.now() + offset;
export const serverNow = () => new Date(serverNowMs());
