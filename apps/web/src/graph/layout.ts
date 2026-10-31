import type { Edge, Node } from "@xyflow/react";
import { fromGarth, lineageKind, parentIdsOf, type Agent, type Outpost, type Snapshot, type Task } from "@hq/protocol";
import { buildClouds, type Cloud } from "./clusters";

/** link/cloud/offline: G.A.R.T.H. to a machine or a task; lineage: a task to one it led to (retry: after it failed). */
export type ConduitData = { kind: "link" | "cloud" | "offline" | "lineage" | "retry"; active: boolean; trimStart?: number; trimEnd?: number };
export type ConduitEdge = Edge<ConduitData, "conduit">;

export type HqNode = Node<{ name: string; garthState: string; online: number; outpost?: Outpost }, "hq">;
export type OutpostNode = Node<{ outpost: Outpost; active: number }, "outpost">;
export type AgentNode = Node<{ agent: Agent }, "agent">;
export type TaskNode = Node<{ task: Task; open: boolean; dot: number }, "task">;
/** A cloud's faint outline: `outline` is an SVG path around its points, relative to the node's centre. */
export type CloudNode = Node<{ cloud: Cloud; open: boolean; outline: string; half: number; top: number; bottom: number }, "cloud">;
export type AnyNode = HqNode | OutpostNode | AgentNode | TaskNode | CloudNode;

const R_OUTPOST = 460;
const HUB_RIM = 178; // G.A.R.T.H. core radius: conduits start at its bezel, not its centre
const R_LOCAL = 300;
const R_CLOUD = 480;
// work on the HQ machine itself fans straight out from the hub (its outpost is part of HQ, not a separate node)
const R_HQ_LOCAL = 400;
const R_HQ_CLOUD = 580;
// task clouds sit on a ring outside the hub (and outside the outposts, when there are any)
const RING_HQ = 330;
const RING_OUTPOSTS = R_OUTPOST + 170;
const RING_GAP = 70;

export const CLOUD_NODE = "cloud:";
/** A cloud's radius on the graph: it grows with its tasks, and a lot more once opened. */
export const cloudRadius = (n: number, open: boolean) => (open ? 150 + 55 * Math.sqrt(n) : 50 + 26 * Math.sqrt(n));
const DOT = { open: 6, closed: 4.5 };
const OUTLINE_PAD = { open: 46, closed: 26 };

/**
 * HQ in the centre, outposts on a ring, tasks as points on a ring outside them, gathered into faint clouds
 * of related work. Each task hangs off what made it: G.A.R.T.H., for work straight from the operator, or
 * the task it exists because of, in whichever cloud that is.
 */
export function layout(s: Snapshot, openCloud: string | null): { nodes: AnyNode[]; edges: ConduitEdge[] } {
  const nodes: AnyNode[] = [];
  const edges: ConduitEdge[] = [];
  // lines to other devices start at the core's rim; task lines run all the way into G.A.R.T.H.'s centre
  const link = (id: string, source: string, target: string, kind: ConduitData["kind"], active: boolean, toCenter = false, trimEnd = 0): ConduitEdge => ({
    id, source, target, type: "conduit", data: { kind, active, trimStart: source === "hq" && !toCenter ? HUB_RIM : 0, trimEnd },
  });

  // the HQ machine's own outpost is part of HQ: no separate node, its work hangs off the hub
  const home = s.outposts.find((o) => o.embedded);
  nodes.push({
    id: "hq", type: "hq", position: { x: 0, y: 0 },
    data: { name: s.hq.name, garthState: s.garth.state, online: s.outposts.filter((o) => o.status === "online").length, outpost: home },
  });

  // any outpost running on the HQ machine (e.g. a standalone one started alongside HQ) is part of HQ too
  const onHq = (o: Outpost) => o.embedded || (!!home && o.hostname === home.hostname);
  const remote = s.outposts.filter((o) => !onHq(o)).sort((a, b) => a.name.localeCompare(b.name));
  const n = remote.length;

  /** Sessions an outpost reports that no task started, fanned out from (cx, cy) along `angle`. */
  function sessions(o: Outpost, from: string, angle: number, cx: number, cy: number, rLocal: number, rCloud: number) {
    const orphans = s.agents.filter((a) => a.outpostId === o.id && (!a.taskId || !s.tasks.some((t) => t.id === a.taskId)));
    fan(orphans.filter((a) => a.lane === "local"), rLocal);
    fan(orphans.filter((a) => a.lane === "cloud"), rCloud);

    function fan(items: Agent[], r: number) {
      // keep ~210px of arc between siblings; overflow onto outer rows
      const perRow = Math.max(1, Math.floor((Math.PI * 0.9 * r) / 210) + 1);
      items.forEach((it, j) => {
        const row = Math.floor(j / perRow);
        const col = j % perRow;
        const count = Math.min(perRow, items.length - row * perRow);
        const rr = r + row * 120;
        const step = 210 / rr;
        const a = angle + (count === 1 ? 0 : (col - (count - 1) / 2) * step);
        nodes.push({ id: it.id, type: "agent", position: { x: cx + Math.cos(a) * rr, y: cy + Math.sin(a) * rr }, data: { agent: it } });
        edges.push(link(`${from}-${it.id}`, from, it.id, it.lane === "cloud" ? "cloud" : "link", it.status === "running", true));
      });
    }
  }

  remote.forEach((o, i) => {
    const angle = (i / Math.max(n, 1)) * Math.PI * 2;
    const ox = Math.cos(angle) * R_OUTPOST;
    const oy = Math.sin(angle) * R_OUTPOST;
    sessions(o, o.id, angle, ox, oy, R_LOCAL, R_CLOUD);
    const active = s.tasks.filter((t) => t.outpostId === o.id && isActive(t)).length;
    nodes.push({ id: o.id, type: "outpost", position: { x: ox, y: oy }, data: { outpost: o, active } });
    edges.push(link(`hq-${o.id}`, "hq", o.id, o.status === "online" ? "link" : "offline", active > 0));
  });

  // HQ's own sessions go in the widest gap between remote outposts (opposite the only one, or rightward if none)
  for (const o of s.outposts.filter(onHq)) sessions(o, "hq", n ? Math.PI / n : 0, 0, 0, R_HQ_LOCAL, R_HQ_CLOUD);

  // ── task clouds ──
  const clouds = chain(buildClouds(s.tasks), s.tasks);
  const radius = new Map(clouds.map((c) => [c.id, cloudRadius(c.tasks.length, c.id === openCloud)]));
  const at = ring(clouds.map((c) => ({ id: c.id, r: radius.get(c.id)! })), n ? RING_OUTPOSTS : RING_HQ);
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  for (const c of clouds) {
    const open = c.id === openCloud;
    const r = radius.get(c.id)!;
    const dot = open ? DOT.open : DOT.closed;
    const { x: cx, y: cy } = at.get(c.id)!;
    // the cloud's own axis points away from the hub: roots on the near side, what they led to further out
    const ux = cx / (Math.hypot(cx, cy) || 1), uy = cy / (Math.hypot(cx, cy) || 1);
    const local = c.tasks.map((t) => {
      const p = c.points.get(t.id) ?? { x: 0, y: 0 };
      return { t, x: (p.x * ux - p.y * uy) * r, y: (p.x * uy + p.y * ux) * r };
    });
    const pad = OUTLINE_PAD[open ? "open" : "closed"];
    const shape = outline(local, pad);
    nodes.push({
      id: CLOUD_NODE + c.id, type: "cloud", position: { x: cx, y: cy }, zIndex: -1, className: "cloud-wrap",
      data: { cloud: c, open, outline: shape.d, half: shape.half, top: shape.top, bottom: shape.bottom },
    });
    for (const { t, x, y } of local) {
      nodes.push({ id: t.id, type: "task", position: { x: cx + x, y: cy + y }, data: { task: t, open, dot } });
      const parents = parentIdsOf(t).flatMap((id) => byId.get(id) ?? []);
      // from each task it came from, in whichever cloud; and from G.A.R.T.H. too when the operator asked for it
      for (const parent of parents) {
        edges.push({ id: `${parent.id}-${t.id}`, source: parent.id, target: t.id, type: "conduit", data: { kind: lineageKind(parent), active: t.status === "running", trimStart: dot + 3, trimEnd: dot + 3 } });
      }
      if (fromGarth(t, parents)) edges.push(link(`hq-${t.id}`, "hq", t.id, t.lane === "cloud" ? "cloud" : "link", t.status === "running", true, dot + 3));
    }
  }

  return { nodes, edges };
}

/** Order clouds around the ring so ones whose tasks led to each other sit side by side: oldest first, then the closest kin. */
function chain(clouds: Cloud[], tasks: Task[]): Cloud[] {
  const home = new Map(clouds.flatMap((c) => c.tasks.map((t) => [t.id, c.id] as const)));
  const kin = (a: string, b: string) =>
    tasks.reduce((n, t) => n + parentIdsOf(t).filter((p) => (home.get(t.id) === a && home.get(p) === b) || (home.get(t.id) === b && home.get(p) === a)).length, 0);
  const left = [...clouds].sort((a, b) => a.tasks[0].createdAt - b.tasks[0].createdAt);
  const out: Cloud[] = [];
  while (left.length) {
    const last = out.at(-1);
    let pick = 0;
    if (last) {
      let best = 0;
      left.forEach((c, i) => {
        const w = kin(last.id, c.id);
        if (w > best) (best = w), (pick = i);
      });
    }
    out.push(left.splice(pick, 1)[0]);
  }
  return out;
}

/**
 * A soft outline around a cloud's points: the convex hull of a ring of samples around each point, so it
 * keeps `pad` clear of every point and rounds off at the ends. Relative to the cloud's centre.
 */
function outline(points: Array<{ x: number; y: number }>, pad: number) {
  const samples = points.flatMap((p) => Array.from({ length: 20 }, (_, i) => ({ x: p.x + Math.cos((i / 20) * Math.PI * 2) * pad, y: p.y + Math.sin((i / 20) * Math.PI * 2) * pad })));
  const hull = convexHull(samples);
  return {
    d: "M" + hull.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" L") + " Z",
    half: Math.ceil(Math.max(...hull.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))))) + 2,
    top: Math.min(...hull.map((p) => p.y)),
    bottom: Math.max(...hull.map((p) => p.y)),
  };
}

/** Andrew's monotone chain. */
function convexHull(pts: Array<{ x: number; y: number }>) {
  const s = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const half = (list: typeof s) => {
    const h: typeof s = [];
    for (const p of list) {
      while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop();
      h.push(p);
    }
    return h.slice(0, -1);
  };
  return [...half(s), ...half([...s].reverse())];
}

// the bottom of the screen belongs to G.A.R.T.H.'s label and the command line: clouds go round the rest,
// gathered at the upper right while there are few of them
const ARC_FROM = (130 / 180) * Math.PI;
const ARC_TO = (410 / 180) * Math.PI;
const PREFER = (320 / 180) * Math.PI;
const MAX_SPARE = 0.3;

/**
 * Place circles of radius r around the hub, each clear of the `inner` radius and of its neighbours.
 * Big circles sit further out; if they don't all fit, the whole ring moves out until they do.
 */
function ring(items: Array<{ id: string; r: number }>, inner: number): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  if (!items.length) return out;
  const arc = ARC_TO - ARC_FROM;
  let scale = 1;
  let d: number[] = [], span: number[] = [];
  for (let tries = 0; tries < 30; tries++, scale *= 1.12) {
    d = items.map((c) => inner * scale + c.r);
    span = items.map((c, i) => 2 * Math.asin(Math.min(1, (c.r + RING_GAP / 2) / d[i])));
    if (span.reduce((a, b) => a + b, 0) <= arc) break;
  }
  const used = span.reduce((a, b) => a + b, 0);
  const spare = Math.max(0, Math.min(MAX_SPARE, (arc - used) / items.length));
  const total = used + spare * items.length;
  let a = Math.max(ARC_FROM, Math.min(ARC_TO - total, PREFER - total / 2));
  items.forEach((c, i) => {
    const mid = a + (span[i] + spare) / 2;
    a += span[i] + spare;
    out.set(c.id, { x: Math.cos(mid) * d[i], y: Math.sin(mid) * d[i] });
  });
  return out;
}

const isActive = (t: Task) => t.status === "queued" || t.status === "running" || t.status === "needs_input";
