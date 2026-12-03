// The pure parts of pinch control on the Coworking Canvas: hand size, how closed the pinch is, the One-Euro cursor filter, pinch
// detection (hysteresis + debounce), the cursor session (which hand, where the click lands, no jump at onset or release), the
// click-or-drag decision, and the events a press / move / release turns into. No browser pieces: the DOM is passed in (see
// pinch-dom.ts), so apps/hq/test/pinch-control.test.ts runs all of it as plain TypeScript. Nothing here stores or sends a landmark.

export interface Pt { x: number; y: number }
export interface Size { width: number; height: number }

// ---- hand size and pinch ratio ----------------------------------------------------------------------------------------------

const WRIST = 0, THUMB_TIP = 4, INDEX_MCP = 5, INDEX_TIP = 8, MIDDLE_MCP = 9, MIDDLE_TIP = 12, RING_TIP = 16, PINKY_MCP = 17, PINKY_TIP = 20;

/** Landmarks are 0..1 across each axis of the picture, so distances are measured in the video's own pixels (not stretched by its shape). */
const dist = (a: Pt, b: Pt, v: Size) => Math.hypot((a.x - b.x) * v.width, (a.y - b.y) * v.height);

/**
 * The hand's size in video pixels: the larger of wrist to middle-finger knuckle and index knuckle to little-finger knuckle. Either
 * one alone shrinks when the hand turns (the first when the palm tips toward the camera, the second when it turns edge-on); the
 * larger of the two shrinks far less, so the ratio below keeps its meaning at arm's length and at an angle. 0 when it can't be known.
 */
export function handSize(lm: readonly Pt[], video: Size): number {
  if (lm.length < 21 || !video.width || !video.height) return 0;
  return Math.max(dist(lm[WRIST], lm[MIDDLE_MCP], video), dist(lm[INDEX_MCP], lm[PINKY_MCP], video));
}

/** Thumb tip to index tip, as a share of the hand's size. About 0.1-0.2 when the pads touch, 0.5 and up when the hand is relaxed. null when unknown. */
export function pinchRatio(lm: readonly Pt[], video: Size): number | null {
  const size = handSize(lm, video);
  return size > 0 ? dist(lm[THUMB_TIP], lm[INDEX_TIP], video) / size : null;
}

/** The same ratio for the thumb tip and the index and middle fingertips (left and right click). null when unknown. */
export function fingerRatios(lm: readonly Pt[], video: Size): { index: number; middle: number } | null {
  const size = handSize(lm, video);
  if (size <= 0) return null;
  const of = (tip: number) => dist(lm[THUMB_TIP], lm[tip], video) / size;
  return { index: of(INDEX_TIP), middle: of(MIDDLE_TIP) };
}

/** How much nearer the thumb the ring or little fingertip must be than the index and middle ones to own the pinch. */
export const RING_NEAREST_MARGIN = 0.03;

/** The thumb tip to the little fingertip, as a share of the hand's size: the listening toggle's pinch (listen-toggle.ts). null when unknown. */
export function pinkyRatio(lm: readonly Pt[], video: Size): number | null {
  const size = handSize(lm, video);
  return size > 0 ? dist(lm[THUMB_TIP], lm[PINKY_TIP], video) / size : null;
}

export interface Fingers { index: number; middle: number; ring?: number; pinky?: number }

/**
 * Which finger the thumb is pinching, when it is the ring or the little finger. Their neighbours come close to the thumb too (the middle
 * fingertip beside the ring, the ring beside the little finger), and a thumb + ring pinch must not also be a right click or a listening tap,
 * nor thumb + little finger a pen toggle. So when the ring or little fingertip is the nearest, closed (below the pinch's closing
 * threshold) and, for index and middle, nearer by RING_NEAREST_MARGIN, it owns the pinch: every other finger's ratio is held open.
 * Otherwise the ratios are as measured (the ring and little taps are then ignored by their own rule: a click or drag held spoils them).
 */
export function ownedPinch(f: Fingers): Fingers & { owner: "ring" | "pinky" | null } {
  const held = PINCH_THRESHOLDS.open + 0.2;
  const nearestPlain = Math.min(f.index, f.middle) - RING_NEAREST_MARGIN;
  const ringOk = f.ring !== undefined && f.ring < PINCH_THRESHOLDS.close && f.ring < nearestPlain && f.ring <= (f.pinky ?? Infinity);
  const pinkyOk = f.pinky !== undefined && f.pinky < PINCH_THRESHOLDS.close && f.pinky < nearestPlain && f.pinky < (f.ring ?? Infinity);
  const owner = ringOk ? "ring" : pinkyOk ? "pinky" : null;
  if (!owner) return { ...f, owner };
  const open = (v: number | undefined) => (v === undefined ? undefined : Math.max(v, held));
  return { index: open(f.index)!, middle: open(f.middle)!, ring: owner === "ring" ? f.ring : open(f.ring), pinky: owner === "pinky" ? f.pinky : open(f.pinky), owner };
}

/** The thumb tip to the ring fingertip, as a share of the hand's size: the pen toggle's pinch (pen.ts). null when unknown. */
export function ringRatio(lm: readonly Pt[], video: Size): number | null {
  const size = handSize(lm, video);
  return size > 0 ? dist(lm[THUMB_TIP], lm[RING_TIP], video) / size : null;
}

/** The virtual cursor ring's diameter in px (the centre dot stays 5 px). It was 28 px; about 1.9 times that now. PinchControl hands it to the CSS. */
export const PINCH_RING_PX = 52;
/** The ring grows by this factor while a pinch is held. */
export const PINCH_RING_HELD_SCALE = 1.5;

/**
 * Where a pinch points: the midpoint of the two tips. It is where the fingers actually meet, and averaging two noisy points
 * jitters less than the index tip alone (about 1/sqrt 2 as much). Its one drawback, that it slides while the fingers close, is
 * handled by PinchSession (the click lands where the cursor was before the fingers closed).
 */
export function pinchPoint(lm: readonly Pt[]): Pt {
  return { x: (lm[THUMB_TIP].x + lm[INDEX_TIP].x) / 2, y: (lm[THUMB_TIP].y + lm[INDEX_TIP].y) / 2 };
}

// ---- One-Euro filter ---------------------------------------------------------------------------------------------------------

export interface OneEuroOptions {
  /** Hz. The smoothing when still: lower is steadier. */
  minCutoff?: number;
  /** How fast the smoothing opens up as the speed grows (per px/s): higher is less lag when moving. */
  beta?: number;
  /** Hz, for the speed estimate. */
  dCutoff?: number;
}
const alphaOf = (cutoffHz: number, dtS: number) => 1 / (1 + 1 / (2 * Math.PI * cutoffHz) / dtS);

/** Casiez, Roussel and Vogel's 1 Euro filter for one number: heavy smoothing while still, little while moving fast. Times in ms. */
export class OneEuroFilter {
  private x: number | null = null;
  private dx = 0;
  private t = 0;
  private readonly minCutoff: number;
  private readonly beta: number;
  private readonly dCutoff: number;
  constructor(o: OneEuroOptions = {}) {
    this.minCutoff = o.minCutoff ?? 1.2;
    this.beta = o.beta ?? 0.015;
    this.dCutoff = o.dCutoff ?? 1;
  }
  filter(v: number, tMs: number): number {
    if (this.x === null) {
      this.x = v;
      this.t = tMs;
      return v;
    }
    const dt = Math.max((tMs - this.t) / 1000, 1e-3);
    this.t = tMs;
    const speed = (v - this.x) / dt;
    this.dx += alphaOf(this.dCutoff, dt) * (speed - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += alphaOf(cutoff, dt) * (v - this.x);
    return this.x;
  }
  reset() {
    this.x = null;
    this.dx = 0;
  }
}

export class OneEuroFilter2D {
  private fx: OneEuroFilter;
  private fy: OneEuroFilter;
  constructor(o: OneEuroOptions = {}) {
    this.fx = new OneEuroFilter(o);
    this.fy = new OneEuroFilter(o);
  }
  filter(p: Pt, tMs: number): Pt {
    return { x: this.fx.filter(p.x, tMs), y: this.fy.filter(p.y, tMs) };
  }
  reset() {
    this.fx.reset();
    this.fy.reset();
  }
}

// ---- pinch detection ---------------------------------------------------------------------------------------------------------

export interface PinchThresholds {
  /** Pinched when the ratio falls below this. */
  close: number;
  /** Released only when it rises above this (higher than close: the gap is the hysteresis). */
  open: number;
  /** Frames in a row a change must hold before it counts. */
  pressFrames: number;
  releaseFrames: number;
}
export const PINCH_THRESHOLDS: PinchThresholds = { close: 0.25, open: 0.4, pressFrames: 2, releaseFrames: 2 };

/** Pinched / not, from a ratio per frame. Hysteresis stops it flickering near one line; the debounce ignores one noisy frame. */
export class PinchDetector {
  pinched = false;
  private streak = 0;
  constructor(private readonly th: PinchThresholds = PINCH_THRESHOLDS) {}
  update(ratio: number): { pinched: boolean; changed: boolean } {
    const wants = this.pinched ? ratio > this.th.open : ratio < this.th.close;
    this.streak = wants ? this.streak + 1 : 0;
    if (wants && this.streak >= (this.pinched ? this.th.releaseFrames : this.th.pressFrames)) {
      this.pinched = !this.pinched;
      this.streak = 0;
      return { pinched: this.pinched, changed: true };
    }
    return { pinched: this.pinched, changed: false };
  }
  reset() {
    this.pinched = false;
    this.streak = 0;
  }
}

// ---- which pinch: left or right ----------------------------------------------------------------------------------------------

/** left = thumb + index, right = thumb + middle. (Scroll is two hands each doing thumb + index; see PinchSession.) */
export type PinchMode = "left" | "right";
export interface FingerRatios { index: number; middle?: number }
const PINCH_MODES: readonly PinchMode[] = ["left", "right"];

/**
 * Two detectors (each with the same hysteresis and debounce) and one rule: the pinches are mutually exclusive. Whichever closes
 * first wins, the other is ignored until it is released (a finger that is still closed when it ends must open before it counts),
 * and when both close on the same frame the left one wins.
 */
export class PinchModes {
  mode: PinchMode | null = null;
  private dets: Record<PinchMode, PinchDetector>;
  constructor(th: PinchThresholds = PINCH_THRESHOLDS) {
    this.dets = { left: new PinchDetector(th), right: new PinchDetector(th) };
  }
  update(r: FingerRatios): { mode: PinchMode | null; event: "press" | "release" | null; pressed: PinchMode | null } {
    const ratio: Record<PinchMode, number | undefined> = { left: r.index, right: r.middle };
    const res = {} as Record<PinchMode, { pinched: boolean; changed: boolean }>;
    for (const m of PINCH_MODES) res[m] = ratio[m] === undefined ? { pinched: false, changed: false } : this.dets[m].update(ratio[m]!);
    if (this.mode) {
      const own = res[this.mode];
      if (own.changed && !own.pinched) {
        const ended = this.mode;
        this.mode = null;
        return { mode: null, event: "release", pressed: ended };
      }
      return { mode: this.mode, event: null, pressed: null };
    }
    const first = PINCH_MODES.find((m) => res[m].changed && res[m].pinched);
    if (first) {
      this.mode = first;
      return { mode: first, event: "press", pressed: first };
    }
    return { mode: null, event: null, pressed: null };
  }
}

// ---- click or drag -----------------------------------------------------------------------------------------------------------

/** Farthest the cursor may stray from where it went down, in px, and still be a click. Hand tracking is noisier than a mouse. */
export const CLICK_SLOP = 12;

/** A press is a click (not a drag) when it never strayed more than the slop from its start. */
export function isClick(farthest: number, slop: number = CLICK_SLOP): boolean {
  return farthest <= slop;
}

// ---- the cursor session ------------------------------------------------------------------------------------------------------

export interface HandObs {
  /** Who this is across frames: the hand's side, made unique when two share a label. */
  key: string;
  /** thumb-to-index share of hand size (pinchRatio). */
  ratio: number;
  /** The same for the middle fingertip (right click); left out, that pinch never starts. */
  middle?: number;
  /** The same for the ring fingertip (the pen toggle, pen.ts), as measured. When the ring finger is the one touching the thumb, ratio and middle above are held open so no click starts. */
  ring?: number;
  /** The same for the little fingertip (the listening toggle, listen-toggle.ts), held open when the ring finger owns the pinch, and the other way round. */
  pinky?: number;
  /** pinchPoint on the screen, in px, already mapped and clamped to the window. */
  point: Pt;
}
/**
 * `mode` says which pinch a down / up / cancel is (left when absent); "scroll" is the two-hand gesture, whose down / up / cancel are
 * at the midpoint between the hands. A scroll action carries `dy`: how much the distance between the two pinch points changed this
 * frame, in px (positive = the hands moved apart).
 */
export type CursorAction = { type: "move" | "down" | "up" | "cancel" | "scroll"; x: number; y: number; mode?: PinchMode | "scroll"; dy?: number };
/** While scrolling, x/y is the midpoint and `line` is the two pinch points (for the line drawn between them). */
export interface CursorView { visible: boolean; x: number; y: number; pinched: boolean; mode: PinchMode | "scroll" | null; line?: { a: Pt; b: Pt } }

export interface SessionOptions {
  /** Ratio at or above which the fingers count as clearly apart: the click may land where the cursor was when they last were. */
  approach: number;
  /** While pressed, a ratio at or above this means the fingers are opening: the cursor holds so the release lands where it was. */
  firm: number;
  /** The most the click may reach back to find its aim, in ms. */
  anchorMs: number;
  /** A held press that has moved this far (px) is a drag; from then on the aim offset fades out. */
  dragSlop: number;
  offsetTauMs: number;
  filter: OneEuroOptions;
}
export const SESSION_DEFAULTS: SessionOptions = { approach: 0.55, firm: 0.3, anchorMs: 250, dragSlop: 8, offsetTauMs: 300, filter: {} };

/**
 * One virtual cursor from the hands the camera sees. The active hand is the first one seen, and from then on the one that most
 * recently pinched; a held press keeps its hand. Each frame in, the cursor's place and the mouse actions out. A hand that is gone
 * while pressed cancels the press, so nothing stays down.
 *
 * Scroll: when both hands have a left pinch held, the second pinch closing cancels the first hand's press (no click; if it was
 * already dragged past the click threshold it is released where it is) and the session is in scroll mode: the cursor is the midpoint
 * between the hands and the actions are a "scroll" mode down, scrolls carrying the change in the distance between the pinch points,
 * and an up (a cancel if the hands vanish). Either hand letting go ends it; the hand still closed then makes no press until it has
 * opened and closed again.
 *
 * No jump at the edges of a pinch: closing the fingers slides the midpoint, so the press lands where the cursor was when the
 * fingers last were clearly apart (looking back at most anchorMs), the cursor then follows the hand's movement from there, and
 * while the fingers open the cursor holds so the release lands where the press had it.
 */
export class PinchSession {
  private dets = new Map<string, PinchModes>();
  private active: string | null = null;
  private lastPinched: string | null = null;
  private filt: OneEuroFilter2D;
  private hist: Array<{ t: number; p: Pt }> = [];
  private lastOpenAt = -Infinity;
  private press: { at: Pt; offset: Pt; dragging: boolean; mode: PinchMode; farthest: number } | null = null;
  /** Two-hand scroll: which two hands, and the distance between their pinch points last frame. */
  private scroll: { keys: [string, string]; sep: number; mid: Pt } | null = null;
  private cursor: Pt = { x: 0, y: 0 };
  private lastSent: Pt | null = null;
  private lastT = 0;
  private readonly o: SessionOptions;

  constructor(private readonly th: PinchThresholds = PINCH_THRESHOLDS, o: Partial<SessionOptions> = {}) {
    this.o = { ...SESSION_DEFAULTS, ...o };
    this.filt = new OneEuroFilter2D(this.o.filter);
  }

  /** A button is held or a scroll is going: something the page would be left in if the hands vanished. */
  get pressed(): boolean {
    return this.press !== null || this.scroll !== null;
  }

  /**
   * Both hands (the first two seen) have a left pinch held, i.e. thumb + index closed with the usual hysteresis and debounce on
   * each: that is scroll mode. A hand that is closed but lost the pinch race to a middle-finger pinch doesn't count.
   */
  private scrollPair(hands: readonly HandObs[]): [HandObs, HandObs] | null {
    if (hands.length < 2) return null;
    const [a, b] = hands;
    return this.dets.get(a.key)?.mode === "left" && this.dets.get(b.key)?.mode === "left" ? [a, b] : null;
  }

  /** The second pinch closed while the first hand held a press: end it without a click (or, past the click threshold, where it is). */
  private endPress(actions: CursorAction[]) {
    const p = this.press;
    if (!p) return;
    actions.push({ type: p.mode === "left" && p.farthest > CLICK_SLOP ? "up" : "cancel", mode: p.mode, ...this.cursor });
    this.press = null;
  }

  /** One camera frame's hands (none when there's no hand). */
  update(hands: readonly HandObs[], now: number): { cursor: CursorView; actions: CursorAction[] } {
    if (!hands.length) return this.lose();
    const actions: CursorAction[] = [];
    const res = new Map<string, ReturnType<PinchModes["update"]>>();
    const risen: string[] = [];
    for (const h of hands) {
      let d = this.dets.get(h.key);
      if (!d) this.dets.set(h.key, (d = new PinchModes(this.th)));
      const r = d.update({ index: h.ratio, middle: h.middle });
      res.set(h.key, r);
      if (r.event === "press") {
        risen.push(h.key);
        this.lastPinched = h.key;
      }
    }
    for (const k of [...this.dets.keys()]) if (!res.has(k)) this.dets.delete(k);

    // two-hand scroll: starts when the second pinch closes, ends the moment either hand lets go (or one is gone / swapped)
    const pair = this.scrollPair(hands);
    const sc = this.scroll;
    if (sc && !(pair && pair[0].key === sc.keys[0] && pair[1].key === sc.keys[1])) {
      actions.push({ type: "up", mode: "scroll", ...sc.mid });
      this.scroll = null;
      // the hand that is left keeps its pinch state (still closed = no click until it has opened and closed again)
      this.switchTo(hands.some((x) => x.key === this.active) ? this.active! : hands[0].key);
    } else if (pair) {
      const mid = { x: (pair[0].point.x + pair[1].point.x) / 2, y: (pair[0].point.y + pair[1].point.y) / 2 };
      const sep = Math.hypot(pair[0].point.x - pair[1].point.x, pair[0].point.y - pair[1].point.y);
      if (!sc) {
        this.endPress(actions);
        this.scroll = { keys: [pair[0].key, pair[1].key], sep, mid };
        this.cursor = mid;
        actions.push({ type: "down", mode: "scroll", ...mid });
      } else {
        sc.mid = mid;
        this.cursor = mid;
        if (sep !== sc.sep) actions.push({ type: "scroll", ...mid, dy: sep - sc.sep });
        sc.sep = sep;
      }
      return { cursor: { visible: true, ...mid, pinched: true, mode: "scroll", line: { a: pair[0].point, b: pair[1].point } }, actions };
    }

    const visible = (k: string | null) => k !== null && res.has(k);
    if (visible(this.active)) {
      if (!this.press && risen.length && !risen.includes(this.active!)) this.switchTo(risen[0]);
    } else {
      if (this.press) actions.push({ type: "cancel", mode: this.press.mode, ...this.cursor });
      this.switchTo(risen[0] ?? (visible(this.lastPinched) ? this.lastPinched! : hands[0].key));
    }

    const h = hands.find((x) => x.key === this.active)!;
    const r = res.get(h.key)!;
    const live = this.filt.filter(h.point, now);
    this.hist.push({ t: now, p: live });
    while (this.hist.length > 2 && this.hist[0].t < now - 1000) this.hist.shift();
    if (h.ratio >= this.o.approach) this.lastOpenAt = now;
    const dt = Math.max(now - this.lastT, 1);
    this.lastT = now;

    if (r.event === "press" && !this.press) {
      const at = this.historyAt(Math.max(this.lastOpenAt, now - this.o.anchorMs));
      const mode = r.pressed!;
      this.press = { at, offset: { x: at.x - live.x, y: at.y - live.y }, dragging: false, mode, farthest: 0 };
      this.cursor = { ...at };
      this.lastSent = { ...at };
      actions.push({ type: "down", mode, ...at });
    } else if (this.press) {
      const own = this.press.mode === "right" ? h.middle ?? h.ratio : h.ratio;
      if (r.event === "release") {
        actions.push({ type: "up", mode: this.press.mode, ...this.cursor });
        this.lastSent = { ...this.cursor };
        this.press = null;
      } else if (own < this.o.firm) {
        const p = this.press;
        if (p.dragging) {
          const k = Math.exp(-dt / this.o.offsetTauMs);
          p.offset = { x: p.offset.x * k, y: p.offset.y * k };
        }
        this.cursor = { x: live.x + p.offset.x, y: live.y + p.offset.y };
        const away = Math.hypot(this.cursor.x - p.at.x, this.cursor.y - p.at.y);
        p.farthest = Math.max(p.farthest, away);
        if (!p.dragging && away > this.o.dragSlop) p.dragging = true;
        this.moved(actions);
      } // else the fingers are opening: hold
    } else {
      this.cursor = live;
      this.moved(actions);
    }
    return { cursor: { visible: true, x: this.cursor.x, y: this.cursor.y, pinched: this.press !== null, mode: this.press?.mode ?? null }, actions };
  }

  /** No hand, or the control is stopping: cancels a held press and forgets the hand. */
  lose(): { cursor: CursorView; actions: CursorAction[] } {
    const actions: CursorAction[] = this.press ? [{ type: "cancel", mode: this.press.mode, ...this.cursor }] : this.scroll ? [{ type: "cancel", mode: "scroll", ...this.scroll.mid }] : [];
    this.dets.clear();
    this.active = null;
    this.press = null;
    this.scroll = null;
    this.hist = [];
    this.lastSent = null;
    this.lastOpenAt = -Infinity;
    this.filt.reset();
    return { cursor: { visible: false, x: this.cursor.x, y: this.cursor.y, pinched: false, mode: null }, actions };
  }

  private switchTo(key: string) {
    this.active = key;
    this.filt.reset();
    this.hist = [];
    this.lastOpenAt = -Infinity;
    this.press = null;
  }

  private moved(actions: CursorAction[]) {
    if (this.lastSent && Math.hypot(this.cursor.x - this.lastSent.x, this.cursor.y - this.lastSent.y) < 0.5) return;
    this.lastSent = { ...this.cursor };
    actions.push({ type: "move", ...this.cursor });
  }

  /** Where the cursor was at time t: the latest sample at or before it, else the oldest. */
  private historyAt(t: number): Pt {
    let pick = this.hist[0];
    for (const e of this.hist) {
      if (e.t > t) break;
      pick = e;
    }
    return { ...pick.p };
  }
}

// ---- events ------------------------------------------------------------------------------------------------------------------

/** One event to dispatch, before the browser makes a real one of it. */
export interface SynthEvent {
  type: "pointerover" | "pointerout" | "pointermove" | "pointerdown" | "pointerup" | "pointercancel" | "mouseover" | "mouseout" | "mousemove" | "mousedown" | "mouseup" | "click" | "contextmenu" | "auxclick";
  x: number;
  y: number;
  /** The button that changed: 0 (left) or 2 (right) on down, up, click, contextmenu and auxclick, -1 otherwise. */
  button: number;
  /** Buttons held after this event: 1 (left) or 2 (right) while the pinch is closed. */
  buttons: number;
}

export interface SynthDeps<T> {
  /** The element under a screen point (open shadow roots included), or null when there's nothing to act on. */
  resolve(x: number, y: number): T | null;
  /** Dispatches; true when a handler called preventDefault. */
  dispatch(target: T, e: SynthEvent): boolean;
  /** What a mouse press does to focus: the focusable element at or above the target gets it, otherwise focus is dropped. */
  focus(target: T): void;
  /** a is b, or holds it. */
  contains(a: T, b: T): boolean;
  /** Still on the page. */
  connected(t: T): boolean;
}

/**
 * Press, move and release as the events a left mouse button would make, on whatever is under the cursor. The element that got
 * the press keeps getting the moves and the release until the release (what setPointerCapture does for a real pointer), and a
 * click follows when the cursor never strayed past the slop and the release is on or around the same element. A press on nothing
 * does nothing at all.
 */
export class PointerSynth<T> {
  private down: { target: T; x: number; y: number; farthest: number; noMouse: boolean; button: 0 | 2 } | null = null;
  private over: T | null = null;
  constructor(private readonly d: SynthDeps<T>, private readonly slop: number = CLICK_SLOP) {}

  get pressed(): boolean {
    return this.down !== null;
  }

  /** `btn`: the mouse button this press is, 0 (left) or 2 (right). */
  private send(t: T, type: SynthEvent["type"], x: number, y: number, held: boolean, btn: 0 | 2 = this.down?.button ?? 0): boolean {
    const changes = type === "pointerdown" || type === "pointerup" || type === "mousedown" || type === "mouseup" || type === "click" || type === "contextmenu" || type === "auxclick";
    const button = changes ? btn : -1;
    const buttons = held && type !== "pointerup" && type !== "pointercancel" && type !== "mouseup" && type !== "click" ? (btn === 2 ? 2 : 1) : 0;
    return this.d.dispatch(t, { type, x, y, button, buttons });
  }

  private hover(x: number, y: number, held: boolean): T | null {
    const t = this.d.resolve(x, y);
    if (t === this.over) return t;
    const old = this.over;
    this.over = t;
    if (old && this.d.connected(old)) {
      this.send(old, "pointerout", x, y, held);
      this.send(old, "mouseout", x, y, held);
    }
    if (t) {
      this.send(t, "pointerover", x, y, held);
      this.send(t, "mouseover", x, y, held);
    }
    return t;
  }

  move(x: number, y: number) {
    const dn = this.down;
    if (dn) {
      const t = this.d.connected(dn.target) ? dn.target : this.d.resolve(x, y);
      if (!t) return;
      dn.farthest = Math.max(dn.farthest, Math.hypot(x - dn.x, y - dn.y));
      this.send(t, "pointermove", x, y, true);
      if (!dn.noMouse) this.send(t, "mousemove", x, y, true);
      return;
    }
    const t = this.hover(x, y, false);
    if (!t) return;
    this.send(t, "pointermove", x, y, false);
    this.send(t, "mousemove", x, y, false);
  }

  /** A left press (button 0) or a right one (button 2). */
  press(x: number, y: number, button: 0 | 2 = 0) {
    if (this.down) return;
    const t = this.hover(x, y, false);
    if (!t) return; // nothing there: nothing happens
    const noMouse = this.send(t, "pointerdown", x, y, true, button); // a handler that prevents the pointer press also hides the mouse ones, as in a browser
    let mouseDefaultPrevented = false;
    if (!noMouse) mouseDefaultPrevented = this.send(t, "mousedown", x, y, true, button);
    if (!mouseDefaultPrevented) this.d.focus(t);
    this.down = { target: t, x, y, farthest: 0, noMouse, button };
  }

  release(x: number, y: number) {
    const dn = this.down;
    if (!dn) return;
    this.down = null;
    const t = this.d.connected(dn.target) ? dn.target : this.d.resolve(x, y);
    if (t) {
      this.send(t, "pointerup", x, y, false, dn.button);
      if (!dn.noMouse) this.send(t, "mouseup", x, y, false, dn.button);
    }
    const under = this.d.resolve(x, y);
    if (!this.d.connected(dn.target) || !under || !isClick(Math.max(dn.farthest, Math.hypot(x - dn.x, y - dn.y)), this.slop)) return;
    const clickOn = this.d.contains(dn.target, under) ? dn.target : this.d.contains(under, dn.target) ? under : null;
    if (!clickOn) return;
    if (dn.button === 2) {
      // a right click: the context menu event, then auxclick, and no left click
      this.send(clickOn, "contextmenu", x, y, false, 2);
      this.send(clickOn, "auxclick", x, y, false, 2);
    } else this.send(clickOn, "click", x, y, false, 0);
  }

  /** The press is called off (hand lost, control stopped): ends it with no click, and no button stays down. */
  cancel(x: number, y: number) {
    const dn = this.down;
    if (!dn) return;
    this.down = null;
    const t = this.d.connected(dn.target) ? dn.target : this.d.resolve(x, y);
    if (!t) return;
    this.send(t, "pointercancel", x, y, false, dn.button);
    this.send(t, "mouseup", x, y, false, dn.button);
  }

  /** The cursor has gone: whatever it was over is left. */
  leave(x: number, y: number) {
    const old = this.over;
    this.over = null;
    if (old && this.d.connected(old)) {
      this.send(old, "pointerout", x, y, false);
      this.send(old, "mouseout", x, y, false);
    }
  }

  /** Applies a session's actions in order. */
  apply(actions: readonly CursorAction[]) {
    for (const a of actions) {
      if (a.type === "move") this.move(a.x, a.y);
      else if (a.type === "scroll" || a.mode === "scroll") continue; // ScrollSynth's
      else if (a.type === "down") this.press(a.x, a.y, a.mode === "right" ? 2 : 0);
      else if (a.type === "up") this.release(a.x, a.y);
      else this.cancel(a.x, a.y);
    }
  }
}

// ---- scroll ------------------------------------------------------------------------------------------------------------------

/**
 * Which way the hands go for which scroll: +1 = hands apart scrolls down (the wheel's positive deltaY; like pulling the page up by
 * spreading), hands together scrolls up. Set it to -1 to flip. (Zooming the canvas background is not affected: apart is always zoom in.)
 */
export const SCROLL_APART_DIRECTION: 1 | -1 = 1;
/** px of scroll per px of change in the distance between the hands. That distance is much bigger than one hand's travel, so this is near 1: 20 cm of spread (about 750 px) is about a screenful. */
export const SCROLL_GAIN = 1.2;
/** Change in the distance (px, summed over frames) below which nothing scrolls: tracking jitter that goes back and forth cancels out inside it. */
export const SCROLL_DEAD_ZONE = 4;
/** Share of the scroll still owed that is paid out each frame (1 = at once; lower is smoother and trails a little). Nothing is lost, only delayed. */
export const SCROLL_SMOOTHING = 0.6;
/** Zoom on the canvas background: wheel units (as ctrl+wheel deltaY) per px of change in the distance; the canvas turns each unit into about 1% zoom. */
export const CANVAS_ZOOM_GAIN = 0.4;

/**
 * The scroll maths: change in the distance between the hands in, scroll out. A dead zone first (small changes are held back and
 * added to the next frame's, so jitter cancels and slow deliberate movement still gets through), then the gain, then smoothing that
 * pays out a share of what is owed each frame. Positive in = the hands moved apart; positive out = the same sense (ScrollSynth
 * turns it into the wheel's sign with SCROLL_APART_DIRECTION).
 */
export class ScrollTracker {
  private held = 0;
  private owed = 0;
  constructor(private readonly gain = SCROLL_GAIN, private readonly dead = SCROLL_DEAD_ZONE, private readonly smooth = SCROLL_SMOOTHING) {}
  /** The change in the distance this frame (px) in, the scroll to apply this frame (px) out. */
  step(d: number): number {
    this.held += d;
    if (Math.abs(this.held) >= this.dead) {
      this.owed += this.held * this.gain;
      this.held = 0;
    }
    const pay = this.owed * this.smooth;
    if (Math.abs(pay) < 0.5) return 0;
    this.owed -= pay;
    return pay;
  }
}

export interface ScrollDeps<T> {
  resolve(x: number, y: number): T | null;
  connected(t: T): boolean;
  /** The nearest ancestor (or the target) that can scroll toward (dx, dy) as a wheel would, or null. */
  scrollable(t: T, dx: number, dy: number): T | null;
  /** Dispatches a wheel event (pixel deltas); true when a handler called preventDefault. `ctrl`: as a trackpad pinch-zoom sends it. */
  wheel(t: T, w: { x: number; y: number; dx: number; dy: number; ctrl: boolean }): boolean;
  scrollBy(el: T, dx: number, dy: number): void;
}

/**
 * Scroll mode as a two-handed pinch: the change in the distance between the hands is the control. The element under the midpoint
 * when the second pinch closed is locked in. Each step goes to it as a wheel event; when nothing handles that, the nearest
 * scrollable ancestor is scrolled directly. With no scrollable element there, the canvas background is under the hands and it is
 * zoomed instead, through a ctrl+wheel event (what a trackpad pinch sends the canvas): hands apart zoom in, together zoom out.
 */
export class ScrollSynth<T> {
  private on: { target: T; tracker: ScrollTracker } | null = null;
  constructor(private readonly d: ScrollDeps<T>) {}
  get active(): boolean {
    return this.on !== null;
  }
  start(x: number, y: number) {
    const target = this.d.resolve(x, y);
    this.on = target ? { target, tracker: new ScrollTracker() } : null;
  }
  /** `sepDelta`: the change in the distance between the hands this frame, px (positive = apart). */
  move(x: number, y: number, sepDelta: number) {
    const s = this.on;
    if (!s) return;
    if (!this.d.connected(s.target)) {
      this.on = null;
      return;
    }
    const out = s.tracker.step(sepDelta);
    if (!out) return;
    const dy = out * SCROLL_APART_DIRECTION; // the wheel's sign: positive scrolls down
    const el = this.d.scrollable(s.target, 0, dy);
    if (el) {
      if (!this.d.wheel(s.target, { x, y, dx: 0, dy, ctrl: false })) this.d.scrollBy(el, 0, dy);
    } else {
      // ctrl+wheel zooms the canvas in on a negative deltaY, and hands apart is positive
      this.d.wheel(s.target, { x, y, dx: 0, dy: -out * (CANVAS_ZOOM_GAIN / SCROLL_GAIN), ctrl: true });
    }
  }
  end() {
    this.on = null;
  }
  apply(actions: readonly CursorAction[]) {
    for (const a of actions) {
      if (a.type === "scroll") this.move(a.x, a.y, a.dy ?? 0);
      else if (a.mode !== "scroll") continue;
      else if (a.type === "down") this.start(a.x, a.y);
      else this.end();
    }
  }
}

// ---- from the hand layer's frame ---------------------------------------------------------------------------------------------

/** What HandLayer sees each frame, for one hand: the model's side label and 21 landmarks (0..1 over the picture). */
export interface FrameHand { side: "left" | "right" | "unknown"; points: readonly Pt[] }

/**
 * A frame's hands as screen observations: the pinch point mapped like the skeleton is (`map` is videoToBox: cover crop and
 * mirror) into the box the video fills, moved to where that box is on the screen, and kept inside the window. Hands whose size
 * can't be known are left out. Keys are the side, with a number added when two hands share one.
 */
export function observeHands(
  hands: readonly FrameHand[],
  video: Size,
  box: Size,
  origin: Pt,
  mirrored: boolean,
  viewport: Size,
  map: (p: Pt, v: Size, b: Size, mirrored: boolean) => Pt,
): HandObs[] {
  const out: HandObs[] = [];
  const used = new Map<string, number>();
  for (const h of hands) {
    const ratios = fingerRatios(h.points, video);
    if (ratios === null) continue;
    const n = used.get(h.side) ?? 0;
    used.set(h.side, n + 1);
    const p = map(pinchPoint(h.points), video, box, mirrored);
    const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), Math.max(max - 1, 0));
    // thumb to ring or little finger brings the neighbouring fingertips close to the thumb too, which must not read as a click, a right
    // click or the other toggle: see ownedPinch
    const o = ownedPinch({ index: ratios.index, middle: ratios.middle, ring: ringRatio(h.points, video) ?? undefined, pinky: pinkyRatio(h.points, video) ?? undefined });
    out.push({ key: n ? `${h.side}#${n}` : h.side, ratio: o.index, middle: o.middle, ring: o.ring, pinky: o.pinky, point: { x: clamp(origin.x + p.x, viewport.width), y: clamp(origin.y + p.y, viewport.height) } });
  }
  return out;
}
