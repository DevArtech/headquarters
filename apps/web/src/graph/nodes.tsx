import { Handle, Position, type NodeProps } from "@xyflow/react";
import { BRAIN_NAME, type TaskStatus } from "@hq/protocol";
import { Orb } from "../components/Orb";
import { activeChannelOf, useStore } from "../store";
import type { CSSProperties } from "react";
import { expertLine } from "./experts";
import type { AgentNode, CloudNode, ExpertNode, HqNode, OutpostNode, TaskNode } from "./layout";
import { useUsagePointer } from "./UsageDetails";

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
  offline: "HQ unreachable, reconnecting",
};

const TASK_STATE: Record<TaskStatus, string> = {
  queued: "queued",
  running: "in progress",
  needs_input: "needs you",
  reconnecting: "waiting for its outpost after an HQ restart",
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
  const connected = useStore((s) => s.connected);
  const offline = useStore((s) => s.offline);
  const base = pending ? "alert" : chState;
  // without HQ the channel state is only the last one heard: a turn cut off by HQ going down would show as running forever
  const state = offline ? "offline" : !connected ? "idle" : voice && base !== "alert" ? "speaking" : base;
  const usage = useUsagePointer();
  return (
    <div className={`hub ${state}`} {...usage.handlers}>
      {handles}
      <Orb state={state} size={360} />
      {usage.popup}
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
  const offline = useStore((s) => s.offline);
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
      <i className={`led ${outpost?.status ?? (offline ? "offline" : "online")}`} style={{ marginRight: 7, verticalAlign: 1 }} />
      {BRAIN_NAME[brain]}
      {model && ` · ${model}`}
    </span>
  );
}

export function OutpostNodeView({ data }: NodeProps<OutpostNode>) {
  const o = data.outpost;
  const load = Math.max(0.03, Math.min(1, o.load ?? 0));
  // refused for a mismatched HQ_TOKEN: say so, rather than look merely offline
  const rejected = o.authRejected && o.status !== "online";
  const tip = rejected
    ? `HQ is refusing this outpost: its HQ_TOKEN doesn't match HQ's` +
      (o.authRejectedAt ? ` (last tried ${new Date(o.authRejectedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})` : "") +
      `.\nFix: set HQ_TOKEN on ${o.name} to the value in HQ's .env. It retries by itself within 5 minutes; no restart needed.` +
      `\nRotating tokens? Put the old one in HQ_TOKEN_PREVIOUS on HQ until every outpost has the new one.`
    : o.usingPreviousToken
      ? "Connected with HQ_TOKEN_PREVIOUS: set this outpost's HQ_TOKEN to the current token."
      : undefined;
  const kind = o.id === "hq-phone" ? "phone" : o.embedded ? "hq outpost" : "outpost";
  const harnesses = o.harnesses.filter((h) => h.available).map((h) => h.id);
  const warning = rejected ? "token rejected" : o.usingPreviousToken ? "old token" : null;
  return (
    <div className={`op ${o.status}${rejected ? " rejected" : ""}${warning ? " warn" : ""}`} title={tip ?? `${o.name} — ${o.status}, ${Math.round((o.load ?? 0) * 100)}% load`}>
      {handles}
      <svg viewBox="-18 -18 36 36" width={36} height={36}>
        <polygon points={HEX} className="op-glow" />
        <polygon points={HEX} className="op-ring" />
        {/* the ring fills clockwise with the machine's load */}
        <polygon points={HEX} className="op-load" pathLength={1} strokeDasharray={`${load} 1`} />
      </svg>
      <i className={`led ${rejected ? "rejected" : o.status}`} />
      <div className="op-label" style={data.label && placedAt(data.label)}>
        <b>{o.name.replace(".local", "")}</b>
        <span>{warning ?? [kind, ...harnesses].join(" · ")}</span>
      </div>
    </div>
  );
}

/** A label centred at this offset from its node's centre: where the layout found it clear of every line. */
const placedAt = (p: { x: number; y: number }) => ({ left: `calc(50% + ${p.x}px)`, top: `calc(50% + ${p.y}px)`, transform: "translate(-50%, -50%)" });

/** A point-up hexagon around the centre, its outline starting at the top. */
const HEX = [0, 1, 2, 3, 4, 5].map((i) => {
  const a = ((i * 60 - 90) * Math.PI) / 180;
  return `${(Math.cos(a) * 15).toFixed(2)},${(Math.sin(a) * 15).toFixed(2)}`;
}).join(" ");

/**
 * A cloud of related tasks: just a faint outline around its points, and its name. Click it to open it up:
 * its points spread out and are named.
 */
export function CloudNodeView({ data }: NodeProps<CloudNode>) {
  const { cloud, open, outline, half, top, bottom, labelAt } = data;
  const setCloud = useStore((s) => s.setCloud);
  const count = (st: TaskStatus) => cloud.tasks.filter((t) => t.status === st).length;
  const running = count("running") + count("queued") + count("reconnecting");
  const waiting = count("needs_input");
  const failed = count("failed");
  const tone = waiting ? "waiting" : running ? "running" : "idle";
  const stats = [
    `${cloud.tasks.length} task${cloud.tasks.length === 1 ? "" : "s"}`,
    running && `${running} running`,
    waiting && `${waiting} need${waiting === 1 ? "s" : ""} you`,
    failed && `${failed} failed`,
  ].filter(Boolean).join(" · ");
  return (
    <div className={`cloud ${tone} ${open ? "open" : ""}`} style={{ width: half * 2, height: half * 2 }}>
      {handles}
      <svg viewBox={`${-half} ${-half} ${half * 2} ${half * 2}`} width={half * 2} height={half * 2}>
        <path d={outline} className="cloud-outline">{!open && <title>{`${cloud.name}: click to open`}</title>}</path>
      </svg>
      <div className="cloud-label" style={labelAt ? placedAt(labelAt) : open ? { bottom: half - top + 8 } : { top: half + bottom + 6 }}>
        <b>{cloud.name}</b>
        <span>{stats}</span>
        {open && <button className="nodrag nopan" onClick={(e) => (e.stopPropagation(), setCloud(null))}>close ×</button>}
      </div>
    </div>
  );
}

/** One task: a point coloured by its status, named once its cloud is open. */
export function TaskNodeView({ data }: NodeProps<TaskNode>) {
  const { task: t, open, dot, label } = data;
  return (
    <div className={`tp ${t.status} ${t.lane} ${open ? "open" : ""}`} style={{ width: dot * 2, height: dot * 2 }} title={`${t.title} — ${TASK_STATE[t.status]}`}>
      {handles}
      {t.status === "running" && <i className="halo" />}
      {open && <span className={label?.tucked ? "tucked" : undefined} style={label && placedAt(label)}>{label?.text ?? (t.title.length > 24 ? t.title.slice(0, 23) + "…" : t.title)}</span>}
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

/** An Expert: a small orb in its own hue, breathing while a task uses it; click it for its card. */
export function ExpertNodeView({ data }: NodeProps<ExpertNode>) {
  const { expert: e, live, glow, colour, tilt } = data;
  return (
    <div
      className={`xp ${live ? "live" : ""} ${e.state}`}
      style={{ "--c": colour, "--glow": 0.25 + 0.75 * glow, "--tilt": `${tilt}deg` } as CSSProperties}
      title={`${e.name}: ${expertLine(e, live)}`}
    >
      {handles}
      <span>{e.name.replace(/\s+expert$/i, "")}</span>
    </div>
  );
}

export const nodeTypes = { hq: HqNodeView, outpost: OutpostNodeView, agent: AgentNodeView, task: TaskNodeView, cloud: CloudNodeView, expert: ExpertNodeView };
