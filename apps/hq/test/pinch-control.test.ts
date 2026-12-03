// Pinch control's pure parts (apps/web/src/pinch-control.ts): hand size and pinch ratio, the One-Euro filter, pinch detection with
// hysteresis and debounce, click-or-drag, the cursor session, and the events a press / move / release makes on a fake target.
// A real hand on a real camera, and the real canvas windows, aren't covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { videoToBox } from "../../web/src/hand-geometry.ts";
import {
  CLICK_SLOP,
  OneEuroFilter,
  PINCH_THRESHOLDS,
  PinchDetector,
  PinchSession,
  PointerSynth,
  handSize,
  isClick,
  observeHands,
  pinchPoint,
  pinchRatio,
  type CursorAction,
  type HandObs,
  type Pt,
  type SynthDeps,
  type SynthEvent,
} from "../../web/src/pinch-control.ts";

const V = { width: 640, height: 480 };

/** 21 landmarks: wrist at the bottom, middle knuckle 0.2 of the picture's height above it, thumb and index tips `gap` of the picture's width apart. */
function hand(gap: number, at: Pt = { x: 0.5, y: 0.5 }): Pt[] {
  const lm: Pt[] = Array.from({ length: 21 }, () => ({ x: at.x, y: at.y }));
  lm[0] = { x: at.x, y: at.y + 0.2 };
  lm[9] = { x: at.x, y: at.y };
  lm[5] = { x: at.x - 0.05, y: at.y };
  lm[17] = { x: at.x + 0.05, y: at.y };
  lm[4] = { x: at.x - gap / 2, y: at.y - 0.1 };
  lm[8] = { x: at.x + gap / 2, y: at.y - 0.1 };
  return lm;
}

test("hand size: measured in video pixels, and the larger of palm length and knuckle width", () => {
  const lm = hand(0.1);
  assert.ok(Math.abs(handSize(lm, V) - 0.2 * 480) < 1e-9); // wrist to middle knuckle: 96 px; knuckle width 0.1 * 640 = 64 px
  const edgeOn = hand(0.1);
  edgeOn[0] = { x: 0.5, y: 0.52 }; // the palm tipped toward the camera: its length collapses, the knuckle width still stands
  assert.ok(Math.abs(handSize(edgeOn, V) - 64) < 1e-9);
  assert.equal(handSize(lm.slice(0, 10), V), 0);
  assert.equal(handSize(lm, { width: 0, height: 0 }), 0);
});

test("pinch ratio: thumb to index over hand size, the same at any distance from the camera", () => {
  const r = pinchRatio(hand(0.05), V)!; // 32 px over 96 px
  assert.ok(Math.abs(r - 32 / 96) < 1e-9);
  // the same hand at twice the distance: everything half the size about the centre
  const far = hand(0.05).map((p) => ({ x: 0.5 + (p.x - 0.5) / 2, y: 0.5 + (p.y - 0.5) / 2 }));
  assert.ok(Math.abs(pinchRatio(far, V)! - r) < 1e-9);
  assert.equal(pinchRatio([], V), null);
});

test("pinch point: the midpoint of the thumb and index tips", () => {
  const lm = hand(0.1, { x: 0.4, y: 0.6 });
  assert.deepEqual(pinchPoint(lm), { x: 0.4, y: 0.5 });
});

test("One-Euro: a still hand's noise is damped hard, a fast move is followed closely", () => {
  const still = new OneEuroFilter();
  let worst = 0;
  for (let i = 0; i < 120; i++) {
    const out = still.filter(500 + (i % 2 ? 3 : -3), i * 41.6); // +-3 px at 24 fps
    if (i >= 10) worst = Math.max(worst, Math.abs(out - 500)); // the first samples are still settling
  }
  assert.ok(worst < 1.6, `still jitter ${worst}`);
  const fast = new OneEuroFilter();
  let out = 0;
  for (let i = 0; i < 24; i++) out = fast.filter(i * 40, i * 41.6); // 960 px/s
  assert.ok(23 * 40 - out < 60, `lag ${23 * 40 - out} px`);
  const first = new OneEuroFilter();
  assert.equal(first.filter(7, 0), 7); // the first sample passes straight through
  first.reset();
  assert.equal(first.filter(99, 10), 99);
});

test("pinch detection: hysteresis, so a ratio between the lines changes nothing", () => {
  const d = new PinchDetector({ ...PINCH_THRESHOLDS, pressFrames: 1, releaseFrames: 1 });
  assert.equal(d.update(0.5).pinched, false);
  assert.equal(d.update(0.3).pinched, false); // between close and open: stays open
  assert.equal(d.update(0.2).pinched, true);
  assert.equal(d.update(0.3).pinched, true); // between: stays closed
  assert.equal(d.update(0.39).pinched, true);
  assert.equal(d.update(0.41).pinched, false);
});

test("pinch detection: one noisy frame is ignored, two in a row count", () => {
  const d = new PinchDetector(); // 2 frames each way
  assert.equal(d.update(0.1).changed, false);
  assert.equal(d.update(0.6).changed, false); // the streak broke
  assert.equal(d.update(0.1).changed, false);
  const closed = d.update(0.1);
  assert.deepEqual(closed, { pinched: true, changed: true });
  assert.equal(d.update(0.9).changed, false); // one open frame while closed
  assert.equal(d.update(0.1).changed, false);
  assert.equal(d.update(0.9).changed, false);
  assert.deepEqual(d.update(0.9), { pinched: false, changed: true });
});

test("click or drag: strayed no further than the slop is a click", () => {
  assert.equal(isClick(0), true);
  assert.equal(isClick(CLICK_SLOP), true);
  assert.equal(isClick(CLICK_SLOP + 0.1), false);
  assert.equal(isClick(5, 4), false);
});

// ---- events on a fake page ----------------------------------------------------------------------------------------------------

interface El { name: string; parent?: El; gone?: boolean }
const A: El = { name: "button" };
const B: El = { name: "background" };
const INNER: El = { name: "icon", parent: A };

function fakePage(at: (x: number, y: number) => El | null) {
  const log: string[] = [];
  const prevent = new Set<string>();
  const deps: SynthDeps<El> = {
    resolve: at,
    dispatch: (t, e: SynthEvent) => {
      log.push(`${e.type}@${t.name} ${e.x},${e.y} b${e.button}/${e.buttons}`);
      return prevent.has(`${e.type}@${t.name}`);
    },
    focus: (t) => void log.push(`focus@${t.name}`),
    contains: (a, b) => {
      for (let n: El | undefined = b; n; n = n.parent) if (n === a) return true;
      return false;
    },
    connected: (t) => !t.gone,
  };
  return { log, prevent, synth: new PointerSynth(deps) };
}
const types = (log: string[]) => log.map((l) => l.split(" ")[0]);

test("press, move, release on one element: pointer events, mouse events, focus, then a click", () => {
  const { log, synth } = fakePage(() => A);
  synth.move(10, 10);
  log.length = 0;
  synth.press(10, 10);
  assert.equal(synth.pressed, true);
  synth.move(12, 11);
  synth.release(12, 11);
  assert.deepEqual(types(log), ["pointerdown@button", "mousedown@button", "focus@button", "pointermove@button", "mousemove@button", "pointerup@button", "mouseup@button", "click@button"]);
  assert.match(log[0], /b0\/1$/); // left button, held
  assert.match(log[3], /b-1\/1$/); // moves while held: buttons 1
  assert.match(log[5], /b0\/0$/); // released
  assert.match(log[7], /b0\/0$/);
  assert.equal(synth.pressed, false);
});

test("hovering enters and leaves elements, with the buttons up", () => {
  let el: El = A;
  const { log, synth } = fakePage(() => el);
  synth.move(1, 1);
  assert.deepEqual(types(log), ["pointerover@button", "mouseover@button", "pointermove@button", "mousemove@button"]);
  log.length = 0;
  el = B;
  synth.move(2, 2);
  assert.deepEqual(types(log), ["pointerout@button", "mouseout@button", "pointerover@background", "mouseover@background", "pointermove@background", "mousemove@background"]);
  assert.ok(log.every((l) => l.endsWith("/0")));
  log.length = 0;
  synth.leave(2, 2);
  assert.deepEqual(types(log), ["pointerout@background", "mouseout@background"]);
});

test("the element that got the press keeps the moves and the release, as with pointer capture, and no click when it was a drag", () => {
  let el: El = A;
  const { log, synth } = fakePage(() => el);
  synth.press(0, 0);
  log.length = 0;
  el = B; // the cursor leaves the element while dragging
  synth.move(80, 0);
  synth.release(80, 0);
  assert.deepEqual(types(log), ["pointermove@button", "mousemove@button", "pointerup@button", "mouseup@button"]);
});

test("a small wobble is still a click, but straying out and back is not", () => {
  const a = fakePage(() => A);
  a.synth.press(0, 0);
  a.synth.move(CLICK_SLOP - 1, 0);
  a.log.length = 0;
  a.synth.release(0, 0);
  assert.ok(types(a.log).includes("click@button"));
  const b = fakePage(() => A);
  b.synth.press(0, 0);
  b.synth.move(CLICK_SLOP + 20, 0);
  b.synth.move(0, 0);
  b.log.length = 0;
  b.synth.release(0, 0);
  assert.ok(!types(b.log).includes("click@button"));
});

test("a click goes to the element pressed when the release is on it or inside it; on something unrelated, no click", () => {
  let el: El = A;
  const inside = fakePage(() => el);
  inside.synth.press(0, 0);
  el = INNER;
  inside.log.length = 0;
  inside.synth.release(1, 0);
  assert.ok(types(inside.log).includes("click@button"));
  el = A;
  const away = fakePage(() => el);
  away.synth.press(0, 0);
  el = B;
  away.log.length = 0;
  away.synth.release(1, 0);
  assert.ok(!types(away.log).some((t) => t.startsWith("click")));
});

test("a press on nothing does nothing at all", () => {
  const { log, synth } = fakePage(() => null);
  synth.move(5, 5);
  synth.press(5, 5);
  assert.equal(synth.pressed, false);
  synth.release(5, 5);
  synth.cancel(5, 5);
  assert.deepEqual(log, []);
});

test("cancel (hand lost) ends the press with no click and no button left down", () => {
  const { log, synth } = fakePage(() => A);
  synth.press(0, 0);
  log.length = 0;
  synth.cancel(0, 0);
  assert.deepEqual(types(log), ["pointercancel@button", "mouseup@button"]);
  assert.equal(synth.pressed, false);
  synth.release(0, 0); // a late release finds nothing held
  assert.equal(log.length, 2);
});

test("a handler that prevents the pointer press hides the mouse events, as a browser does, but the click still follows", () => {
  const { log, prevent, synth } = fakePage(() => A);
  prevent.add("pointerdown@button");
  synth.press(0, 0);
  synth.release(0, 0);
  assert.deepEqual(types(log).filter((t) => !t.includes("over")), ["pointerdown@button", "focus@button", "pointerup@button", "click@button"]);
});

test("a press whose element left the page is released onto what's under the cursor", () => {
  const dead: El = { name: "gone" };
  let el: El = dead;
  const { log, synth } = fakePage(() => el);
  synth.press(0, 0);
  dead.gone = true;
  el = B;
  log.length = 0;
  synth.release(0, 0);
  assert.deepEqual(types(log), ["pointerup@background", "mouseup@background"]); // and no click
});

// ---- the session ---------------------------------------------------------------------------------------------------------------

const obs = (key: string, ratio: number, x: number, y: number): HandObs => ({ key, ratio, point: { x, y } });
/** Runs frames of 41.6 ms; each is [hands]. Returns every action and the last cursor. */
function run(session: PinchSession, frames: HandObs[][], t0 = 1000) {
  const actions: CursorAction[] = [];
  let cursor = { visible: false, x: 0, y: 0, pinched: false };
  frames.forEach((hands, i) => {
    const out = session.update(hands, t0 + i * 41.6);
    actions.push(...out.actions);
    cursor = out.cursor;
  });
  return { actions, cursor };
}
const kinds = (a: CursorAction[]) => a.map((x) => x.type);

test("session: a pinch presses where the cursor was before the fingers closed, not where the closing slid it", () => {
  const s = new PinchSession();
  // still and open at (300,200); then the fingers close while the midpoint slides 40 px to the right
  const open = Array.from({ length: 10 }, () => [obs("right", 0.8, 300, 200)]);
  const closing = [0.6, 0.45, 0.3, 0.2, 0.15, 0.15].map((r, i) => [obs("right", r, 300 + (i + 1) * 8, 200)]);
  const { actions } = run(s, [...open, ...closing]);
  const down = actions.find((a) => a.type === "down")!;
  assert.ok(down, "pressed");
  assert.ok(Math.abs(down.x - 300) < 12 && Math.abs(down.y - 200) < 3, `pressed at ${down.x},${down.y}`);
});

test("session: while pressed the cursor follows the hand's movement from the press, and holds as the fingers open", () => {
  const s = new PinchSession();
  const frames: HandObs[][] = [
    ...Array.from({ length: 10 }, () => [obs("left", 0.8, 100, 100)]),
    ...Array.from({ length: 4 }, () => [obs("left", 0.15, 100, 100)]), // pressed at 100,100
    ...Array.from({ length: 12 }, (_, i) => [obs("left", 0.15, 100 + (i + 1) * 20, 100)]), // dragged right
  ];
  const dragged = run(s, frames);
  assert.ok(dragged.cursor.pinched);
  assert.ok(dragged.cursor.x > 200, `dragged to ${dragged.cursor.x}`);
  const held = dragged.cursor.x;
  // the fingers open (ratio rising) and the midpoint slides: the cursor holds, and the release lands where it held
  const opening = run(s, [0.32, 0.5, 0.7, 0.8].map((r, i) => [obs("left", r, 340 + i * 30, 100)]), 5000);
  const up = opening.actions.find((a) => a.type === "up")!;
  assert.ok(up, "released");
  assert.equal(up.x, held);
  assert.deepEqual(kinds(opening.actions).filter((k) => k !== "move"), ["up"]);
  assert.equal(opening.cursor.pinched, false);
});

test("session: a pinch held still produces no drag-sized movement", () => {
  const s = new PinchSession();
  const frames: HandObs[][] = [
    ...Array.from({ length: 10 }, () => [obs("left", 0.8, 100, 100)]),
    ...Array.from({ length: 30 }, (_, i) => [obs("left", 0.15, 100 + (i % 2 ? 2 : -2), 100 + (i % 3 ? 1 : -1))]), // tremor
  ];
  const { actions } = run(s, frames);
  const at = actions.findIndex((a) => a.type === "down");
  assert.ok(at >= 0);
  for (const a of actions.slice(at + 1)) assert.ok(Math.hypot(a.x - actions[at].x, a.y - actions[at].y) < 8, `moved ${a.x},${a.y}`);
});

test("session: a hand that vanishes while pressed cancels the press, and the cursor hides", () => {
  const s = new PinchSession();
  run(s, [...Array.from({ length: 6 }, () => [obs("left", 0.8, 50, 50)]), ...Array.from({ length: 4 }, () => [obs("left", 0.1, 50, 50)])]);
  assert.equal(s.pressed, true);
  const out = s.update([], 9000);
  assert.deepEqual(kinds(out.actions), ["cancel"]);
  assert.equal(out.cursor.visible, false);
  assert.equal(s.pressed, false);
  assert.deepEqual(s.lose().actions, []); // nothing left to cancel
});

test("session: the pressing hand is swapped out for another (tracking relabelled it): the press is cancelled, not stuck", () => {
  const s = new PinchSession();
  run(s, [...Array.from({ length: 6 }, () => [obs("left", 0.8, 50, 50)]), ...Array.from({ length: 4 }, () => [obs("left", 0.1, 50, 50)])]);
  const out = s.update([obs("right", 0.8, 400, 300)], 9000);
  assert.deepEqual(kinds(out.actions).filter((k) => k !== "move"), ["cancel"]);
});

test("session: with two hands, the one that pinched most recently wins, and a held press keeps its hand", () => {
  const s = new PinchSession();
  const L = (r: number) => obs("left", r, 100, 100), R = (r: number) => obs("right", r, 500, 400);
  // the first hand is the left one
  let out = run(s, Array.from({ length: 5 }, () => [L(0.8), R(0.8)]));
  assert.ok(Math.abs(out.cursor.x - 100) < 1);
  // the right hand pinches: it takes over, and presses at its own place
  out = run(s, Array.from({ length: 4 }, () => [L(0.8), R(0.1)]), 3000);
  const down = out.actions.find((a) => a.type === "down")!;
  assert.ok(down && Math.abs(down.x - 500) < 1 && Math.abs(down.y - 400) < 1, JSON.stringify(down));
  // the left hand pinches too while the right holds: the right's press is cancelled (no click) and it is scroll mode now
  out = run(s, Array.from({ length: 5 }, () => [L(0.1), R(0.1)]), 6000);
  assert.deepEqual(out.actions.filter((a) => a.type !== "move").map((a) => `${a.type}:${a.mode}`), ["cancel:left", "down:scroll"]);
  assert.ok(Math.abs(out.cursor.x - 300) < 1); // the midpoint between the hands
  // the right releases: scroll ends, and the left, still closed, doesn't click by itself
  out = run(s, Array.from({ length: 6 }, () => [L(0.1), R(0.9)]), 9000);
  assert.deepEqual(out.actions.filter((a) => a.type !== "move").map((a) => `${a.type}:${a.mode}`), ["up:scroll"]);
});

test("observeHands: maps with the cover crop and mirror, clamps to the window, and keys duplicates apart", () => {
  const lm = hand(0.05, { x: 0.5, y: 0.5 });
  const twin = hand(0.05, { x: 1.4, y: 0.5 }); // way off to the right
  const out = observeHands(
    [{ side: "right", points: lm }, { side: "right", points: twin }, { side: "left", points: lm.slice(0, 5) }],
    V,
    { width: 1280, height: 960 },
    { x: 10, y: 20 },
    true,
    { width: 1000, height: 700 },
    videoToBox,
  );
  assert.deepEqual(out.map((o) => o.key), ["right", "right#1"]); // the short one is dropped
  assert.ok(Math.abs(out[0].point.x - (10 + 640)) < 1e-6); // the centre is the centre even mirrored
  assert.ok(Math.abs(out[0].point.y - (20 + 0.4 * 960)) < 1e-6);
  assert.equal(out[1].point.x, 0); // mirrored, far right of the picture is off the far left: clamped to the edge
  assert.ok(out[1].point.x >= 0 && out[1].point.x <= 999);
});
