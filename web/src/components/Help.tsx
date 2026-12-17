import {
  cloneElement, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type FocusEvent, type KeyboardEvent as RKeyboardEvent, type MouseEvent, type PointerEvent as RPointerEvent, type ReactElement, type ReactNode, type Ref, type SyntheticEvent,
} from 'react';
import { createPortal } from 'react-dom';

// Hover help (owner 17 Dec 2026): a short explanation on any element, in plain words (texts in web/src/help.ts).
// - Mouse: shows after 250 ms on the element (no flicker), stays while the pointer is on the element or the tip.
// - Keyboard: shows at once on focus (focus-visible); Esc closes. A non-focusable element is made focusable for it.
// - Touch: a tap opens a plain element's tip (the tap does nothing else) and a tap outside or Esc closes it; a button
//   keeps its tap for its action, and a long press shows its tip.
// - The tip is a white card in a portal (never clipped by a card), max 280 px, above the element (below if there is no
//   room), kept on the screen, with an arrow; while shown, aria-describedby links it; it never covers the element it explains.
// One tip is open at a time.

const SHOW_DELAY = 250;
const HIDE_DELAY = 120;
const LONG_PRESS = 500;
const GAP = 10;
const EDGE = 8;
const INTERACTIVE = 'button, a[href], input, select, textarea, summary, [role="button"], [role="tab"]';

let closeOpen: (() => void) | null = null;
// No layout effects on the server (the tests render to static markup).
const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type Handler = ((e: SyntheticEvent) => void) | undefined;
const chain = (a: Handler, b: (e: never) => void) => (e: SyntheticEvent) => { a?.(e); (b as (e: SyntheticEvent) => void)(e); };

export function Help({ text, children, tap = false, noTab = false }: {
  /** The help text. Empty: the element is shown as it is. */
  text: ReactNode;
  /** One element (a DOM element, an SVG element too); it gets the help's events and aria-describedby. */
  children: ReactElement;
  /** A tap (and a click) toggles the tip even on a button: for an element whose only job is the help (InfoTip). */
  tap?: boolean;
  /** Hover only, no extra tab stop (an InfoTip next to it serves the keyboard). */
  noTab?: boolean;
}) {
  const id = `help${useId().replace(/:/g, '')}`;
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; arrow: number; below: boolean } | null>(null);
  const trigger = useRef<Element | null>(null);
  const tip = useRef<HTMLDivElement | null>(null);
  const showTimer = useRef<number>();
  const hideTimer = useRef<number>();
  const pressTimer = useRef<number>();
  const pressed = useRef(false);
  const swallowClick = useRef(false);
  const childRef = (children as unknown as { ref?: Ref<Element> }).ref;

  useEffect(() => { setMounted(true); }, []);
  const clear = () => { window.clearTimeout(showTimer.current); window.clearTimeout(hideTimer.current); };
  const close = useCallback(() => { clear(); setOpen(false); setPos(null); }, []);
  const show = useCallback(() => {
    clear();
    if (closeOpen && closeOpen !== close) closeOpen();
    closeOpen = close;
    setOpen(true);
  }, [close]);
  useEffect(() => () => { clear(); window.clearTimeout(pressTimer.current); if (closeOpen === close) closeOpen = null; }, [close]);

  // A plain element (no button, link, field) gets a tab stop, so the keyboard reaches its help.
  const setRef = useCallback((el: Element | null) => {
    trigger.current = el;
    if (!noTab && el instanceof Element && !el.matches(INTERACTIVE) && !el.hasAttribute('tabindex') && !el.closest(INTERACTIVE)) el.setAttribute('tabindex', '0');
    if (typeof childRef === 'function') childRef(el);
    else if (childRef && typeof childRef === 'object') (childRef as { current: Element | null }).current = el;
  }, [childRef, noTab]);

  // Place the tip: above the element, else below; inside the screen; the arrow points at the element's middle.
  useIsoLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const t = trigger.current, box = tip.current;
      if (!t || !box) return;
      const r = t.getBoundingClientRect();
      const w = box.offsetWidth, hgt = box.offsetHeight;
      const vw = document.documentElement.clientWidth, vh = window.innerHeight;
      const roomAbove = r.top - GAP - EDGE, roomBelow = vh - r.bottom - GAP - EDGE;
      const below = hgt > roomAbove && roomBelow > roomAbove;
      const top = below ? r.bottom + GAP : r.top - GAP - hgt;
      const mid = r.left + r.width / 2;
      const left = Math.max(EDGE, Math.min(vw - w - EDGE, mid - w / 2));
      setPos({ top, left, arrow: Math.max(12, Math.min(w - 12, mid - left)), below });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [open, text]);

  // Esc closes; a tap or click outside the element and the tip closes.
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const down = (e: PointerEvent) => {
      const n = e.target as Node;
      if (trigger.current?.contains(n) || tip.current?.contains(n)) return;
      close();
    };
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', down);
    return () => { document.removeEventListener('keydown', key); document.removeEventListener('pointerdown', down); };
  }, [open, close]);

  if (!isValidElement(children) || text === null || text === undefined || text === '') return children;
  const p = children.props as Record<string, Handler | string | undefined>;
  const interactive = () => !tap && Boolean(trigger.current?.matches(INTERACTIVE));

  const props: Record<string, unknown> = {
    ref: setRef,
    // Only while the tip is shown (it is in the page only then); a focus shows it in the same render.
    'aria-describedby': open ? [p['aria-describedby'], id].filter(Boolean).join(' ') : p['aria-describedby'],
    'data-help': '',
    onPointerEnter: chain(p.onPointerEnter as Handler, (e: RPointerEvent) => {
      if (e.pointerType === 'touch') return;
      window.clearTimeout(hideTimer.current);
      if (!open) { window.clearTimeout(showTimer.current); showTimer.current = window.setTimeout(show, SHOW_DELAY); }
    }),
    onPointerLeave: chain(p.onPointerLeave as Handler, (e: RPointerEvent) => {
      if (e.pointerType === 'touch') return;
      window.clearTimeout(showTimer.current);
      hideTimer.current = window.setTimeout(close, HIDE_DELAY);
    }),
    onFocus: chain(p.onFocus as Handler, (e: FocusEvent) => {
      let visible = true;
      try { visible = (e.currentTarget as Element).matches(':focus-visible'); } catch { /* an old browser: show it */ }
      if (visible) show();
    }),
    onBlur: chain(p.onBlur as Handler, () => { if (!pressed.current) close(); }),
    onPointerDown: chain(p.onPointerDown as Handler, (e: RPointerEvent) => {
      if (e.pointerType !== 'touch') return;
      pressed.current = false;
      window.clearTimeout(pressTimer.current);
      pressTimer.current = window.setTimeout(() => { pressed.current = true; show(); }, LONG_PRESS);
    }),
    onPointerUp: chain(p.onPointerUp as Handler, (e: RPointerEvent) => {
      if (e.pointerType !== 'touch') return;
      window.clearTimeout(pressTimer.current);
      if (pressed.current) { swallowClick.current = true; return; }
      if (!interactive()) { swallowClick.current = true; if (open) close(); else show(); }
    }),
    onPointerCancel: chain(p.onPointerCancel as Handler, () => { window.clearTimeout(pressTimer.current); }),
    // Typing in a field means its help was read (a scan box shows it on focus): it closes.
    onKeyDown: chain(p.onKeyDown as Handler, (e: RKeyboardEvent) => { if (e.key !== 'Tab' && e.key !== 'Shift' && e.key !== 'Escape') close(); }),
    onContextMenu: chain(p.onContextMenu as Handler, (e: MouseEvent) => { if (pressed.current) e.preventDefault(); }),
    // A tap that opened the tip does nothing else (a status chip inside a row does not open the row).
    onClickCapture: chain(p.onClickCapture as Handler, (e: MouseEvent) => {
      if (swallowClick.current) { swallowClick.current = false; pressed.current = false; e.preventDefault(); e.stopPropagation(); return; }
      if (tap) { e.preventDefault(); show(); }
    }),
  };

  return (
    <>
      {cloneElement(children, props)}
      {mounted && open && createPortal(
        <div ref={tip} id={id} role="tooltip" className={`help-tip${pos?.below ? ' below' : ''}${pos ? ' on' : ''}`}
          style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
          onPointerEnter={() => window.clearTimeout(hideTimer.current)} onPointerLeave={(e) => { if (e.pointerType !== 'touch') hideTimer.current = window.setTimeout(close, HIDE_DELAY); }}>
          {text}
          <span className="help-arrow" aria-hidden="true" style={pos ? { left: pos.arrow } : undefined} />
        </div>, document.body)}
    </>
  );
}

/** A small "i" button that only shows help: for a heading or a place without its own element to hover. */
export function InfoTip({ text }: { text: ReactNode }) {
  return (
    <Help text={text} tap>
      <button type="button" className="infotip" aria-label="Help"><span aria-hidden="true">i</span></button>
    </Help>
  );
}
