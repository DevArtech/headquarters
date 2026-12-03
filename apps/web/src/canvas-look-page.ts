// The page's side of "G.A.R.T.H. looks at the coworking canvas" (canvas_look; docs/canvas.md). HQ sends { type: "canvas.look" } only when a tool
// call in a turn the operator started asks for it. The one page that is showing that canvas as a coworking canvas, visible and in focus,
// with its camera on, takes ONE snapshot (canvas-look-draw.ts), shows the operator what it sent (the indicator in Canvas.tsx), and POSTs it
// to HQ. The page never looks on its own: nothing here runs except in answer to that message. The microphone is never touched.
import type { CanvasWindow, HqToUi } from "@hq/protocol";
import { camera } from "./camera";
import { composeLook } from "./canvas-look-draw";
import { lookVerdict } from "./canvas-look";
import type { PenMode } from "./pen";
import type { HandFrame } from "./components/HandLayer";
import { windowOpacityVar } from "./window-opacity";

/** What the indicator shows: exactly the picture that was sent. */
export interface LookShown { url: string; note?: string; failed?: string }

/** The mounted coworking canvas, as the handler needs it. Registered by CanvasSpace while it is mounted. */
export interface LookHost {
  canvasId: string;
  coworking: boolean;
  layer: () => HTMLElement | null;
  windows: () => CanvasWindow[];
  frame: () => HandFrame | null;
  pen: () => PenMode;
  shown: (s: LookShown) => void;
}

let host: LookHost | null = null;
let busy = false;

export function registerLookHost(h: LookHost): () => void {
  host = h;
  return () => {
    if (host === h) host = null;
  };
}

async function post(body: FormData): Promise<void> {
  const r = await fetch("/api/canvas/look", { method: "POST", body });
  if (!r.ok) throw new Error(`HQ said ${r.status}`);
}

const decline = (requestId: string, reason: string) => {
  const f = new FormData();
  f.set("requestId", requestId);
  f.set("declined", reason);
  return post(f).catch(() => {});
};

/** A canvas.look message from HQ. Pages that aren't the one the operator is using ignore it without a sound. */
export async function handleLookRequest(msg: Extract<HqToUi, { type: "canvas.look" }>): Promise<void> {
  const h = host;
  if (!h || busy) return;
  const v = lookVerdict({
    canvasId: h.canvasId, requestCanvasId: msg.canvasId, coworking: h.coworking,
    visible: document.visibilityState === "visible", focused: document.hasFocus(),
    camera: camera.state.status, cameraProblem: camera.state.problem,
  });
  if (v.act === "ignore") return;
  if (v.act === "decline") return void (await decline(msg.requestId, v.reason));
  busy = true;
  try {
    const layer = h.layer();
    const video = layer?.querySelector<HTMLVideoElement>("video.canvas-camera");
    if (!layer || !video) return void (await decline(msg.requestId, "the camera picture isn't showing"));
    let look: Awaited<ReturnType<typeof composeLook>>;
    try {
      look = await composeLook({ layer, canvasId: h.canvasId, windows: h.windows(), video, mirrored: camera.state.mirrored, frame: h.frame(), now: performance.now(), windowOpacity: Number(windowOpacityVar()), pen: { on: h.pen().on, strokes: h.pen().board.strokes, viewport: h.pen().viewport() } });
    } catch (e) {
      return void (await decline(msg.requestId, (e as Error).message || "the picture couldn't be made"));
    }
    camera.markStill();
    // the operator sees what is being sent, as it goes: the thumbnail is this very blob
    const url = URL.createObjectURL(look.blob);
    const note = msg.note;
    h.shown({ url, ...(note ? { note } : {}) });
    const f = new FormData();
    f.set("requestId", msg.requestId);
    f.set("image", look.blob, "canvas-look.jpg");
    f.set("meta", JSON.stringify(look.meta));
    try {
      await post(f);
    } catch (e) {
      h.shown({ url, ...(note ? { note } : {}), failed: (e as Error).message || "it didn't reach Headquarters" });
    }
  } finally {
    busy = false;
  }
}
