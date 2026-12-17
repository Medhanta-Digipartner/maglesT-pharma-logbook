import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// LEAD redesign (owner, 17 Dec 2026): small motion helpers, no library.

/** A row of tab buttons with a highlight that slides to the pressed one (CSS vars --tab-x and --tab-w on the row). */
export function useSlidingTab(active: unknown) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const row = ref.current;
    const on = row?.querySelector<HTMLElement>('button.on');
    if (!row || !on) return;
    row.style.setProperty('--tab-x', `${on.offsetLeft}px`);
    row.style.setProperty('--tab-w', `${on.offsetWidth}px`);
    row.classList.add('has-slider');
  }, [active]);
  return ref;
}

/** Adds "in-view" to the element once it scrolls into view (diagram arrows draw in, bars fill). Without
 *  IntersectionObserver, at once. */
export function useReveal<T extends Element>() {
  const ref = useRef<T | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined' || el.classList.contains('in-view')) { el.classList.add('in-view'); return; }
    el.classList.add('armed');
    const io = new IntersectionObserver((list) => {
      if (list.some((x) => x.isIntersecting)) { el.classList.add('in-view'); io.disconnect(); }
    }, { threshold: 0.25 });
    io.observe(el);
    return () => io.disconnect();
  });
  return ref;
}

export const reducedMotion = () => typeof window === 'undefined' || !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A big number that counts up from zero in about 600 ms. The first render (and reduced motion) shows the final value. */
export function CountUp({ text }: { text: string }) {
  const m = /^(\D*?)(\d[\d,]*(?:\.\d+)?)(.*)$/.exec(text);
  const [shown, setShown] = useState(text);
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (!m || done.current === text || reducedMotion()) { setShown(text); done.current = text; return; }
    done.current = text;
    const target = Number(m[2]!.replace(/,/g, ''));
    const decimals = m[2]!.includes('.') ? m[2]!.split('.')[1]!.length : 0;
    const start = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const k = Math.min(1, (t - start) / 600);
      const v = target * (1 - Math.pow(1 - k, 3));
      setShown(k >= 1 ? text : `${m[1]}${v.toFixed(decimals)}${m[3]}`);
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);
  return <span className="count-up" aria-label={text}><span aria-hidden="true">{shown}</span></span>;
}

/** A short "done" message with an animated check, bottom right, after a save, a signature or a verification. */
export function toast(message: string) {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('lead-toast', { detail: message }));
}
export function Toaster() {
  const [items, setItems] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    let n = 0;
    const on = (e: Event) => {
      const id = ++n, text = String((e as CustomEvent).detail);
      setItems((x) => [...x.slice(-2), { id, text }]);
      setTimeout(() => setItems((x) => x.filter((i) => i.id !== id)), 3200);
    };
    window.addEventListener('lead-toast', on);
    return () => window.removeEventListener('lead-toast', on);
  }, []);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((i) => (
        <div key={i.id} className="toast">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" /><path d="M7 12.5l3.2 3.2L17 9" /></svg>{i.text}
        </div>
      ))}
    </div>
  );
}
