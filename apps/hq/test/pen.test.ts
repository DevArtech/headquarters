// Pen mode's pure parts (apps/web/src/pen.ts, ink-draw.ts, and the ring finger in pinch-control.ts): the thumb + ring tap that toggles it,
// the ink and the eraser's cuts, and the routing that keeps a drawing pinch from clicking the page. A real hand, the drawing on a real
// screen and the look of the cursors aren't covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { strokeOps } from "../../web/src/ink-draw.ts";
import { ERASER_RADIUS, INK_MAX_POINTS, INK_SPACING, InkBoard, MIN_ERASER_SCREEN, MIN_PEN_SCREEN, PEN_WIDTH, PenMode, RingTap, TAP_MS, TOGGLE_LOCKOUT_MS, canvasToScreen, distToSegment, eraserRadius, inkMatrix, penWidth, screenToCanvas, type Viewport } from "../../web/src/pen.ts";
import { observeHands, PinchSession, PINCH_THRESHOLDS, ringRatio, type CursorAction } from "../../web/src/pinch-control.ts";
import { videoToBox } from "../../web/src/hand-geometry.ts";

const OPEN = 0.8, CLOSED = 0.1;
/** Feeds one hand's ring ratio per frame at 40 ms. Returns the times a tap fired. */
function ringRun(frames: Array<{ ring: number; busy?: boolean }>, t0 = 1000) {
  const rt = new RingTap();
  const taps: number[] = [];
  frames.forEach((f, i) => {
    const now = t0 + i * 40;
    if (rt.update([{ key: "right", ring: f.ring }], now, !!f.busy)) taps.push(now);
  });
  return taps;
}
const rep = (n: number, f: { ring: number; busy?: boolean }) => Array.from({ length: n }, () => f);

test("ring tap: close then open within 600 ms toggles, once", () => {
  assert.equal(ringRun([...rep(3, { ring: OPEN }), ...rep(5, { ring: CLOSED }), ...rep(4, { ring: OPEN })]).length, 1);
});

test("ring tap: a hold longer than 600 ms is not a tap", () => {
  const hold = Math.ceil(TAP_MS / 40) + 6;
  assert.deepEqual(ringRun([...rep(3, { ring: OPEN }), ...rep(hold, { ring: CLOSED }), ...rep(4, { ring: OPEN })]), []);
});

test("ring tap: debounced like the other pinches (one noisy frame does nothing) and with hysteresis (a dip between close and open keeps it closed)", () => {
  assert.deepEqual(ringRun([...rep(3, { ring: OPEN }), { ring: CLOSED }, ...rep(4, { ring: OPEN })]), [], "one frame is noise");
  // closed, then a ratio between close (0.25) and open (0.4) does not release; only above 0.4 does
  const mid = (PINCH_THRESHOLDS.close + PINCH_THRESHOLDS.open) / 2;
  assert.deepEqual(ringRun([...rep(3, { ring: OPEN }), ...rep(4, { ring: CLOSED }), ...rep(4, { ring: mid })]), []);
  assert.equal(ringRun([...rep(3, { ring: OPEN }), ...rep(4, { ring: CLOSED }), ...rep(4, { ring: mid }), ...rep(3, { ring: OPEN })]).length, 1);
});

test("ring tap: spoilt when something else was held while the ring was closed", () => {
  assert.deepEqual(ringRun([...rep(3, { ring: OPEN }), ...rep(5, { ring: CLOSED, busy: true }), ...rep(4, { ring: OPEN })]), [], "busy from the start");
  assert.deepEqual(ringRun([...rep(3, { ring: OPEN }), ...rep(2, { ring: CLOSED }), ...rep(2, { ring: CLOSED, busy: true }), ...rep(2, { ring: CLOSED }), ...rep(4, { ring: OPEN })]), [], "busy partway");
});

test("ring tap: a hand that vanishes forgets, and a second tap right after the first is ignored", () => {
  const rt = new RingTap();
  let now = 0;
  const frame = (ring: number | null) => rt.update(ring === null ? [] : [{ key: "r", ring }], (now += 40), false);
  for (let i = 0; i < 4; i++) frame(CLOSED);
  frame(null);
  for (let i = 0; i < 4; i++) assert.equal(frame(OPEN), false, "released while the hand was gone: no tap");
  const tap = () => {
    for (let i = 0; i < 3; i++) frame(CLOSED);
    let fired = false;
    for (let i = 0; i < 3; i++) fired = frame(OPEN) || fired;
    return fired;
  };
  assert.equal(tap(), true);
  assert.equal(tap(), false, `within ${TOGGLE_LOCKOUT_MS} ms`);
});

test("the ring finger owns a pinch when it is the nearest, so the middle finger beside it doesn't right-click", () => {
  // landmarks: wrist at the bottom, middle knuckle above it (hand size 0.3), thumb tip at (0.5, 0.3), ring tip touching it, middle tip a finger's width away
  const lm = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.9 }));
  lm[9] = { x: 0.5, y: 0.6 };
  lm[5] = { x: 0.45, y: 0.62 };
  lm[17] = { x: 0.6, y: 0.64 };
  lm[4] = { x: 0.5, y: 0.3 };
  lm[16] = { x: 0.5, y: 0.31 };
  lm[12] = { x: 0.55, y: 0.3 };
  lm[8] = { x: 0.45, y: 0.3 };
  const V = { width: 100, height: 100 };
  const box = { width: 100, height: 100 };
  const [o] = observeHands([{ side: "right", points: lm }], V, box, { x: 0, y: 0 }, false, { width: 1000, height: 1000 }, (p, v, b, m) => videoToBox(p, v, b, m));
  assert.ok(ringRatio(lm, V)! < PINCH_THRESHOLDS.close, "the ring is closed");
  assert.ok(o.ring! < PINCH_THRESHOLDS.close, "reported as it is");
  assert.ok(o.ratio > PINCH_THRESHOLDS.open && o.middle! > PINCH_THRESHOLDS.open, "index and middle held open so no click or right click starts");
  // and with the middle finger the one touching, nothing is held back
  lm[12] = { x: 0.5, y: 0.305 };
  lm[16] = { x: 0.62, y: 0.3 };
  const [m] = observeHands([{ side: "right", points: lm }], V, box, { x: 0, y: 0 }, false, { width: 1000, height: 1000 }, (p, v, b, mm) => videoToBox(p, v, b, mm));
  assert.ok(m.middle! < PINCH_THRESHOLDS.close);
});

// ── ink ──

const line = (b: InkBoard, from: [number, number], to: [number, number]) => {
  b.begin({ x: from[0], y: from[1] });
  b.extend({ x: to[0], y: to[1] });
  b.end();
};

test("a line is kept at most 4 px between points, and one press without moving is a dot", () => {
  const b = new InkBoard();
  line(b, [0, 0], [100, 0]);
  const pts = b.strokes[0].pts;
  assert.equal(pts[0].x, 0);
  assert.equal(pts[pts.length - 1].x, 100);
  for (let i = 1; i < pts.length; i++) assert.ok(Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) <= INK_SPACING + 1e-9);
  b.begin({ x: 5, y: 5 });
  b.end();
  assert.equal(b.strokes.length, 2);
  assert.equal(b.strokes[1].pts.length, 1, "a dot");
  assert.deepEqual(strokeOps(b.strokes[1]), [{ op: "dot", x: 5, y: 5 }]);
});

test("the eraser cuts a stroke where it passes and leaves the rest, in two pieces", () => {
  const b = new InkBoard();
  line(b, [0, 0], [300, 0]);
  b.erase({ x: 150, y: 10 }, { x: 150, y: 10 }); // one touch, 10 px off the line
  assert.equal(b.strokes.length, 2, "the line was cut, not deleted");
  const [left, right] = b.strokes;
  const lx = Math.max(...left.pts.map((p) => p.x)), rx = Math.min(...right.pts.map((p) => p.x));
  const half = Math.sqrt(ERASER_RADIUS ** 2 - 10 ** 2); // the chord the round eraser covers on the line
  assert.ok(lx <= 150 - half + 1e-9 && lx >= 150 - half - INK_SPACING, `left ends at ${lx}`);
  assert.ok(rx >= 150 + half - 1e-9 && rx <= 150 + half + INK_SPACING, `right starts at ${rx}`);
  assert.equal(left.pts[0].x, 0, "the far ends are untouched");
  assert.equal(right.pts[right.pts.length - 1].x, 300);
});

test("an eraser swept along a path erases only what it passed over; a stroke it misses is untouched", () => {
  const b = new InkBoard();
  line(b, [0, 0], [300, 0]);
  line(b, [0, 200], [300, 200]);
  const before = JSON.stringify(b.strokes[1]);
  b.erase({ x: 50, y: 5 }, { x: 250, y: 5 }); // along the first line
  assert.equal(b.strokes.filter((s) => s.pts[0].y === 0).length, 2, "the ends of the first line remain as two pieces");
  assert.ok(b.strokes.every((s) => s.pts.every((p) => p.y !== 0 || p.x < 50 - Math.sqrt(ERASER_RADIUS ** 2 - 25) + 1e-9 || p.x > 250 + Math.sqrt(ERASER_RADIUS ** 2 - 25) - 1e-9)), "nothing left under the eraser's path");
  assert.equal(JSON.stringify(b.strokes.find((s) => s.pts[0].y === 200)), before, "the other line is exactly as it was");
});

test("an eraser covering a whole short stroke removes it; a crumb it leaves behind isn't kept; a dot it misses stays", () => {
  const b = new InkBoard();
  line(b, [100, 100], [110, 100]);
  b.begin({ x: 400, y: 400 });
  b.end();
  b.erase({ x: 105, y: 100 }, { x: 105, y: 100 });
  assert.equal(b.strokes.length, 1);
  assert.deepEqual(b.strokes[0].pts, [{ x: 400, y: 400 }]);
  const c = new InkBoard();
  line(c, [0, 0], [ERASER_RADIUS + 3, 0]);
  c.erase({ x: -1, y: 0 }, { x: -1, y: 0 }); // leaves 2 points at most
  assert.ok(c.strokes.every((s) => s.pts.length >= 2));
});

test("distance to a segment, including past its ends and a zero-length one", () => {
  assert.equal(distToSegment({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 }), 3);
  assert.equal(distToSegment({ x: 13, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 }), 5);
  assert.equal(distToSegment({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 }), 5);
});

test("ink is capped: the oldest strokes go first", () => {
  const b = new InkBoard();
  for (let i = 0; i < 40; i++) line(b, [0, i], [INK_SPACING * 3000, i]); // ~3000 points each
  assert.ok(b.strokes.reduce((n, s) => n + s.pts.length, 0) <= INK_MAX_POINTS);
  assert.equal(b.strokes[b.strokes.length - 1].pts[0].y, 39, "the newest is kept");
  assert.ok(b.strokes[0].pts[0].y > 0, "the oldest went");
});

test("the strokes are drawn smoothed: a quadratic curve through the midpoints, ending at the last point", () => {
  const ops = strokeOps({ pts: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }] });
  assert.deepEqual(ops, [{ op: "M", x: 0, y: 0 }, { op: "Q", cx: 10, cy: 0, x: 10, y: 5 }, { op: "L", x: 10, y: 10 }]);
  assert.deepEqual(strokeOps({ pts: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }), [{ op: "M", x: 0, y: 0 }, { op: "L", x: 1, y: 1 }]);
});

// ── pen mode: routing ──

const down = (x: number, y: number, mode?: "left" | "right"): CursorAction => ({ type: "down", x, y, ...(mode ? { mode } : {}) });
const move = (x: number, y: number): CursorAction => ({ type: "move", x, y });
const up = (x: number, y: number, mode: "left" | "right" = "left"): CursorAction => ({ type: "up", x, y, mode });

test("pen off by default: every action goes through to the page, and nothing is drawn", () => {
  const pen = new PenMode();
  assert.equal(pen.on, false);
  const acts = [down(1, 1), move(5, 5), up(5, 5), down(1, 1, "right"), up(1, 1, "right")];
  assert.deepEqual(pen.route(acts), acts);
  assert.equal(pen.board.hasInk, false);
});

test("pen on: thumb + index draws a line and none of it reaches the page; hover moves still do", () => {
  const pen = new PenMode();
  pen.toggle();
  const hover = move(0, 0);
  const out = pen.route([hover, down(10, 10, "left"), move(20, 10), move(30, 10), up(30, 10, "left"), move(40, 40)]);
  assert.deepEqual(out, [hover, move(40, 40)], "no down, up or drag move reached the page");
  assert.equal(pen.board.strokes.length, 1);
  const pts = pen.board.strokes[0].pts;
  assert.deepEqual([pts[0], pts[pts.length - 1]], [{ x: 10, y: 10 }, { x: 30, y: 10 }]);
  assert.equal(pen.holding, null);
});

test("pen on: thumb + middle erases only where the cursor passes, and does not right-click the page", () => {
  const pen = new PenMode();
  pen.toggle();
  pen.route([down(0, 100, "left"), move(300, 100), up(300, 100, "left")]);
  const out = pen.route([down(150, 100, "right"), move(160, 100), up(160, 100, "right")]);
  assert.deepEqual(out, []);
  assert.equal(pen.board.strokes.length, 2, "the line is cut, the rest stays");
  assert.ok(pen.board.strokes.every((s) => s.pts.every((p) => p.x < 150 - ERASER_RADIUS + INK_SPACING || p.x > 160 + ERASER_RADIUS - INK_SPACING)));
});

test("pen on: the two-hand scroll still goes to the page", () => {
  const pen = new PenMode();
  pen.toggle();
  const scrolls: CursorAction[] = [{ type: "down", mode: "scroll", x: 1, y: 1 }, { type: "scroll", x: 1, y: 1, dy: 5 }, { type: "up", mode: "scroll", x: 1, y: 1 }];
  assert.deepEqual(pen.route(scrolls), scrolls);
  assert.equal(pen.board.hasInk, false);
});

test("pen on, then off: the ink stays, and clicks and right clicks go to the page again", () => {
  const pen = new PenMode();
  pen.toggle();
  pen.route([down(0, 0), move(50, 0), up(50, 0)]);
  pen.toggle();
  assert.equal(pen.on, false);
  assert.equal(pen.board.strokes.length, 1, "ink persists");
  const acts = [down(5, 5), up(5, 5), down(5, 5, "right"), up(5, 5, "right")];
  assert.deepEqual(pen.route(acts), acts);
});

test("a hand that vanishes mid-line: the cancel lets go, the line so far stays, and the next press starts a new line", () => {
  const pen = new PenMode();
  pen.toggle();
  pen.route([down(0, 0), move(40, 0)]);
  assert.equal(pen.holding, "draw");
  pen.route([{ type: "cancel", x: 40, y: 0, mode: "left" }]);
  assert.equal(pen.holding, null);
  assert.equal(pen.board.drawing, false);
  assert.equal(pen.board.strokes.length, 1);
  pen.route([down(100, 100), up(100, 100)]);
  assert.equal(pen.board.strokes.length, 2);
  // the control stopping releases too
  pen.route([down(0, 0)]);
  pen.release();
  assert.equal(pen.holding, null);
  assert.equal(pen.board.drawing, false);
});

test("pen mode works through a real pinch session: a left pinch draws and sends no mouse down, a middle pinch erases", () => {
  const session = new PinchSession(PINCH_THRESHOLDS);
  const pen = new PenMode();
  pen.toggle();
  const forPage: CursorAction[] = [];
  let t = 0;
  const frame = (x: number, ratio: number, middle = 0.8) => {
    const out = session.update([{ key: "right", ratio, middle, point: { x, y: 100 } }], (t += 40));
    forPage.push(...pen.route(out.actions));
  };
  for (let i = 0; i < 4; i++) frame(100, 0.8);
  for (let i = 0; i < 3; i++) frame(100, 0.1); // close: draws
  for (let x = 110; x <= 300; x += 10) frame(x, 0.1);
  for (let i = 0; i < 4; i++) frame(300, 0.8); // open
  assert.ok(pen.board.hasInk, "a line was drawn");
  assert.ok(forPage.every((a) => a.type === "move"), "only hover moves reached the page, no down, up or click");
  const drawn = pen.board.strokes.reduce((n, s) => n + s.pts.length, 0);
  for (let i = 0; i < 3; i++) frame(200, 0.8, 0.1); // thumb + middle at the middle of the line
  for (let i = 0; i < 4; i++) frame(200, 0.8, 0.8);
  assert.ok(pen.board.strokes.reduce((n, s) => n + s.pts.length, 0) < drawn, "some of it was erased");
  assert.ok(pen.board.strokes.length >= 2, "cut in two, not deleted");
  assert.ok(forPage.every((a) => a.type === "move"));
});

test("toggling: off by default, flashes, ends a held line, and a new PenMode (a new canvas) starts clean", () => {
  const pen = new PenMode();
  assert.equal(pen.view().on, false);
  assert.equal(pen.view(), pen.view(), "a stable object until something changes");
  pen.toggle(123);
  assert.deepEqual(pen.view().flash, { on: true, at: 123 });
  pen.route([down(0, 0)]);
  pen.toggle(200);
  assert.equal(pen.holding, null, "toggling lets go");
  assert.deepEqual(pen.view().flash, { on: false, at: 200 });
  pen.setOn(false);
  assert.equal(pen.on, false);
  const fresh = new PenMode();
  assert.equal(fresh.on, false);
  assert.equal(fresh.board.hasInk, false);
  pen.toggle();
  pen.clearInk();
  assert.equal(pen.board.hasInk, false);
});

// ── canvas space: the ink moves and scales with the canvas ──

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

test("screen <-> canvas conversion is the inverse of the canvas transform, at any pan and zoom", () => {
  for (const v of [{ x: 0, y: 0, zoom: 1 }, { x: 120, y: -40, zoom: 0.5 }, { x: -300, y: 77, zoom: 2 }, { x: 14, y: 112, zoom: 0.2 }] as Viewport[]) {
    const s = canvasToScreen(screenToCanvas({ x: 400, y: 300 }, v), v);
    near(s.x, 400);
    near(s.y, 300);
  }
  assert.deepEqual(screenToCanvas({ x: 220, y: 60 }, { x: 20, y: 10, zoom: 2 }), { x: 100, y: 25 });
});

test("ink drawn is stored in canvas coordinates, so it moves and scales with the canvas", () => {
  const pen = new PenMode();
  pen.toggle();
  let v: Viewport = { x: 100, y: 50, zoom: 2 };
  pen.viewport = () => v;
  pen.route([down(300, 250, "left"), move(500, 250), up(500, 250, "left")]);
  const pts = pen.board.strokes[0].pts;
  assert.deepEqual([pts[0], pts[pts.length - 1]], [{ x: 100, y: 100 }, { x: 200, y: 100 }], "canvas units, not pixels");
  // the canvas is then panned and zoomed: the same ink is elsewhere on the screen, still 100 canvas units long
  v = { x: -40, y: 10, zoom: 0.5 };
  assert.deepEqual([canvasToScreen(pts[0], v), canvasToScreen(pts[pts.length - 1], v)], [{ x: 10, y: 60 }, { x: 60, y: 60 }]);
  assert.equal(pen.board.strokes.length, 1, "panning and zooming change nothing stored");
});

test("the eraser works in canvas space and its radius scales with the zoom (with a screen floor)", () => {
  const pen = new PenMode();
  pen.toggle();
  pen.viewport = () => ({ x: 0, y: 0, zoom: 2 });
  pen.route([down(0, 200, "left"), move(800, 200), up(800, 200, "left")]); // canvas: y = 100, x from 0 to 400
  assert.equal(eraserRadius(2), ERASER_RADIUS);
  assert.equal(pen.eraserScreenRadius(), ERASER_RADIUS * 2, "twice as big on screen at zoom 2");
  pen.route([down(400, 200, "right"), up(400, 200, "right")]); // canvas x = 200
  assert.equal(pen.board.strokes.length, 2);
  for (const s of pen.board.strokes) for (const p of s.pts) assert.ok(Math.hypot(p.x - 200, p.y - 100) >= ERASER_RADIUS - 1e-9, "a canvas radius around the touch is gone");
  assert.ok(Math.abs(pen.board.strokes[0].pts.at(-1)!.x - 200) <= ERASER_RADIUS + INK_SPACING + 1e-9, "and not much more");
  // far out the radius grows in canvas units to keep MIN_ERASER_SCREEN pixels on screen
  near(eraserRadius(0.2) * 0.2, MIN_ERASER_SCREEN);
  // a stroke far from the touch is untouched whatever the zoom
  const board = new InkBoard();
  board.begin({ x: 0, y: 0 });
  board.extend({ x: 100, y: 0 });
  board.erase({ x: 50, y: 500 }, { x: 50, y: 500 }, eraserRadius(0.2));
  assert.equal(board.strokes[0].pts.length, 26);
});

test("the pen's width is in canvas units (scales with the zoom) and stays visible when zoomed far out", () => {
  assert.equal(penWidth(1), PEN_WIDTH);
  assert.equal(penWidth(2), PEN_WIDTH);
  assert.ok(penWidth(0.2) * 0.2 >= MIN_PEN_SCREEN - 1e-9);
  assert.ok(PEN_WIDTH * 0.2 < MIN_PEN_SCREEN, "(it would have been too thin)");
});

test("inkMatrix puts a canvas point where the canvas shows it, for any device pixel ratio and layer corner", () => {
  const [a, , , d, e, f] = inkMatrix({ x: 30, y: 20, zoom: 0.5 }, { x: 10, y: 5 }, 2);
  // canvas (100, 40): client (80, 40), element (70, 35), device pixels (140, 70)
  assert.deepEqual([a * 100 + e, d * 40 + f], [140, 70]);
});
