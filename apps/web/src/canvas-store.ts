import { create } from "zustand";
import type { CanvasGeometry, CanvasManifest, CanvasPointer, CanvasWindow, HqToUi } from "@hq/protocol";
import { miniview, orbOnScreen } from "./graph/miniview";
import { stt } from "./stt";

const UNDO_MS = 10_000;
/** How often a drag tells HQ where the window is. Its last place goes at once, when the drag ends. */
const GEOMETRY_MS = 150;

export type GeometryPatch = Partial<Pick<CanvasGeometry, "x" | "y" | "width" | "height" | "z">>;

interface CanvasUi {
  manifest: CanvasManifest | null;
  /** HTML windows waiting for a tap: all of them after an Undo, and any G.A.R.T.H. marked tapToRun. */
  waiting: ReadonlySet<string>;
  /** The mic is open. Nothing that can make a sound may run: a site could speak the gate phrase into it. */
  micLive: boolean;
  undoUntil: number;
  undoLabel: string;
  problem: string;
  /** This page's own moves, over what HQ last said, until HQ has them. */
  localGeo: Record<string, GeometryPatch>;
  /** The one window whose frame takes the pointer. Every other frame lets it through, so it can't trap a pan. */
  focused: string | null;
}

export const useCanvas = create<CanvasUi>(() => ({ manifest: null, waiting: new Set(), micLive: stt.state === "listening", undoUntil: 0, undoLabel: "", problem: "", localGeo: {}, focused: null }));

export const isPhone = () => matchMedia("(max-width: 699px), (pointer: coarse)").matches;
/** Tells this page's own geometry messages from another's. */
const PAGE_ID = "p" + crypto.getRandomValues(new Uint32Array(2)).join("-");

// stt.ts sets "listening" before it asks for the mic, so frames are gone before any audio is captured
stt.onState((s) => useCanvas.setState({ micLive: s === "listening" }));
useCanvas.subscribe((s, before) => {
  // opening: note where the orb is before the graph hides, for the corner orb to fly from (off screen, it just appears)
  if (s.manifest && !before.manifest) miniview.from = orbOnScreen();
  miniview.on = !!s.manifest;
  if (s.manifest?.id === before.manifest?.id) return;
  unsent.clear();
  if (Object.keys(s.localGeo).length || s.focused) useCanvas.setState({ localGeo: {}, focused: null });
});

let pointer: CanvasPointer | null = null;
/** Set until the first pointer has arrived: a canvas present then was opened before this page loaded. */
let fetching = false;
let retry: ReturnType<typeof setTimeout> | undefined;
let undoTimer: ReturnType<typeof setTimeout> | undefined;
/** The canvas this page has cleared and is waiting for HQ to confirm, so a stale pointer doesn't bring it back. */
let clearing: string | null = null;
/** Windows this page has closed and is waiting for HQ to confirm. */
const closing = new Set<string>();
/** Moves not yet sent to HQ. */
const unsent = new Map<string, GeometryPatch>();
let sending = false;
let sendTimer: ReturnType<typeof setTimeout> | undefined;

const showUndo = (undoLabel: string) => {
  clearTimeout(undoTimer);
  useCanvas.setState({ undoUntil: Date.now() + UNDO_MS, undoLabel });
  undoTimer = setTimeout(() => useCanvas.setState({ undoUntil: 0 }), UNDO_MS);
};

const isManifest = (m: unknown): m is CanvasManifest => !!m && typeof m === "object" && typeof (m as CanvasManifest).id === "string" && Array.isArray((m as CanvasManifest).windows);

async function catchUp() {
  if (fetching || !pointer) return;
  fetching = true;
  clearTimeout(retry);
  retry = undefined;
  const want = pointer;
  try {
    const r = await fetch("/api/canvas", { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    const { canvas } = (await r.json()) as { canvas?: unknown };
    if (!isManifest(canvas)) {
      // cleared while the request was out: its own message or snapshot says so
      return;
    }
    if (canvas.id === clearing) return;
    useCanvas.setState((s) => {
      // a geometry message got here first; revs only rise for one canvas
      if (s.manifest?.id === canvas.id && canvas.rev < s.manifest.rev) return s;
      const windows = canvas.windows.filter((w) => !closing.has(w.id));
      const known = new Map(s.manifest?.id === canvas.id ? s.manifest.windows.map((w) => [w.id, w]) : []);
      const waiting = new Set(s.manifest?.id === canvas.id ? s.waiting : []);
      // windows run straight away, at the operator's request: HQ's COOP header keeps a loop from freezing the page (api.ts), and a
      // window that was running when the page froze anyway waits for a tap (isSuspect). What G.A.R.T.H. thinks risky waits too
      for (const w of windows) {
        if (w.type !== "html") continue;
        const before = known.get(w.id);
        if (before) continue;
        if (canvas.restored || w.tapToRun) waiting.add(w.id);
      }
      return { manifest: { ...canvas, windows }, waiting, problem: "" };
    });
  } catch {
    retry = setTimeout(() => void catchUp(), 3000);
  } finally {
    fetching = false;
    // it moved on while that was out. Only then: HQ always answers with its latest, so asking again gets nothing new
    if (pointer && pointer !== want && clearing !== pointer.id && retry === undefined) void catchUp();
  }
}

/** The latest word from HQ on what's up: a message, or the pointer in a snapshot. An HQ with no canvas sends neither. */
export function applyCanvasPointer(next: CanvasPointer | null | undefined, cleared = false) {
  pointer = next ?? null;
  clearTimeout(retry);
  retry = undefined;
  if (!pointer) {
    clearing = null;
    if (useCanvas.getState().manifest) useCanvas.setState({ manifest: null, waiting: new Set() });
    if (cleared) showUndo("Canvas cleared");
    return;
  }
  if (clearing && clearing !== pointer.id) clearing = null;
  const m = useCanvas.getState().manifest;
  if (m?.id === pointer.id && m.rev === pointer.rev) return;
  if (clearing === pointer.id) return;
  void catchUp();
}

/** Clear for every page. This page goes back at once; if HQ can't be reached it comes back, and says so. */
export async function clearCanvas() {
  const m = useCanvas.getState().manifest;
  if (!m) return;
  clearing = m.id;
  useCanvas.setState({ manifest: null, waiting: new Set(), problem: "" });
  try {
    const r = await fetch("/api/canvas/clear", { method: "POST" });
    if (!r.ok) throw new Error(String(r.status));
  } catch {
    clearing = null;
    useCanvas.setState({ manifest: m, problem: "Couldn't reach Headquarters, so the canvas is still up." });
  }
}

export async function undoClear() {
  clearTimeout(undoTimer);
  useCanvas.setState({ undoUntil: 0 });
  const r = await fetch("/api/canvas/undo", { method: "POST" }).then((x) => x.json() as Promise<{ more?: number }>).catch(() => null);
  if (r?.more) showUndo("Window closed");
}

/** Close one window for every page. It goes at once here, and comes back if HQ can't be reached. */
export async function closeWindow(id: string) {
  const m = useCanvas.getState().manifest;
  const gone = m?.windows.find((w) => w.id === id);
  if (!m || !gone) return;
  closing.add(id);
  unsent.delete(id);
  const without = (windows: CanvasWindow[]) => windows.filter((w) => w.id !== id);
  useCanvas.setState((s) => ({ manifest: s.manifest && { ...s.manifest, windows: without(s.manifest.windows) }, focused: s.focused === id ? null : s.focused }));
  try {
    const r = await fetch("/api/canvas/close", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ canvas: m.id, window: id }) });
    if (!r.ok) throw new Error(String(r.status));
    showUndo("Window closed");
  } catch {
    useCanvas.setState((s) => ({ manifest: s.manifest?.id === m.id ? { ...s.manifest, windows: [...without(s.manifest.windows), gone] } : s.manifest, problem: "Couldn't reach Headquarters, so that window is still up." }));
  } finally {
    closing.delete(id);
  }
}

/** Give one window the pointer, or none. Keyboard focus leaves a frame with it, so Esc works again here. */
export function focusWindow(focused: string | null) {
  if (useCanvas.getState().focused === focused) return;
  useCanvas.setState({ focused });
  if (document.activeElement?.tagName === "IFRAME") (document.activeElement as HTMLElement).blur();
}

// ── moving windows: shown here at once, told to HQ a few times a second, and never through a snapshot ──

export function moveWindow(id: string, patch: GeometryPatch) {
  useCanvas.setState((s) => ({ localGeo: { ...s.localGeo, [id]: { ...s.localGeo[id], ...patch } } }));
  unsent.set(id, { ...unsent.get(id), ...patch });
  sendTimer ??= setTimeout(() => void flushGeometry(), GEOMETRY_MS);
}

export function raiseWindow(id: string) {
  const { manifest, localGeo } = useCanvas.getState();
  if (!manifest) return;
  const zOf = (w: CanvasWindow) => localGeo[w.id]?.z ?? w.z ?? 0;
  const others = manifest.windows.filter((w) => w.id !== id).map(zOf);
  const me = manifest.windows.find((w) => w.id === id);
  if (!me || !others.length || zOf(me) > Math.max(...others)) return;
  moveWindow(id, { z: Math.max(...others) + 1 });
}

export async function flushGeometry() {
  clearTimeout(sendTimer);
  sendTimer = undefined;
  const m = useCanvas.getState().manifest;
  if (sending || !m || !unsent.size) return;
  sending = true;
  const sent = new Map(unsent);
  unsent.clear();
  try {
    const r = await fetch("/api/canvas/geometry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ canvas: m.id, from: PAGE_ID, windows: [...sent].map(([id, p]) => ({ id, ...p })) }) });
    if (!r.ok) throw new Error(String(r.status));
    useCanvas.setState((s) => {
      if (s.manifest?.id !== m.id) return s;
      const windows = s.manifest.windows.map((w) => {
        const p = sent.get(w.id);
        if (!p) return w;
        const next = { ...w, ...p };
        if (p.x !== undefined || p.width !== undefined) (next.pinned = true), delete next.auto;
        return next;
      });
      const localGeo = { ...s.localGeo };
      for (const id of sent.keys()) if (!unsent.has(id)) delete localGeo[id];
      return { manifest: { ...s.manifest, windows }, localGeo, problem: "" };
    });
  } catch {
    // it stays where the operator put it on this page, over what HQ has
    useCanvas.setState({ problem: "Couldn't save where that window is, so it may move back on a reload." });
  } finally {
    sending = false;
    if (unsent.size) sendTimer ??= setTimeout(() => void flushGeometry(), GEOMETRY_MS);
  }
}

/** Another page moved windows, or this one did and this is HQ saying so. A page that has missed something fetches instead. */
export function applyCanvasGeometry(msg: Extract<HqToUi, { type: "canvas.geometry" }>) {
  if (clearing === msg.id) return;
  pointer = { id: msg.id, rev: msg.rev };
  const m = useCanvas.getState().manifest;
  if (m?.id !== msg.id || m.rev !== msg.prev) return void catchUp();
  const moved = msg.from === PAGE_ID ? new Map<string, CanvasGeometry>() : new Map(msg.windows.map((g) => [g.id, g]));
  useCanvas.setState({
    manifest: {
      ...m, rev: msg.rev,
      windows: m.windows.map((w) => {
        const g = moved.get(w.id);
        if (!g) return w;
        const { pinned: _p, auto: _a, ...rest } = w;
        return { ...rest, ...g } as CanvasWindow;
      }),
    },
  });
}

// ── a window that froze the page: a frozen page can write nothing, so the record has to be there already ──

const RUNNING_KEY = "hq.canvas.running";
const runningNow = new Set<string>();
/** What was running when this page's predecessor stopped with no warning: it never got to say it was going. */
const suspects = (() => {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(RUNNING_KEY) ?? "[]");
    localStorage.removeItem(RUNNING_KEY);
    return new Set(Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set<string>();
  }
})();
const saveRunning = (keep: boolean) => {
  try {
    if (keep && runningNow.size) localStorage.setItem(RUNNING_KEY, JSON.stringify([...runningNow]));
    else localStorage.removeItem(RUNNING_KEY);
  } catch { /* with no storage, the tap every window waits for is still there */ }
};
export const isSuspect = (key: string) => suspects.has(key);
export const clearSuspect = (key: string) => void suspects.delete(key);

/**
 * Note that a frame is about to run, on a phone, until it stops. It stays for as long as the frame runs, rather than going at
 * its first heartbeat, as a window can start looping at any time. A page that's still responding clears it as it goes
 * away, so being hidden or closed isn't taken for a freeze; a frozen page can't, and that's the difference.
 */
export function markFrameRunning(key: string): () => void {
  if (!isPhone()) return () => {};
  runningNow.add(key);
  saveRunning(!document.hidden);
  return () => {
    runningNow.delete(key);
    saveRunning(!document.hidden);
  };
}
addEventListener("pagehide", () => saveRunning(false));
document.addEventListener("visibilitychange", () => saveRunning(!document.hidden));

// ── phone Back: a history entry of our own while a canvas is up ──

let skipPop = false;
const isOurs = () => !!(history.state as { hqCanvas?: boolean } | null)?.hqCanvas;
useCanvas.subscribe((s, before) => {
  if (s.manifest && !before.manifest && !isOurs()) history.pushState({ ...(history.state as object | null), hqCanvas: true }, "");
  if (!s.manifest && before.manifest && isOurs()) {
    skipPop = true;
    history.back();
  }
});
window.addEventListener("popstate", () => {
  if (skipPop) skipPop = false;
  else if (useCanvas.getState().manifest && !isOurs()) void clearCanvas();
});
