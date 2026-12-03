import type { Edge, Node } from "@xyflow/react";
import { fromGarth, lineageKind, parentIdsOf, type Agent, type ExpertView, type Outpost, type Snapshot, type Task } from "@hq/protocol";
import { expertColour, liveTasksOf } from "./experts";
import type { Pt } from "./clearance";
import type { Cloud } from "./clusters";
import { machines, planFor, type PlacedLabel } from "./plan";

/** link/cloud/offline: G.A.R.T.H. to a machine or a task (via its outpost, if remote); lineage: a task to one it led to (retry: after it failed). */
/** expert: an Expert to a task dispatched with it, in the Expert's colour; drawn only while one of the two is picked. */
export type ConduitData = { kind: "link" | "cloud" | "offline" | "lineage" | "retry" | "expert"; active: boolean; trimStart?: number; trimEnd?: number; colour?: string };
export type ConduitEdge = Edge<ConduitData, "conduit">;

export type HqNode = Node<{ name: string; garthState: string; online: number; outpost?: Outpost }, "hq">;
/** `label`: where its name goes, relative to its centre: on the far side from G.A.R.T.H., so its own line doesn't run over it. */
export type OutpostNode = Node<{ outpost: Outpost; active: number; label?: Pt }, "outpost">;
export type AgentNode = Node<{ agent: Agent }, "agent">;
/** `label`: its name, where that fits clear of every line, or kept for when it's hovered or selected if it's tucked. */
export type TaskNode = Node<{ task: Task; open: boolean; dot: number; label?: PlacedLabel }, "task">;
/** A cloud's faint outline: `outline` is an SVG path around its points, relative to the node's centre. `labelAt`, the middle of its name, likewise. */
export type CloudNode = Node<{ cloud: Cloud; open: boolean; outline: string; half: number; top: number; bottom: number; labelAt?: Pt }, "cloud">;
/** An Expert: a small orb near G.A.R.T.H. `live`: tasks using it now; `glow`: 0 to 1, with its note count. */
export type ExpertNode = Node<{ expert: ExpertView; live: number; glow: number; colour: string; tilt: number }, "expert">;
export type AnyNode = HqNode | OutpostNode | AgentNode | TaskNode | CloudNode | ExpertNode;

export const CLOUD_NODE = "cloud:";
export const EXPERT_NODE = "expert:";
/** Experts sit just outside G.A.R.T.H.'s orb, inside the ring the clouds start at, across the top half. */
const EXPERT_RING = 196;
const EXPERT_ARC: [number, number] = [(205 / 180) * Math.PI, (335 / 180) * Math.PI];
const DOT = { open: 6, closed: 4.5 };

const isActive = (t: Task) => t.status === "queued" || t.status === "running" || t.status === "needs_input" || t.status === "reconnecting";

/**
 * HQ in the centre, and around it outposts and clouds of related tasks, each in a wedge of its own (see plan.ts). Each
 * task hangs off what made it: G.A.R.T.H., for work straight from the operator, or the task it exists because of, in
 * whichever cloud that is. A line that can't be drawn straight and clear comes back `hidden`, and shows only while its
 * task is selected (see reveal.ts).
 */
export function layout(s: Snapshot, openCloud: string | null): { nodes: AnyNode[]; edges: ConduitEdge[] } {
  const plan = planFor(s);
  const placed = plan.state(openCloud);
  const { home, remote, orphans } = machines(s);
  const nodes: AnyNode[] = [];
  const edges: ConduitEdge[] = [];
  const conceal = (e: ConduitEdge): ConduitEdge => (placed.hidden.has(e.id) ? { ...e, hidden: true } : e);
  const link = (id: string, source: string, target: string, kind: ConduitData["kind"], active: boolean, trimEnd = 0): ConduitEdge => conceal({
    id, source, target, type: "conduit", data: { kind, active, trimEnd },
  });

  // the HQ machine's own outpost is part of HQ: no separate node, its work hangs off the hub
  nodes.push({
    id: "hq", type: "hq", position: { x: 0, y: 0 },
    data: { name: s.hq.name, garthState: s.garth.state, online: s.outposts.filter((o) => o.status === "online").length, outpost: home },
  });

  const remoteIds = new Set(remote.map((o) => o.id));
  for (const o of remote) {
    const active = s.tasks.filter((t) => t.outpostId === o.id && isActive(t)).length;
    nodes.push({ id: o.id, type: "outpost", position: placed.at.get(o.id)!, data: { outpost: o, active, label: placed.outpostLabels.get(o.id) } });
    edges.push(link(`hq-${o.id}`, "hq", o.id, o.status === "online" ? "link" : "offline", active > 0));
  }
  for (const a of orphans) {
    const from = remoteIds.has(a.outpostId) ? a.outpostId : "hq";
    nodes.push({ id: a.id, type: "agent", position: placed.at.get(a.id)!, data: { agent: a } });
    edges.push(link(`${from}-${a.id}`, from, a.id, a.lane === "cloud" ? "cloud" : "link", a.status === "running"));
  }

  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  const tasksOf = new Map<string, Task[]>(plan.clouds.map((c) => [c.id, []]));
  for (const t of [...s.tasks].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) tasksOf.get(plan.cloudOf(t.id))!.push(t);
  for (const c of plan.clouds) {
    const open = c.id === openCloud;
    const shape = placed.clouds.get(c.id)!;
    const tasks = tasksOf.get(c.id)!;
    nodes.push({
      id: CLOUD_NODE + c.id, type: "cloud", position: shape.at, zIndex: -1, className: "cloud-wrap",
      data: { cloud: { id: c.id, name: c.name, tasks }, open, outline: shape.outline, half: shape.half, top: shape.top, bottom: shape.bottom, labelAt: shape.labelAt },
    });
    const dot = open ? DOT.open : DOT.closed;
    for (const t of tasks) nodes.push({ id: t.id, type: "task", position: placed.at.get(t.id)!, data: { task: t, open, dot, label: placed.taskLabels.get(t.id) } });
    // each task hangs off every task it came from, in whichever cloud; and off G.A.R.T.H. too when the operator
    // asked for it, by way of the outpost running it when that's another machine
    for (const t of tasks) {
      const parents = parentIdsOf(t).flatMap((id) => byId.get(id) ?? []);
      for (const parent of parents) {
        edges.push(conceal({
          id: `${parent.id}-${t.id}`, source: parent.id, target: t.id, type: "conduit",
          data: { kind: lineageKind(parent), active: t.status === "running", trimStart: dot + 3, trimEnd: dot + 3 },
        }));
      }
      const via = remoteIds.has(t.outpostId) ? t.outpostId : "hq";
      if (fromGarth(t, parents)) edges.push(link(`${via}-${t.id}`, via, t.id, t.lane === "cloud" ? "cloud" : "link", t.status === "running", dot + 3));
    }
  }
  placeExperts(s, nodes, edges);
  return { nodes, edges };
}

/**
 * Each Expert: a small orb on an arc just outside G.A.R.T.H., in the widest gap between the hub's own lines (so it never
 * sits on one), and a line to every task dispatched with it. Those lines don't follow the graph's no-crossing rules,
 * so they come hidden and show only while the Expert or the task is picked (Graph.tsx, reveal.ts).
 */
function placeExperts(s: Snapshot, nodes: AnyNode[], edges: ConduitEdge[]) {
  const experts = s.experts ?? [];
  if (!experts.length) return;
  const at = new Map(nodes.map((n) => [n.id, n.position]));
  const taken = edges.filter((e) => e.source === "hq" && !e.hidden).flatMap((e) => {
    const p = at.get(e.target);
    return p ? [Math.atan2(p.y, p.x)] : [];
  });
  const gap = (a: number, b: number) => Math.abs(((a - b + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
  const steps = 64;
  for (const e of experts) {
    let best = EXPERT_ARC[0], room = -1;
    for (let k = 0; k <= steps; k++) {
      const a = EXPERT_ARC[0] + ((EXPERT_ARC[1] - EXPERT_ARC[0]) * k) / steps;
      // the most room from every line and Expert, a little in favour of the upper left (away from the clouds' first seats)
      const r = Math.min(Math.PI, ...taken.map((t) => gap(a, t))) - k * 0.0004;
      if (r > room) (room = r), (best = a);
    }
    taken.push(best);
    const id = EXPERT_NODE + e.id;
    const colour = expertColour(e.id);
    const live = liveTasksOf(s, e.id).length;
    nodes.push({
      id, type: "expert", position: { x: Math.cos(best) * EXPERT_RING, y: Math.sin(best) * EXPERT_RING },
      data: { expert: e, live, glow: Math.min(1, Math.log2(1 + e.notes) / 8), colour, tilt: Math.round((best * 180) / Math.PI) % 90 },
    });
    for (const t of s.tasks) {
      if (t.expert !== e.id || !at.has(t.id)) continue;
      edges.push({ id: `${id}-${t.id}`, source: id, target: t.id, type: "conduit", hidden: true, data: { kind: "expert", active: false, trimStart: 11, trimEnd: 8, colour } });
    }
  }
}
