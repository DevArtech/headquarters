// Finger hints on the Coworking Canvas (docs/canvas.md): hold a hand open and flat, palm to the camera, and a small label appears at each
// fingertip saying what pinching that finger with the thumb does. The pure parts, with no browser pieces, so apps/hq/test/hints.test.ts runs
// them as plain TypeScript: the words (one table, change them here), the flat-hand test, the hold timer, and where a label goes.
// The drawing is components/HintLayer.tsx. Nothing here stores or sends a landmark.
import { PINCH_THRESHOLDS, handSize, type Pt, type Size } from "./pinch-control";

// ---- the words -----------------------------------------------------------------------------------------------------------------

export type HintFinger = "thumb" | "index" | "middle" | "ring" | "pinky";

/** What pinching each finger with the thumb does. The one place to change a hint's words. A finger missing from a mode shows no label. */
export const HINT_TEXT = {
  normal: { thumb: "Pinch me to a finger", index: "Click / drag", middle: "Right click", ring: "Pen on/off", pinky: "Listen" },
  pen: { index: "Draw", middle: "Erase", ring: "Pen off", pinky: "Listen" },
  /** Near the midpoint when both hands are open and flat. */
  both: "Both hands pinch: scroll",
} as const satisfies { normal: Record<HintFinger, string>; pen: Partial<Record<HintFinger, string>>; both: string };

export const HINT_FINGERS: readonly HintFinger[] = ["thumb", "index", "middle", "ring", "pinky"];

/** The hint words for the current mode. */
export function hintTexts(penOn: boolean): Partial<Record<HintFinger, string>> {
  return penOn ? HINT_TEXT.pen : HINT_TEXT.normal;
}

// ---- is the hand open and flat? -----------------------------------------------------------------------------------------------

const WRIST = 0, THUMB_TIP = 4, INDEX_MCP = 5;
/** Fingertip, middle (PIP) joint, for index, middle, ring and little finger. */
const FINGER_JOINTS: ReadonlyArray<readonly [HintFinger, number, number]> = [["index", 8, 6], ["middle", 12, 10], ["ring", 16, 14], ["pinky", 20, 18]];
export const TIP_OF: Record<HintFinger, number> = { thumb: 4, index: 8, middle: 12, ring: 16, pinky: 20 };

/** The margins of the test. A fingertip must be at least this many times as far from the wrist as its middle joint (curled is about 1 or less, extended 1.4 or more). */
export const FLAT_REACH = 1.2;
/** The thumb tip must be at least this share of the hand's size from the index knuckle (tucked in is about 0.3, held out about 0.8). */
export const FLAT_THUMB_OUT = 0.6;
/** Every fingertip must be at least this share of the hand's size from the thumb tip: well clear of the pinch's open threshold, so no pinch is forming. */
export const FLAT_NO_PINCH = PINCH_THRESHOLDS.open + 0.1;

/**
 * An open palm to the camera: all four fingers extended (each tip farther from the wrist than its middle joint, by a margin), the thumb held
 * out away from the index knuckle, and no fingertip near the thumb tip, so no pinch is forming. Distances are in video pixels. Rough landmark
 * geometry: a palm seen edge-on can fool it, and so can a hand that is flat but pointing at the camera.
 */
export function isFlatHand(lm: readonly Pt[], video: Size): boolean {
  if (lm.length < 21 || !video.width || !video.height) return false;
  const size = handSize(lm, video);
  if (size <= 0) return false;
  const d = (a: Pt, b: Pt) => Math.hypot((a.x - b.x) * video.width, (a.y - b.y) * video.height);
  for (const [, tip, pip] of FINGER_JOINTS) {
    if (d(lm[tip], lm[WRIST]) < FLAT_REACH * d(lm[pip], lm[WRIST])) return false;
    if (d(lm[tip], lm[THUMB_TIP]) / size < FLAT_NO_PINCH) return false;
  }
  return d(lm[THUMB_TIP], lm[INDEX_MCP]) / size >= FLAT_THUMB_OUT;
}

// ---- held long enough, and still ------------------------------------------------------------------------------------------------

/** The hand must stay flat this long before the hints show, so a hand passing through flat doesn't flicker them. */
export const HOLD_MS = 400;
/** And its palm must be moving slower than this (screen px per second) when it starts to count: reasonably still. */
export const STILL_PX_PER_S = 600;

export interface FlatObs { key: string; flat: boolean; /** the palm, in screen pixels */ palm: Pt }

/**
 * Per hand: the hints show once the hand has been flat for HOLD_MS and held roughly still, and go the moment it stops being flat (a pinch
 * starts, a finger curls) or the hand is gone. A fast-moving palm restarts the timer before the hints show; once they show, a moving hand
 * doesn't hide them (only the hand's shape does).
 */
export class FlatHold {
  private s = new Map<string, { since: number | null; shown: boolean; last: Pt; t: number }>();
  /** The hands whose hints are showing this frame. */
  update(hands: readonly FlatObs[], now: number): Set<string> {
    const out = new Set<string>();
    const seen = new Set<string>();
    for (const h of hands) {
      seen.add(h.key);
      let st = this.s.get(h.key);
      if (!st) this.s.set(h.key, (st = { since: null, shown: false, last: h.palm, t: now }));
      const speed = (Math.hypot(h.palm.x - st.last.x, h.palm.y - st.last.y) / Math.max(now - st.t, 1)) * 1000;
      st.last = h.palm;
      st.t = now;
      if (!h.flat) {
        st.since = null;
        st.shown = false;
      } else if (!st.shown) {
        if (st.since === null || speed > STILL_PX_PER_S) st.since = now;
        else if (now - st.since >= HOLD_MS) st.shown = true;
      }
      if (st.shown) out.add(h.key);
    }
    for (const k of [...this.s.keys()]) if (!seen.has(k)) this.s.delete(k);
    return out;
  }
  reset() {
    this.s.clear();
  }
}

// ---- where a label goes ---------------------------------------------------------------------------------------------------------

export const LABEL_HEIGHT = 24;
/** How far past the fingertip a label sits (the nearer tier), and how much farther the alternate fingers' labels go so neighbours' labels don't overlap. */
export const LABEL_GAP = 26;
export const LABEL_TIER = 30;
export const VIEWPORT_MARGIN = 8;

/** A label's width from its words (no browser to measure with): about 7 px a character and some padding. */
export function estimateLabelWidth(text: string): number {
  return Math.round(text.length * 7 + 20);
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

export interface LabelBox { x: number; y: number; width: number; height: number; /** the short line from the label to the tip */ line: { x1: number; y1: number; x2: number; y2: number } }

/**
 * A label for the fingertip `tip` of a hand whose wrist is at `wrist`: centred beyond the tip, along the way the finger points (so it sits
 * past the tip however the hand is turned), `tier` 0 or 1 pushing it farther out for alternate fingers, and kept wholly inside the viewport.
 * The line runs from the label's nearest point to the tip.
 */
export function placeLabel(tip: Pt, wrist: Pt, text: string, viewport: Size, tier: 0 | 1 = 0): LabelBox {
  const width = estimateLabelWidth(text), height = LABEL_HEIGHT;
  let dx = tip.x - wrist.x, dy = tip.y - wrist.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) ((dx = 0), (dy = -1));
  else ((dx /= len), (dy /= len));
  const reach = LABEL_GAP + tier * LABEL_TIER;
  const cx = tip.x + dx * (reach + width / 2 * Math.abs(dx)), cy = tip.y + dy * (reach + height / 2 * Math.abs(dy));
  const x = clamp(cx - width / 2, VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN);
  const y = clamp(cy - height / 2, VIEWPORT_MARGIN, viewport.height - height - VIEWPORT_MARGIN);
  // the line: from the point of the box nearest the tip, to the tip
  const nx = clamp(tip.x, x, x + width), ny = clamp(tip.y, y, y + height);
  return { x, y, width, height, line: { x1: nx, y1: ny, x2: tip.x, y2: tip.y } };
}

/** The label for both hands open and flat: centred on the midpoint of the two palms, kept inside the viewport, no line. */
export function placeMidLabel(a: Pt, b: Pt, viewport: Size): LabelBox {
  const text = HINT_TEXT.both;
  const width = estimateLabelWidth(text), height = LABEL_HEIGHT;
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const x = clamp(mx - width / 2, VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN);
  const y = clamp(my - height / 2, VIEWPORT_MARGIN, viewport.height - height - VIEWPORT_MARGIN);
  return { x, y, width, height, line: { x1: mx, y1: my, x2: mx, y2: my } };
}

/** The fingers whose labels go out a tier farther, so neighbours' labels don't sit on each other. */
export const FAR_TIER: ReadonlySet<HintFinger> = new Set(["index", "ring"]);
