// The browser side of pinch control: finds the element under the cursor (down through open shadow roots) and dispatches the
// events PointerSynth describes, as ordinary DOM events on this page. They are marked: `event.hqPinch === true` (and isTrusted is
// false, as for any script-made event). Closed shadow roots and other documents (iframes) can't be reached; docs/canvas.md.
import type { ScrollDeps, SynthDeps, SynthEvent } from "./pinch-control";

/** A made-up pointer id, so a pinch never collides with the real mouse (id 1) or a finger. */
export const PINCH_POINTER_ID = 4242;

/** The element under a screen point, descending into open shadow roots. */
export function deepElementFromPoint(x: number, y: number, doc: Document = document): Element | null {
  let el = doc.elementFromPoint(x, y);
  for (let i = 0; i < 16 && el?.shadowRoot; i++) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

const FOCUSABLE = 'input, textarea, select, button, a[href], summary, [tabindex], [contenteditable=""], [contenteditable="true"]';

/** What a real mouse press does to focus: the nearest focusable thing under it takes focus, and with none, focus is dropped. */
function focusFor(target: Element) {
  const f = target.closest<HTMLElement>(FOCUSABLE);
  if (f && !(f as HTMLInputElement).disabled) {
    try {
      f.focus({ preventScroll: true });
    } catch {
      /* not focusable after all */
    }
    return;
  }
  const a = document.activeElement as HTMLElement | null;
  if (a && a !== document.body) a.blur?.();
}

/** The DOM for PointerSynth. Nothing on the page's root counts as something to act on. */
export function domSynthDeps(): SynthDeps<Element> {
  return {
    resolve(x, y) {
      const el = deepElementFromPoint(x, y);
      if (!el || el === document.documentElement || el === document.body) return null;
      return el;
    },
    dispatch(target, e: SynthEvent) {
      const pointer = e.type.startsWith("pointer");
      const init = {
        bubbles: true,
        cancelable: e.type !== "pointercancel",
        composed: true,
        view: window,
        clientX: e.x,
        clientY: e.y,
        screenX: e.x + (window.screenX || 0),
        screenY: e.y + (window.screenY || 0),
        button: e.button,
        buttons: e.buttons,
        detail: e.type === "click" || e.type === "auxclick" ? 1 : 0,
      };
      const ev =
        pointer && typeof PointerEvent !== "undefined"
          ? new PointerEvent(e.type, { ...init, pointerId: PINCH_POINTER_ID, pointerType: "mouse", isPrimary: true, width: 1, height: 1, pressure: e.buttons ? 0.5 : 0 })
          : new MouseEvent(e.type, init);
      (ev as unknown as { hqPinch: boolean }).hqPinch = true;
      target.dispatchEvent(ev);
      return ev.defaultPrevented;
    },
    focus: focusFor,
    contains: (a, b) => a === b || a.contains(b),
    connected: (t) => t.isConnected,
  };
}

/** Can this element scroll by (dx, dy) as a wheel would: overflow auto or scroll on that axis, and room left in that direction. */
function canScroll(el: Element, dx: number, dy: number): boolean {
  const cs = getComputedStyle(el);
  const room = (overflow: string, pos: number, size: number, client: number, d: number) =>
    d !== 0 && /auto|scroll/.test(overflow) && size > client + 1 && (d > 0 ? pos + client < size - 1 : pos > 0);
  return room(cs.overflowY, el.scrollTop, el.scrollHeight, el.clientHeight, dy) || room(cs.overflowX, el.scrollLeft, el.scrollWidth, el.clientWidth, dx);
}

/** The nearest scrollable ancestor (through open shadow roots) with room to move toward (dx, dy), else the page's own scroller, else null. */
export function scrollableFrom(start: Element, dx: number, dy: number): Element | null {
  for (let el: Element | null = start; el; el = el.parentElement ?? ((el.getRootNode() as ShadowRoot).host ?? null)) {
    if (el === document.body || el === document.documentElement) break;
    if (canScroll(el, dx, dy)) return el;
  }
  const page = document.scrollingElement;
  if (page && (page.scrollHeight > page.clientHeight + 1 || page.scrollWidth > page.clientWidth + 1)) {
    const y = getComputedStyle(document.documentElement).overflowY, x = getComputedStyle(document.documentElement).overflowX;
    // the page itself only scrolls when it isn't locked (the canvas page is overflow: hidden)
    if (!/hidden/.test(y) && !/hidden/.test(x) && ((dy < 0 && page.scrollTop > 0) || (dy > 0 && page.scrollTop + page.clientHeight < page.scrollHeight - 1) || dx)) return page;
  }
  return null;
}

/** The DOM for ScrollSynth: wheel events (marked `hqPinch`, untrusted) and, when nothing handles one, a direct scroll of the element. */
export function domScrollDeps(): ScrollDeps<Element> {
  return {
    resolve: (x, y) => {
      const el = deepElementFromPoint(x, y);
      return !el || el === document.documentElement || el === document.body ? null : el;
    },
    connected: (t) => t.isConnected,
    scrollable: scrollableFrom,
    wheel(target, w) {
      const ev = new WheelEvent("wheel", { bubbles: true, cancelable: true, composed: true, view: window, clientX: w.x, clientY: w.y, deltaX: w.dx, deltaY: w.dy, deltaMode: 0, ctrlKey: w.ctrl });
      (ev as unknown as { hqPinch: boolean }).hqPinch = true;
      target.dispatchEvent(ev);
      return ev.defaultPrevented;
    },
    scrollBy(el, dx, dy) {
      el.scrollBy({ left: dx, top: dy, behavior: "instant" as ScrollBehavior });
    },
  };
}
