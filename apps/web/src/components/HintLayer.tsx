// Finger hints (hints.ts): while a hand is held open and flat, a small label at each fingertip says what pinching that finger with the thumb
// does, in the words of the mode the page is in (pen mode or not). Mounted only while the camera is on, like the hand skeleton and pinch
// control, and fed the same frames. The labels are plain elements moved straight from the frame (no React state per frame), fade over 150 ms,
// are drawn above the windows and the ink, and take no pointer. Nothing here is stored or sent.
import { useEffect, useRef, type MutableRefObject } from "react";
import { getCameraFit } from "../camera-fit";
import { videoToBox } from "../hand-geometry";
import { FAR_TIER, FlatHold, HINT_FINGERS, HINT_TEXT, TIP_OF, hintTexts, isFlatHand, placeLabel, placeMidLabel, type HintFinger } from "../hints";
import type { PenMode } from "../pen";
import { OneEuroFilter2D, type Pt } from "../pinch-control";
import type { HandFrame } from "./HandLayer";

/** No frame for this long (detector stalled, hand tracking gone): the hints go. */
const STALE_MS = 500;
const SLOTS = 2;

interface Slot {
  el: HTMLDivElement | null;
  line: HTMLDivElement | null;
  pos: OneEuroFilter2D;
  tip: OneEuroFilter2D;
  text: string;
}
const newSlot = (): Slot => ({ el: null, line: null, pos: new OneEuroFilter2D({ minCutoff: 2.5, beta: 0.01 }), tip: new OneEuroFilter2D({ minCutoff: 2.5, beta: 0.01 }), text: "" });

export function HintLayer({ sink, pen }: { sink: MutableRefObject<(f: HandFrame) => void>; pen: PenMode }) {
  // one label per finger per hand, and one for both hands
  const slots = useRef(Array.from({ length: SLOTS * HINT_FINGERS.length + 1 }, newSlot)).current;
  const MID = slots.length - 1;

  useEffect(() => {
    const hold = new FlatHold();
    let lastFrame = performance.now();
    const hide = (s: Slot) => {
      s.el?.classList.remove("on");
      s.line?.classList.remove("on");
      s.pos.reset();
      s.tip.reset();
    };
    const hideAll = () => {
      for (const s of slots) hide(s);
      hold.reset();
    };
    const show = (s: Slot, text: string, x: number, y: number, width: number, height: number, tip: Pt | null, now: number) => {
      const el = s.el, line = s.line;
      if (!el) return;
      if (s.text !== text) ((s.text = text), (el.textContent = text));
      const p = s.pos.filter({ x, y }, now);
      el.style.width = `${width}px`;
      el.style.height = `${height}px`;
      el.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`;
      el.classList.add("on");
      if (!line) return;
      if (!tip) return void line.classList.remove("on");
      const t = s.tip.filter(tip, now);
      // from the nearest point of the (smoothed) label to the (smoothed) tip
      const nx = Math.min(Math.max(t.x, p.x), p.x + width), ny = Math.min(Math.max(t.y, p.y), p.y + height);
      const len = Math.hypot(t.x - nx, t.y - ny);
      line.classList.toggle("on", len > 3);
      line.style.width = `${len}px`;
      line.style.transform = `translate3d(${nx}px, ${ny}px, 0) rotate(${Math.atan2(t.y - ny, t.x - nx)}rad)`;
    };

    sink.current = (f) => {
      lastFrame = f.now;
      const viewport = { width: innerWidth, height: innerHeight };
      const map = (p: Pt): Pt => {
        const m = videoToBox(p, f.video, { width: f.box.width, height: f.box.height }, f.mirrored, getCameraFit());
        return { x: f.box.left + m.x, y: f.box.top + m.y };
      };
      const used = new Map<string, number>();
      const hands = f.hands.slice(0, SLOTS).filter((h) => h.points.length >= 21).map((h, i) => {
        const n = used.get(h.side) ?? 0;
        used.set(h.side, n + 1);
        return { h, i, key: n ? `${h.side}#${n}` : h.side, palm: map(h.points[9]), flat: isFlatHand(h.points, f.video) };
      });
      const showing = hold.update(hands.map((x) => ({ key: x.key, flat: x.flat, palm: x.palm })), f.now);
      const texts = hintTexts(pen.on);
      const live = new Set<number>();
      for (const { h, i, key } of hands) {
        if (!showing.has(key) || document.hidden) continue;
        const wrist = map(h.points[0]);
        HINT_FINGERS.forEach((finger: HintFinger, fi) => {
          const text = texts[finger];
          if (!text) return;
          const tip = map(h.points[TIP_OF[finger]]);
          const b = placeLabel(tip, wrist, text, viewport, FAR_TIER.has(finger) ? 1 : 0);
          const idx = i * HINT_FINGERS.length + fi;
          live.add(idx);
          show(slots[idx], text, b.x, b.y, b.width, b.height, tip, f.now);
        });
      }
      const both = hands.filter((x) => showing.has(x.key));
      if (both.length === SLOTS && !document.hidden) {
        const b = placeMidLabel(both[0].palm, both[1].palm, viewport);
        live.add(MID);
        show(slots[MID], HINT_TEXT.both, b.x, b.y, b.width, b.height, null, f.now);
      }
      slots.forEach((s, idx) => live.has(idx) || hide(s));
    };
    const watchdog = setInterval(() => performance.now() - lastFrame > STALE_MS && hideAll(), 250);
    const onHide = () => document.hidden && hideAll();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onHide);
      sink.current = () => {};
      hideAll();
    };
  }, [sink, pen, slots, MID]);

  return (
    <div className="canvas-hints" aria-hidden="true" data-testid="finger-hints">
      {slots.map((s, i) => (
        <div key={i}>
          <div ref={(el) => void (s.line = el)} className="hint-line" />
          <div ref={(el) => void (s.el = el)} className="hint-label" />
        </div>
      ))}
    </div>
  );
}
