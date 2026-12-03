import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import { CANVAS_EMBED_ALLOW, CANVAS_EMBED_REFERRER, CANVAS_EMBED_SANDBOX, CANVAS_OWN_EMBED_SANDBOX, sameOriginEmbedPath, canvasBesideSpot, canvasClamp, canvasDefaultSize, canvasFrameDoc, canvasScatterSpot, type CanvasRect, type CanvasWindow, type PilotHandoffView, type PilotLogEvent } from "@hq/protocol";
import { clearCanvas, clearSuspect, closeWindow, flushGeometry, focusWindow, isPhone, isSuspect, markFrameRunning, moveWindow, raiseWindow, undoClear, useCanvas } from "../canvas-store";
import type { CameraState } from "../camera-controller";
import { camera as pageCamera, useCameraState } from "../camera";
import { HandLayer, type HandFrame, type HandStatus } from "./HandLayer";
import { PinchControl } from "./PinchControl";
import { windowOpacityVar } from "../window-opacity";
import { LOOK_INDICATOR_MS } from "../canvas-look";
import { PenMode } from "../pen";
import { LISTEN_WORDS, toggleListening } from "../listen-toggle";
import { stt } from "../stt";
import { InkLayer } from "./InkLayer";
import { HintLayer } from "./HintLayer";
import { registerLookHost, type LookShown } from "../canvas-look-page";
import { PILOT_LOG_KEEP, pilotBlocks, pilotLogOver } from "../pilot-log";
import { PilotLogView } from "./PilotLogView";
import { HandoffGesture } from "../handoff-gesture";
import { Orb } from "./Orb";
import { useGarthOrbState } from "./garth-orb-state";
import { miniview } from "../graph/miniview";
import { LITE } from "../lite";

/** A frame beats every 2 s; this long without one and it's removed, as long as this page wasn't stalled itself. */
const SILENT_MS = 8000;
/** When one goes, so does any other this quiet, or that has never beaten. */
const ALSO_SILENT_MS = 6000;
const PAGE_STALLED_MS = 3000;

/**
 * Every running HTML frame. On desktop Edge sandboxed frames share a process, so one runaway silences its neighbours,
 * and a frame started while that process is stuck is stuck too. So all the silent ones go in the same moment, which
 * leaves the process with nothing to keep it alive. Nothing here can tell which one is at fault; a tap brings each back.
 * A frame still beating isn't in that process and stays.
 */
const running = new Map<object, { beat: number; beaten: boolean; stop: () => void }>();
function removeSilent(now: number) {
  for (const f of [...running.values()]) if (!f.beaten || now - f.beat > ALSO_SILENT_MS) f.stop();
}

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;
/** Further than this and it's a pan or a drag, never a tap. */
const TAP_SLOP = 6;
/** How much of the clear screen one window must fill, with its strip out of sight, before the page says whose content it is. */
const FLOW_MAX_HEIGHT = 420;
const OPEN_STAGGER_MS = 120;
const MINI_TOP = 56; // --mini-top in styles.css

/** fitted: made shorter than it asked, to stand beside the session's screen on this page. */
type Rect = CanvasRect & { z: number; fitted?: boolean };
/** The space's state, outside React: a pan rewrites two styles and renders nothing. */
interface Space {
  view: { x: number; y: number; zoom: number };
  /** Where HQ's own controls aren't, in the layer's pixels. */
  safe: { left: number; top: number; right: number; bottom: number };
  windows: Map<HTMLElement, { id: string; rect: Rect }>;
  /** The page's own note, shown while a window fills the screen with its strip out of sight. */
}

function paint(space: Space, el: HTMLElement) {
  const { x, y, zoom } = space.view;
  el.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  el.style.setProperty("--inv", String(1 / zoom));
}

function measureSafe(layer: HTMLElement): Space["safe"] {
  const { width, height } = layer.getBoundingClientRect();
  const mini = document.querySelector(".canvas-mini")?.getBoundingClientRect();
  return width < 700
    ? { left: 14, top: (mini?.bottom ?? 180) + 12, right: width - 10, bottom: height - 110 }
    : { left: 14, top: 112, right: (mini?.left ?? width) - 14, bottom: height - 110 };
}

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** Frame the windows, centred across the room on a wide screen. By width only when opening, so a phone's long column starts at a readable size (and at the top). */
function frameView(rects: CanvasRect[], safe: Space["safe"], both: boolean): Space["view"] {
  if (!rects.length) return { x: safe.left, y: safe.top, zoom: 1 };
  const x0 = Math.min(...rects.map((r) => r.x)), y0 = Math.min(...rects.map((r) => r.y));
  const w = Math.max(...rects.map((r) => r.x + r.width)) - x0, h = Math.max(...rects.map((r) => r.y + r.height)) - y0;
  const availW = safe.right - safe.left, availH = safe.bottom - safe.top;
  const zoom = clampZoom(Math.min(1, availW / w, both ? availH / h : 1));
  const x = safe.left - x0 * zoom + (both || innerWidth >= 700 ? Math.max(0, (availW - w * zoom) / 2) : 0); // a phone's column already fills its width
  const y = safe.top - y0 * zoom + (both ? Math.max(0, (availH - h * zoom) / 2) : 0);
  return { x, y, zoom };
}

/** The width this page flows windows to, on a phone-sized screen; null on anything wider. */
function useFlowWidth(): number | null {
  const read = () => (innerWidth < 700 ? innerWidth - 24 : null);
  const [w, setW] = useState(read);
  useEffect(() => {
    const on = () => setW(read());
    addEventListener("resize", on);
    return () => removeEventListener("resize", on);
  }, []);
  return w;
}

/**
 * What shows at the opening zoom, in canvas pixels from the view's origin at the safe area's corner. Worked out from the same
 * sizes as the CSS, as the layer doesn't exist yet when the first windows are placed. On a wide screen the corner orb sits in the
 * top right of the space rather than cutting off that whole side.
 */
const openingScreen = () => {
  const phone = innerWidth < 700;
  const mini = (phone ? 0.3 : 0.17) * Math.min(innerWidth, innerHeight); // --mini in styles.css
  const top = phone ? MINI_TOP + mini + 12 : 112;
  const width = innerWidth - 28, height = innerHeight - 110 - top;
  return { width, height, ...(phone ? {} : { avoid: { x: width - mini - 14, y: -top, width: mini + 14, height: MINI_TOP + mini } }) };
};

/**
 * Where each window shows on this page: where someone put it, or for one nobody placed, scattered over this page's screen, from a
 * seed so a reload finds it in the same place. Moving one pins it, and from then on every page shows the same place. A window
 * once placed here stays, so closing or adding another moves nothing. An HQ running older code gives no geometry, and those scatter too.
 */
function placesOf(windows: CanvasWindow[], canvasId: string, flowWidth: number | null, known: Map<string, Rect>): Map<string, Rect> {
  const flows = (w: CanvasWindow) => typeof w.x !== "number" || w.auto;
  const out = new Map<string, Rect>();
  const taken: CanvasRect[] = [];
  for (const w of windows) if (!flows(w)) (out.set(w.id, { x: w.x, y: w.y, width: w.width, height: w.height, z: w.z }), taken.push(w));
  const sizeOf = (w: CanvasWindow) => ({
    width: Math.min(w.width ?? canvasDefaultSize(w.type).width, flowWidth ?? Infinity),
    height: Math.min(w.height ?? canvasDefaultSize(w.type).height, flowWidth === null ? Infinity : FLOW_MAX_HEIGHT),
  });
  const kept = (w: CanvasWindow) => {
    const was = known.get(w.id), size = sizeOf(w);
    return was && was.width === size.width && (was.height === size.height || was.fitted) ? was : undefined;
  };
  for (const w of windows) if (flows(w) && kept(w)) taken.push(kept(w)!);
  const screen = openingScreen();
  // a screen and its log are read as a pair when nobody placed either, so each screen goes first with its log straight after, whatever their order
  const screenOf = (log: CanvasWindow) => (log.type === "pilotlog" && flows(log) ? windows.find((d) => d.type === "desktop" && flows(d) && d.session.toLowerCase() === log.session.toLowerCase()) : undefined);
  const rank = new Map<CanvasWindow, number>();
  windows.forEach((w) => {
    const d = screenOf(w);
    if (d) rank.set(d, windows.indexOf(d) * 2).set(w, windows.indexOf(d) * 2 + 1);
  });
  const order = windows.map((w, i) => ({ w, i })).sort((a, b) => (rank.get(a.w) ?? Infinity) - (rank.get(b.w) ?? Infinity) || a.i - b.i);
  for (const { w, i } of order) {
    if (!flows(w)) continue;
    const was = kept(w);
    const size = sizeOf(w);
    const d = !was && flowWidth === null ? screenOf(w) : undefined;
    const beside = d && out.get(d.id) ? canvasBesideSpot(out.get(d.id)!, size.width, size.height, taken, screen) : undefined;
    const rect: Rect = was ?? (beside
      ? { ...size, ...beside, z: w.z ?? i, ...(beside.height !== size.height ? { fitted: true } : {}) }
      : { ...canvasScatterSpot(taken, size.width, size.height, screen, `${canvasId}/${w.id}`, flowWidth === null ? 40 : 24), ...size, z: w.z ?? i });
    if (!was) taken.push(rect);
    known.set(w.id, rect);
    out.set(w.id, { ...rect, z: w.z ?? i });
  }
  return out;
}

/** The strips around a window that resize it. They sit outside it, so they never cover what's in it. */
const PULL_EDGES = ["n", "e", "s", "w", "ne", "se", "sw", "nw"];

type Gesture = { pointer: number; startX: number; startY: number; live: boolean } & (
  | { kind: "pan"; view: Space["view"]; id?: string; target: Element }
  | { kind: "move"; id: string; rect: Rect }
  | { kind: "resize"; id: string; rect: Rect; edge: string }
  | { kind: "pinch"; view: Space["view"]; distance: number; midX: number; midY: number }
);

/**
 * G.A.R.T.H.'s windows on an unbounded space, under the command line, with the graph shrunk to the corner above them. The
 * only way out is HQ's own controls. No window can send this page anything but its heartbeat, and nothing here builds a
 * request from a window: text sent to /api/garth counts as the operator's own words. The layer is its own stacking
 * context under HQ's controls, so no size, place or z can bring a window over them.
 */
export function CanvasLayer() {
  const manifest = useCanvas((s) => s.manifest);
  const undoUntil = useCanvas((s) => s.undoUntil);
  const undoLabel = useCanvas((s) => s.undoLabel);
  const problem = useCanvas((s) => s.problem);
  useEffect(() => {
    if (!manifest) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || useCanvas.getState().micLive) return;
      // Esc belongs first to an open drawer, or to text being typed
      const t = e.target as HTMLInputElement | null;
      if (document.querySelector(".drawer") || (t && ["INPUT", "TEXTAREA"].includes(t.tagName) && t.value)) return;
      void clearCanvas();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [!!manifest]);
  return (
    <>
      {manifest && <CanvasSpace key={manifest.id} canvasId={manifest.id} windows={manifest.windows ?? []} title={manifest.title} coworking={!!manifest.coworking} />}
      {undoUntil > 0 && (
        <div className="canvas-toast" role="status">
          {undoLabel}
          <button onClick={() => void undoClear()}>Undo</button>
        </div>
      )}
      {problem && <div className="canvas-toast" role="alert">{problem}</div>}
    </>
  );
}

/**
 * This device's camera for the Coworking Canvas, with no controls. It starts by itself, only on a coworking canvas and only on a page
 * that is visible and has the focus (cameraWanted in camera-controller.ts), so a coworking canvas shared with a phone and the PC
 * starts it on the one the operator is using, not on background pages. It goes off after ~10 s hidden or unfocused, at once when
 * the flag turns off, when the canvas is cleared or replaced (this component unmounts), and when the page is left.
 */
function useCamera(coworking: boolean) {
  const camera = pageCamera; // the page's one camera (camera.ts): its stream and "on" state live there, not in this component
  const state = useCameraState();
  useEffect(() => {
    const sync = () => camera.sync({ coworking, visible: document.visibilityState === "visible", focused: document.hasFocus() });
    // focus moving into a window's frame fires blur here while the document still has the focus: look again once it has settled
    const onBlur = () => void setTimeout(sync, 0);
    const onLeave = () => camera.stop();
    sync();
    document.addEventListener("visibilitychange", sync);
    addEventListener("focus", sync);
    addEventListener("blur", onBlur);
    addEventListener("pagehide", onLeave);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      removeEventListener("focus", sync);
      removeEventListener("blur", onBlur);
      removeEventListener("pagehide", onLeave);
    };
  }, [camera, coworking]);
  useEffect(() => () => camera.stop(), [camera]); // the canvas cleared or was replaced
  return { camera, state };
}

function CameraBackdrop({ state, attempt, onHandStatus, frameRef, pen, onListen }: { state: CameraState; attempt: number; onHandStatus: (s: HandStatus) => void; frameRef: MutableRefObject<HandFrame | null>; pen: PenMode; onListen: () => void }) {
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const pinchSink = useRef<(f: HandFrame) => void>(() => {});
  const hintSink = useRef<(f: HandFrame) => void>(() => {});
  useEffect(() => {
    const v = video;
    if (!v) return;
    v.srcObject = state.stream ?? null;
    if (state.stream) void v.play().catch(() => {});
    return () => void (v.srcObject = null);
  }, [video, state.stream, state.status]);
  if (state.status !== "on") return null;
  // only displayed here: nothing records or streams a frame (one snapshot goes to HQ only on a canvas_look request). The hand skeleton (HandLayer) reads this same <video>
  return (
    <>
      <video ref={setVideo} className={`canvas-camera${state.mirrored ? " mirrored" : ""}`} autoPlay muted playsInline aria-hidden="true" />
      <div className="canvas-scrim" />
      <HandLayer video={video} mirrored={state.mirrored} attempt={attempt} onStatus={onHandStatus} onFrame={(f) => ((frameRef.current = f), pinchSink.current(f), hintSink.current(f))} />
      {/* above the windows and the ink, with the skeleton; mounted with the camera, so it goes with it */}
      <HintLayer sink={hintSink} pen={pen} />
      {/* only while the camera is on: it going off, or the canvas clearing, unmounts this, which lets go of a held press. It takes no pointer, so it never blocks the corner orb that clears the canvas */}
      <PinchControl sink={pinchSink} pen={pen} onListen={onListen} />
    </>
  );
}

/**
 * The only camera UI: a small red dot while the camera is on (the operator can always see it), and a note with Retry only when the
 * camera was refused, missing or busy, or hand tracking didn't load. Nothing to turn on or off.
 */
function CameraLive({ state }: { state: CameraState }) {
  const live = state.status === "on" || state.status === "starting";
  // whenever a still is taken from the camera (nothing does yet) this says so for a few seconds
  const [, tick] = useState(0);
  const taken = state.lastStillAt !== undefined && Date.now() - state.lastStillAt < 3000;
  useEffect(() => {
    if (!taken) return;
    const t = setTimeout(() => tick((n) => n + 1), 3000);
    return () => clearTimeout(t);
  }, [state.lastStillAt]);
  return (
    <>
      {live && <span className="canvas-cam-dot" role="status" title="Camera live" aria-label="Camera live" data-testid="camera-live-dot" />}
      {taken && <span className="canvas-cam-taken" role="status">● Frame taken</span>}
    </>
  );
}

/**
 * Pen mode's indicator, beside the camera-live dot: a "Pen" chip while it is on (tap it to turn it off), a brief flash when it toggles,
 * and a "Clear ink" chip while there is ink. Everything else about pen mode is the hand's (pen.ts).
 */
function PenChip({ pen }: { pen: PenMode }) {
  const v = useSyncExternalStore((fn) => pen.subscribe(fn), () => pen.view());
  const [flash, setFlash] = useState<string | null>(null);
  const at = v.flash?.at;
  useEffect(() => {
    if (at === undefined || !v.flash) return;
    setFlash(v.flash.on ? "Pen on" : "Pen off");
    const t = setTimeout(() => setFlash(null), 1100);
    return () => clearTimeout(t);
  }, [at]);
  return (
    <>
      {v.on && (
        <button className="canvas-pen-chip" title="Pen mode is on: thumb + index draws, thumb + middle erases. Tap to turn it off (or tap thumb and ring together)." aria-pressed="true" data-testid="pen-chip" onClick={() => pen.toggle()}>
          <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25zM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" /></svg>
          Pen
        </button>
      )}
      {v.hasInk && <button className="canvas-pen-chip clear" title="Clear everything drawn" data-testid="pen-clear" onClick={() => pen.clearInk()}>Clear ink</button>}
      {flash && <span className="canvas-pen-flash" role="status">{flash}</span>}
    </>
  );
}

/**
 * Listening's indicator, beside the camera-live dot: a mic chip saying "Listening" for as long as the page's mic is open (whoever opened
 * it: this gesture, the mic button or a follow-up), and a brief flash of what a thumb + little finger tap did, or why it didn't.
 */
function ListenChip({ said }: { said: { text: string; at: number } | null }) {
  const mic = useSyncExternalStore((fn) => stt.onState(fn), () => stt.state);
  const [flash, setFlash] = useState<string | null>(null);
  const at = said?.at;
  useEffect(() => {
    if (!said) return;
    setFlash(said.text);
    const t = setTimeout(() => setFlash(null), said.text === LISTEN_WORDS.started || said.text === LISTEN_WORDS.stopped ? 1100 : 3500);
    return () => clearTimeout(t);
  }, [at]);
  return (
    <>
      {mic === "listening" && (
        <span className="canvas-listen-chip" role="status" data-testid="listen-chip">
          <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
            <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
            <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
          Listening
        </span>
      )}
      {mic === "transcribing" && <span className="canvas-listen-chip busy" role="status">Transcribing</span>}
      {flash && <span className="canvas-pen-flash listen" role="status">{flash}</span>}
    </>
  );
}

function CameraNote({ state, handStatus, onRetry }: { state: CameraState; handStatus: HandStatus; onRetry: () => void }) {
  const text = state.status === "error" ? state.message : state.status === "on" && handStatus.kind === "error" ? handStatus.message : undefined;
  if (!text) return null;
  return (
    <div className="canvas-cam-note" role="alert">
      {text}
      <button onClick={onRetry}>Retry</button>
    </div>
  );
}

function CanvasSpace({ canvasId, windows, title, coworking }: { canvasId: string; windows: CanvasWindow[]; title?: string; coworking: boolean }) {
  const { camera, state: camState } = useCamera(coworking);
  const seeThrough = coworking && camState.status === "on"; // only then; every other canvas keeps its opaque windows
  const [handStatus, setHandStatus] = useState<HandStatus>({ kind: "off" });
  const [handAttempt, setHandAttempt] = useState(0);
  // canvas_look: this page answers a look request (canvas-look-page.ts) from what it already has on screen, and shows what it sent
  const handFrame = useRef<HandFrame | null>(null);
  // pen mode: this page's own, off by default; it and its ink go with this component, i.e. when the canvas is cleared or replaced
  const pen = useRef(new PenMode()).current;
  // the listening gesture (thumb + little finger): what the mic button would do, and what happened, said briefly
  const [listenSaid, setListenSaid] = useState<{ text: string; at: number } | null>(null);
  const windowsNow = useRef(windows);
  windowsNow.current = windows;
  const [looked, setLooked] = useState<LookShown | null>(null);
  useEffect(() => {
    if (!coworking) return;
    return registerLookHost({ canvasId, coworking, layer: () => layerRef.current, windows: () => windowsNow.current, frame: () => handFrame.current, pen: () => pen, shown: setLooked });
  }, [canvasId, coworking, pen]);
  useEffect(() => {
    if (!looked) return;
    const t = setTimeout(() => setLooked(null), LOOK_INDICATOR_MS);
    return () => clearTimeout(t);
  }, [looked]);
  useEffect(() => {
    const url = looked?.url;
    return () => void (url && URL.revokeObjectURL(url)); // only when that picture is replaced or gone
  }, [looked?.url]);
  const retry = () => {
    if (camState.status === "error") void camera.start();
    else setHandAttempt((n) => n + 1);
  };
  const layerRef = useRef<HTMLElement>(null);
  const spaceRef = useRef<HTMLDivElement>(null);
  const space = useRef<Space>({ view: { x: 14, y: 112, zoom: 1 }, safe: { left: 14, top: 112, right: 800, bottom: 600 }, windows: new Map() }).current;
  const opened = useRef(false);
  const flowWidth = useFlowWidth();
  const placedHere = useRef(new Map<string, Rect>()).current;
  const [openedAt] = useState(Date.now);
  const places = useMemo(() => placesOf(windows, canvasId, flowWidth, placedHere), [windows, canvasId, flowWidth]);
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>()).current;
  const swallowClick = useRef(false);

  const repaint = () => {
    paint(space, spaceRef.current!);
    pen.viewChanged(); // the ink is in canvas space, so it is redrawn through the new pan and zoom
  };
  // where the canvas is on the screen now, for the ink: the layer's corner plus the pan, and the zoom
  pen.viewport = () => {
    const r = layerRef.current?.getBoundingClientRect();
    return { x: space.view.x + (r?.left ?? 0), y: space.view.y + (r?.top ?? 0), zoom: space.view.zoom };
  };
  const allRects = () => [...space.windows.values()].map((w) => w.rect);
  useLayoutEffect(() => {
    const layer = layerRef.current!;
    const measure = () => {
      space.safe = measureSafe(layer);
      repaint();
    };
    space.safe = measureSafe(layer);
    if (!opened.current) {
      opened.current = true;
      // what's on the screen at the opening zoom, not what's scattered beyond it, which the fit control brings in
      const room = openingScreen();
      const onScreen = allRects().filter((r) => r.x >= 0 && r.y >= 0 && r.x + r.width <= room.width && r.y + r.height <= room.height);
      space.view = frameView(onScreen.length ? onScreen : allRects(), { ...space.safe, right: space.safe.left + room.width }, false);
    }
    repaint();
    const seen = new ResizeObserver(measure);
    seen.observe(layer);
    // anything the page gets is outside the frame that has the pointer. A tap on a window's body gives it back, below
    const release = (e: Event) => {
      if (!inFocusedLog(e.target)) focusWindow(null);
    };
    addEventListener("pointerdown", release, true);
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey && inFocusedLog(e.target)) return; // it scrolls by itself
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey || e.metaKey) {
        // a trackpad's pinch arrives as a wheel with ctrl held
        const r = layer.getBoundingClientRect();
        zoomAround(e.clientX - r.left, e.clientY - r.top, space.view.zoom * Math.exp(Math.max(-1, Math.min(1, -e.deltaY * unit * 0.01))));
      } else {
        space.view.x -= e.deltaX * unit;
        space.view.y -= e.deltaY * unit;
      }
      repaint();
    };
    layer.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      seen.disconnect();
      removeEventListener("pointerdown", release, true);
      layer.removeEventListener("wheel", onWheel);
    };
  }, []);

  const zoomAround = (cx: number, cy: number, next: number) => {
    const { view } = space;
    const zoom = clampZoom(next), k = zoom / view.zoom;
    space.view = { x: cx - (cx - view.x) * k, y: cy - (cy - view.y) * k, zoom };
  };

  const onDown = (e: ReactPointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (inFocusedLog(e.target)) return; // the log has the pointer, as a focused frame would, and the browser scrolls it
    if (e.isPrimary) pointers.clear(); // a lift that never reached here, as its element went away, mustn't look like a second finger
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    swallowClick.current = false;
    const now = gesture.current;
    if (pointers.size === 2 && now?.kind === "pan") {
      const [a, b] = [...pointers.values()];
      gesture.current = { kind: "pinch", pointer: e.pointerId, startX: 0, startY: 0, live: true, view: { ...space.view }, distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2 };
      begin(e);
      return;
    }
    if (pointers.size > 1) return;
    const target = e.target as Element;
    const win = target.closest<HTMLElement>(".canvas-window");
    const entry = win ? space.windows.get(win) : undefined;
    const base = { pointer: e.pointerId, startX: e.clientX, startY: e.clientY, live: false };
    const edge = target.closest<HTMLElement>(".canvas-edge")?.dataset.edge;
    if (entry && edge) gesture.current = { ...base, kind: "resize", id: entry.id, rect: entry.rect, edge };
    else if (entry && target.closest("header")) gesture.current = { ...base, kind: "move", id: entry.id, rect: entry.rect };
    else gesture.current = { ...base, kind: "pan", view: { ...space.view }, id: entry?.id, target };
  };

  /** From here until the lift, no frame can take the pointer, so a gesture isn't lost when it crosses one. */
  const begin = (e: ReactPointerEvent) => {
    const layer = layerRef.current!;
    try {
      layer.setPointerCapture(e.pointerId);
    } catch { /* the pointer has gone; its lift will end this */ }
    layer.classList.add("canvas-gesture");
    swallowClick.current = true;
  };

  const onMove = (e: ReactPointerEvent) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    if (g.kind === "pinch") {
      const [a, b] = [...pointers.values()];
      if (!b) return;
      const r = layerRef.current!.getBoundingClientRect();
      const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
      space.view = { ...g.view };
      zoomAround(g.midX - r.left, g.midY - r.top, (g.view.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / g.distance);
      space.view.x += midX - g.midX;
      space.view.y += midY - g.midY;
      repaint();
      return;
    }
    if (e.pointerId !== g.pointer) return;
    const dx = e.clientX - g.startX, dy = e.clientY - g.startY;
    if (!g.live) {
      if (Math.hypot(dx, dy) < TAP_SLOP) return;
      g.live = true;
      begin(e);
      if (g.kind !== "pan") raiseWindow(g.id);
    }
    if (g.kind === "pan") {
      space.view.x = g.view.x + dx;
      space.view.y = g.view.y + dy;
      repaint();
      return;
    }
    const { rect } = g, zoom = space.view.zoom;
    // moving pins it, so one made shorter for this page stays the size it's seen at
    if (g.kind === "move") return moveWindow(g.id, { x: canvasClamp("x", rect.x + dx / zoom), y: canvasClamp("y", rect.y + dy / zoom), ...(rect.fitted ? { height: rect.height } : {}) });
    // the edge held follows the finger, and the one across from it stays put, even when the minimum size stops it
    const width = g.edge.includes("e") ? canvasClamp("width", rect.width + dx / zoom) : g.edge.includes("w") ? canvasClamp("width", rect.width - dx / zoom) : rect.width;
    const height = g.edge.includes("s") ? canvasClamp("height", rect.height + dy / zoom) : g.edge.includes("n") ? canvasClamp("height", rect.height - dy / zoom) : rect.height;
    moveWindow(g.id, {
      x: g.edge.includes("w") ? canvasClamp("x", rect.x + rect.width - width) : rect.x,
      y: g.edge.includes("n") ? canvasClamp("y", rect.y + rect.height - height) : rect.y,
      width,
      height,
    });
  };

  const onEnd = (e: ReactPointerEvent, lifted: boolean) => {
    pointers.delete(e.pointerId);
    const g = gesture.current;
    if (!g || (g.kind !== "pinch" && e.pointerId !== g.pointer)) return;
    gesture.current = null;
    layerRef.current!.classList.remove("canvas-gesture");
    if (g.live) return void flushGeometry();
    if (!lifted || g.kind === "pinch" || g.kind === "resize") return;
    // a tap. The strip gives the pointer back (the listener above already has) and a window's body takes it for its frame
    raiseWindow(g.id ?? "");
    if (g.kind === "pan" && g.id && !g.target.closest("a") && (g.target.closest(".canvas-run") || g.target.closest(".canvas-window")?.querySelector("iframe, .canvas-pilotlog"))) focusWindow(g.id);
  };

  return (
    <>
      <main
        ref={layerRef}
        className={`canvas-layer${seeThrough ? " see-through" : ""}`}
        style={seeThrough ? ({ "--wo": windowOpacityVar() } as CSSProperties) : undefined}
        aria-label="Canvas"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={(e) => onEnd(e, true)}
        onPointerCancel={(e) => onEnd(e, false)}
        // ahead of everything, as the strip's buttons keep their presses from the handler below: a drag by touch has no click to
        // swallow, and the flag it left would otherwise eat the next tap on an x
        onPointerDownCapture={() => (swallowClick.current = false)}
        onClickCapture={(e) => {
          if (!swallowClick.current) return;
          swallowClick.current = false;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <CameraBackdrop state={camState} attempt={handAttempt} onHandStatus={setHandStatus} frameRef={handFrame} pen={pen} onListen={() => setListenSaid({ text: LISTEN_WORDS[toggleListening()], at: Date.now() })} />
        <div ref={spaceRef} className="canvas-space">
          {windows.map((w, i) => <Window key={`${w.id}:${w.rev}`} w={w} place={places.get(w.id)!} space={space} openDelay={Date.now() - openedAt < 800 ? i * OPEN_STAGGER_MS : 0} />)}
        </div>
        {coworking && <InkLayer pen={pen} />}
      </main>
      {/* under the channel chip: the title, and the "show all" control just after it */}
      <div className="canvas-head">
        {title && <h1 className="canvas-title">{title}</h1>}
        <button
          className="canvas-fit"
          title="Show all the windows"
          aria-label="Show all the windows"
          onClick={() => {
            space.view = frameView(allRects(), space.safe, true);
            repaint();
          }}
        >
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="2" d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></svg>
        </button>
        <CameraLive state={camState} />
        {coworking && <PenChip pen={pen} />}
        {coworking && <ListenChip said={listenSaid} />}
      </div>
      <CameraNote state={camState} handStatus={handStatus} onRetry={retry} />
      {looked && (
        <div className={`canvas-look${looked.failed ? " failed" : ""}`} role="status" data-testid="canvas-look-indicator">
          <img src={looked.url} alt="The picture G.A.R.T.H. was sent" draggable={false} />
          <span>
            <b>{looked.failed ? "Look not sent" : "G.A.R.T.H. is looking"}</b>
            {looked.failed ? looked.failed : looked.note ?? "One frame, sent just now"}
          </span>
        </div>
      )}
      <CornerOrb />
    </>
  );
}

/** The corner box's side in pixels: --mini-size in styles.css (17vmin on a wide screen, 30vmin on a phone). */
const miniSize = () => Math.round(Math.min(innerWidth, innerHeight) * (innerWidth >= 700 ? 0.17 : 0.3));

/**
 * G.A.R.T.H. while a canvas is open: only his orb, over the canvas in the top corner, where the graph used to shrink to.
 * It flies there from wherever it was visibly on the page as the canvas opened (and simply appears if it wasn't on
 * screen). Tapping it clears the canvas.
 */
function CornerOrb() {
  const state = useGarthOrbState();
  const ref = useRef<HTMLButtonElement>(null);
  const [size, setSize] = useState(miniSize);
  useEffect(() => {
    let t = 0;
    const onResize = () => (clearTimeout(t), (t = window.setTimeout(() => setSize(miniSize()), 200)));
    window.addEventListener("resize", onResize);
    return () => (clearTimeout(t), window.removeEventListener("resize", onResize));
  }, []);
  useLayoutEffect(() => {
    const from = miniview.from;
    miniview.from = null;
    const el = ref.current;
    if (!el || !from || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const r = el.getBoundingClientRect();
    const dx = from.x - (r.left + r.width / 2);
    const dy = from.y - (r.top + r.height / 2);
    el.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${from.size / r.width})` }, { transform: "none" }], {
      duration: 560,
      easing: "cubic-bezier(0.2, 0.8, 0.25, 1)",
    });
  }, []);
  return (
    <button ref={ref} className="canvas-mini" style={{ width: size, height: size }} title="Back to the graph (clears the canvas)" aria-label="Back to the graph, clearing the canvas" onClick={() => void clearCanvas()}>
      <Orb state={state} size={size} full={!LITE} />
    </button>
  );
}

const stopPointer = (e: ReactPointerEvent) => e.stopPropagation();
/** A focused log isn't in a frame, so its events do reach this page, and they're its own. */
function inFocusedLog(target: EventTarget | null) {
  return !!(target as Element | null)?.closest?.(".canvas-window.focused .canvas-pilotlog");
}

function Window({ w, place, space, openDelay }: { w: CanvasWindow; place: Rect; space: Space; openDelay: number }) {
  const local = useCanvas((s) => s.localGeo[w.id]);
  const focused = useCanvas((s) => s.focused === w.id);
  const ref = useRef<HTMLElement>(null);
  const rect = { ...place, ...local };
  useLayoutEffect(() => {
    const el = ref.current!;
    space.windows.set(el, { id: w.id, rect });
    return () => void space.windows.delete(el);
  }, [rect.x, rect.y, rect.width, rect.height, rect.z]);
  const [live, setLive] = useState(false);
  const censor = useDesktopCensor(w.type === "desktop" ? w.session : undefined);
  const handoff = censor.handoff;
  const [consoleSaid, setConsoleSaid] = useState("");
  useEffect(() => {
    if (!consoleSaid) return;
    const t = setTimeout(() => setConsoleSaid(""), 8000);
    return () => clearTimeout(t);
  }, [consoleSaid]);
  const label = w.type === "html" || w.type === "mermaid" ? "G.A.R.T.H.-drawn" : w.type === "embed" ? `Web page · ${w.host}` : w.type === "desktop" ? `Session ${w.session}` : w.type === "pilotlog" ? `Pilot · ${w.session}` : "Image";
  return (
    // only a transform, a size and a z: the frame inside is never moved in the document, which would reload it
    <section ref={ref} data-window={w.id} className={`canvas-window ${w.type} ${focused ? "focused" : ""}`} style={{ transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.width, height: rect.height, zIndex: rect.z, "--open-delay": `${openDelay}ms` } as CSSProperties}>
      <header title={focused ? "Tap here to pan again" : undefined}>
        {(w.type === "desktop" || w.type === "pilotlog") && live && <span className="canvas-live">LIVE</span>}
        <span className="canvas-strip" title={label}>{label}</span>
        {w.title && <span className="canvas-window-title">{w.title}</span>}
        {w.type === "desktop" && (
          <button
            className={`canvas-censor ${censor.on ? "on" : "off"}`}
            aria-pressed={censor.on}
            title={censor.on ? "Sensitive fields are blacked out of this view. Tap to show them here." : "Sensitive fields show in this view. The pilot's screenshots stay censored. Tap to black them out again."}
            onPointerDown={stopPointer}
            onClick={() => censor.set(!censor.on)}
          >
            Censor: {censor.on ? "on" : "off"}
          </button>
        )}
        {w.type === "desktop" && handoff?.state === "needed" && (
          <button
            className={`canvas-control ${handoff.control ? "on" : ""} wanted`}
            aria-pressed={handoff.control}
            title={handoff.control ? "Stop sending your taps to the session" : "Send your taps and keys to this session while its human check is open. Every one is logged."}
            onPointerDown={stopPointer}
            onClick={() => void postHandoff(w.session, "control", { on: !handoff.control }).then(({ ok, data }) => ok && censor.setHandoff(data as PilotHandoffView))}
          >
            {handoff.control ? "Hand back" : "Take control"}
          </button>
        )}
        {w.type === "desktop" && handoff && handoff.state !== "none" && (
          <button
            className="canvas-control"
            title="Open the Hyper-V console for this session on the PC's screen"
            onPointerDown={stopPointer}
            onClick={() => void postHandoff(w.session, "console", {}).then(({ data }) => setConsoleSaid(data.said ?? data.error ?? ""))}
          >
            Open on PC
          </button>
        )}
        {w.type === "desktop" && handoff?.state === "needed" && (
          <button
            className="canvas-control"
            title="You've done the human check: turn the pilot's tools back on so it carries on"
            onPointerDown={stopPointer}
            onClick={() => void postHandoff(w.session, "done", {}).then(({ ok, data }) => (ok ? censor.setHandoff(data as PilotHandoffView) : setConsoleSaid(data.error ?? "Not done")))}
          >
            Done
          </button>
        )}
        {focused && <button className="canvas-release" onPointerDown={stopPointer} onClick={() => focusWindow(null)}>Release</button>}
        <button className="canvas-close" title="Close this window" aria-label={`Close ${w.title ?? label}`} onPointerDown={stopPointer} onClick={() => void closeWindow(w.id)}>
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path stroke="currentColor" strokeWidth="2" d="M3 3l10 10M13 3L3 13" /></svg>
        </button>
      </header>
      <WindowBody w={w} onLive={setLive} />
      {w.type === "desktop" && handoff?.control && <HandoffOverlay session={w.session} maxHoldMs={handoff.maxHoldMs ?? 20_000} onHandoff={censor.setHandoff} />}
      {w.type === "desktop" && (censor.note || handoffNote(handoff) || consoleSaid) && (
        <div className="canvas-notes">
          {handoffNote(handoff) && <p className={`canvas-handoff-note ${handoff?.state ?? ""}`}>{handoffNote(handoff)}</p>}
          {consoleSaid && <p className="canvas-handoff-note">{consoleSaid}</p>}
          {censor.note && <p className={`canvas-censor-note ${censor.on ? "" : "off"}`}>{censor.note}</p>}
        </div>
      )}
      {PULL_EDGES.map((edge) => <div key={edge} className="canvas-edge" data-edge={edge} />)}
    </section>
  );
}

const WindowBody = memo(function WindowBody({ w, onLive }: { w: CanvasWindow; onLive: (live: boolean) => void }) {
  return (
    <div className="canvas-body">
      {w.type === "image" ? <img src={`/api/canvas/image/${encodeURIComponent(w.ref)}`} alt={w.alt ?? w.title ?? ""} referrerPolicy="no-referrer" draggable={false} />
        : w.type === "html" ? <HtmlWindow w={w} />
        : w.type === "embed" ? <EmbedWindow w={w} />
        : w.type === "mermaid" ? <MermaidWindow w={w} />
        : w.type === "desktop" ? <DesktopWindow session={w.session} title={w.title} onLive={onLive} />
        : w.type === "pilotlog" ? <PilotLogWindow id={w.id} session={w.session} onLive={onLive} />
        : null}
    </div>
  );
}, (a, b) => a.w.rev === b.w.rev && a.w.title === b.w.title);

function HtmlWindow({ w }: { w: Extract<CanvasWindow, { type: "html" }> }) {
  const micLive = useCanvas((s) => s.micLive);
  const canvas = useCanvas((s) => s.manifest?.id ?? "");
  const runKey = `${canvas}/${w.id}/${w.rev}`;
  const [state, setState] = useState<"waiting" | "running" | "stopped">(() => (useCanvas.getState().waiting.has(w.id) || isSuspect(runKey) ? "waiting" : "running"));
  const [why, setWhy] = useState("");
  const stop = (reason: string) => (setWhy(reason), setState("stopped"));
  const run = () => (clearSuspect(runKey), setState("running"));
  if (state === "waiting") {
    const label = isSuspect(runKey) ? "This window was running when the app last froze, so it hasn't been started. Tap to run it anyway."
      : "Paused, tap to run";
    return <button className="canvas-run" onClick={run}>{label}</button>;
  }
  if (state === "stopped") return <button className="canvas-run" onClick={run}>{why} Tap to run it again.</button>;
  // an HTML window can't be muted from here, so it stops while the mic is open and starts afresh after
  if (micLive) return <p className="canvas-note">Paused while the mic is live.</p>;
  return <HtmlFrame html={w.html} title={w.title} runKey={runKey} onStop={stop} />;
}

/** A browser allows few connections to one host, and each stream holds one for as long as it runs, so this page's own requests could otherwise starve. */
const MAX_DESKTOP_STREAMS = 4;
let desktopStreams = 0;
const desktopStreamWaiters = new Set<() => void>();
const releaseDesktopStream = () => {
  desktopStreams--;
  for (const wake of [...desktopStreamWaiters]) wake();
};

const DESKTOP_RETRY_MIN_MS = 1000;
const DESKTOP_RETRY_MAX_MS = 30_000;
const DESKTOP_POLL_MS = 3000;
/** A pan that leaves and comes straight back shouldn't cost a new stream. */
const DESKTOP_OFF_SCREEN_MS = 1000;
const DESKTOP_NOTES = {
  waiting: "Waiting for the session...",
  ended: "The session has ended.",
  unavailable: "This machine can't show Windows sessions.",
  busy: "Too many live sessions on this page. Close one to watch this.",
};

const CENSOR_POLL_MS = 1000;
type CensorState = "masking" | "off" | "held" | "unwatched" | "idle";
const censorNote = (on: boolean, state: CensorState, reason?: string) =>
  !on ? "Censor is OFF: card numbers and passwords show in this view. The pilot's screenshots stay censored."
    : state === "held" ? `Picture held: ${reason ?? "the censor can't see the fields"}. Nothing uncensored is being shown. Turn Censor off to watch anyway.`
    : "";

/** The toggle's state, from HQ, so a reloaded window or another device shows the truth. Asks once a second while the page is showing. */
function useDesktopCensor(session: string | undefined) {
  // the human-check handoff comes with it (docs/pilot-human-check.md), so the window learns of a check with no poll of its own
  const [status, setStatus] = useState<{ on: boolean; state: CensorState; reason?: string; handoff?: PilotHandoffView }>({ on: true, state: "idle" });
  const url = session ? `/api/canvas/desktop/${encodeURIComponent(session)}/censor` : "";
  useEffect(() => {
    if (!url) return;
    let over = false;
    const ask = () => {
      if (document.hidden) return;
      void fetch(url, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null), () => null).then((s) => {
        if (s && !over) setStatus(s);
      });
    };
    ask();
    const poll = setInterval(ask, CENSOR_POLL_MS);
    return () => {
      over = true;
      clearInterval(poll);
    };
  }, [url]);
  return {
    on: status.on,
    note: session ? censorNote(status.on, status.state, status.reason) : "",
    handoff: status.handoff,
    setHandoff: (handoff: PilotHandoffView) => setStatus((s) => ({ ...s, handoff })),
    set: (on: boolean) => {
      setStatus((s) => ({ ...s, on, state: on ? s.state : "off" }));
      void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }) }).then((r) => (r.ok ? r.json() : null), () => null).then((s) => {
        if (s) setStatus((was) => ({ ...was, ...s }));
      });
    },
  };
}

const minutesLeft = (until: number | undefined) => {
  if (!until) return "";
  const s = Math.max(0, Math.round((until - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** What the strip under the header says about a handoff. Plain text: the address came from the pilot's screen. */
function handoffNote(h: PilotHandoffView | undefined): string {
  if (!h) return "";
  if (h.state === "needed") {
    const what = `Human check needed: ${h.text ?? "a bot check"}${h.url ? ` at ${h.url}` : ""}.`;
    return h.control ? `${what} Tap to click, or hold still to press and hold (${Math.round((h.maxHoldMs ?? 20_000) / 1000)} s at most). Tap Done once it has passed (${minutesLeft(h.until)} left). The pilot's input tools are off.` : `${what} Tap Take control to do it here, or Open on PC.`;
  }
  if (h.last?.how === "cleared") return "The human check is done. The pilot carries on.";
  if (h.last?.how === "timeout") return "The handoff timed out. Control is off.";
  return "";
}

async function postHandoff(session: string, what: "control" | "console" | "input" | "done", body: object): Promise<{ ok: boolean; data: { error?: string; said?: string; handoff?: PilotHandoffView } & Partial<PilotHandoffView> }> {
  const r = await fetch(`/api/canvas/desktop/${encodeURIComponent(session)}/${what}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  const data = r ? await r.json().catch(() => ({})) : { error: "Headquarters didn't answer" };
  return { ok: !!r?.ok, data };
}

/** The keys a handoff can press from the page, besides typed text. */
const HANDOFF_KEYS = [["Enter", "enter"], ["Tab", "tab"], ["Esc", "esc"], ["⌫", "backspace"], ["Space", "space"]] as const;

/**
 * The operator's hand on a session, while a human check is waiting or they've taken control (docs/pilot-human-check.md). Lies over the
 * screen and turns a tap into a click at the same place on the VM's screen, and a press held still into a press and hold, let go when
 * the finger or button lifts (HandoffGesture); a little bar sends keys and short text. HQ decides whether any of it goes through, and
 * logs every one; this only asks.
 */
function HandoffOverlay({ session, maxHoldMs, onHandoff }: { session: string; maxHoldMs: number; onHandoff: (h: PilotHandoffView) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState("");
  const [dot, setDot] = useState<{ x: number; y: number; n: number } | undefined>();
  const [text, setText] = useState("");
  const [holding, setHolding] = useState(false);
  const [rightNext, setRightNext] = useState(false);
  // in order: a release must reach HQ after the press it lets go of
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const send = (input: object) => {
    const next = queue.current.then(async () => {
      setNote("Sending…");
      const { ok, data } = await postHandoff(session, "input", input);
      if (data.handoff) onHandoff(data.handoff);
      setNote(ok ? ((input as { kind: string }).kind === "down" ? "Holding: lift to let go" : "Sent") : data.error ?? "Not sent");
      return ok;
    });
    queue.current = next.catch(() => {});
    return next;
  };
  // made once per session: send only uses refs and state setters, which don't change between renders
  const gesture = useMemo(
    () => new HandoffGesture({ send: (i) => void send(i), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>), holding: setHolding }, maxHoldMs),
    [session, maxHoldMs],
  );
  // a hold never outlives the layer, nor a hidden page
  useEffect(() => {
    const hide = () => document.hidden && gesture.cancel();
    const blur = () => gesture.cancel();
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("blur", blur);
      gesture.cancel();
    };
  }, [gesture]);
  /** Where on the VM's screen a point of the picture is, with the picture fitted inside its box as object-fit: contain does. */
  const spot = (clientX: number, clientY: number) => {
    const img = ref.current?.closest(".canvas-window")?.querySelector<HTMLImageElement>(".canvas-desktop img");
    if (!img || !img.naturalWidth) return undefined;
    const box = img.getBoundingClientRect();
    const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
    const left = box.left + (box.width - img.naturalWidth * scale) / 2, top = box.top + (box.height - img.naturalHeight * scale) / 2;
    const x = Math.floor((clientX - left) / scale), y = Math.floor((clientY - top) / scale);
    if (x < 0 || y < 0 || x >= img.naturalWidth || y >= img.naturalHeight) return undefined;
    return { x, y, px: clientX - ref.current!.getBoundingClientRect().left, py: clientY - ref.current!.getBoundingClientRect().top };
  };
  return (
    <div
      ref={ref}
      className={`canvas-handoff ${holding ? "holding" : ""}`}
      onPointerDown={(e: ReactPointerEvent) => {
        e.stopPropagation();
        if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 2) return;
        const at = spot(e.clientX, e.clientY);
        if (!at) return setNote("That's outside the session's screen");
        // the pointer stays with the layer until it lifts, so a release is never missed
        e.currentTarget.setPointerCapture?.(e.pointerId);
        setDot((d) => ({ x: at.px, y: at.py, n: (d?.n ?? 0) + 1 }));
        const right = e.button === 2 || rightNext;
        setRightNext(false);
        gesture.down({ x: at.x, y: at.y, cx: e.clientX, cy: e.clientY }, right);
      }}
      onPointerMove={(e) => gesture.move(e.clientX, e.clientY)}
      onPointerUp={(e) => {
        e.stopPropagation();
        gesture.up();
      }}
      onPointerCancel={() => gesture.cancel()}
      onLostPointerCapture={() => gesture.cancel()}
      onContextMenu={(e) => e.preventDefault()}
      onWheel={(e) => e.stopPropagation()}
    >
      {dot && <span key={dot.n} className="canvas-handoff-dot" style={{ left: dot.x, top: dot.y }} />}
      {holding && <span className="canvas-handoff-holding" style={dot ? { left: dot.x, top: dot.y } : undefined} />}
      <form
        className="canvas-handoff-keys"
        onPointerDown={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (text) void send({ kind: "type", text }).then((ok) => ok && setText(""));
        }}
      >
        <input value={text} maxLength={64} placeholder="Type into the session" aria-label="Text to type into the session" autoComplete="off" onChange={(e) => setText(e.target.value)} />
        <button type="submit" disabled={!text}>Type</button>
        {HANDOFF_KEYS.map(([label, keys]) => <button type="button" key={keys} onClick={() => void send({ kind: "key", keys })}>{label}</button>)}
        <button type="button" aria-pressed={rightNext} className={rightNext ? "on" : ""} title="Make the next tap a right click" onClick={() => setRightNext((r) => !r)}>Right</button>
        {note && <span className="canvas-handoff-status">{note}</span>}
      </form>
    </div>
  );
}

/**
 * A session VM's screen, as a picture and nothing else: the image takes no pointer (styles.css), so a press pans the canvas as
 * on an image window. Only HandoffOverlay, laid over it while the operator has control, sends anything. It has no sound, so the mic
 * doesn't matter to it.
 *
 * An <img> says when its first frame arrives and nothing after that, not even when the stream ends, so the status route is
 * what tells a dead stream from a screen that isn't changing. Nothing is left streaming while the page is hidden or the window
 * is fully off screen, since HQ would be capturing for nobody.
 */
function DesktopWindow({ session, title, onLive }: { session: string; title?: string; onLive: (live: boolean) => void }) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [phase, setPhase] = useState<"waiting" | "live" | keyof typeof DESKTOP_NOTES>("waiting");
  useEffect(() => onLive(phase === "live"), [phase]);
  useEffect(() => {
    const img = imgRef.current!;
    const url = `/api/canvas/desktop/${encodeURIComponent(session)}`;
    let token = "", onScreen = false, misses = 0, delay = DESKTOP_RETRY_MIN_MS, over = false;
    let retry: ReturnType<typeof setTimeout> | undefined, poll: ReturnType<typeof setInterval> | undefined, leaving: ReturnType<typeof setTimeout> | undefined;
    const wanted = () => !over && onScreen && !document.hidden;
    /** Taking the source away is what ends the request: an image removed from the page can keep its connection open. */
    const drop = () => {
      clearInterval(poll);
      img.onload = img.onerror = null;
      img.removeAttribute("src");
      if (token) releaseDesktopStream();
      token = "";
      desktopStreamWaiters.delete(attach);
      setPhase((p) => (p === "live" ? "waiting" : p));
    };
    const later = () => {
      clearTimeout(retry);
      retry = setTimeout(attach, delay);
      delay = Math.min(delay * 2, DESKTOP_RETRY_MAX_MS);
    };
    const shown = () => {
      delay = DESKTOP_RETRY_MIN_MS;
      setPhase("live");
    };
    const status = () => fetch(`${url}/status?v=${token}`, { cache: "no-store" }).then((r) => (r.ok ? (r.json() as Promise<{ state: string; attached: boolean }>) : null), () => null);
    const say = (state?: string) => setPhase((p) => (state === "gone" ? "ended" : state === "unavailable" ? "unavailable" : p === "ended" || p === "unavailable" ? p : "waiting"));
    const broke = async () => {
      const mine = token;
      const s = await status();
      if (over || token !== mine) return;
      drop();
      say(s?.state);
      later();
    };
    const check = async () => {
      const mine = token;
      const s = await status();
      if (over || token !== mine) return;
      if (img.naturalWidth > 0 && s?.attached) shown();
      // twice, as the stream's own request may still be on its way the first time
      misses = s?.attached ? 0 : misses + 1;
      if (misses >= 2 || s?.state === "gone" || s?.state === "unavailable") void broke();
    };
    function attach() {
      clearTimeout(retry);
      if (token || !wanted()) return;
      if (desktopStreams >= MAX_DESKTOP_STREAMS) {
        desktopStreamWaiters.add(attach);
        return setPhase("busy");
      }
      desktopStreamWaiters.delete(attach);
      desktopStreams++;
      token = crypto.getRandomValues(new Uint32Array(2)).join("x").slice(0, 24);
      misses = 0;
      setPhase((p) => (p === "ended" || p === "unavailable" ? p : "waiting"));
      img.onload = shown;
      img.onerror = () => void broke();
      img.src = `${url}?v=${token}`;
      poll = setInterval(() => void check(), DESKTOP_POLL_MS);
    }
    const sync = () => {
      clearTimeout(leaving);
      if (wanted()) {
        delay = DESKTOP_RETRY_MIN_MS;
        return attach();
      }
      clearTimeout(retry);
      if (document.hidden || over) return drop();
      leaving = setTimeout(() => (wanted() ? undefined : drop()), DESKTOP_OFF_SCREEN_MS);
    };
    const seen = new IntersectionObserver((entries) => {
      onScreen = entries[entries.length - 1].isIntersecting;
      sync();
    });
    seen.observe(img.closest(".canvas-window") ?? img);
    document.addEventListener("visibilitychange", sync);
    return () => {
      over = true;
      seen.disconnect();
      document.removeEventListener("visibilitychange", sync);
      clearTimeout(retry);
      clearTimeout(leaving);
      drop();
    };
  }, [session]);
  return (
    <div className={`canvas-desktop ${phase}`}>
      <img ref={imgRef} alt={title ?? `The screen of session ${session}`} referrerPolicy="no-referrer" draggable={false} />
      {phase !== "live" && <p className="canvas-note">{DESKTOP_NOTES[phase]}</p>}
    </div>
  );
}

const PILOT_POLL_MS = 1000;
const PILOT_QUIET_POLL_MS = 4000;
/** This near the end counts as being at the end. */
const PILOT_AT_END_PX = 40;

/**
 * What a pilot is thinking, saying and doing (PilotLogView). It's asked for once a second while it's on screen and the page is showing,
 * with HQ's cursor, so a long log isn't sent again. A poll holds no connection, unlike a screen's stream, which a browser has few of.
 *
 * It isn't a frame, so it scrolls by the same rule as one: a tap gives it the pointer, and until then the wheel and a finger move the canvas.
 * It follows the newest line until the operator scrolls up, and offers the way back.
 */
function PilotLogWindow({ id, session, onLive }: { id: string; session: string; onLive: (live: boolean) => void }) {
  const focused = useCanvas((s) => s.focused === id);
  const [log, setLog] = useState<{ events: PilotLogEvent[]; running: boolean; gone: boolean }>({ events: [], running: false, gone: false });
  const [handoff, setHandoff] = useState<PilotHandoffView | undefined>();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [away, setAway] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const blocks = useMemo(() => pilotBlocks(log.events), [log.events]);
  const seenBlocks = useRef(0);
  const { over, noReport } = pilotLogOver(log.events, log.running, log.gone);
  useEffect(() => onLive(log.running && !over), [log.running, over]);

  useEffect(() => {
    const url = `/api/canvas/desktop/${encodeURIComponent(session)}/log`;
    let stopped = false, cursor = "", onScreen = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      let wait = PILOT_QUIET_POLL_MS;
      if (!document.hidden && onScreen) {
        const d = await fetch(cursor ? `${url}?since=${encodeURIComponent(cursor)}` : url, { cache: "no-store" }).then((r) => (r.ok ? r.json() as Promise<{ events?: PilotLogEvent[]; next?: string; reset?: boolean; more?: boolean; running?: boolean; gone?: boolean; handoff?: PilotHandoffView }> : null), () => null);
        if (stopped) return;
        if (d && Array.isArray(d.events)) {
          cursor = d.next ?? "";
          const events = d.events, running = !!d.running, gone = !!d.gone;
          setLog((was) => {
            // a capture only remembers that a session has gone for a moment, so here it stands until the next run. A log taken away keeps what's shown
            const stillGone = gone || (was.gone && !running);
            const replace = d.reset && (events.length > 0 || cursor !== "");
            if (!replace && !events.length && was.running === running && was.gone === stillGone) return was;
            return { events: replace ? events : events.length ? [...was.events, ...events].slice(-PILOT_LOG_KEEP) : was.events, running, gone: stillGone };
          });
          setHandoff((was) => (JSON.stringify(was) === JSON.stringify(d.handoff) ? was : d.handoff));
          wait = d.more ? 0 : running ? PILOT_POLL_MS : PILOT_QUIET_POLL_MS;
        }
      } else {
        wait = PILOT_POLL_MS;
      }
      timer = setTimeout(() => void ask(), wait);
    };
    void ask();
    const seen = new IntersectionObserver((entries) => {
      onScreen = entries[entries.length - 1].isIntersecting;
    });
    seen.observe(scroller.current!.closest(".canvas-window") ?? scroller.current!);
    return () => {
      stopped = true;
      clearTimeout(timer);
      seen.disconnect();
    };
  }, [session]);

  const settle = () => {
    const el = scroller.current;
    if (!el) return;
    if (following.current) {
      el.scrollTop = el.scrollHeight;
      seenBlocks.current = blocks.length;
    }
    setOverflows(el.scrollHeight > el.clientHeight + 1);
  };
  useLayoutEffect(settle, [blocks]);
  useEffect(() => {
    const watch = new ResizeObserver(settle);
    watch.observe(scroller.current!);
    watch.observe(content.current!);
    return () => watch.disconnect();
  }, [blocks]);
  const onScroll = () => {
    const el = scroller.current!;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < PILOT_AT_END_PX;
    following.current = atEnd;
    setAway(!atEnd);
    if (atEnd) seenBlocks.current = blocks.length;
  };
  const jump = () => {
    following.current = true;
    setAway(false);
    settle();
  };
  const fresh = away ? Math.max(0, blocks.length - seenBlocks.current) : 0;
  return (
    <div className="canvas-pilotlog">
      {handoff?.state === "needed" && (
        <p className="pilotlog-handoff" role="status">
          Human check needed{handoff.control ? ": your taps on the screen go to the session" : ": take control on the session's screen, or open it on the PC"}. The pilot is waiting{handoff.until ? ` (${minutesLeft(handoff.until)} left)` : ""}.
        </p>
      )}
      <div ref={scroller} className="pilotlog-scroll" onScroll={onScroll}>
        <div ref={content} className="pilotlog-content">
          <PilotLogView blocks={blocks} over={over} noReport={noReport} empty={!log.events.length} />
        </div>
      </div>
      {away && <button className="pilotlog-jump" onPointerDown={stopPointer} onClick={jump}>Jump to latest{fresh ? ` (${fresh} new)` : ""}</button>}
      {!away && !focused && overflows && <span className="pilotlog-tap">Tap to scroll</span>}
    </div>
  );
}

/** The library is big, so it's fetched only for a canvas that has a diagram, and only once. It goes inside the frame: a diagram runs no more trusted than any other window. */
let mermaidLibrary: Promise<string> | undefined;
const loadMermaid = () => (mermaidLibrary ??= import("mermaid/dist/mermaid.min.js?raw").then((m) => m.default as string));

/** A diagram fills its window, but below this scale its words can't be read, so it stays this size and the window scrolls. */
const MERMAID_LEAST_SCALE = 0.6;
const mermaidPage = (library: string, code: string) =>
  `<style>html,body{height:100%}body{background:#0a1220}#out{height:100%;overflow:auto;padding:12px;box-sizing:border-box;display:flex}#out svg{display:block;margin:auto;flex:none}#out pre{margin:0;white-space:pre-wrap;color:#ffb547;font:12px/1.5 monospace}</style><div id="out"></div>` +
  `<script>${library.replace(/<\/script/gi, "<\\/script")}</script>` +
  `<script>(async()=>{const o=document.getElementById("out");try{mermaid.initialize({startOnLoad:false,theme:"dark",securityLevel:"strict",suppressErrorRendering:true});const{svg}=await mermaid.render("diagram",${JSON.stringify(code).replace(/</g, "\\u003c")});o.innerHTML=svg;const d=o.querySelector("svg"),[,,w,h]=d.getAttribute("viewBox").split(" ").map(Number);d.style.maxWidth="none";const fit=()=>{const k=Math.max(${MERMAID_LEAST_SCALE},Math.min((o.clientWidth-24)/w,(o.clientHeight-24)/h));d.setAttribute("width",w*k);d.setAttribute("height",h*k)};new ResizeObserver(fit).observe(o);fit()}catch(e){const p=document.createElement("pre");p.textContent="This diagram has a mistake.\\n\\n"+((e&&e.message)||e);o.replaceChildren(p)}})()</script>`;

function MermaidWindow({ w }: { w: Extract<CanvasWindow, { type: "mermaid" }> }) {
  const canvas = useCanvas((s) => s.manifest?.id ?? "");
  const [library, setLibrary] = useState<string>();
  const [why, setWhy] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    loadMermaid().then((l) => live && setLibrary(l), () => live && (setFailed(true), (mermaidLibrary = undefined)));
    return () => void (live = false);
  }, [failed]);
  const html = useMemo(() => (library ? mermaidPage(library, w.code) : ""), [library, w.code]);
  if (failed) return <button className="canvas-run" onClick={() => setFailed(false)}>The diagram drawer didn't load. Tap to try again.</button>;
  if (why) return <button className="canvas-run" onClick={() => setWhy("")}>{why} Tap to draw it again.</button>;
  if (!html) return <p className="canvas-note">Drawing…</p>;
  return <HtmlFrame html={html} title={w.title} runKey={`${canvas}/${w.id}/${w.rev}`} onStop={setWhy} />;
}

function HtmlFrame({ html, title, runKey, onStop }: { html: string; title?: string; runKey: string; onStop: (reason: string) => void }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const loads = useRef(0);
  const nonce = useMemo(() => crypto.getRandomValues(new Uint32Array(4)).join("-"), []);
  const doc = useMemo(() => canvasFrameDoc(html, nonce), [html, nonce]);
  const [src, setSrc] = useState<string>();
  // A blob: URL, not srcdoc: on Android, Chromium gives a sandboxed frame its own process only if its URL is on an isolated
  // site, and about:srcdoc is on none. HQ's COOP header (api.ts) isolates its site, so a loop here can't stop this page. Where
  // that isolation is missing, it still can, so the record of what's running goes down first: a frozen page can't write one
  useEffect(() => {
    const done = markFrameRunning(runKey);
    const url = URL.createObjectURL(new Blob([doc], { type: "text/html" }));
    setSrc(url);
    return () => (done(), URL.revokeObjectURL(url));
  }, [doc, runKey]);
  useEffect(() => {
    const me = { beat: Date.now(), beaten: false, stop: () => onStop("It stopped responding, so it was removed.") };
    const key = {};
    running.set(key, me);
    let tick = me.beat;
    // the only message accepted: exactly {ready: this frame's nonce}, from this frame. It moves a clock and nothing else
    const onMessage = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow || !e.data || typeof e.data !== "object") return;
      const keys = Object.keys(e.data as object);
      if (keys.length === 1 && keys[0] === "ready" && (e.data as { ready: unknown }).ready === nonce) {
        me.beat = Date.now();
        me.beaten = true;
      }
    };
    window.addEventListener("message", onMessage);
    const watch = setInterval(() => {
      const now = Date.now();
      const stalled = now - tick > PAGE_STALLED_MS || document.hidden;
      tick = now;
      // if this page stalled or was hidden, the frame's silence says nothing
      if (stalled) me.beat = now;
      else if (now - me.beat > SILENT_MS) removeSilent(now);
    }, 1000);
    return () => (running.delete(key), window.removeEventListener("message", onMessage), clearInterval(watch));
  }, [nonce]);
  if (!src) return null;
  return (
    <iframe
      ref={ref}
      className="canvas-frame"
      title={title ?? "G.A.R.T.H.-drawn window"}
      sandbox="allow-scripts"
      allow=""
      referrerPolicy="no-referrer"
      src={src}
      // a second load means it navigated away from what it was given. This limits leaks but can't close them: it fires
      // after the new page has loaded, and a navigation before the first load fires only one (the heartbeat catches that)
      onLoad={() => {
        if (++loads.current > 1) onStop("It tried to navigate away, so it was removed.");
      }}
    />
  );
}

function EmbedWindow({ w }: { w: Extract<CanvasWindow, { type: "embed" }> }) {
  const own = sameOriginEmbedPath(w.url);
  return own ? <OwnPanelWindow path={own} title={w.title} /> : <ThirdPartyEmbed w={w} />;
}

/**
 * One of HQ's own panels (the live printer at /printer), by path on HQ's own origin, so it has the login cookie. HQ
 * lets only these paths be framed, and only by this page. It's HQ's own code, so it stays loaded while the mic is live.
 */
function OwnPanelWindow({ path, title }: { path: string; title?: string }) {
  // no hint line under it: these panels are sized to fill their windows exactly
  return <iframe className="canvas-frame" title={title ?? path} src={path} sandbox={CANVAS_OWN_EMBED_SANDBOX} referrerPolicy="same-origin" />;
}

function ThirdPartyEmbed({ w }: { w: Extract<CanvasWindow, { type: "embed" }> }) {
  const micLive = useCanvas((s) => s.micLive);
  // loads straight away, at the operator's request. A third-party page can't be muted from here, and could speak the gate
  // phrase into the mic, so it's out of the page while the mic is live, and comes back by itself afterwards
  const safe = useMemo(() => {
    try {
      const u = new URL(w.url);
      return u.protocol === "https:" && u.hostname !== location.hostname;
    } catch {
      return false;
    }
  }, [w.url]);
  if (!safe) return <p className="canvas-note">This address can't be shown.</p>;
  return (
    <>
      {micLive
        ? <p className="canvas-note">Unloaded while the mic is live.</p>
        : <iframe className="canvas-frame" title={w.title ?? w.host} src={w.url} sandbox={CANVAS_EMBED_SANDBOX} allow={CANVAS_EMBED_ALLOW} referrerPolicy={CANVAS_EMBED_REFERRER} />}
      <p className="canvas-hint">
        This site may not display here.{" "}
        <a href={w.url} target="_blank" rel="noopener noreferrer" draggable={false}>Open in browser</a>
      </p>
    </>
  );
}
