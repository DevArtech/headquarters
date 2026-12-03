import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Snapshot } from "@hq/protocol";
import { Orb3D } from "../components/Orb3D";
import { useRunMemory } from "../graph/run-memory-client";
import { spaceKey, type RunMemory, type Space, type SpaceCloud, type SpaceLine, type SpacePoint } from "../graph/space";
import { queueMessage } from "../outbox";
import { activeChannelOf, interruptSpeech, useStore } from "../store";
import { stt, type Heard, type MicState } from "../stt";
import { useXrMode } from "./mode";
import { surfaceLines, voiceLines, type Quality } from "./place";
import type { XrScene } from "./xr-scene";

type Mode = "immersive-ar" | "immersive-vr";

/**
 * The "Enter VR" button (Settings → Display → VR / mixed reality), and while a session runs, the bridge between the
 * page's live state and the headset's scene: the layout, statuses, the orb, the voice panel and the newest panel.
 * Loaded only while the toggle is on.
 */
export default function XrEntry() {
  const [support, setSupport] = useState<Mode | null | "checking">("checking");
  const [scene, setScene] = useState<XrScene | null>(null);
  const [error, setError] = useState("");
  const [micReady, setMicReady] = useState<boolean>(false);
  const [open, setOpen] = useState(false);
  const quality = useXrMode((s) => s.quality);
  const setQuality = useXrMode((s) => s.setQuality);
  const mod = useRef<Promise<typeof import("./xr-scene")> | null>(null);

  useEffect(() => {
    mod.current = import("./xr-scene"); // ready before the tap, so the session starts inside it
    mod.current.then((m) => m.xrSupport()).then(setSupport, () => setSupport(null));
    // the mic: asked for on the page, before entering, so no prompt has to appear inside the headset
    const perms = navigator.permissions?.query?.({ name: "microphone" as PermissionName });
    perms?.then((p) => {
      setMicReady(p.state === "granted");
      p.onchange = () => setMicReady(p.state === "granted");
    }, () => {});
  }, []);
  useEffect(() => void scene?.setQuality(quality), [scene, quality]);
  // the toggle turned off (or the page leaving) mid-session: end it rather than leave it running unfed
  const sceneRef = useRef<XrScene | null>(null);
  sceneRef.current = scene;
  useEffect(() => () => void sceneRef.current?.end(), []);

  const allowMic = async () => {
    setError("");
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const t of s.getTracks()) t.stop();
      setMicReady(true);
    } catch (e) {
      setError(`No microphone: ${(e as Error).message}`);
    }
  };

  const enter = async () => {
    if (!support || support === "checking" || !navigator.xr) return;
    setError("");
    // requestSession must run inside the tap: first thing, before anything else is awaited
    const init: XRSessionInit = { optionalFeatures: ["local-floor", "hand-tracking"] };
    let mode: Mode = support;
    let session: XRSession;
    try {
      session = await navigator.xr.requestSession(mode, init);
    } catch (e) {
      if (mode !== "immersive-ar") return setError(`Couldn't start VR: ${(e as Error).message}`);
      try {
        mode = "immersive-vr";
        session = await navigator.xr.requestSession(mode, init);
      } catch (e2) {
        return setError(`Couldn't start VR: ${(e2 as Error).message}`);
      }
    }
    try {
      const { startXr } = await mod.current!;
      const sc = await startXr(session, mode, { ended: () => setScene(null), talkStart, talkStop }, useXrMode.getState().quality);
      (window as unknown as { __xr?: unknown }).__xr = sc.debug;
      setScene(sc);
    } catch (e) {
      session.end().catch(() => {});
      setError(`VR failed: ${(e as Error).message}`);
    }
  };

  const label = support === "checking" ? "VR…" : !support ? "VR unavailable" : scene ? "In VR" : "Enter VR";
  const title = !support
    ? "This browser can't open a WebXR session here. On the Quest, open HQ in its browser over the tailnet's https:// address (see docs/vr.md)."
    : "Step into HQ in mixed reality";
  return (
    <div className="xr-entry" style={{ position: "absolute", top: 10, right: 56, zIndex: 26, display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
      <div style={{ display: "flex", gap: 6 }}>
        {support && support !== "checking" && !scene && !micReady && stt.available && (
          <button className="xr-btn" style={BTN} onClick={allowMic} title="Lets you talk to G.A.R.T.H. in the headset">
            Allow mic
          </button>
        )}
        <button className="xr-btn" style={{ ...BTN, opacity: support && support !== "checking" ? 1 : 0.5 }} disabled={!support || support === "checking" || !!scene} onClick={enter} title={title}>
          {label}
        </button>
        <button className="xr-btn" style={{ ...BTN, padding: "0 8px" }} onClick={() => setOpen((o) => !o)} title="VR options" aria-label="VR options">
          ⋯
        </button>
      </div>
      {open && (
        <div style={{ ...BTN, height: "auto", padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-start", maxWidth: 260, background: "rgba(4,10,20,0.92)" }}>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            Quality
            <select value={quality} onChange={(e) => setQuality(e.target.value as Quality)} style={{ background: "#060c16", color: "inherit", border: "1px solid var(--line)" }}>
              <option value="low">Low (no specks, 72 Hz)</option>
              <option value="medium">Medium (72 Hz)</option>
              <option value="high">High (90 Hz)</option>
            </select>
          </label>
          <span style={{ opacity: 0.7, lineHeight: 1.4 }}>
            {support === "immersive-ar" ? "Mixed reality (passthrough) is available." : support === "immersive-vr" ? "VR only here (no passthrough)." : "No WebXR here: needs the Quest browser over https://."}
          </span>
        </div>
      )}
      {error && <div style={{ ...BTN, height: "auto", padding: "6px 10px", color: "#ff5c7a", maxWidth: 300 }}>{error}</div>}
      {scene && <XrBridge scene={scene} quality={quality} />}
    </div>
  );
}

const BTN: CSSProperties = {
  height: 30, padding: "0 12px", font: "600 10px var(--mono, monospace)", letterSpacing: "0.16em", textTransform: "uppercase",
  color: "var(--cyan, #4fd1ff)", background: "rgba(4,10,20,0.6)", border: "1px solid var(--line, rgba(79,209,255,0.25))", cursor: "pointer",
};

// ── voice: hold to talk, through the page's own mic and STT path; replies are spoken by the page's TTS as usual ──
const sayHeard = (h: Heard | null) => {
  if (!h) return;
  interruptSpeech();
  queueMessage(h.text, h.channelId, h.id);
  stt.discard(h.id);
};
function talkStart() {
  if (!stt.available || stt.state !== "idle") return;
  const s = useStore.getState();
  const channelId = s.activeChannelId ?? activeChannelOf(s)?.id;
  stt.listen(channelId ?? undefined).then(sayHeard, () => {});
}
function talkStop() {
  if (stt.state === "listening") stt.stop();
}

/** Feeds the scene while a session runs. */
function XrBridge({ scene, quality }: { scene: XrScene; quality: Quality }) {
  const state = useStore((s) => s.state);
  const channel = useStore(activeChannelOf);
  const streaming = useStore((s) => s.streaming);
  const orbState = useOrbState();
  const memory = useRunMemory(quality === "low" ? null : state);
  const memoryRef = useRef(memory);
  memoryRef.current = memory;
  const [mic, setMic] = useState<MicState>(stt.state);
  useEffect(() => stt.onState(setMic), []);

  // the layout, off the page's thread, again whenever the graph's structure changes
  const key = useMemo(() => (state ? spaceKey(state, memory) : ""), [state, memory]);
  const latest = useRef(state);
  latest.current = state;
  const [laid, setLaid] = useState(false);
  useEffect(() => {
    const s = latest.current;
    if (!s) return;
    let live = true;
    layOut(s, memoryRef.current).then((space) => {
      if (!live) return;
      scene.setSpace(space);
      const st = useStore.getState().state;
      if (st) scene.setStatus(st);
      setLaid(true);
    });
    return () => void (live = false);
  }, [key, scene]);
  useEffect(() => void (state && scene.setStatus(state)), [state, scene]);

  // the voice panel: what was last said, and what G.A.R.T.H. is saying or said back
  const transcript = channel?.transcript ?? [];
  const lastYou = [...transcript].reverse().find((m) => m.role === "user")?.text ?? "";
  const lastGarth = [...transcript].reverse().find((m) => m.role === "garth")?.text ?? "";
  const reply = streaming || lastGarth;
  useEffect(() => scene.setVoice(voiceLines(stt.available ? mic : "off", lastYou, reply.slice(-600))), [scene, mic, lastYou, reply]);

  // G.A.R.T.H.'s newest panel: its title and first few lines (stage 1)
  const newest = channel?.surfaces?.[0];
  const boardKey = newest ? `${newest.id}:${newest.updatedAt}` : "";
  useEffect(() => scene.setBoard(surfaceLines(newest)), [scene, boardKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // the orb mounts once the layout has sized the world, so its point sizes match the room scale
  return laid ? <Orb3D state={orbState} host={scene.orbHost} /> : null;
}

/** The orb's state, as the 3D graph works it out (Graph3D.tsx useOrbState). */
function useOrbState() {
  const voice = useStore((s) => s.voiceSpeaking);
  const chState = useStore((s) => activeChannelOf(s)?.state ?? "idle");
  const pending = useStore((s) => s.state?.notifications.some((n) => n.decision && !n.decision.answer) ?? false);
  const connected = useStore((s) => s.connected);
  const offline = useStore((s) => s.offline);
  const base = pending ? "alert" : chState;
  return offline ? "offline" : !connected ? "idle" : voice && base !== "alert" ? "speaking" : base;
}

// ── layout in a worker of its own (the same worker module the 3D graph uses) ──
let worker: Worker | null | undefined;
let nextId = 0;
const waiting = new Map<number, (s: Space) => void>();
async function layOut(s: Snapshot, memory: RunMemory): Promise<Space> {
  const { layoutInput, buildSpace } = await import("../graph/space");
  const input = layoutInput(s);
  if (worker === undefined) {
    try {
      worker = new Worker(new URL("../graph/space-worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<{ id: number; points: SpacePoint[]; lines: SpaceLine[]; clouds: SpaceCloud[] }>) => {
        const { id, points, lines, clouds } = e.data;
        waiting.get(id)?.({ points, lines, clouds, index: new Map(points.map((p, i) => [p.id, i])) });
        waiting.delete(id);
      };
      worker.onerror = () => {
        worker = null;
        for (const [id, done] of waiting) (waiting.delete(id), done(buildSpace(input, memory)));
      };
    } catch {
      worker = null;
    }
  }
  if (!worker) return buildSpace(input, memory);
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    worker!.postMessage({ id, snapshot: input, memory });
  });
}
