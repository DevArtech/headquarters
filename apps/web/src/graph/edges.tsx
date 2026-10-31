import { getStraightPath, type EdgeProps } from "@xyflow/react";
import type { ConduitEdge, RelationEdge } from "./layout";

/** Straight conduit between node centres. Active conduits carry pulses both ways: dispatch out, results back. */
export function ConduitEdgeView({ sourceX, sourceY, targetX, targetY, data }: EdgeProps<ConduitEdge>) {
  const trim = data?.trimStart ?? 0;
  const trimEnd = data?.trimEnd ?? 0;
  const len = Math.hypot(targetX - sourceX, targetY - sourceY) || 1;
  const ux = (targetX - sourceX) / len, uy = (targetY - sourceY) / len;
  const [path] = getStraightPath({ sourceX: sourceX + ux * trim, sourceY: sourceY + uy * trim, targetX: targetX - ux * trimEnd, targetY: targetY - uy * trimEnd });
  const kind = data?.kind ?? "link";
  return (
    <g className={`conduit ${kind} ${data?.active ? "active" : ""}`}>
      <path d={path} className="conduit-glow" />
      <path d={path} className="conduit-core" />
      {data?.active && (
        <>
          <g className="pulse out">
            <circle r={8} className="halo" />
            <circle r={3.2} className="dot" />
            <animateMotion dur="1.8s" repeatCount="indefinite" path={path} />
          </g>
          <g className="pulse back">
            <circle r={6} className="halo" />
            <circle r={2.2} className="dot" />
            <animateMotion dur="2.6s" repeatCount="indefinite" path={path} keyPoints="1;0" keyTimes="0;1" calcMode="linear" />
          </g>
        </>
      )}
    </g>
  );
}

/**
 * A knowledge-graph link between two clouds of related tasks: rim to rim, bowed away from the hub so it
 * doesn't run through G.A.R.T.H., heavier the more their tasks relate.
 */
export function RelationEdgeView({ sourceX, sourceY, targetX, targetY, data }: EdgeProps<RelationEdge>) {
  if (!data) return null;
  const mx = (sourceX + targetX) / 2, my = (sourceY + targetY) / 2;
  const span = Math.hypot(targetX - sourceX, targetY - sourceY) || 1;
  const out = Math.hypot(mx, my) || 1;
  const bow = span * 0.35; // control point pushed outward from the hub (the origin)
  const cx = mx + (mx / out) * bow, cy = my + (my / out) * bow;
  // start and end on each cloud's rim, heading for the control point
  const rim = (x: number, y: number, r: number) => {
    const d = Math.hypot(cx - x, cy - y) || 1;
    return [x + ((cx - x) / d) * r, y + ((cy - y) / d) * r];
  };
  const [sx, sy] = rim(sourceX, sourceY, data.trimStart);
  const [tx, ty] = rim(targetX, targetY, data.trimEnd);
  const path = `M ${sx} ${sy} Q ${cx} ${cy} ${tx} ${ty}`;
  const w = Math.min(3, 0.8 + data.link.weight * 0.5);
  return (
    <g className="relation">
      <title>{`related: ${data.link.why.join(", ")}`}</title>
      <path d={path} className="relation-glow" style={{ strokeWidth: w + 6 }} />
      <path d={path} className="relation-core" style={{ strokeWidth: w }} />
      <circle cx={sx} cy={sy} r={2.5} className="relation-end" />
      <circle cx={tx} cy={ty} r={2.5} className="relation-end" />
    </g>
  );
}

export const edgeTypes = { conduit: ConduitEdgeView, relation: RelationEdgeView };
