import { useLayoutEffect, useRef } from 'react';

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
    if (typeof IntersectionObserver === 'undefined') { el.classList.add('in-view'); return; }
    const io = new IntersectionObserver((list) => {
      if (list.some((x) => x.isIntersecting)) { el.classList.add('in-view'); io.disconnect(); }
    }, { threshold: 0.25 });
    io.observe(el);
    return () => io.disconnect();
  });
  return ref;
}
