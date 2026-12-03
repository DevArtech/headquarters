import { miniview } from "./miniview";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { runWords, type RunKind, type Snapshot } from "@hq/protocol";
import { Orb3D, type OrbHost } from "../components/Orb3D";
import { activeChannelOf, onGarthReach, onTaskEvent, useStore } from "../store";
import { cloudId } from "./clusters";
import { SLOP_3D_MOUSE, SLOP_3D_TOUCH, useUsagePointer } from "./UsageDetails";
import { orbUsage } from "./usage-arcs";
import { createView, type View } from "./graph3d-view";
import { useRunMemory } from "./run-memory-client";
import { SpeckDetails } from "./SpeckDetails";
import { ExpertCard } from "./ExpertCard";
import { buildSpace, layoutInput, spaceKey, type RunMemory, type Space, type SpaceCloud, type SpaceLine, type SpacePoint } from "./space";

/**
 * The 3D graph (Settings → Display → 3D graph): loaded only while that's on, in place of the flat graph. Drag to orbit,
 * wheel or pinch to zoom; click a point to fly to its cloud and name what's in it; click empty space to go back. The
 * specks round a task are its run memory: hover one for a few words, click it for the list behind it.
 */
export default function Graph3D({ onFail }: { onFail(): void }) {
  const state = useStore((s) => s.state);
  const selected = useStore((s) => s.selected);
  const select = useStore((s) => s.select);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<View | null>(null);
  const [orbHost, setOrbHost] = useState<OrbHost | null>(null);
  const fail = useRef(onFail);
  fail.current = onFail;
  const selId = selected && selected.kind !== "hq" ? selected.id : null;
  const orbState = useOrbState();
  // the orb's usage gauge: hover and click its arcs for their details, as on the flat graph's hub
  const usage = useUsagePointer({ mouse: SLOP_3D_MOUSE, touch: SLOP_3D_TOUCH });
  // each task's run memory, from HQ, only while this view is on
  const memory = useRunMemory(state);
  const memoryRef = useRef(memory);
  memoryRef.current = memory;
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [speck, setSpeck] = useState<{ taskId: string; kind: RunKind; x: number; y: number } | null>(null);
  const closeSpeck = useCallback(() => setSpeck(null), []);
  // an Expert's card, opened by clicking its orb (which also focuses it: its name, counts and tasks)
  const [expert, setExpert] = useState<string | null>(null);
  const closeExpert = useCallback(() => setExpert(null), []);

  useEffect(() => {
    const v = createView(host.current!, {
      fail: () => fail.current(),
      // a tap on a usage arc is the popup's (its click handler below opens it), not a pick
      claim: (x, y, touch) => !!orbUsage.hit?.(x, y, touch ? SLOP_3D_TOUCH : SLOP_3D_MOUSE),
      hover: (p, x, y) => {
        if (!p?.owner || !p.memory) return setTip(null);
        const count = memoryRef.current[p.owner]?.find((m) => m.kind === p.memory)?.count ?? 0;
        const r = host.current!.getBoundingClientRect();
        setTip({ text: runWords(p.memory, count), x: x - r.left, y: y - r.top });
      },
      pick: (p, garth) => {
        const { select } = useStore.getState();
        setTip(null);
        if (p?.kind === "memory" && p.owner && p.memory) {
          // a speck: the list behind it, where it was clicked
          const r = host.current!.getBoundingClientRect();
          const at = (v?.debug.project as (id: string) => { x: number; y: number } | null)(p.id);
          return setSpeck({ taskId: p.owner, kind: p.memory, x: at?.x ?? r.left + r.width / 2, y: at?.y ?? r.top + r.height / 2 });
        }
        setSpeck(null);
        setExpert(null);
        if (p?.kind === "expert" && p.expert) {
          select(null);
          v?.focus(p.cloud);
          return setExpert(p.expert);
        }
        if (!p) {
          select(null);
          // the orb itself: in close to G.A.R.T.H., ready to talk; empty space: back out to the whole graph
          if (garth) v?.closeIn(), document.getElementById("garth-input")?.focus();
          else v?.focus(null);
          return;
        }
        select({ kind: p.kind as "outpost" | "task" | "agent", id: p.id });
        v?.focus(p.cloud);
      },
    });
    if (!v) return void fail.current();
    view.current = v;
    (window as unknown as { __graph3d?: unknown }).__graph3d = v.debug;
    v.debug.usageHit = (x: number, y: number, slop = SLOP_3D_MOUSE) => orbUsage.hit?.(x, y, slop) ?? null; // for the browser checks
    v.debug.memory = () => memoryRef.current;
    setOrbHost(v.orbHost);
    // where the orb is on screen, for the canvas's corner orb to fly in from. orbAt.s is the core's diameter; a standalone
    // orb's core fills 2.42 / 2.73 of its box (Orb3D's own camera), so the box is that much bigger
    miniview.locate = () => {
      const at = v.debug.orbAt as { x: number; y: number; s: number } | null | undefined;
      const r = host.current?.getBoundingClientRect();
      return at && r ? { x: r.left + at.x, y: r.top + at.y, size: at.s / (2.42 / 2.73) } : null;
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && v.focus(null);
    window.addEventListener("keydown", onKey);
    // G.A.R.T.H. reading from a task or outpost: a pulse runs out to it (not on a hidden page, where it would only queue)
    const offReach = onGarthReach((id) => void (!document.hidden && v.reach(id)));
    // a task's run doing something (a new event, a tool call): a spike out to it, firing on into its run memory
    const offEvents = onTaskEvent((id) => void (!document.hidden && v.taskEvent(id)));
    return () => {
      offReach();
      offEvents();
      window.removeEventListener("keydown", onKey);
      setOrbHost(null);
      if (miniview.locate) miniview.locate = null;
      view.current = null;
      delete (window as unknown as { __graph3d?: unknown }).__graph3d;
      v.dispose();
    };
  }, []);

  // the layout, off the page's thread, worked out again only when the graph's structure changes (a task's memory
  // gaining a kind of speck included; its counts change only sizes)
  const key = useMemo(() => (state ? spaceKey(state, memory) : ""), [state, memory]);
  const latest = useRef(state);
  latest.current = state;
  useEffect(() => {
    const s = latest.current;
    if (!s) return;
    let live = true;
    layOut(s, memoryRef.current).then((r) => {
      if (!live || !view.current) return;
      view.current.debug.layoutMs = Math.round(r.ms);
      view.current.debug.layouts = ((view.current.debug.layouts as number) ?? 0) + 1;
      view.current.debug.untangle = r.untangle;
      view.current.setSpace(r.space);
      view.current.setMemory(memoryRef.current);
      const st = useStore.getState();
      if (st.state) view.current.setStatus(st.state, st.selected && st.selected.kind !== "hq" ? st.selected.id : null);
    });
    return () => void (live = false);
  }, [key]);
  useEffect(() => view.current?.setMemory(memory), [memory]);
  // G.A.R.T.H. mid-turn: it fires out from the centre for as long as it's thinking or speaking
  useEffect(() => view.current?.setGarth(orbState === "thinking" || orbState === "speaking"), [orbState, orbHost]);

  // status and selection: brightness and the revealed line only, never positions
  useEffect(() => {
    if (state) view.current?.setStatus(state, selId);
  }, [state, selId]);

  // a task picked from elsewhere (a notification, the inspector) flies to its cloud
  const selTopic = selected?.kind === "task" ? state?.tasks.find((t) => t.id === selected.id)?.topic : undefined;
  useEffect(() => {
    if (selTopic?.trim()) view.current?.focus(cloudId(selTopic));
  }, [selTopic]);

  return (
    <div
      className="graph graph3d usage-zone"
      ref={host}
      style={{ touchAction: "none" }}
      {...usage.handlers}
      // a tap that picked a task or outpost was that, not a click on an arc it happened to be near
      onClickCapture={(e) => void (!view.current?.tookTap() && usage.handlers.onClickCapture(e))}
    >
      {orbHost && <Orb3D state={orbState} host={orbHost} />}
      {usage.popup}
      {tip && !speck && (
        <div
          className="g3-tip"
          style={{
            position: "absolute", left: tip.x + 12, top: tip.y - 8, transform: "translateY(-100%)", pointerEvents: "none", whiteSpace: "nowrap",
            font: "10px var(--mono, monospace)", letterSpacing: "0.06em", color: "rgba(222,236,255,0.92)", textShadow: "0 0 6px #000, 0 0 2px #000",
          }}
        >
          {tip.text}
        </div>
      )}
      {speck && <SpeckDetails {...speck} onClose={closeSpeck} />}
      {expert && <ExpertCard id={expert} onClose={closeExpert} />}
      <button className="home" title="Back to G.A.R.T.H." onClick={() => (select(null), view.current?.closeIn())}>
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="8" cy="8" r="1.6" fill="currentColor" />
          <path d="M8 0v3M8 13v3M0 8h3M13 8h3" stroke="currentColor" strokeWidth="1.3" />
        </svg>
        G.A.R.T.H.
      </button>
    </div>
  );
}

/** The orb's state, as the flat graph's hub works it out (nodes.tsx HqNodeView). */
function useOrbState() {
  const voice = useStore((s) => s.voiceSpeaking);
  const chState = useStore((s) => activeChannelOf(s)?.state ?? "idle");
  const pending = useStore((s) => s.state?.notifications.some((n) => n.decision && !n.decision.answer) ?? false);
  const connected = useStore((s) => s.connected);
  const offline = useStore((s) => s.offline);
  const base = pending ? "alert" : chState;
  return offline ? "offline" : !connected ? "idle" : voice && base !== "alert" ? "speaking" : base;
}

type Laid = { space: Space; ms: number; untangle?: unknown };
let worker: Worker | null | undefined;
let nextId = 0;
const waiting = new Map<number, (r: Laid) => void>();

/** Lay out in a worker; if workers aren't available here, on this thread. */
function layOut(s: Snapshot, memory: RunMemory): Promise<Laid> {
  if (worker === undefined) {
    try {
      worker = new Worker(new URL("./space-worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<{ id: number; points: SpacePoint[]; lines: SpaceLine[]; clouds: SpaceCloud[]; ms: number; untangle: unknown }>) => {
        const { id, points, lines, clouds, ms, untangle } = e.data;
        waiting.get(id)?.({ space: { points, lines, clouds, index: new Map(points.map((p, i) => [p.id, i])) }, ms, untangle });
        waiting.delete(id);
      };
      worker.onerror = () => {
        worker = null; // fall back for this and every later layout
        for (const [id, done] of waiting) (waiting.delete(id), done(here(latestInput!, latestMemory)));
      };
    } catch {
      worker = null;
    }
  }
  const input = layoutInput(s);
  latestInput = input;
  latestMemory = memory;
  if (!worker) return Promise.resolve(here(input, memory));
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    worker!.postMessage({ id, snapshot: input, memory });
  });
}
let latestInput: Snapshot | null = null;
let latestMemory: RunMemory = {};
const here = (s: Snapshot, memory: RunMemory): Laid => {
  const t0 = performance.now();
  return { space: buildSpace(s, memory), ms: performance.now() - t0 };
};
