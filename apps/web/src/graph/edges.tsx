import { getStraightPath, type EdgeProps } from "@xyflow/react";
import { useState, type CSSProperties } from "react";
import type { ConduitEdge } from "./layout";
import { BAND_LENGTH, useReach, type ReachHop } from "./reach";

/**
 * Straight conduit between node centres. Active conduits carry pulses both ways: dispatch out, results back.
 * Any conduit carries a band of purple out along it when G.A.R.T.H. reads from something down it.
 */
export function ConduitEdgeView({ id, sourceX, sourceY, targetX, targetY, data }: EdgeProps<ConduitEdge>) {
  const reaching = useReach((s) => s.hops[id]);
  const trim = data?.trimStart ?? 0;
  const trimEnd = data?.trimEnd ?? 0;
  const len = Math.hypot(targetX - sourceX, targetY - sourceY) || 1;
  const ux = (targetX - sourceX) / len, uy = (targetY - sourceY) / len;
  const x0 = sourceX + ux * trim, y0 = sourceY + uy * trim, x1 = targetX - ux * trimEnd, y1 = targetY - uy * trimEnd;
  const [path] = getStraightPath({ sourceX: x0, sourceY: y0, targetX: x1, targetY: y1 });
  const run = Math.max(0, len - trim - trimEnd);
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
      {reaching && (
        <g transform={`translate(${x0} ${y0}) rotate(${(Math.atan2(uy, ux) * 180) / Math.PI})`}>
          {/* laid along the line and cut off at its ends, so the band only ever shows on the line itself; the same two widths as the line above */}
          <svg className="reach-lane" y={-3.5} width={run} height={7}>
            {reaching.map((h) => <ReachBand key={h.key} hop={h} run={run} />)}
          </svg>
        </g>
      )}
    </g>
  );
}

function ReachBand({ hop, run }: { hop: ReachHop; run: number }) {
  // an edge can remount while a band is on it: mounted late, it starts part-way through (negative delay) rather than over again
  const [delay] = useState(() => hop.startsAt - performance.now());
  return (
    <g className="pulse reach" style={{ "--band": `${BAND_LENGTH}px`, "--run": `${run}px`, animationDelay: `${delay}ms`, animationDuration: `${(run + BAND_LENGTH) / hop.speed}ms` } as CSSProperties}>
      <rect className="reach-glow" width={BAND_LENGTH} height={7} fill="url(#reach-band)" />
      <rect y={3} width={BAND_LENGTH} height={1} fill="url(#reach-band)" />
    </g>
  );
}

export const edgeTypes = { conduit: ConduitEdgeView };
