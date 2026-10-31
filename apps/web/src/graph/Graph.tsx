import { Background, BackgroundVariant, ReactFlow, useReactFlow, type Node } from "@xyflow/react";
import { useEffect, useMemo } from "react";
import { useStore } from "../store";
import { edgeTypes } from "./edges";
import { cloudId } from "./clusters";
import { CLOUD_NODE, layout } from "./layout";
import { nodeTypes } from "./nodes";

export function Graph() {
  const state = useStore((s) => s.state);
  const selected = useStore((s) => s.selected);
  const select = useStore((s) => s.select);
  const openCloud = useStore((s) => s.openCloud);
  const setCloud = useStore((s) => s.setCloud);

  const { nodes, edges } = useMemo(() => (state ? layout(state, openCloud) : { nodes: [], edges: [] }), [state, openCloud]);
  const selId = selected && selected.kind !== "hq" ? selected.id : null;
  const withSel = useMemo(() => nodes.map((n) => ({ ...n, selected: n.id === selId })), [nodes, selId]);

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
    <div className="graph">
      <ReactFlow
        nodes={withSel}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodeOrigin={[0.5, 0.5]}
        onNodeClick={onNodeClick}
        onPaneClick={() => (select(null), setCloud(null))}
        nodesDraggable={false}
        nodesConnectable={false}
        fitView
        fitViewOptions={{ padding: 0.28, maxZoom: 1 }}
        minZoom={0.1}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={34} size={1} color="rgba(99,179,237,0.16)" />
        <AutoFit count={nodes.length} focus={openCloud ? CLOUD_NODE + openCloud : null} />
      </ReactFlow>
    </div>
  );
}

/** Re-frame the graph whenever nodes appear or disappear, or close in on a cloud as it opens. */
function AutoFit({ count, focus }: { count: number; focus: string | null }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    // wait for the opened cloud to be measured at its new size before framing it; its name goes above it
    // and the command line covers the bottom of the screen
    const id = setTimeout(
      () => fitView(focus ? { nodes: [{ id: focus }], padding: { top: "90px", bottom: "170px", x: "40px" }, maxZoom: 1.4, duration: 600 } : { padding: 0.28, maxZoom: 1, duration: 700 }),
      80,
    );
    return () => clearTimeout(id);
  }, [count, focus, fitView]);
  return null;
}
