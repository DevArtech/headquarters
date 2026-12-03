// The listening gesture (apps/web/src/listen-toggle.ts and ownedPinch in pinch-control.ts): the thumb + little finger tap, its exclusion from
// the other pinches (the ring finger's pen toggle, click, right click), and what a tap asks the command bar to do. A real hand and the real
// microphone aren't covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LISTEN_WORDS, PinkyTap, listenDecision, registerListenToggle, toggleListening } from "../../web/src/listen-toggle.ts";
import { RingTap, TAP_MS } from "../../web/src/pen.ts";
import { PINCH_THRESHOLDS, observeHands, ownedPinch, pinkyRatio, PinchSession } from "../../web/src/pinch-control.ts";
import { videoToBox } from "../../web/src/hand-geometry.ts";

const OPEN = 0.8, CLOSED = 0.1;
type F = { pinky: number; busy?: boolean };
function run(frames: F[]) {
  const t = new PinkyTap();
  const taps: number[] = [];
  frames.forEach((f, i) => t.update([{ key: "r", pinky: f.pinky }], 1000 + i * 40, !!f.busy) && taps.push(i));
  return taps;
}
const rep = (n: number, f: F) => Array.from({ length: n }, () => f);

test("pinky tap: close then open within 600 ms is one tap; a hold, one noisy frame, or a busy hand is not", () => {
  assert.equal(run([...rep(3, { pinky: OPEN }), ...rep(5, { pinky: CLOSED }), ...rep(4, { pinky: OPEN })]).length, 1);
  assert.deepEqual(run([...rep(3, { pinky: OPEN }), ...rep(Math.ceil(TAP_MS / 40) + 6, { pinky: CLOSED }), ...rep(4, { pinky: OPEN })]), [], "held too long");
  assert.deepEqual(run([...rep(3, { pinky: OPEN }), { pinky: CLOSED }, ...rep(4, { pinky: OPEN })]), [], "debounced: one frame is noise");
  assert.deepEqual(run([...rep(3, { pinky: OPEN }), ...rep(5, { pinky: CLOSED, busy: true }), ...rep(4, { pinky: OPEN })]), [], "a click, drag, line or scroll was held");
  const mid = (PINCH_THRESHOLDS.close + PINCH_THRESHOLDS.open) / 2;
  assert.deepEqual(run([...rep(3, { pinky: OPEN }), ...rep(4, { pinky: CLOSED }), ...rep(4, { pinky: mid })]), [], "hysteresis: between close and open it stays closed");
});

test("the pinky tap and the ring tap are separate: each only fires for its own finger", () => {
  const ring = new RingTap(), pinky = new PinkyTap();
  const out = { ring: 0, pinky: 0 };
  let now = 0;
  const frame = (r: number, p: number) => {
    now += 40;
    out.ring += ring.update([{ key: "h", ring: r }], now, false) ? 1 : 0;
    out.pinky += pinky.update([{ key: "h", pinky: p }], now, false) ? 1 : 0;
  };
  for (let i = 0; i < 3; i++) frame(OPEN, OPEN);
  for (let i = 0; i < 4; i++) frame(CLOSED, OPEN); // a ring tap
  for (let i = 0; i < 4; i++) frame(OPEN, OPEN);
  assert.deepEqual(out, { ring: 1, pinky: 0 });
  for (let i = 0; i < 20; i++) frame(OPEN, OPEN); // past the lockout
  for (let i = 0; i < 4; i++) frame(OPEN, CLOSED); // a pinky tap
  for (let i = 0; i < 4; i++) frame(OPEN, OPEN);
  assert.deepEqual(out, { ring: 1, pinky: 1 });
});

test("exclusion: the nearest of ring or little finger owns the pinch, and every other finger is held open", () => {
  const closeTo = (name: "ring" | "pinky") => ({ index: 0.5, middle: 0.3, ring: name === "ring" ? 0.1 : 0.2, pinky: name === "pinky" ? 0.1 : 0.2 });
  const r = ownedPinch(closeTo("ring"));
  assert.equal(r.owner, "ring");
  assert.ok(r.ring! < PINCH_THRESHOLDS.close, "the owner is as measured");
  for (const v of [r.index, r.middle, r.pinky!]) assert.ok(v > PINCH_THRESHOLDS.open, "the rest are held open");
  const p = ownedPinch(closeTo("pinky"));
  assert.equal(p.owner, "pinky");
  assert.ok(p.pinky! < PINCH_THRESHOLDS.close);
  for (const v of [p.index, p.middle, p.ring!]) assert.ok(v > PINCH_THRESHOLDS.open);
  // the index or middle finger the nearest: nothing is held back, and the ring and little taps are left to their busy rule
  const idx = ownedPinch({ index: 0.05, middle: 0.4, ring: 0.2, pinky: 0.2 });
  assert.equal(idx.owner, null);
  assert.deepEqual([idx.index, idx.middle, idx.ring, idx.pinky], [0.05, 0.4, 0.2, 0.2]);
  // too close to call against the middle finger (inside the margin): no owner
  assert.equal(ownedPinch({ index: 0.5, middle: 0.12, ring: 0.1, pinky: 0.5 }).owner, null);
  // not closed: no owner
  assert.equal(ownedPinch({ index: 0.9, middle: 0.9, ring: 0.3, pinky: 0.9 }).owner, null);
  // ring and pinky equally near: the ring (never both)
  assert.equal(ownedPinch({ index: 0.9, middle: 0.9, ring: 0.1, pinky: 0.1 }).owner, "ring");
});

test("through observeHands: a thumb + little finger pinch is not a click, a right click or a pen toggle", () => {
  // wrist at the bottom, middle knuckle above (hand size 0.3); thumb tip on the little fingertip, ring and middle tips beside it
  const lm = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.9 }));
  lm[9] = { x: 0.5, y: 0.6 };
  lm[5] = { x: 0.45, y: 0.62 };
  lm[17] = { x: 0.6, y: 0.64 };
  lm[4] = { x: 0.6, y: 0.3 };
  lm[20] = { x: 0.6, y: 0.31 };
  lm[16] = { x: 0.56, y: 0.3 };
  lm[12] = { x: 0.52, y: 0.3 };
  lm[8] = { x: 0.45, y: 0.3 };
  const V = { width: 100, height: 100 };
  assert.ok(pinkyRatio(lm, V)! < PINCH_THRESHOLDS.close);
  const [o] = observeHands([{ side: "right", points: lm }], V, V, { x: 0, y: 0 }, false, { width: 1000, height: 1000 }, (p, v, b, m) => videoToBox(p, v, b, m));
  assert.ok(o.pinky! < PINCH_THRESHOLDS.close, "the little finger's pinch is seen");
  for (const v of [o.ratio, o.middle!, o.ring!]) assert.ok(v > PINCH_THRESHOLDS.open, "the others are held open");
  // and a real session fed those frames never presses anything
  const session = new PinchSession(PINCH_THRESHOLDS);
  let t = 0;
  for (let i = 0; i < 8; i++) assert.deepEqual(session.update([o], (t += 40)).actions.filter((a) => a.type === "down"), []);
});

test("what a tap does: start when idle, stop when listening, and why not otherwise", () => {
  const base = { hidden: false, supported: true, available: true, state: "idle" as const };
  assert.equal(listenDecision(base), "started");
  assert.equal(listenDecision({ ...base, state: "off" }), "started");
  assert.equal(listenDecision({ ...base, state: "listening" }), "stopped");
  assert.equal(listenDecision({ ...base, state: "transcribing" }), "busy");
  assert.equal(listenDecision({ ...base, hidden: true }), "hidden", "never opens the mic on a hidden page");
  assert.equal(listenDecision({ ...base, hidden: true, state: "listening" }), "hidden");
  assert.equal(listenDecision({ ...base, supported: false }), "unsupported");
  assert.equal(listenDecision({ ...base, available: false }), "unsupported");
  for (const w of Object.values(LISTEN_WORDS)) assert.ok(w.length > 0);
  assert.match(LISTEN_WORDS.unsupported, /isn't available/);
});

test("the trigger: nothing happens with no command bar, and the registered handler is what runs", () => {
  assert.equal(toggleListening(), "no-command");
  let calls = 0;
  const off = registerListenToggle(() => (calls++, "started"));
  assert.equal(toggleListening(), "started");
  assert.equal(calls, 1);
  const other = registerListenToggle(() => "stopped");
  off(); // an old registration can't remove a newer one
  assert.equal(toggleListening(), "stopped");
  other();
  assert.equal(toggleListening(), "no-command");
});
