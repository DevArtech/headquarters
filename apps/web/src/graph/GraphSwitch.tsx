import { lazy, Suspense, useState } from "react";
import { Graph } from "./Graph";
import { useGraphMode } from "./mode";

/** Loaded only once the 3D graph is turned on: with it off, none of its code or layout runs. */
const Graph3D = lazy(() => import("./Graph3D"));

/** The flat graph as it is, unless this browser has the 3D graph preview turned on (Settings → Display). */
export function GraphView() {
  const on = useGraphMode((s) => s.on3d);
  const [failed, setFailed] = useState(false); // no WebGL, or its context was lost: the flat graph instead
  if (!on || failed) return <Graph />;
  return (
    <Suspense fallback={<div className="graph" />}>
      <Graph3D onFail={() => setFailed(true)} />
    </Suspense>
  );
}
