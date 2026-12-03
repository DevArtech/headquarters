// Finger hints (apps/web/src/hints.ts): the words, the flat-hand test and its margins, the hold timer, and where a label goes. The drawing
// (components/HintLayer.tsx), the fade and a real open hand in front of a real camera aren't covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FAR_TIER, FLAT_REACH, FlatHold, HINT_FINGERS, HINT_TEXT, HOLD_MS, LABEL_HEIGHT, STILL_PX_PER_S, VIEWPORT_MARGIN, estimateLabelWidth, hintTexts, isFlatHand, placeLabel, placeMidLabel } from "../../web/src/hints.ts";

type P = { x: number; y: number };
const V = { width: 640, height: 480 };

/** An open palm to the camera, wrist at the bottom, fingers up and spread, thumb out to the side. `curl` lists fingers folded back toward the palm. */
function palm(curl: Array<"index" | "middle" | "ring" | "pinky"> = [], thumb: "out" | "in" | "touch-index" = "out"): P[] {
  const lm: P[] = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.9 }));
  const xs = { index: 0.43, middle: 0.5, ring: 0.57, pinky: 0.64 };
  const base = { index: 5, middle: 9, ring: 13, pinky: 17 };
  for (const f of ["index", "middle", "ring", "pinky"] as const) {
    const b = base[f], x = xs[f], folded = curl.includes(f);
    lm[b] = { x, y: 0.62 }; // knuckle
    lm[b + 1] = { x, y: 0.5 }; // middle joint
    lm[b + 2] = { x, y: folded ? 0.56 : 0.4 };
    lm[b + 3] = { x, y: folded ? 0.6 : 0.3 }; // tip: extended far past the middle joint, or folded back near the palm
  }
  lm[0] = { x: 0.5, y: 0.9 };
  lm[2] = { x: 0.4, y: 0.78 };
  lm[3] = { x: 0.34, y: 0.7 };
  lm[4] = thumb === "out" ? { x: 0.26, y: 0.62 } : thumb === "in" ? { x: 0.45, y: 0.66 } : { x: 0.43, y: 0.31 };
  return lm;
}

test("the words are one table, and pen mode changes them", () => {
  assert.deepEqual(HINT_TEXT.normal, { thumb: "Pinch me to a finger", index: "Click / drag", middle: "Right click", ring: "Pen on/off", pinky: "Listen" });
  assert.deepEqual(HINT_TEXT.pen, { index: "Draw", middle: "Erase", ring: "Pen off", pinky: "Listen" });
  assert.equal(HINT_TEXT.both, "Both hands pinch: scroll");
  assert.equal(hintTexts(false), HINT_TEXT.normal);
  assert.equal(hintTexts(true), HINT_TEXT.pen);
  assert.equal(hintTexts(true).thumb, undefined, "no thumb label in pen mode");
  assert.deepEqual([...HINT_FINGERS], ["thumb", "index", "middle", "ring", "pinky"]);
});

test("flat hand: four fingers out, thumb out, no pinch forming", () => {
  assert.equal(isFlatHand(palm(), V), true);
});

test("flat hand: a curled finger, a tucked thumb, or a forming pinch all say no", () => {
  for (const f of ["index", "middle", "ring", "pinky"] as const) assert.equal(isFlatHand(palm([f]), V), false, `${f} curled`);
  assert.equal(isFlatHand(palm(["index", "middle", "ring", "pinky"]), V), false, "a fist");
  assert.equal(isFlatHand(palm([], "in"), V), false, "thumb tucked in over the palm");
  assert.equal(isFlatHand(palm([], "touch-index"), V), false, "thumb tip on the index tip: a pinch");
});

test("flat hand: the margins hold: a finger just short of the reach fails, just past it passes", () => {
  const lm = palm();
  const wrist = lm[0], pip = lm[10];
  const dPip = Math.hypot((pip.x - wrist.x) * V.width, (pip.y - wrist.y) * V.height);
  const place = (reach: number) => {
    const out = palm();
    out[12] = { x: 0.5, y: 0.9 - (reach * dPip) / V.height }; // the middle tip straight up at `reach` times the PIP's distance
    return out;
  };
  assert.equal(isFlatHand(place(FLAT_REACH - 0.05), V), false);
  assert.equal(isFlatHand(place(FLAT_REACH + 0.05), V), true);
});

test("flat hand: bad input says no", () => {
  assert.equal(isFlatHand(palm().slice(0, 20), V), false);
  assert.equal(isFlatHand(palm(), { width: 0, height: 0 }), false);
  assert.equal(isFlatHand(Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 })), V), false, "a hand of no size");
});

// ── the hold timer ──

function holdRun(frames: Array<{ flat: boolean; palm?: P; gone?: boolean }>, dt = 40) {
  const h = new FlatHold();
  let now = 1000;
  return frames.map((f) => h.update(f.gone ? [] : [{ key: "right", flat: f.flat, palm: f.palm ?? { x: 100, y: 100 } }], (now += dt)).has("right"));
}
const n = (ms: number, dt = 40) => Math.ceil(ms / dt);

test("hold: the hints show only after the hand has stayed flat for about 0.4 s", () => {
  const shown = holdRun(Array.from({ length: n(HOLD_MS) + 3 }, () => ({ flat: true })));
  const first = shown.indexOf(true);
  assert.ok(first >= n(HOLD_MS) - 1 && first <= n(HOLD_MS) + 1, `first shown on frame ${first}`);
  assert.equal(shown.slice(0, first).some(Boolean), false);
});

test("hold: a hand passing through flat quickly doesn't flicker them, and any non-flat frame restarts the count", () => {
  const f = { flat: true }, no = { flat: false };
  assert.equal(holdRun([...Array.from({ length: n(HOLD_MS) - 3 }, () => f), no, ...Array.from({ length: n(HOLD_MS) - 3 }, () => f)]).some(Boolean), false);
});

test("hold: they go the moment the hand stops being flat or leaves, and don't come back without another hold", () => {
  const run = holdRun([...Array.from({ length: n(HOLD_MS) + 4 }, () => ({ flat: true })), { flat: false }, { flat: true }, { flat: true }]);
  const last = run.length - 1;
  assert.equal(run[last - 3], true, "showing before");
  assert.deepEqual(run.slice(last - 2), [false, false, false], "a pinch or curl hides them at once, and a flat frame right after doesn't bring them back");
  const gone = holdRun([...Array.from({ length: n(HOLD_MS) + 4 }, () => ({ flat: true })), { flat: true, gone: true }, { flat: true }]);
  assert.deepEqual(gone.slice(-2), [false, false], "a hand that leaves starts over");
});

test("hold: a palm moving fast keeps the timer from running; a still one lets it", () => {
  const move = (i: number): P => ({ x: 100 + i * (STILL_PX_PER_S * 0.04 * 3), y: 100 }); // 3x the limit
  assert.equal(holdRun(Array.from({ length: n(HOLD_MS) * 3 }, (_, i) => ({ flat: true, palm: move(i) }))).some(Boolean), false);
  const slow = (i: number): P => ({ x: 100 + i * (STILL_PX_PER_S * 0.04 * 0.3), y: 100 });
  assert.equal(holdRun(Array.from({ length: n(HOLD_MS) + 4 }, (_, i) => ({ flat: true, palm: slow(i) }))).some(Boolean), true);
  // once showing, a hand that moves keeps its hints: only its shape hides them
  const frames = [...Array.from({ length: n(HOLD_MS) + 4 }, () => ({ flat: true })), ...Array.from({ length: 5 }, (_, i) => ({ flat: true, palm: move(i + 50) }))];
  assert.equal(holdRun(frames).at(-1), true);
});

test("hold: two hands are timed separately", () => {
  const h = new FlatHold();
  let now = 0;
  let out = new Set<string>();
  for (let i = 0; i < n(HOLD_MS) + 3; i++) out = h.update([{ key: "left", flat: true, palm: { x: 50, y: 50 } }, { key: "right", flat: i > n(HOLD_MS) - 2, palm: { x: 300, y: 50 } }], (now += 40));
  assert.deepEqual([...out], ["left"], "the right hand only just became flat");
});

// ── placement ──

const VIEW = { width: 1280, height: 720 };

test("a label sits beyond the fingertip, along the way the finger points, with a line back to the tip", () => {
  const tip = { x: 600, y: 300 }, wrist = { x: 600, y: 600 };
  const b = placeLabel(tip, wrist, "Listen", VIEW);
  assert.ok(b.y + b.height < tip.y, "above a tip that points up");
  assert.equal(Math.round(b.x + b.width / 2), 600, "centred over it");
  assert.deepEqual(b.line, { x1: 600, y1: b.y + b.height, x2: 600, y2: 300 });
  const down = placeLabel({ x: 600, y: 400 }, { x: 600, y: 100 }, "Listen", VIEW);
  assert.ok(down.y > 400, "below a tip that points down");
  const right = placeLabel({ x: 400, y: 300 }, { x: 100, y: 300 }, "Listen", VIEW);
  assert.ok(right.x > 400, "to the right of a tip that points right");
});

test("a label never leaves the viewport, whatever the tip", () => {
  for (const tip of [{ x: 2, y: 2 }, { x: 1278, y: 2 }, { x: 2, y: 718 }, { x: 1278, y: 718 }, { x: -50, y: -50 }, { x: 1400, y: 900 }]) {
    for (const wrist of [{ x: 640, y: 360 }, { x: tip.x, y: tip.y + 300 }, { x: tip.x, y: tip.y }]) {
      for (const text of ["Pinch me to a finger", "Listen"]) {
        const b = placeLabel(tip, wrist, text, VIEW, 1);
        assert.ok(b.x >= VIEWPORT_MARGIN && b.y >= VIEWPORT_MARGIN, `${JSON.stringify(tip)}`);
        assert.ok(b.x + b.width <= VIEW.width - VIEWPORT_MARGIN && b.y + b.height <= VIEW.height - VIEWPORT_MARGIN);
        assert.equal(b.height, LABEL_HEIGHT);
      }
    }
  }
});

test("alternate fingers' labels sit a tier farther out, so neighbours' labels don't land on each other", () => {
  const wrist = { x: 600, y: 600 };
  const a = placeLabel({ x: 560, y: 300 }, wrist, "Click / drag", VIEW, FAR_TIER.has("index") ? 1 : 0);
  const b = placeLabel({ x: 600, y: 300 }, wrist, "Right click", VIEW, FAR_TIER.has("middle") ? 1 : 0);
  assert.ok(a.y + a.height <= b.y || b.y + b.height <= a.y || a.x + a.width <= b.x || b.x + b.width <= a.x, "the two don't overlap");
  assert.ok(FAR_TIER.has("index") && !FAR_TIER.has("middle"));
});

test("the both-hands label sits at the midpoint of the palms and stays inside the viewport", () => {
  const b = placeMidLabel({ x: 400, y: 400 }, { x: 800, y: 400 }, VIEW);
  assert.equal(Math.round(b.x + b.width / 2), 600);
  assert.equal(Math.round(b.y + b.height / 2), 400);
  const edge = placeMidLabel({ x: -100, y: 0 }, { x: 40, y: 10 }, VIEW);
  assert.ok(edge.x >= VIEWPORT_MARGIN && edge.y >= VIEWPORT_MARGIN);
  assert.equal(b.width, estimateLabelWidth(HINT_TEXT.both));
});
