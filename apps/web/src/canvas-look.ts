// The pure parts of "G.A.R.T.H. looks at the coworking canvas" (canvas_look): whether this page should answer a request, the snapshot's
// size, which window a fingertip is over (a hint only; the picture is the main thing), and the metadata that travels with the picture. No browser pieces,
// so apps/hq/test/canvas-look.test.ts runs it as plain TypeScript. The drawing is in canvas-look-draw.ts, the request/response in
// canvas-look-page.ts. A look only ever happens on a request from HQ, which only comes from a tool call in a turn the operator started.
import type { CanvasLookHand, CanvasLookMeta, CanvasLookWindow } from "@hq/protocol";
import { isFlatHand } from "./hints";
import { PINCH_THRESHOLDS, pinchRatio } from "./pinch-control";

export interface Pt { x: number; y: number }
export interface Size { width: number; height: number }

/** The longest side of a snapshot, in pixels. */
export const LOOK_MAX_SIDE = 1280;
export const LOOK_JPEG_QUALITY = 0.8;
/** How long the "G.A.R.T.H. is looking" indicator stays up. */
export const LOOK_INDICATOR_MS = 2500;
/** A hand seen longer ago than this isn't in the snapshot: the detector had stopped or lost it. */
export const LOOK_HANDS_MAX_AGE_MS = 700;

/** The snapshot's size for a layer of this size: the long side at most LOOK_MAX_SIDE (never scaled up), and the factor from layer pixels. */
export function lookSize(layer: Size, maxSide: number = LOOK_MAX_SIDE): Size & { scale: number } {
  const long = Math.max(layer.width, layer.height);
  if (!(long > 0)) return { width: 1, height: 1, scale: 1 };
  const scale = Math.min(1, maxSide / long);
  return { width: Math.max(1, Math.round(layer.width * scale)), height: Math.max(1, Math.round(layer.height * scale)), scale };
}

/** Where the camera picture lands in a box when it fills it (object-fit: cover): the rectangle to draw it in, which overflows the box evenly. */
export function coverRect(video: Size, box: Size): { x: number; y: number; width: number; height: number } {
  if (!video.width || !video.height || !box.width || !box.height) return { x: 0, y: 0, width: box.width, height: box.height };
  const scale = Math.max(box.width / video.width, box.height / video.height);
  const width = video.width * scale, height = video.height * scale;
  return { x: (box.width - width) / 2, y: (box.height - height) / 2, width, height };
}

/** The part of a box that holds `inner` fitted wholly inside it, centred (object-fit: contain). */
export function containRect(inner: Size, box: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } {
  if (!inner.width || !inner.height) return { ...box, width: 0, height: 0 };
  const scale = Math.min(box.width / inner.width, box.height / inner.height);
  const width = inner.width * scale, height = inner.height * scale;
  return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
}

/** The window under a point (topmost: highest z, and the later one at equal z), or null for the background. Windows are rectangles in the same pixels as the point. */
export function windowAt(p: Pt, windows: ReadonlyArray<{ id: string; x: number; y: number; width: number; height: number; z: number }>): string | null {
  let best: { id: string; z: number } | null = null;
  for (const w of windows) {
    if (p.x < w.x || p.y < w.y || p.x > w.x + w.width || p.y > w.y + w.height) continue;
    if (!best || w.z >= best.z) best = { id: w.id, z: w.z };
  }
  return best?.id ?? null;
}

/** A hand's pinch, from the same thumb-to-index ratio pinch control uses: closed below its closing threshold. */
export function pinchState(lm: readonly Pt[], video: Size): "open" | "pinched" {
  const r = pinchRatio(lm, video);
  return r !== null && r < PINCH_THRESHOLDS.close ? "pinched" : "open";
}

/** One hand as the snapshot reports it. tip is the index fingertip already in snapshot pixels; windows are the snapshot's windows. */
export function lookHand(side: CanvasLookHand["side"], lm: readonly Pt[], video: Size, tip: Pt, windows: CanvasLookMeta["windows"]): CanvasLookHand {
  const r = (n: number) => Math.round(n);
  return { side, indexTip: { x: r(tip.x), y: r(tip.y) }, over: windowAt(tip, windows), pinch: pinchState(lm, video), flat: isFlatHand(lm, video) };
}

/** Everything that travels with the picture. Rectangles are rounded to whole snapshot pixels; windows come in stacking order, lowest first. */
export function buildLookMeta(a: { canvasId: string; takenAt: number; size: Size; mirrored: boolean; windows: CanvasLookWindow[]; hands: CanvasLookHand[]; pen?: { on: boolean; ink: boolean } }): CanvasLookMeta {
  const r = Math.round;
  return {
    canvasId: a.canvasId,
    takenAt: a.takenAt,
    width: a.size.width,
    height: a.size.height,
    mirrored: a.mirrored,
    windows: [...a.windows].sort((p, q) => p.z - q.z).map((w) => ({ ...w, x: r(w.x), y: r(w.y), width: r(w.width), height: r(w.height) })),
    hands: a.hands,
    pen: a.pen ?? { on: false, ink: false },
  };
}

export type LookVerdict = { act: "ignore" } | { act: "decline"; reason: string } | { act: "look" };

/**
 * What this page does with a request. Only a page that is showing that very canvas as a coworking canvas, visible and with the focus,
 * answers at all; every other page stays silent (so exactly one answers, and a background page never shows an indicator or sends anything).
 * That page declines, with the reason, when its camera isn't on, and looks otherwise.
 */
export function lookVerdict(p: { canvasId: string; requestCanvasId: string; coworking: boolean; visible: boolean; focused: boolean; camera: "off" | "starting" | "on" | "error"; cameraProblem?: string }): LookVerdict {
  if (p.requestCanvasId !== p.canvasId || !p.coworking || !p.visible || !p.focused) return { act: "ignore" };
  if (p.camera === "on") return { act: "look" };
  if (p.camera === "error") return { act: "decline", reason: p.cameraProblem === "denied" ? "the operator has refused camera permission on this device" : "the camera on this device isn't working" };
  return { act: "decline", reason: "the camera is off on this device" };
}
