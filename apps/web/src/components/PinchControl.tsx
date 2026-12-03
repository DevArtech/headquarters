// Pinch control for the Coworking Canvas: thumb tip to index tip closes like a left mouse button, thumb to middle like a right one,
// and both hands doing thumb to index scrolls (spread or close the hands), at a cursor that follows the hand.
// Mounted only while the camera is on, so unmounting (the camera off, the canvas cleared) is what stops it,
// and a held press is cancelled then. It works on this page's elements only, with events made here; nothing leaves the page.
// The pure parts are in pinch-control.ts, the DOM side in pinch-dom.ts.
import { useEffect, useRef, type CSSProperties, type MutableRefObject } from "react";
import { createPortal } from "react-dom";
import { getCameraFit } from "../camera-fit";
import { videoToBox } from "../hand-geometry";
import { PinkyTap } from "../listen-toggle";
import { RingTap, type PenMode } from "../pen";
import { PINCH_RING_HELD_SCALE, PINCH_RING_PX, PINCH_THRESHOLDS, PinchSession, PointerSynth, ScrollSynth, observeHands, type CursorView } from "../pinch-control";
import { domScrollDeps, domSynthDeps } from "../pinch-dom";
import type { HandFrame } from "./HandLayer";

/** No frame for this long while a button is held (detector stalled, tab hidden): the press is cancelled. */
const STALE_MS = 600;

/** The eraser's ring: its diameter is twice the eraser's radius, so it shows exactly what a press removes. */

export function PinchControl({ sink, pen, onListen }: { sink: MutableRefObject<(f: HandFrame) => void>; pen: PenMode; onListen: () => void }) {
  const onListenRef = useRef(onListen);
  onListenRef.current = onListen;
  const cursorRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const session = new PinchSession(PINCH_THRESHOLDS);
    const ringTap = new RingTap();
    const pinkyTap = new PinkyTap();
    const synth = new PointerSynth(domSynthDeps());
    const scroller = new ScrollSynth(domScrollDeps());
    let last = { x: 0, y: 0 };
    let lastFrame = performance.now();

    const show = (c: CursorView) => {
      const el = cursorRef.current;
      if (!el) return;
      if (c.visible) {
        el.style.transform = `translate3d(${c.x}px, ${c.y}px, 0)`;
        last = { x: c.x, y: c.y };
      }
      el.classList.toggle("on", c.visible);
      el.classList.toggle("pinched", c.visible && c.pinched);
      el.classList.toggle("right", c.visible && c.mode === "right");
      el.classList.toggle("scroll", c.visible && c.mode === "scroll");
      // pen mode: a small red dot, and a ring the eraser's size while erasing (a right pinch is the eraser there)
      const erasing = pen.on && c.visible && c.mode === "right";
      el.classList.toggle("pen", pen.on && c.visible && c.mode !== "scroll");
      el.classList.toggle("erase", erasing);
      el.style.setProperty("--pinch-ring", `${erasing ? pen.eraserScreenRadius() * 2 : PINCH_RING_PX}px`);
      el.style.setProperty("--pinch-ring-held", erasing ? "1" : String(PINCH_RING_HELD_SCALE));
      const line = lineRef.current;
      if (line) {
        const on = c.visible && c.mode === "scroll" && !!c.line;
        line.classList.toggle("on", on);
        if (on && c.line) {
          const { a, b } = c.line;
          line.style.width = `${Math.hypot(b.x - a.x, b.y - a.y)}px`;
          line.style.transform = `translate3d(${a.x}px, ${a.y}px, 0) rotate(${Math.atan2(b.y - a.y, b.x - a.x)}rad)`;
        }
      }
    };
    const stop = () => {
      const out = session.lose();
      synth.apply(pen.route(out.actions));
      scroller.apply(out.actions);
      scroller.end();
      pen.release(); // a line being drawn ends here; what is drawn stays
      ringTap.reset();
      pinkyTap.reset();
      synth.cancel(last.x, last.y); // belt and braces: nothing stays down
      synth.leave(last.x, last.y);
      show(out.cursor);
    };

    sink.current = (f) => {
      lastFrame = f.now;
      const obs = observeHands(f.hands, f.video, { width: f.box.width, height: f.box.height }, { x: f.box.left, y: f.box.top }, f.mirrored, { width: innerWidth, height: innerHeight }, (p, v, b, m) => videoToBox(p, v, b, m, getCameraFit()));
      // thumb + ring finger, a quick tap, toggles pen mode (never while a click, a line or a scroll is held)
      if (ringTap.update(obs.flatMap((o) => (o.ring === undefined ? [] : [{ key: o.key, ring: o.ring }])), f.now, session.pressed)) pen.toggle();
      // thumb + little finger, a quick tap, is the mic button: start or stop listening (listen-toggle.ts)
      if (pinkyTap.update(obs.flatMap((o) => (o.pinky === undefined ? [] : [{ key: o.key, pinky: o.pinky }])), f.now, session.pressed)) onListenRef.current();
      const out = session.update(obs, f.now);
      synth.apply(pen.route(out.actions)); // in pen mode a left pinch draws and a right pinch erases, and neither clicks the page
      scroller.apply(out.actions);
      if (!out.cursor.visible) synth.leave(last.x, last.y);
      show(out.cursor);
    };

    const watchdog = setInterval(() => {
      if (session.pressed && performance.now() - lastFrame > STALE_MS) stop();
    }, 250);
    const onHide = () => document.hidden && stop();
    document.addEventListener("visibilitychange", onHide);
    addEventListener("blur", stop);
    addEventListener("pagehide", stop);
    return () => {
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onHide);
      removeEventListener("blur", stop);
      removeEventListener("pagehide", stop);
      sink.current = () => {};
      stop();
    };
  }, [sink, pen]);

  // over everything, takes no pointer itself (pointer-events: none), so it is never what a pinch hits
  return createPortal(
    <>
      <div ref={lineRef} className="pinch-scroll-line" aria-hidden="true" data-testid="pinch-scroll-line" />
      <div ref={cursorRef} className="pinch-cursor" aria-hidden="true" data-testid="pinch-cursor" style={{ "--pinch-ring": `${PINCH_RING_PX}px`, "--pinch-ring-held": String(PINCH_RING_HELD_SCALE) } as CSSProperties}>
        <span className="pinch-ring" />
        <span className="pinch-dot" />
        <span className="pinch-glyph">⇕</span>
      </div>
    </>,
    document.body,
  );
}
