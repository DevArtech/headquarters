// Pen mode on the Coworking Canvas (docs/canvas.md): a quick pinch of thumb and ring finger toggles it; while it is on, thumb + index draws
// a red line and thumb + middle erases only the parts the eraser passes over. The pure parts, with no browser pieces, so
// apps/hq/test/pen.test.ts runs them as plain TypeScript: the ring-tap toggle, the ink (vector strokes, with the eraser cutting them), and
// the router that turns the pinch session's left and right presses into ink instead of clicks. Ink lives in this page only, in CANVAS
// space (the windows' own coordinates, before the canvas pan/zoom): panning or zooming the canvas moves and scales the ink with the windows.
// The router gets screen (client) points and converts them with the page's current Viewport. It leaves the page only inside a
// canvas_look snapshot, on request.
import { PINCH_THRESHOLDS, PinchDetector, type CursorAction, type Pt } from "./pinch-control";

export const PEN_WIDTH = 6;
export const PEN_OUTLINE = 3;
export const PEN_COLOUR = "#ff3b3b";
/** In canvas units: the pen and eraser are part of the canvas, so on screen they scale with its zoom ... */
export const ERASER_RADIUS = 28;
/** ... but never thinner than this many screen pixels (the red line) or smaller than this screen radius (the eraser), so zoomed far out they stay usable. */
export const MIN_PEN_SCREEN = 3;
export const MIN_ERASER_SCREEN = 12;
/** A ring pinch that closes and opens again within this is a tap (the toggle); a longer one is a hold and does nothing. */
export const TAP_MS = 600;
/** After a toggle, another one is ignored for this long. */
export const TOGGLE_LOCKOUT_MS = 500;
/** Points along a stroke are at most this far apart, so an eraser's cut is within this of its edge. */
export const INK_SPACING = 4;
/** The most points of ink kept (about 400 m of line at the spacing above); beyond that the oldest strokes go. */
export const INK_MAX_POINTS = 100_000;

// ---- the toggle: a ring-finger pinch tap ---------------------------------------------------------------------------------------

export interface RingObs {
  key: string;
  /** thumb tip to ring fingertip share of the hand's size (ringRatio). */
  ring: number;
}

/**
 * Thumb + ring finger, closed and opened within TAP_MS, is a tap. The pinch is classified with the same hysteresis and 2-frame debounce as
 * the others (PinchDetector). It doesn't count when anything else was going on: if `busy` (a click, a drag, a drawn line or a scroll is held)
 * at any time while the ring was closed, the tap is spoilt. A hold longer than TAP_MS isn't a tap. A hand that vanishes forgets its state.
 */
export class FingerTap {
  private hands = new Map<string, { det: PinchDetector; closedAt: number | null; spoilt: boolean }>();
  private lastToggle = -Infinity;
  /** True on the frame a tap completes. `value` is the thumb-to-fingertip ratio of the finger this tap is for. */
  protected tap(hands: ReadonlyArray<{ key: string; value: number }>, now: number, busy: boolean): boolean {
    let tapped = false;
    const seen = new Set<string>();
    for (const h of hands) {
      seen.add(h.key);
      let s = this.hands.get(h.key);
      if (!s) this.hands.set(h.key, (s = { det: new PinchDetector(PINCH_THRESHOLDS), closedAt: null, spoilt: false }));
      const r = s.det.update(h.value);
      if (r.changed && r.pinched) {
        s.closedAt = now;
        s.spoilt = busy;
      } else if (s.closedAt !== null && busy) s.spoilt = true;
      if (r.changed && !r.pinched) {
        const ok = s.closedAt !== null && !s.spoilt && now - s.closedAt <= TAP_MS && now - this.lastToggle >= TOGGLE_LOCKOUT_MS;
        s.closedAt = null;
        if (ok) {
          tapped = true;
          this.lastToggle = now;
        }
      }
    }
    for (const k of [...this.hands.keys()]) if (!seen.has(k)) this.hands.delete(k);
    return tapped;
  }
  reset() {
    this.hands.clear();
  }
}

/** Thumb + ring finger: the pen toggle. */
export class RingTap extends FingerTap {
  update(hands: readonly RingObs[], now: number, busy: boolean): boolean {
    return this.tap(hands.map((h) => ({ key: h.key, value: h.ring })), now, busy);
  }
}

// ---- canvas space ---------------------------------------------------------------------------------------------------------------

/** Where the canvas is on the screen: a canvas point c is at client pixel (c.x * zoom + x, c.y * zoom + y). */
export interface Viewport { x: number; y: number; zoom: number }
export const IDENTITY_VIEW: Viewport = { x: 0, y: 0, zoom: 1 };

export const screenToCanvas = (p: Pt, v: Viewport): Pt => ({ x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom });
export const canvasToScreen = (p: Pt, v: Viewport): Pt => ({ x: p.x * v.zoom + v.x, y: p.y * v.zoom + v.y });
/** The pen's width in canvas units at this zoom: PEN_WIDTH, widened when zoomed so far out that it would be under MIN_PEN_SCREEN pixels. */
export const penWidth = (zoom: number) => Math.max(PEN_WIDTH, MIN_PEN_SCREEN / zoom);
/** The dark outline's extra width, canvas units, with the same kind of floor (1 screen pixel). */
export const penOutline = (zoom: number) => Math.max(PEN_OUTLINE, 1 / zoom);
/** The eraser's radius in canvas units at this zoom (its screen radius is this times the zoom). */
export const eraserRadius = (zoom: number) => Math.max(ERASER_RADIUS, MIN_ERASER_SCREEN / zoom);
/** The 2D context matrix (a, b, c, d, e, f) that draws canvas-space ink on a canvas element whose top left is at client `origin`. */
export function inkMatrix(v: Viewport, origin: Pt, dpr: number): [number, number, number, number, number, number] {
  return [dpr * v.zoom, 0, 0, dpr * v.zoom, dpr * (v.x - origin.x), dpr * (v.y - origin.y)];
}

// ---- ink ------------------------------------------------------------------------------------------------------------------------

/** A line as points, in canvas coordinates. One point is a dot. */
export interface Stroke { pts: Pt[] }

/** Distance from p to the segment a-b. */
export function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * The ink on the canvas: vector strokes, in canvas coordinates. Drawing adds points (kept at most INK_SPACING apart). Erasing removes the points inside the eraser
 * (a round brush swept along the cursor's path, radius `r`) and splits a stroke where they were, so a stroke is cut through and the rest of it
 * stays; it never deletes a whole stroke unless the eraser covered all of it. The pieces left are redrawn, so nothing is resampled or lost on a
 * resize, and the same strokes can be drawn into a snapshot.
 */
export class InkBoard {
  strokes: Stroke[] = [];
  /** Bumped by every change, for redrawing. */
  version = 0;
  private current: Stroke | null = null;
  private listeners = new Set<() => void>();

  get hasInk(): boolean {
    return this.strokes.length > 0;
  }
  get drawing(): boolean {
    return this.current !== null;
  }
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  private changed() {
    this.version++;
    for (const fn of this.listeners) fn();
  }
  private total() {
    return this.strokes.reduce((n, s) => n + s.pts.length, 0);
  }

  /** Starts a line at p (a dot until it moves). */
  begin(p: Pt) {
    this.end();
    this.current = { pts: [{ x: p.x, y: p.y }] };
    this.strokes.push(this.current);
    this.changed();
  }
  /** Continues the line to p, filling in points so none is more than INK_SPACING from the last. */
  extend(p: Pt) {
    const s = this.current;
    if (!s) return;
    const q = s.pts[s.pts.length - 1];
    const d = Math.hypot(p.x - q.x, p.y - q.y);
    if (d < 0.01) return;
    const n = Math.ceil(d / INK_SPACING);
    for (let i = 1; i <= n; i++) s.pts.push({ x: q.x + ((p.x - q.x) * i) / n, y: q.y + ((p.y - q.y) * i) / n });
    this.changed();
  }
  /** Lifts the pen. The oldest strokes go if there is too much ink. */
  end() {
    if (!this.current) return;
    this.current = null;
    while (this.strokes.length > 1 && this.total() > INK_MAX_POINTS) this.strokes.shift();
    this.changed();
  }

  /** Erases where a round eraser of radius r swept from a to b (a === b for a touch). */
  erase(a: Pt, b: Pt, r: number = ERASER_RADIUS) {
    const out: Stroke[] = [];
    let touched = false;
    for (const s of this.strokes) {
      const keep = (p: Pt) => distToSegment(p, a, b) > r;
      if (s.pts.every(keep)) {
        out.push(s);
        continue;
      }
      touched = true;
      let piece: Pt[] = [];
      const flush = () => {
        // a crumb of one point left by a cut isn't a line, and isn't kept
        if (piece.length >= 2) out.push({ pts: piece });
        piece = [];
      };
      for (const p of s.pts) (keep(p) ? piece.push(p) : flush());
      flush();
    }
    if (!touched) return;
    this.strokes = out;
    if (this.current && !out.includes(this.current)) this.current = null;
    this.changed();
  }

  clear() {
    if (!this.strokes.length && !this.current) return;
    this.strokes = [];
    this.current = null;
    this.changed();
  }
}

// ---- pen mode -------------------------------------------------------------------------------------------------------------------

export type PenHold = "draw" | "erase";
export interface PenView { on: boolean; hasInk: boolean; /** the last toggle, for the brief flash */ flash?: { on: boolean; at: number } }

/**
 * Pen mode for one page: on or off (off by default, and gone with the canvas), the ink, and the routing of the pinch session's actions.
 * While it is on, a left pinch (thumb + index) draws and a right pinch (thumb + middle) erases, and neither reaches the page as a click
 * or a drag; moves without a press still hover, and the two-hand scroll/zoom is untouched. While it is off, everything passes through.
 */
export class PenMode {
  on = false;
  readonly board = new InkBoard();
  private held: PenHold | null = null;
  private last: Pt | null = null;
  private flash: PenView["flash"];
  private listeners = new Set<() => void>();
  private cached: PenView | null = null;
  /** The page sets this: where the canvas is now. Default: the screen itself (no pan, zoom 1). */
  viewport: () => Viewport = () => IDENTITY_VIEW;
  private viewListeners = new Set<() => void>();

  /** For the ink layer: the canvas moved or zoomed, so the ink needs redrawing (nothing is stored or changed). */
  onView(fn: () => void): () => void {
    this.viewListeners.add(fn);
    return () => void this.viewListeners.delete(fn);
  }
  viewChanged() {
    for (const fn of this.viewListeners) fn();
  }
  /** The eraser's radius on screen now, in pixels, for its ring. */
  eraserScreenRadius(): number {
    const z = this.viewport().zoom;
    return eraserRadius(z) * z;
  }

  constructor() {
    this.board.subscribe(() => this.touch());
  }
  private touch() {
    this.cached = null;
    for (const fn of this.listeners) fn();
  }
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  /** A stable object until something changes, for useSyncExternalStore. */
  view(): PenView {
    return (this.cached ??= { on: this.on, hasInk: this.board.hasInk, ...(this.flash ? { flash: this.flash } : {}) });
  }
  get holding(): PenHold | null {
    return this.held;
  }

  toggle(now: number = Date.now()) {
    this.release();
    this.on = !this.on;
    this.flash = { on: this.on, at: now };
    this.touch();
  }
  setOn(on: boolean, now: number = Date.now()) {
    if (on !== this.on) this.toggle(now);
  }
  /** Lets go of whatever is held (the hand vanished, the control stopped): the line so far stays, nothing is left down. */
  release() {
    if (this.held === "draw") this.board.end();
    this.held = null;
    this.last = null;
  }
  clearInk() {
    this.release();
    this.board.clear();
  }

  /** The session's actions, with the ones pen mode took for itself removed. Off: all of them, untouched. */
  route(actions: readonly CursorAction[]): CursorAction[] {
    if (!this.on) {
      this.release();
      return [...actions];
    }
    const v = this.viewport();
    const r = eraserRadius(v.zoom);
    const out: CursorAction[] = [];
    for (const a of actions) {
      if (a.type === "scroll" || a.mode === "scroll") out.push(a);
      else if (a.type === "down") {
        this.release();
        this.held = a.mode === "right" ? "erase" : "draw";
        const c = screenToCanvas(a, v);
        this.last = c;
        if (this.held === "draw") this.board.begin(c);
        else this.board.erase(c, c, r);
      } else if (a.type === "move") {
        if (!this.held) out.push(a);
        else {
          const c = screenToCanvas(a, v);
          if (this.held === "draw") this.board.extend(c);
          else this.board.erase(this.last ?? c, c, r);
          this.last = c;
        }
      } else this.release(); // up or cancel
    }
    return out;
  }
}
