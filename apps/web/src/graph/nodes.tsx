import { Handle, Position, type NodeProps } from "@xyflow/react";
import { BRAIN_NAME, type TaskStatus } from "@hq/protocol";
import { Orb } from "../components/Orb";
import { activeChannelOf, useStore } from "../store";
import type { AgentNode, CloudNode, HqNode, OutpostNode } from "./layout";

const CENTER = { top: "50%", left: "50%", transform: "translate(-50%, -50%)" };
const handles = (
  <>
    <Handle type="target" position={Position.Top} style={CENTER} />
    <Handle type="source" position={Position.Bottom} style={CENTER} />
  </>
);

const GARTH_STATE: Record<string, string> = {
  idle: "standing by",
  thinking: "routing",
  speaking: "transmitting",
  alert: "awaiting your call",
};

const TASK_STATE: Record<TaskStatus, string> = {
  queued: "queued",
  running: "in progress",
  needs_input: "needs you",
  done: "complete",
  failed: "failed",
  cancelled: "cancelled",
};

export function HqNodeView({ data }: NodeProps<HqNode>) {
  // the voice can still be talking after generation finishes; the core follows the voice
  // the core shows the active channel; a pending decision anywhere turns it amber
  const voice = useStore((s) => s.voiceSpeaking);
  const chState = useStore((s) => activeChannelOf(s)?.state ?? "idle");
  const pending = useStore((s) => s.state?.notifications.some((n) => n.decision && !n.decision.answer) ?? false);
  const base = pending ? "alert" : chState;
  const state = voice && base !== "alert" ? "speaking" : base;
  return (
    <div className={`hub ${state}`}>
      {handles}
      <Orb state={state} size={360} />
      <div className="hub-label">
        <b>G.A.R.T.H.</b>
        <span>{GARTH_STATE[state] ?? state}</span>
        <HomeLine outpost={data.outpost} />
      </div>
    </div>
  );
}

/** The harness the active channel thinks with, on the HQ machine's status light; click to inspect the machine. */
function HomeLine({ outpost }: { outpost: HqNode["data"]["outpost"] }) {
  const select = useStore((s) => s.select);
  const connected = useStore((s) => s.connected);
  const brain = useStore((s) => activeChannelOf(s)?.brain);
  const model = useStore((s) => activeChannelOf(s)?.model);
  if (!brain) return null;
  return (
    <span
      className="nodrag nopan"
      role={outpost ? "button" : undefined}
      title={outpost ? "Inspect the Headquarters machine: files, direct dispatch" : undefined}
      style={{ cursor: outpost ? "pointer" : undefined, pointerEvents: "auto", opacity: 0.8, letterSpacing: "0.22em", marginTop: 2 }}
      onClick={(e) => {
        e.stopPropagation(); // the core itself focuses the command line
        if (outpost) select({ kind: "outpost", id: outpost.id });
      }}
    >
      <i className={`led ${outpost?.status ?? (connected ? "online" : "offline")}`} style={{ marginRight: 7, verticalAlign: 1 }} />
      {BRAIN_NAME[brain]}
      {model && ` · ${model}`}
    </span>
  );
}

export function OutpostNodeView({ data }: NodeProps<OutpostNode>) {
  const o = data.outpost;
  const load = Math.max(0.03, Math.min(1, o.load ?? 0));
  return (
    <div className={`node outpost ${o.status}`}>
      {handles}
      <div className="kind">
        <span className="glyph">⬢</span>
        {o.embedded ? "hq outpost" : "outpost"}
        <i className={`led ${o.status}`} />
      </div>
      <div className="title">{o.name.replace(".local", "")}</div>
      <div className="harness">
        {o.harnesses.filter((h) => h.available).map((h) => <span key={h.id}>{h.id}</span>)}
      </div>
      <div className="meter"><i style={{ width: `${load * 100}%` }} /></div>
    </div>
  );
}

/**
 * A cloud of related tasks. Closed, it's a small constellation: one point per task, coloured by status,
 * with the links between them. Click it open and the same constellation grows to full size with every
 * task named; click a point to inspect that task.
 */
export function CloudNodeView({ data }: NodeProps<CloudNode>) {
  const { cloud, r, open } = data;
  const selected = useStore((s) => (s.selected?.kind === "task" ? s.selected.id : null));
  const select = useStore((s) => s.select);
  const setCloud = useStore((s) => s.setCloud);
  const count = (st: TaskStatus) => cloud.tasks.filter((t) => t.status === st).length;
  const running = count("running") + count("queued");
  const waiting = count("needs_input");
  const failed = count("failed");
  const tone = waiting ? "waiting" : running ? "running" : "idle";
  const spread = r; // points live in the unit disk (radius ≤ 0.8): scale them to the cloud
  const at = (id: string) => cloud.points.get(id) ?? { x: 0, y: 0 };
  const dot = open ? 6 : Math.max(2.6, Math.min(4.2, 9 / Math.sqrt(cloud.tasks.length)));
  const stats = [
    `${cloud.tasks.length} task${cloud.tasks.length === 1 ? "" : "s"}`,
    running && `${running} running`,
    waiting && `${waiting} need${waiting === 1 ? "s" : ""} you`,
    failed && `${failed} failed`,
  ].filter(Boolean).join(" · ");
  return (
    <div className={`cloud ${tone} ${open ? "open" : ""}`} style={{ width: r * 2, height: r * 2 }} title={open ? undefined : `${cloud.name}: click to open`}>
      {handles}
      <svg viewBox={`${-r} ${-r} ${r * 2} ${r * 2}`} width={r * 2} height={r * 2}>
        <circle r={r - 1} className="cloud-rim" />
        {cloud.links.map((l) => {
          const a = at(l.a), b = at(l.b);
          return (
            <line key={`${l.a}-${l.b}`} x1={a.x * spread} y1={a.y * spread} x2={b.x * spread} y2={b.y * spread} className="cl-link" style={{ opacity: Math.min(0.9, 0.25 + l.weight * 0.35) }}>
              <title>{l.why.join(", ")}</title>
            </line>
          );
        })}
        {cloud.tasks.map((t) => {
          const p = at(t.id);
          return (
            <g
              key={t.id}
              className={`pt ${t.status} ${t.lane} ${t.id === selected ? "sel" : ""}`}
              transform={`translate(${p.x * spread} ${p.y * spread})`}
              onClick={open ? (e) => (e.stopPropagation(), select({ kind: "task", id: t.id })) : undefined}
            >
              <title>{`${t.title} — ${TASK_STATE[t.status]}`}</title>
              <circle r={Math.max(dot * 2.4, 12)} className="hit" />
              {t.status === "running" && <circle r={dot * 2.2} className="halo" />}
              <circle r={dot} className="dot" />
              {open && <text y={dot + 15}>{t.title.length > 22 ? t.title.slice(0, 21) + "…" : t.title}</text>}
            </g>
          );
        })}
      </svg>
      <div className="cloud-label">
        <b>{cloud.name}</b>
        <span>{stats}</span>
        {open && (
          <button className="nodrag nopan" onClick={(e) => (e.stopPropagation(), setCloud(null))}>close ×</button>
        )}
      </div>
    </div>
  );
}

export function AgentNodeView({ data }: NodeProps<AgentNode>) {
  const a = data.agent;
  return (
    <div className={`node task ${a.lane}`}>
      {handles}
      <div className="kind">
        <span className="glyph">{a.lane === "cloud" ? "☁" : "▣"}</span>
        {a.harness} session
        <i className={`led ${a.status}`} />
      </div>
      <div className="title">{a.title ?? a.sessionId ?? a.id}</div>
      <div className="state">{a.status}</div>
    </div>
  );
}

export const nodeTypes = { hq: HqNodeView, outpost: OutpostNodeView, agent: AgentNodeView, cloud: CloudNodeView };
