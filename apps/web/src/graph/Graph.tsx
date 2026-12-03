import { Background, BackgroundVariant, ReactFlow, useReactFlow, type Node, type NodeChange } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onGarthReach, useStore } from "../store";
import { edgeTypes } from "./edges";
import { cloudId } from "./clusters";
import { CLOUD_NODE, EXPERT_NODE, layout } from "./layout";
import { ExpertCard } from "./ExpertCard";
import { nodeTypes } from "./nodes";
import { laneOverDrawn, sendPulse } from "./reach";
import { focusLines } from "./reveal";
import { startDrift } from "./drift";

export function Graph() {
  const state = useStore((s) => s.state);
  const selected = useStore((s) => s.selected);
  const select = useStore((s) => s.select);
  const openCloud = useStore((s) => s.openCloud);
  const setCloud = useStore((s) => s.setCloud);
  const [home, setHome] = useState(0); // bumped to fly back to G.A.R.T.H.
  // an Expert's card, opened by clicking its orb: its lines to its tasks show while it's open
  const [expert, setExpert] = useState<string | null>(null);
  const closeExpert = useCallback(() => setExpert(null), []);

  const { nodes, edges } = useMemo(() => (state ? layout(state, openCloud) : { nodes: [], edges: [] }), [state, openCloud]);
  const selId = selected && selected.kind !== "hq" ? selected.id : null;
  // layout() makes new nodes for every snapshot, and React Flow hides a node it has no size for (and drops its edges) until
  // it has measured it again: so each node goes back in with the size it was last measured at
  const measured = useRef(new Map<string, { width: number; height: number }>());
  const onNodesChange = useCallback((changes: NodeChange[]) => {
    for (const c of changes) if (c.type === "dimensions" && c.dimensions) measured.current.set(c.id, c.dimensions);
  }, []);
  const withSel = useMemo(() => nodes.map((n) => ({ ...n, selected: n.id === selId, measured: measured.current.get(n.id) })), [nodes, selId]);
  const selTask = selected?.kind === "task" ? selected.id : null;
  const withLit = useMemo(() => {
    const open = new Set(nodes.filter((n) => n.type === "task" && n.data.open).map((n) => n.id));
    const xp = expert ? EXPERT_NODE + expert : null;
    const lit = focusLines(edges, { selected: xp ?? selId, selectedTask: selTask, open });
    return xp ? lit.map((e) => (e.source === xp ? { ...e, hidden: false } : e)) : lit;
  }, [nodes, edges, selId, selTask, expert]);

  // G.A.R.T.H. reading from something sends a pulse down the lanes to it (not to a hidden page, which would only queue them up)
  const latest = useRef({ nodes, edges: withLit });
  latest.current = { nodes, edges: withLit };
  useEffect(() => onGarthReach((targetId) => {
    if (document.hidden) return;
    const at = new Map(latest.current.nodes.map((n) => [n.id, n.position]));
    sendPulse(laneOverDrawn(latest.current.edges, at, targetId));
  }), []);

  const graphRef = useRef<HTMLDivElement>(null);
  useEffect(() => (graphRef.current ? startDrift(graphRef.current) : undefined), []);

  // a task picked from elsewhere (a notification) opens the cloud it lives in
  const selTopic = selected?.kind === "task" ? state?.tasks.find((t) => t.id === selected.id)?.topic : undefined;
  useEffect(() => {
    if (selTopic) setCloud(cloudId(selTopic));
  }, [selTopic, setCloud]);
  // a cloud that no longer exists can't stay open
  useEffect(() => {
    if (openCloud && state && !nodes.some((n) => n.id === CLOUD_NODE + openCloud)) setCloud(null);
  }, [openCloud, nodes, state, setCloud]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setCloud(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setCloud]);

  const onNodeClick = (_: unknown, n: Node) => {
    if (n.type === "expert") {
      const id = n.id.slice(EXPERT_NODE.length);
      select(null); // the inspector would sit where the card goes
      setExpert((x) => (x === id ? null : id));
      return;
    }
    setExpert(null);
    if (n.type === "hq") {
      select(null);
      document.getElementById("garth-input")?.focus();
    } else if (n.type === "cloud") {
      // clicking a cloud's outline opens it; clicking a point inspects that task (and opens its cloud)
      const id = n.id.slice(CLOUD_NODE.length);
      if (openCloud !== id) setCloud(id);
      select(null);
    } else select({ kind: n.type as "outpost" | "task" | "agent", id: n.id });
  };

  return (
    <div className="graph" ref={graphRef}>
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <linearGradient id="reach-band">
            <stop offset="0" stopColor="#7a2bff" stopOpacity="0" />
            <stop offset="0.65" stopColor="#a63dff" />
            <stop offset="1" stopColor="#e6c8ff" />
          </linearGradient>
        </defs>
      </svg>
      <ReactFlow
        nodes={withSel}
        edges={withLit}
        onNodesChange={onNodesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodeOrigin={[0.5, 0.5]}
        onNodeClick={onNodeClick}
        onPaneClick={() => (select(null), setCloud(null), setExpert(null))}
        nodesDraggable={false}
        nodesConnectable={false}
        minZoom={0.1}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={34} size={1} color="rgba(99,179,237,0.16)" />
        <AutoFit count={nodes.length} focus={openCloud ? CLOUD_NODE + openCloud : null} home={home} />
      </ReactFlow>
      {expert && <ExpertCard id={expert} onClose={closeExpert} />}
      <button className="home" title="Back to G.A.R.T.H." onClick={() => (setCloud(null), setHome((h) => h + 1))}>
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

/** How close the G.A.R.T.H. button, and the page as it opens, frame G.A.R.T.H. */
const HOME_ZOOM = 1;

/**
 * The page opens zoomed in on G.A.R.T.H. After that, re-frame the graph whenever nodes appear or
 * disappear, or close in on a cloud as it opens. Closing a cloud, or a bump of `home`, centres
 * G.A.R.T.H. again (the hub sits at the origin).
 */
function AutoFit({ count, focus, home }: { count: number; focus: string | null; home: number }) {
  const { fitView, setCenter } = useReactFlow();
  const lastHome = useRef(home);
  const last = useRef<{ count: number; focus: string | null } | null>(null); // null until the first nodes arrive
  useEffect(() => {
    if (last.current === null) {
      if (count === 0) return;
      last.current = { count, focus };
      setCenter(0, 0, { zoom: HOME_ZOOM });
      return;
    }
    const changed = count !== last.current.count || focus !== last.current.focus;
    const cloudClosed = last.current.focus !== null && focus === null;
    last.current = { count, focus };
    if (home !== lastHome.current || cloudClosed) {
      lastHome.current = home;
      setCenter(0, 0, { zoom: HOME_ZOOM, duration: 600 });
      return;
    }
    if (!changed) return; // an effect re-run with nothing new (e.g. StrictMode) must not undo the opening view
    // wait for the opened cloud to be measured at its new size before framing it; its name goes above it
    // and the command line covers the bottom of the screen (with G.A.R.T.H.'s label just above that, on the whole graph)
    const id = setTimeout(
      () => fitView(focus ? { nodes: [{ id: focus }], padding: { top: "90px", bottom: "170px", x: "40px" }, maxZoom: 1.4, duration: 600 } : { padding: { top: "60px", bottom: "230px", x: "60px" }, maxZoom: 1, duration: 700 }),
      80,
    );
    return () => clearTimeout(id);
  }, [count, focus, home, fitView, setCenter]);
  return null;
}
