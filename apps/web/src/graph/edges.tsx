import type { EdgeProps } from "@xyflow/react";
import { useState, type CSSProperties } from "react";
import type { ConduitEdge } from "./layout";
import { BAND_LENGTH, useReach, type ReachHop } from "./reach";
import { conduitLine } from "./rules";

/**
 * Straight conduit between node centres. Active conduits carry pulses both ways: dispatch out, results back.
 * Any conduit carries a band of purple out along it when G.A.R.T.H. reads from something down it.
 */
export function ConduitEdgeView({ id, source, target, sourceX, sourceY, targetX, targetY, data }: EdgeProps<ConduitEdge>) {
  const reaching = useReach((s) => s.hops[id]);
  const { a: { x: x0, y: y0 }, ux, uy, run, path } = conduitLine(sourceX, sourceY, targetX, targetY, data?.trimStart ?? 0, data?.trimEnd ?? 0);
  const kind = data?.kind ?? "link";
  return (
    // the data attributes are for drift.ts, which moves this <g> with the two nodes
    <g className={`conduit ${kind} ${data?.active ? "active" : ""}`} style={data?.colour ? ({ "--xc": data.colour } as CSSProperties) : undefined} data-source={source} data-target={target} data-sx={sourceX} data-sy={sourceY} data-tx={targetX} data-ty={targetY}>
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
