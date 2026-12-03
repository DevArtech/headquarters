// Draws ONE snapshot of the Coworking Canvas the way the operator sees it, for canvas_look: the camera picture (filling the layer,
// mirrored for a front camera), the scrim, the see-through windows and what can be drawn of their contents, the hand skeletons and the
// pinch cursor. Runs in this page only, on a request (canvas-look-page.ts). Nothing is streamed or recorded: the one JPEG goes to HQ
// when asked, and the operator is shown a thumbnail of exactly that.
//
// Window contents are best effort. An image window is drawn from its own <img>. Embed, HTML, mermaid, desktop and pilot-log windows
// are drawn as their frame and title with a labelled placeholder: a frame is a separate document that can't be read from outside, and
// a desktop view could show what its Censor switch has turned off, so none of those is copied into a picture.
import type { CanvasLookMeta, CanvasLookWindow, CanvasWindow } from "@hq/protocol";
import { HAND_CONNECTIONS, videoToBox } from "./hand-geometry";
import { LOOK_HANDS_MAX_AGE_MS, LOOK_JPEG_QUALITY, buildLookMeta, containRect, coverRect, lookHand, lookSize } from "./canvas-look";
import { PINCH_RING_PX, pinchPoint } from "./pinch-control";
import { drawInk } from "./ink-draw";
import { inkMatrix, type Stroke, type Viewport } from "./pen";
import type { HandFrame } from "./components/HandLayer";

export interface LookInput {
  layer: HTMLElement;
  canvasId: string;
  windows: CanvasWindow[];
  video: HTMLVideoElement;
  mirrored: boolean;
  /** The latest hand detection, if any, and the page's clock (performance.now) to tell how old it is. */
  frame: HandFrame | null;
  now: number;
  /** 0 to 1: how solid the windows' frames are (window-opacity.ts). */
  windowOpacity: number;
  /** Pen mode's state and its ink (canvas coordinates) with where the canvas is now (client pixels), drawn above the windows and below the hands, as the page shows them. */
  pen: { on: boolean; strokes: readonly Stroke[]; viewport: Viewport };
}

const PLACEHOLDER: Partial<Record<CanvasWindow["type"], string>> = {
  embed: "web page", html: "drawn window", mermaid: "diagram", desktop: "session screen", pilotlog: "pilot log",
};

const rgba = (r: number, g: number, b: number, a: number) => `rgba(${r}, ${g}, ${b}, ${a})`;

/** One snapshot, as a JPEG and the metadata that goes with it. Throws if the camera has no picture yet. */
export async function composeLook(a: LookInput): Promise<{ blob: Blob; meta: CanvasLookMeta }> {
  const vw = a.video.videoWidth, vh = a.video.videoHeight;
  if (a.video.readyState < 2 || !vw || !vh) throw new Error("the camera has no picture yet");
  const layerBox = a.layer.getBoundingClientRect();
  const { width, height, scale } = lookSize({ width: layerBox.width, height: layerBox.height });
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("this page can't draw a picture");
  ctx.scale(scale, scale);
  const W = layerBox.width, H = layerBox.height;

  // the camera, filling the layer like object-fit: cover, flipped for a front camera
  const cover = coverRect({ width: vw, height: vh }, { width: W, height: H });
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  if (a.mirrored) ctx.transform(-1, 0, 0, 1, W, 0);
  ctx.drawImage(a.video, cover.x, cover.y, cover.width, cover.height);
  ctx.restore();
  // the scrim over it (styles.css .canvas-scrim)
  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, rgba(3, 7, 14, 0.55));
  scrim.addColorStop(0.3, rgba(3, 7, 14, 0.12));
  scrim.addColorStop(0.7, rgba(3, 7, 14, 0.12));
  scrim.addColorStop(1, rgba(3, 7, 14, 0.35));
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  // windows, lowest first, as the page stacks them
  const found: Array<{ w: CanvasWindow; el: HTMLElement; z: number }> = [];
  for (const w of a.windows) {
    const el = a.layer.querySelector<HTMLElement>(`[data-window="${CSS.escape(w.id)}"]`);
    if (el) found.push({ w, el, z: Number(getComputedStyle(el).zIndex) || 0 });
  }
  found.sort((p, q) => p.z - q.z);
  const metaWindows: CanvasLookWindow[] = [];
  for (const { w, el, z } of found) {
    const r = el.getBoundingClientRect();
    const x = r.left - layerBox.left, y = r.top - layerBox.top;
    if (x > W || y > H || x + r.width < 0 || y + r.height < 0) continue; // off the screen: not in the picture
    const drawn = drawWindow(ctx, a, w, el, { x, y, width: r.width, height: r.height });
    metaWindows.push({ id: w.id, ...(w.title ? { title: w.title } : {}), type: w.type, x: x * scale, y: y * scale, width: r.width * scale, height: r.height * scale, z, contents: drawn ? "picture" : "placeholder" });
  }

  // the ink, through the canvas's current pan and zoom like on the page: above the windows, below the hands
  if (a.pen.strokes.length) {
    ctx.save();
    ctx.transform(...inkMatrix(a.pen.viewport, { x: layerBox.left, y: layerBox.top }, 1));
    drawInk(ctx, a.pen.strokes, a.pen.viewport.zoom);
    ctx.restore();
  }

  // the hands and the pinch cursor, over everything
  const fresh = a.frame && a.now - a.frame.now <= LOOK_HANDS_MAX_AGE_MS ? a.frame : null;
  const hands: CanvasLookMeta["hands"] = [];
  if (fresh) {
    const css = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
    const cyan = css("--cyan", "#4fd1ff"), violet = css("--violet", "#9b7bff");
    const ox = fresh.box.left - layerBox.left, oy = fresh.box.top - layerBox.top;
    const map = (p: { x: number; y: number }) => {
      const m = videoToBox(p, fresh.video, { width: fresh.box.width, height: fresh.box.height }, fresh.mirrored, "cover");
      return { x: m.x + ox, y: m.y + oy };
    };
    for (const h of fresh.hands) {
      if (h.points.length < 21) continue;
      const pts = h.points.map(map);
      const colour = h.side === "right" ? violet : cyan;
      ctx.lineCap = "round";
      ctx.strokeStyle = colour;
      ctx.fillStyle = colour;
      ctx.lineWidth = 2.5 / scale;
      ctx.beginPath();
      for (const [p, q] of HAND_CONNECTIONS) (ctx.moveTo(pts[p].x, pts[p].y), ctx.lineTo(pts[q].x, pts[q].y));
      ctx.stroke();
      for (const p of pts) (ctx.beginPath(), ctx.arc(p.x, p.y, 3.5 / scale, 0, Math.PI * 2), ctx.fill());
      const tip = { x: pts[8].x * scale, y: pts[8].y * scale };
      const info = lookHand(h.side, h.points, fresh.video, tip, metaWindows);
      hands.push(info);
      // the pinch cursor: the ring at the thumb/index midpoint, filled while pinched
      const c = map(pinchPoint(h.points));
      ctx.beginPath();
      ctx.arc(c.x, c.y, PINCH_RING_PX / 2, 0, Math.PI * 2);
      ctx.lineWidth = 2 / scale;
      ctx.stroke();
      if (info.pinch === "pinched") (ctx.globalAlpha = 0.35, ctx.fill(), (ctx.globalAlpha = 1));
    }
  }

  const blob = await new Promise<Blob>((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("couldn't encode the picture"))), "image/jpeg", LOOK_JPEG_QUALITY));
  return { blob, meta: buildLookMeta({ canvasId: a.canvasId, takenAt: Date.now(), size: { width, height }, mirrored: a.mirrored, windows: metaWindows, hands, pen: { on: a.pen.on, ink: a.pen.strokes.length > 0 } }) };
}

/** One window: its frame, its title bar and its content or a labelled placeholder. True if the content itself is drawn. */
function drawWindow(ctx: CanvasRenderingContext2D, a: LookInput, w: CanvasWindow, el: HTMLElement, r: { x: number; y: number; width: number; height: number }): boolean {
  const wo = a.windowOpacity;
  ctx.fillStyle = rgba(6, 12, 22, wo * 0.97);
  ctx.fillRect(r.x, r.y, r.width, r.height);
  const header = el.querySelector("header")?.getBoundingClientRect();
  const headH = header ? header.height : 34;
  ctx.fillStyle = rgba(10, 20, 34, 0.3 + wo * 0.65);
  ctx.fillRect(r.x, r.y, r.width, headH);
  ctx.strokeStyle = rgba(170, 228, 255, 0.8);
  ctx.lineWidth = 1;
  ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.width - 1, r.height - 1);

  // the title bar's words: the page's own label and the window's title
  const label = el.querySelector(".canvas-strip")?.textContent ?? "";
  const title = w.title ?? "";
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.width, headH);
  ctx.clip();
  ctx.font = "600 13px sans-serif";
  ctx.textBaseline = "middle";
  ctx.shadowColor = "rgba(0, 0, 0, 0.9)";
  ctx.shadowBlur = 4;
  ctx.fillStyle = "#e8f1ff";
  ctx.fillText([label, title].filter(Boolean).join("  ·  "), r.x + 10, r.y + headH / 2);
  ctx.restore();

  const body = { x: r.x, y: r.y + headH, width: r.width, height: Math.max(0, r.height - headH) };
  if (w.type === "image") {
    const img = el.querySelector<HTMLImageElement>(".canvas-body img");
    if (img?.complete && img.naturalWidth > 0) {
      try {
        const fit = containRect({ width: img.naturalWidth, height: img.naturalHeight }, body);
        ctx.drawImage(img, fit.x, fit.y, fit.width, fit.height);
        return true;
      } catch {
        /* an image that can't be read falls through to the placeholder */
      }
    }
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(body.x, body.y, body.width, body.height);
  ctx.clip();
  ctx.fillStyle = rgba(10, 20, 34, 0.5);
  ctx.fillRect(body.x, body.y, body.width, body.height);
  ctx.font = "13px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#b8c7de";
  const what = PLACEHOLDER[w.type] ?? "window";
  ctx.fillText(`[${what}: contents not captured]`, body.x + body.width / 2, body.y + body.height / 2);
  ctx.restore();
  return false;
}
