// The right click and the two-hand scroll (apps/web/src/pinch-control.ts): which finger is which pinch, their exclusion and hysteresis, the
// event sequence of a right click on a fake page, the two-hand scroll in the session, the scroll maths and the scroll targets on a fake
// page, and the cursor ring's size.
// Kept beside pinch-control.test.ts, which covers the left click. A real hand on a real camera, and the real DOM, aren't covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CANVAS_ZOOM_GAIN,
  PINCH_RING_HELD_SCALE,
  PINCH_RING_PX,
  PinchModes,
  PinchSession,
  PointerSynth,
  SCROLL_APART_DIRECTION,
  SCROLL_DEAD_ZONE,
  SCROLL_GAIN,
  ScrollSynth,
  ScrollTracker,
  fingerRatios,
  observeHands,
  type CursorAction,
  type HandObs,
  type Pt,
  type ScrollDeps,
  type SynthDeps,
  type SynthEvent,
} from "../../web/src/pinch-control.ts";
import { videoToBox } from "../../web/src/hand-geometry.ts";

const V = { width: 640, height: 480 };

test("ring size: a named constant, about 1.6-2x the old 28 px; the held ring is bigger still", () => {
  assert.ok(PINCH_RING_PX >= 28 * 1.6 && PINCH_RING_PX <= 28 * 2, `ring ${PINCH_RING_PX}`);
  assert.ok(PINCH_RING_HELD_SCALE > 1);
});

/** 21 landmarks: wrist 0.2 of the height below the middle knuckle; tips are put where the test says. */
function hand(tips: { thumb: Pt; index: Pt; middle: Pt }): Pt[] {
  const lm: Pt[] = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 }));
  lm[0] = { x: 0.5, y: 0.7 };
  lm[5] = { x: 0.45, y: 0.5 };
  lm[17] = { x: 0.55, y: 0.5 };
  lm[4] = tips.thumb;
  lm[8] = tips.index;
  lm[12] = tips.middle;
  return lm;
}

test("finger ratios: thumb tip to index and middle tips, over hand size, in video pixels", () => {
  // hand size 96 px (wrist to middle knuckle); each tip a known number of video pixels from the thumb tip
  const thumb = { x: 0.5, y: 0.3 };
  const lm = hand({ thumb, index: { x: 0.5 + 24 / 640, y: 0.3 }, middle: { x: 0.5, y: 0.3 + 48 / 480 } });
  const r = fingerRatios(lm, V)!;
  assert.ok(Math.abs(r.index - 0.25) < 1e-9);
  assert.ok(Math.abs(r.middle - 0.5) < 1e-9);
  assert.equal(fingerRatios([], V), null);
});

test("observeHands carries the middle ratio", () => {
  const lm = hand({ thumb: { x: 0.5, y: 0.3 }, index: { x: 0.5, y: 0.3 }, middle: { x: 0.9, y: 0.3 } });
  const [o] = observeHands([{ side: "right", points: lm }], V, V, { x: 0, y: 0 }, false, { width: 1000, height: 1000 }, (p, v, b, m) => videoToBox(p, v, b, m));
  assert.ok(o.ratio < 0.01 && o.middle! > 1);
});

const OPEN = { index: 0.8, middle: 0.8 };
function modes(frames: Array<Partial<typeof OPEN>>) {
  const m = new PinchModes();
  return frames.map((f) => m.update({ ...OPEN, ...f }));
}

test("pinch modes: index is left, middle is right; each needs the debounce", () => {
  for (const [finger, mode] of [["index", "left"], ["middle", "right"]] as const) {
    const out = modes([{}, { [finger]: 0.1 }, { [finger]: 0.1 }, { [finger]: 0.1 }, { [finger]: 0.8 }, { [finger]: 0.8 }]);
    assert.deepEqual(out.map((o) => o.event), [null, null, "press", null, null, "release"], finger);
    assert.equal(out[2].mode, mode);
    assert.equal(out[5].pressed, mode);
  }
});

test("pinch modes: hysteresis, a ratio between close and open keeps the pinch", () => {
  const out = modes([{ middle: 0.1 }, { middle: 0.1 }, { middle: 0.3 }, { middle: 0.35 }, { middle: 0.3 }, { middle: 0.3 }]);
  assert.deepEqual(out.map((o) => o.event), [null, "press", null, null, null, null]);
  // and one noisy frame doesn't release it, or start one
  const blip = modes([{ index: 0.1 }, { index: 0.8 }, { index: 0.1 }, { index: 0.8 }, { index: 0.1 }]);
  assert.ok(blip.every((o) => o.event === null));
});

test("pinch modes: mutually exclusive; the first to close wins, the other is ignored until it opens", () => {
  // middle closes first; the index closes while it is held: ignored, and nothing happens when the index lets go
  let out = modes([{ middle: 0.1 }, { middle: 0.1 }, { middle: 0.1, index: 0.1 }, { middle: 0.1, index: 0.1 }, { middle: 0.1 }, { middle: 0.1 }]);
  assert.deepEqual(out.map((o) => o.event), [null, "press", null, null, null, null]);
  assert.ok(out.slice(1).every((o) => o.mode === "right"));
  // the middle ends while the index is still closed: a release, and the index (still closed) does not start a left press
  out = modes([{ middle: 0.1 }, { middle: 0.1 }, { middle: 0.1, index: 0.1 }, { middle: 0.1, index: 0.1 }, { index: 0.1 }, { index: 0.1 }, { index: 0.1 }, { index: 0.1 }]);
  assert.deepEqual(out.map((o) => o.event), [null, "press", null, null, null, "release", null, null]);
  // once it has opened, an index pinch is a left press as usual
  const seq = modes([{ middle: 0.1 }, { middle: 0.1 }, {}, {}, { index: 0.1 }, { index: 0.1 }]);
  assert.deepEqual(seq.map((o) => o.event), [null, "press", null, "release", null, "press"]);
  assert.equal(seq[5].mode, "left");
});

test("pinch modes: closing on the same frame is a left pinch; a missing ratio never starts", () => {
  assert.equal(modes([{ index: 0.1, middle: 0.1 }, { index: 0.1, middle: 0.1 }])[1].mode, "left");
  const m = new PinchModes();
  assert.equal(m.update({ index: 0.8 }).event, null);
  assert.equal(m.update({ index: 0.8 }).event, null);
});

const o = (extra: Partial<HandObs> = {}, x = 300, y = 200): HandObs => ({ key: "right", ratio: 0.8, middle: 0.8, point: { x, y }, ...extra });
function run(session: PinchSession, frames: HandObs[][], t0 = 1000) {
  const actions: CursorAction[] = [];
  let cursor = session.lose().cursor;
  frames.forEach((hands, i) => {
    const out = session.update(hands, t0 + i * 41.6);
    actions.push(...out.actions);
    cursor = out.cursor;
  });
  return { actions, cursor };
}
const modeEvents = (a: CursorAction[]) => a.filter((x) => x.type === "down" || x.type === "up" || x.type === "cancel").map((x) => `${x.type}:${x.mode}`);

test("session: a right pinch reports its mode on the cursor and in its actions", () => {
  const open = Array.from({ length: 6 }, () => [o()]);
  const right = run(new PinchSession(), [...open, [o({ middle: 0.1 })], [o({ middle: 0.1 })], [o({ middle: 0.1, ratio: 0.1 })], [o({ middle: 0.1 })]]);
  assert.equal(right.cursor.mode, "right");
  assert.equal(right.cursor.pinched, true);
  const done = run(new PinchSession(), [...open, [o({ middle: 0.1 })], [o({ middle: 0.1 })], [o({ middle: 0.1, ratio: 0.1 })], [o()], [o()]]);
  assert.deepEqual(modeEvents(done.actions), ["down:right", "up:right"]);
  assert.equal(done.cursor.mode, null);
});

test("session: the left click is as before, and a left pinch is not disturbed by the middle finger", () => {
  const open = Array.from({ length: 6 }, () => [o()]);
  const out = run(new PinchSession(), [...open, [o({ ratio: 0.1 })], [o({ ratio: 0.1 })], [o({ ratio: 0.1, middle: 0.1 })], [o({ ratio: 0.1, middle: 0.1 })], [o()], [o()]]);
  assert.deepEqual(modeEvents(out.actions), ["down:left", "up:left"]);
});

test("session: a hand that vanishes mid-right-press cancels it, once", () => {
  const s = new PinchSession();
  const ran = run(s, [o(), o(), o(), o({ middle: 0.1 }), o({ middle: 0.1 })].map((h) => [h]));
  assert.deepEqual(modeEvents(ran.actions), ["down:right"]);
  assert.deepEqual(modeEvents(s.update([], 5000).actions), ["cancel:right"]);
  assert.deepEqual(s.lose().actions, []);
});

// ---- two-hand scroll in the session ---------------------------------------------------------------------------------------------

const L = (extra: Partial<HandObs> = {}, x = 200, y = 300): HandObs => ({ key: "left", ratio: 0.8, middle: 0.8, point: { x, y }, ...extra });
const R = (extra: Partial<HandObs> = {}, x = 400, y = 300): HandObs => ({ key: "right", ratio: 0.8, middle: 0.8, point: { x, y }, ...extra });
const CL = { ratio: 0.1 };
const rep = <T,>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
const calm = (s: PinchSession) => run(s, rep(6, () => [L(), R()]));

test("scroll: both hands pinching (thumb + index) is scroll mode; the cursor is the midpoint with a line between the pinch points", () => {
  const s = new PinchSession();
  const out = run(s, [...rep(6, () => [L(), R()]), ...rep(3, () => [L(CL), R(CL)])]);
  assert.deepEqual(modeEvents(out.actions), ["down:scroll"]);
  const down = out.actions.find((a) => a.type === "down")!;
  assert.deepEqual([down.x, down.y], [300, 300]);
  assert.equal(out.cursor.mode, "scroll");
  assert.deepEqual(out.cursor.line, { a: { x: 200, y: 300 }, b: { x: 400, y: 300 } });
  assert.equal(s.pressed, true);
  assert.ok(!out.actions.slice(out.actions.indexOf(down) + 1).some((a) => a.type === "move"), "no pointer moves while scrolling");
  // one hand alone never scrolls
  const one = run(new PinchSession(), [...rep(6, () => [L()]), ...rep(4, () => [L(CL)])]);
  assert.deepEqual(modeEvents(one.actions), ["down:left"]);
  // a middle-finger pinch on the second hand is not a thumb + index pinch
  const mixed = run(new PinchSession(), [...rep(6, () => [L(), R()]), ...rep(4, () => [L(CL), R({ middle: 0.1 })])]);
  assert.ok(!mixed.actions.some((a) => a.mode === "scroll"));
});

test("scroll: the second pinch cancels the first hand's press without a click or an up", () => {
  const s = new PinchSession();
  const out = run(s, [...rep(6, () => [L(), R()]), ...rep(3, () => [L(CL), R()]), ...rep(3, () => [L(CL), R(CL)])]);
  assert.deepEqual(modeEvents(out.actions), ["down:left", "cancel:left", "down:scroll"]);
  // and replayed through the synths: pointer cancel, never a click, nothing left down
  const log: string[] = [];
  const el = { name: "page" };
  const synth = new PointerSynth<typeof el>({ resolve: () => el, dispatch: (_t, e) => (log.push(e.type), false), focus: () => {}, contains: () => true, connected: () => true });
  synth.apply(out.actions);
  assert.ok(log.includes("pointercancel") && !log.includes("click") && !log.includes("pointerup"));
  assert.equal(synth.pressed, false);
});

test("scroll: a first hand already dragging far is released where it is (an up, no click since it strayed)", () => {
  const s = new PinchSession();
  const out = run(s, [...rep(6, () => [L(), R()]), ...rep(3, () => [L(CL), R()]), ...rep(8, (i) => [L(CL, 200 + (i + 1) * 20, 300), R()]), ...rep(3, () => [L(CL, 360, 300), R(CL)])]);
  assert.deepEqual(modeEvents(out.actions), ["down:left", "up:left", "down:scroll"]);
  const log: string[] = [];
  const el = { name: "page" };
  const synth = new PointerSynth<typeof el>({ resolve: () => el, dispatch: (_t, e) => (log.push(e.type), false), focus: () => {}, contains: () => true, connected: () => true });
  synth.apply(out.actions);
  assert.ok(log.includes("pointerup") && !log.includes("click"));
});

test("scroll: the change in the distance between the pinch points is what scrolls; apart is positive", () => {
  const s = new PinchSession();
  calm(s);
  const frames = [...rep(3, () => [L(CL), R(CL)]), ...rep(5, (i) => [L(CL, 200 - (i + 1) * 10, 300), R(CL, 400 + (i + 1) * 10, 300)])];
  const out = run(s, frames, 3000);
  const dys = out.actions.filter((a) => a.type === "scroll").map((a) => a.dy!);
  assert.equal(dys.length, 5);
  assert.ok(dys.every((d) => Math.abs(d - 20) < 1e-9), dys.join());
  const mid = out.actions.filter((a) => a.type === "scroll")[0];
  assert.deepEqual([mid.x, mid.y], [300, 300]);
  // closing the distance is negative
  const back = run(s, rep(3, (i) => [L(CL, 150 + (i + 1) * 15, 300), R(CL, 450 - (i + 1) * 15, 300)]), 6000);
  assert.ok(back.actions.filter((a) => a.type === "scroll").every((a) => a.dy! < 0));
});

test("scroll: releasing either hand ends it, and the hand still closed must open before it can click", () => {
  for (const which of ["left", "right"] as const) {
    const s = new PinchSession();
    const closed = (w: "left" | "right") => (w === "left" ? L(CL) : R(CL));
    const open = (w: "left" | "right") => (w === "left" ? L() : R());
    const other = which === "left" ? "right" : "left";
    const rest = () => (which === "left" ? [open("left"), closed("right")] : [closed("left"), open("right")]); // one hand let go, the other still closed
    const scrolling = run(s, [...rep(6, () => [L(), R()]), ...rep(4, () => [L(CL), R(CL)]), ...rep(4, rest)]);
    assert.deepEqual(modeEvents(scrolling.actions), ["down:scroll", "up:scroll"], which);
    assert.equal(s.pressed, false);
    // the remaining hand stays closed for a long time (and the other re-closing would just scroll again): no click, no press
    // (one session, one run: run() starts by resetting the session)
    const held = run(new PinchSession(), [...rep(6, () => [L(), R()]), ...rep(4, () => [L(CL), R(CL)]), ...rep(12, rest)]);
    assert.deepEqual(modeEvents(held.actions), ["down:scroll", "up:scroll"], which);
    // it opens, and a fresh close is a normal left click again
    const again = run(new PinchSession(), [
      ...rep(6, () => [L(), R()]),
      ...rep(4, () => [L(CL), R(CL)]),
      ...rep(4, rest),
      ...rep(4, () => [L(), R()]),
      ...rep(3, () => (other === "left" ? [L(CL), R()] : [L(), R(CL)])),
      ...rep(4, () => [L(), R()]),
    ]);
    assert.deepEqual(modeEvents(again.actions), ["down:scroll", "up:scroll", "down:left", "up:left"], which);
  }
});

test("scroll: a hand that vanishes ends it (a cancel when everything vanishes), once", () => {
  const a = new PinchSession();
  run(a, [...rep(6, () => [L(), R()]), ...rep(4, () => [L(CL), R(CL)])]);
  assert.equal(a.pressed, true);
  assert.deepEqual(modeEvents(a.update([], 5000).actions), ["cancel:scroll"]);
  assert.deepEqual(a.lose().actions, []);
  const b = new PinchSession();
  run(b, [...rep(6, () => [L(), R()]), ...rep(4, () => [L(CL), R(CL)])]);
  assert.deepEqual(modeEvents(b.update([L(CL)], 5000).actions), ["up:scroll"]);
  assert.equal(b.pressed, false);
});

// ---- a fake page for the pointer events ----------------------------------------------------------------------------------------

interface El { name: string; parent?: El; gone?: boolean }
const A: El = { name: "button" };
function fakePage(at: (x: number, y: number) => El | null) {
  const log: string[] = [];
  const deps: SynthDeps<El> = {
    resolve: at,
    dispatch: (t, e: SynthEvent) => {
      log.push(`${e.type}@${t.name} ${e.x},${e.y} b${e.button}/${e.buttons}`);
      return false;
    },
    focus: (t) => void log.push(`focus@${t.name}`),
    contains: (a, b) => {
      for (let n: El | undefined = b; n; n = n.parent) if (n === a) return true;
      return false;
    },
    connected: (t) => !t.gone,
  };
  return { log, synth: new PointerSynth(deps) };
}
const types = (log: string[]) => log.map((l) => l.split(/[@ ]/)[0]);
const find = (log: string[], t: string) => log.find((l) => l.startsWith(t + "@"))!;

test("right click: button 2 down and up, then contextmenu and auxclick, and no left click", () => {
  const { log, synth } = fakePage(() => A);
  synth.press(10, 10, 2);
  synth.move(11, 10);
  synth.release(11, 10);
  assert.deepEqual(types(log), ["pointerover", "mouseover", "pointerdown", "mousedown", "focus", "pointermove", "mousemove", "pointerup", "mouseup", "contextmenu", "auxclick"]);
  assert.match(find(log, "pointerdown"), /b2\/2$/);
  assert.match(find(log, "mousedown"), /b2\/2$/);
  assert.match(find(log, "pointermove"), /b-1\/2$/); // the right button is held while it moves
  assert.match(find(log, "pointerup"), /b2\/0$/);
  assert.match(find(log, "mouseup"), /b2\/0$/);
  assert.match(find(log, "contextmenu"), /b2\/0$/);
  assert.match(find(log, "auxclick"), /b2\/0$/);
  assert.ok(!log.some((l) => l.startsWith("click@")));
});

test("right click: a drag past the slop makes no contextmenu; a cancel makes none and leaves nothing down; left is still a plain click", () => {
  const a = fakePage(() => A);
  a.synth.press(10, 10, 2);
  a.synth.move(80, 10);
  a.synth.release(80, 10);
  assert.ok(!a.log.some((l) => l.startsWith("contextmenu") || l.startsWith("auxclick")));
  const b = fakePage(() => A);
  b.synth.press(10, 10, 2);
  b.synth.cancel(10, 10);
  assert.deepEqual(types(b.log).slice(-2), ["pointercancel", "mouseup"]);
  assert.match(b.log[b.log.length - 1], /b2\/0$/);
  assert.ok(!b.log.some((l) => l.startsWith("contextmenu")));
  assert.equal(b.synth.pressed, false);
  const c = fakePage(() => A);
  c.synth.press(10, 10);
  c.synth.release(10, 10);
  assert.ok(c.log.some((l) => l.startsWith("click@")) && !c.log.some((l) => l.startsWith("contextmenu")));
  assert.match(find(c.log, "pointerdown"), /b0\/1$/);
});

test("PointerSynth.apply: a scroll's actions are left alone, and a right down presses button 2", () => {
  const { log, synth } = fakePage(() => A);
  synth.apply([{ type: "down", mode: "scroll", x: 1, y: 1 }, { type: "scroll", x: 1, y: 1, dy: -9 }, { type: "up", mode: "scroll", x: 1, y: 1 }]);
  assert.deepEqual(log, []);
  synth.apply([{ type: "down", mode: "right", x: 1, y: 1 }, { type: "up", mode: "right", x: 1, y: 1 }]);
  assert.ok(log.some((l) => l.startsWith("contextmenu@")));
});

// ---- scroll --------------------------------------------------------------------------------------------------------------------

test("scroll maths: the dead zone holds jitter back, the gain applies, smoothing pays out everything owed, the sign is kept", () => {
  const t = new ScrollTracker();
  let jitter = 0;
  for (let i = 0; i < 100; i++) jitter += Math.abs(t.step(i % 2 ? 1.2 : -1.2)); // back and forth inside the dead zone
  assert.equal(jitter, 0);
  const u = new ScrollTracker();
  let total = 0;
  for (let i = 0; i < 40; i++) total += u.step(5);
  for (let i = 0; i < 40; i++) total += u.step(0);
  assert.ok(Math.abs(total - 5 * 40 * SCROLL_GAIN) < 2, `paid ${total}`);
  const n = new ScrollTracker();
  let neg = 0;
  for (let i = 0; i < 40; i++) neg += n.step(-5);
  for (let i = 0; i < 40; i++) neg += n.step(0);
  assert.ok(Math.abs(neg - -5 * 40 * SCROLL_GAIN) < 2, `paid ${neg}`);
  const v = new ScrollTracker();
  let slow = 0;
  for (let i = 0; i < 60; i++) slow += v.step(1); // below the dead zone each frame, above it together
  assert.ok(slow > 60 * SCROLL_GAIN * 0.7, `slow ${slow}`);
  assert.ok(SCROLL_DEAD_ZONE > 0);
  // smoothing: a single hop is spread over frames, not given at once
  const first = new ScrollTracker().step(20);
  assert.ok(first > 0 && first < 20 * SCROLL_GAIN);
  // the tuning: spreading the hands about 20 cm (about 750 px of screen) scrolls roughly a screenful
  let spread = 0;
  const w = new ScrollTracker();
  for (let i = 0; i < 30; i++) spread += w.step(25);
  for (let i = 0; i < 30; i++) spread += w.step(0);
  assert.ok(spread > 700 && spread < 1200, `spread ${spread}`);
});

test("scroll direction: one named constant, hands apart scrolls down (positive deltaY) as chosen", () => {
  assert.equal(SCROLL_APART_DIRECTION, 1);
});

interface SEl { name: string; gone?: boolean }
function fakeScroll(opts: { target: SEl | null; scroller: SEl | null; prevent?: boolean }) {
  const log: string[] = [];
  const deps: ScrollDeps<SEl> = {
    resolve: () => opts.target,
    connected: (t) => !t.gone,
    scrollable: () => opts.scroller,
    wheel: (t, w) => {
      log.push(`wheel@${t.name} dx${Math.round(w.dx)} dy${Math.round(w.dy)}${w.ctrl ? " ctrl" : ""}`);
      return !!opts.prevent;
    },
    scrollBy: (el, dx, dy) => void log.push(`scrollBy@${el.name} ${Math.round(dx)},${Math.round(dy)}`),
  };
  return { log, synth: new ScrollSynth(deps) };
}
/** A change in the distance between the hands per frame for a number of frames, then rest until everything owed has been paid out. */
function drive(synth: ScrollSynth<SEl>, perFrame: number, frames = 12) {
  synth.start(5, 5);
  for (let i = 0; i < frames; i++) synth.move(5, 5, perFrame);
  for (let i = 0; i < 40; i++) synth.move(5, 5, 0);
  synth.end();
}
const sumOf = (log: string[], prefix: string) => log.filter((l) => l.startsWith(prefix)).reduce((n, l) => n + Number(/ (-?\d+),(-?\d+)$/.exec(l)![2]), 0);

test("scroll: hands apart scrolls down and together scrolls up; a wheel event first, then a direct scroll when nothing handles it", () => {
  const list: SEl = { name: "list" }, row: SEl = { name: "row" };
  const apart = fakeScroll({ target: row, scroller: list });
  drive(apart.synth, 10);
  assert.ok(apart.log.some((l) => /^wheel@row dx0 dy\d+$/.test(l)), apart.log.join("|"));
  assert.ok(!apart.log.some((l) => /dy-/.test(l)));
  assert.ok(Math.abs(sumOf(apart.log, "scrollBy@list") - 10 * 12 * SCROLL_GAIN * SCROLL_APART_DIRECTION) < 3);
  const together = fakeScroll({ target: row, scroller: list });
  drive(together.synth, -10);
  assert.ok(sumOf(together.log, "scrollBy@list") < 0);
  assert.ok(together.log.some((l) => /^wheel@row dx0 dy-\d+$/.test(l)));
  // inside the dead zone nothing happens
  const tiny = fakeScroll({ target: row, scroller: list });
  tiny.synth.start(5, 5);
  for (let i = 0; i < 50; i++) tiny.synth.move(5, 5, i % 2 ? 1 : -1);
  assert.deepEqual(tiny.log, []);
});

test("scroll: when a handler takes the wheel event, nothing is scrolled directly as well", () => {
  const list: SEl = { name: "list" };
  const a = fakeScroll({ target: list, scroller: list, prevent: true });
  drive(a.synth, 10);
  assert.ok(a.log.some((l) => l.startsWith("wheel@")));
  assert.ok(!a.log.some((l) => l.startsWith("scrollBy")));
});

test("scroll: on the canvas background (nothing scrollable) it zooms with ctrl+wheel; hands apart zoom in, together zoom out", () => {
  const bg: SEl = { name: "canvas" };
  const apart = fakeScroll({ target: bg, scroller: null });
  drive(apart.synth, 10);
  assert.ok(apart.log.length > 0 && apart.log.every((l) => /^wheel@canvas dx0 dy-?\d+ ctrl$/.test(l)));
  const zoomed = apart.log.reduce((n, l) => n + Number(/dy(-?\d+)/.exec(l)![1]), 0);
  assert.ok(Math.abs(zoomed - -10 * 12 * CANVAS_ZOOM_GAIN) < 4, `zoom wheel ${zoomed}`); // negative deltaY with ctrl is zoom in
  const together = fakeScroll({ target: bg, scroller: null });
  drive(together.synth, -10);
  assert.ok(together.log.length > 0 && together.log.every((l) => / dy\d+ ctrl$/.test(l)));
});

test("scroll: nothing under the midpoint, a vanished target, or no scroll started does nothing", () => {
  const none = fakeScroll({ target: null, scroller: null });
  drive(none.synth, 10);
  assert.deepEqual(none.log, []);
  const el: SEl = { name: "list" };
  const gone = fakeScroll({ target: el, scroller: el });
  gone.synth.start(1, 1);
  el.gone = true;
  gone.synth.move(1, 1, 30);
  assert.deepEqual(gone.log, []);
  assert.equal(gone.synth.active, false);
  const idle = fakeScroll({ target: { name: "x" }, scroller: { name: "x" } });
  idle.synth.move(1, 1, 30);
  assert.deepEqual(idle.log, []);
});

test("ScrollSynth.apply: only a scroll press and its scrolls count; a cancel ends it", () => {
  const el: SEl = { name: "list" };
  const { log, synth } = fakeScroll({ target: el, scroller: el });
  synth.apply([{ type: "down", mode: "left", x: 1, y: 1 }, { type: "scroll", x: 1, y: 1, dy: -40 }]);
  assert.deepEqual(log, []);
  synth.apply([{ type: "down", mode: "scroll", x: 1, y: 1 }, { type: "scroll", x: 1, y: 1, dy: -40 }]);
  assert.ok(synth.active && log.length > 0);
  synth.apply([{ type: "cancel", mode: "scroll", x: 1, y: 1 }]);
  assert.equal(synth.active, false);
});
