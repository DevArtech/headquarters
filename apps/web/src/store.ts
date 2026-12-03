import { create } from "zustand";
import type { ChannelView, HqToUi, Snapshot, TaskEvent } from "@hq/protocol";
import { applyCanvasGeometry, applyCanvasPointer } from "./canvas-store";
import { handleLookRequest } from "./canvas-look-page";
import { tts } from "./tts";
import { checkSignedIn } from "./auth";
import { resendOutbox, startOutbox } from "./outbox";

export type Selection = { kind: "hq" } | { kind: "outpost"; id: string } | { kind: "task"; id: string } | { kind: "agent"; id: string } | null;

interface UiState {
  state: Snapshot | null;
  connected: boolean;
  offline: boolean; // down for longer than a page takes to come back: what the UI shows as disconnected
  streaming: string; // G.A.R.T.H. text currently being generated
  activity: string; // what G.A.R.T.H. is doing right now (tool call), if anything
  voiceSpeaking: boolean;
  voiceOn: boolean;
  activeChannelId: string | null; // the channel the operator is looking at (remembered per browser)
  selected: Selection;
  openCloud: string | null; // the cloud of tasks opened up on the graph, if any
  /** An event to show in a task's inspector (a line of the 3D graph's run memory): it scrolls there and marks it. */
  inspectAt: { taskId: string; ts: number } | null;
  inspectEvent(taskId: string, ts: number): void;
  select(s: Selection): void;
  setCloud(id: string | null): void;
  setVoice(on: boolean): void;
  setChannel(id: string): void;
}

const savedChannel = () => {
  try {
    return localStorage.getItem("garth.channel");
  } catch {
    return null;
  }
};

/** This page, so HQ can pick one open page to speak (kept across reloads of the same tab). */
export const CLIENT_ID = (() => {
  const fresh = Math.random().toString(36).slice(2, 10);
  try {
    const id = sessionStorage.getItem("garth.client") ?? fresh;
    sessionStorage.setItem("garth.client", id);
    return id;
  } catch {
    return fresh;
  }
})();

startOutbox(CLIENT_ID); // messages an earlier page couldn't deliver go out on load

/** Whether this page reads G.A.R.T.H. aloud: the one the operator last spoke from (all pages until one has). */
const speaksHere = (s: Snapshot | null) => !s?.garth.speaker || s.garth.speaker === CLIENT_ID;

/** A reply the operator talked over: the rest of it still shows, but isn't spoken. */
let interrupted = false;

/** The operator sent a new message: stop talking now, and stay quiet for the rest of any reply still being written. */
export function interruptSpeech() {
  tts.stop();
  const channel = activeChannelOf(useStore.getState());
  interrupted = !!channel?.state && channel.state !== "idle";
}

/** The active channel: the chosen one if it still exists, else General, else the most recent. */
export function activeChannelOf(s: { state: Snapshot | null; activeChannelId: string | null }): ChannelView | undefined {
  const chs = s.state?.garth.channels ?? [];
  return chs.find((c) => c.id === s.activeChannelId) ?? chs.find((c) => c.id === "general") ?? chs[0];
}

export const useStore = create<UiState>((set) => ({
  state: null,
  connected: false,
  offline: false,
  streaming: "",
  activity: "",
  voiceSpeaking: false,
  voiceOn: tts.enabled,
  activeChannelId: savedChannel(),
  selected: null,
  openCloud: null,
  inspectAt: null,
  inspectEvent: (taskId, ts) => set({ selected: { kind: "task", id: taskId }, inspectAt: { taskId, ts } }),
  select: (selected) => set({ selected }),
  setCloud: (openCloud) => set({ openCloud }),
  setChannel: (id) => {
    try {
      localStorage.setItem("garth.channel", id);
    } catch {
      /* private mode */
    }
    tts.stop();
    set({ activeChannelId: id, streaming: "", activity: "" });
  },
  setVoice: (on) => {
    tts.setEnabled(on);
    set({ voiceOn: on });
  },
}));

tts.onSpeaking((voiceSpeaking) => useStore.setState({ voiceSpeaking }));

/**
 * Settings are defaults for a page load: apply the startup channel and voice once, on the first
 * snapshot. Then G.A.R.T.H. briefs the operator in that channel on what happened while they were away.
 */
let startupApplied = false;
function applyStartup(snap: Snapshot) {
  if (startupApplied) return;
  startupApplied = true;
  useStore.getState().setVoice(snap.settings.voiceOn);
  startupChannel(snap).then(() =>
    post("/api/garth/briefing", { channelId: useStore.getState().activeChannelId, clientId: CLIENT_ID }).catch(() => {}),
  );
}

async function startupChannel({ settings, garth }: Snapshot) {
  const go = useStore.getState().setChannel;
  const pick = settings.startupChannel;
  if (pick === "last") return; // keep the channel remembered by this browser
  if (pick === "general") return go("general");
  if (pick === "new") {
    // reuse an untouched new channel rather than piling up empty ones
    const empty = garth.channels.find((c) => c.name === "New channel" && c.transcript.length === 0);
    if (empty) return go(empty.id);
    await post("/api/channels", {}).then((c: { id: string }) => go(c.id)).catch(() => {});
    return;
  }
  if (garth.channels.some((c) => c.id === pick)) go(pick);
}

/** Opening the app on a phone drops and remakes this socket as a matter of course: only a longer gap is news. */
const OFFLINE_AFTER_MS = 4000;
const RECONNECT_MS = 1500;
let offlineTimer: ReturnType<typeof setTimeout> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let socket: WebSocket | null = null;
let watchingVisibility = false;

const expectOffline = () => {
  if (offlineTimer !== undefined || document.visibilityState !== "visible") return;
  offlineTimer = setTimeout(() => useStore.setState({ offline: true }), OFFLINE_AFTER_MS);
};
/** The gap only counts while someone can see it: one that ran out in the background would greet them on return. */
const restartOfflineWait = () => {
  clearTimeout(offlineTimer);
  offlineTimer = undefined;
  if (useStore.getState().connected) return;
  useStore.setState({ offline: false });
  expectOffline();
};

/** A snapshot from HQ becomes the page's state. */
function applySnapshot(state: Snapshot) {
  applyStartup(state);
  applyCanvasPointer(state.canvas);
  useStore.setState((s) => {
    const prev = activeChannelOf(s);
    const next = activeChannelOf({ state, activeChannelId: s.activeChannelId });
    const pt = prev?.transcript ?? [];
    const nt = next?.transcript ?? [];
    // a completed G.A.R.T.H. message landed in the active channel: the stream it came from is done
    const committed = prev?.id === next?.id && nt.length > 0 && pt.at(-1)?.id !== nt.at(-1)?.id && nt.at(-1)!.role === "garth";
    const idle = next?.state === "idle";
    if (speaksHere(s.state) && !speaksHere(state)) tts.stop(); // the operator spoke from another page: it has the voice now
    else if (committed || idle) {
      // the reply they talked over has ended, so what comes next is the answer to what they just said
      if (interrupted) interrupted = false;
      else tts.flush();
    }
    return { state, streaming: committed || idle ? "" : s.streaming };
  });
}

export function connect() {
  clearTimeout(retryTimer);
  expectOffline();
  if (!watchingVisibility) {
    watchingVisibility = true;
    // back in view with the socket gone: reconnect now, not when the retry comes round
    document.addEventListener("visibilitychange", () => {
      restartOfflineWait();
      if (document.visibilityState === "visible" && socket?.readyState === WebSocket.CLOSED) connect();
    });
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  // ack=1: this page confirms each snapshot once applied, and HQ sends the next (always the latest) only then (api.ts)
  const ws = new WebSocket(`${proto}://${location.host}/ws/ui?ack=1`);
  socket = ws;
  let opened = false;
  ws.onopen = () => {
    opened = true;
    // events missed while disconnected come from the next snapshot instead
    liveEvents.since = Date.now();
    liveEvents.ts = [];
    clearTimeout(offlineTimer);
    offlineTimer = undefined;
    useStore.setState({ connected: true, offline: false });
    resendOutbox(); // HQ is back: whatever couldn't be delivered goes now
  };
  ws.onclose = () => {
    useStore.setState({ connected: false });
    expectOffline();
    if (!opened) checkSignedIn(); // HQ may have refused the socket for want of a login
    if (socket === ws) retryTimer = setTimeout(connect, RECONNECT_MS);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data) as HqToUi;
    if (msg.type === "snapshot") {
      try {
        applySnapshot(msg.state);
      } finally {
        // even if applying it failed: without the ack HQ sends no more, and cuts the page off after a minute
        if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ack"}');
      }
    } else if (msg.type === "garth.delta") {
      if (msg.channelId !== activeChannelOf(useStore.getState())?.id) return; // other channels speak only in their own view
      if (speaksHere(useStore.getState().state) && !interrupted) tts.feed(msg.text);
      useStore.setState((s) => ({ streaming: s.streaming + msg.text, activity: "" }));
    } else if (msg.type === "garth.activity") {
      if (msg.channelId !== activeChannelOf(useStore.getState())?.id) return;
      useStore.setState({ activity: msg.text });
    } else if (msg.type === "garth.steered") {
      // with no words on their way there's nothing to stay quiet for: the next reply is the answer to it
      const s = useStore.getState();
      if (msg.channelId === activeChannelOf(s)?.id && !s.streaming) interrupted = false;
    } else if (msg.type === "canvas") {
      applyCanvasPointer(msg.id ? { id: msg.id, rev: msg.rev } : null, msg.cleared);
    } else if (msg.type === "canvas.geometry") {
      applyCanvasGeometry(msg);
    } else if (msg.type === "canvas.look") {
      void handleLookRequest(msg);
    } else if (msg.type === "garth.reach") {
      for (const fn of reachListeners) fn(msg.targetId);
    } else if (msg.type === "outpost.beat") {
      // a heartbeat with nothing else new: just the outpost's beat and load (the orb's heartbeat flash and load)
      useStore.setState((s) =>
        s.state
          ? { state: { ...s.state, outposts: s.state.outposts.map((o) => (o.id === msg.outpostId ? { ...o, lastSeen: msg.lastSeen, ...(msg.load !== undefined ? { load: msg.load } : {}) } : o)) } }
          : {},
      );
    } else if (msg.type === "task.event") {
      liveEvents.ts.push(msg.event.ts);
      if (liveEvents.ts.length > 4000) liveEvents.ts = liveEvents.ts.filter((ts) => ts > Date.now() - LIVE_EVENTS_MS);
      for (const fn of taskEventListeners) fn(msg.taskId, msg.event);
    }
  };
}

/**
 * Times of the task events received live since this page's socket opened, for the orb's activity: snapshots
 * carry only each task's latest few events, so older ones count from the snapshot and newer ones from here.
 */
const LIVE_EVENTS_MS = 10 * 60_000;
const liveEvents = { since: Date.now(), ts: [] as number[] };
export const liveTaskEvents = (): { readonly since: number; readonly ts: readonly number[] } => liveEvents;

/** Live task events, for views holding a task's full event list (snapshots carry only the latest few). */
const taskEventListeners = new Set<(taskId: string, event: TaskEvent) => void>();
export function onTaskEvent(fn: (taskId: string, event: TaskEvent) => void): () => void {
  taskEventListeners.add(fn);
  return () => void taskEventListeners.delete(fn);
}

/** G.A.R.T.H. reading from a task or outpost, for the graph. */
const reachListeners = new Set<(targetId: string) => void>();
export function onGarthReach(fn: (targetId: string) => void): () => void {
  reachListeners.add(fn);
  return () => void reachListeners.delete(fn);
}

export async function post(path: string, body?: unknown) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(j.error ?? r.statusText);
  return j;
}
