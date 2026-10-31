import type { Edge, Node } from "@xyflow/react";
import type { Agent, Outpost, Snapshot, Task } from "@hq/protocol";
import { buildClouds, type Cloud, type CloudLink } from "./clusters";

export type ConduitData = { kind: "link" | "cloud" | "offline"; active: boolean; trimStart?: number; trimEnd?: number };
export type ConduitEdge = Edge<ConduitData, "conduit">;
export type RelationData = { link: CloudLink; trimStart: number; trimEnd: number };
export type RelationEdge = Edge<RelationData, "relation">;

export type HqNode = Node<{ name: string; garthState: string; online: number; outpost?: Outpost }, "hq">;
export type OutpostNode = Node<{ outpost: Outpost; active: number }, "outpost">;
export type AgentNode = Node<{ agent: Agent }, "agent">;
export type CloudNode = Node<{ cloud: Cloud; r: number; open: boolean }, "cloud">;
export type AnyNode = HqNode | OutpostNode | AgentNode | CloudNode;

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
export const cloudRadius = (n: number, open: boolean) => (open ? 150 + 55 * Math.sqrt(n) : 58 + 16 * Math.sqrt(n));

/**
 * HQ in the centre, outposts on a ring, tasks gathered into clouds of related work on a ring outside them.
 * Each cloud is linked to the machines its tasks ran on, and to the clouds it relates to.
 */
export function layout(s: Snapshot, openCloud: string | null): { nodes: AnyNode[]; edges: Array<ConduitEdge | RelationEdge> } {
  const nodes: AnyNode[] = [];
  const edges: Array<ConduitEdge | RelationEdge> = [];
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
  const { clouds, between } = buildClouds(s.tasks);
  const order = chain(clouds, between);
  const radius = new Map(order.map((c) => [c.id, cloudRadius(c.tasks.length, c.id === openCloud)]));
  const at = ring(order.map((c) => ({ id: c.id, r: radius.get(c.id)! })), n ? RING_OUTPOSTS : RING_HQ);
  const remoteIds = new Set(remote.map((o) => o.id));
  for (const c of order) {
    const r = radius.get(c.id)!;
    const open = c.id === openCloud;
    nodes.push({ id: CLOUD_NODE + c.id, type: "cloud", position: at.get(c.id)!, zIndex: open ? 1 : 0, data: { cloud: c, r, open } });
    // one line per machine the cloud's tasks ran on: from that outpost, or from the hub for HQ's own work
    const bySource = new Map<string, Task[]>();
    for (const t of c.tasks) {
      const src = remoteIds.has(t.outpostId) ? t.outpostId : "hq";
      bySource.set(src, [...(bySource.get(src) ?? []), t]);
    }
    for (const [src, ts] of bySource) {
      const o = s.outposts.find((x) => x.id === src);
      const kind = o?.status === "offline" ? "offline" : ts.every((t) => t.lane === "cloud") ? "cloud" : "link";
      edges.push(link(`${src}-${CLOUD_NODE}${c.id}`, src, CLOUD_NODE + c.id, kind, ts.some((t) => t.status === "running"), true, r));
    }
  }
  for (const l of between) {
    edges.push({
      id: `rel-${l.a}-${l.b}`, source: CLOUD_NODE + l.a, target: CLOUD_NODE + l.b, type: "relation",
      data: { link: l, trimStart: radius.get(l.a)!, trimEnd: radius.get(l.b)! },
    });
  }

  return { nodes, edges };
}

/** Order clouds around the ring so related ones sit side by side: oldest first, then each one's closest relation. */
function chain(clouds: Cloud[], between: CloudLink[]): Cloud[] {
  const left = [...clouds].sort((a, b) => a.tasks[0].createdAt - b.tasks[0].createdAt);
  const out: Cloud[] = [];
  while (left.length) {
    const last = out.at(-1);
    let pick = 0;
    if (last) {
      let best = 0;
      left.forEach((c, i) => {
        const w = between.find((l) => (l.a === last.id && l.b === c.id) || (l.b === last.id && l.a === c.id))?.weight ?? 0;
        if (w > best) (best = w), (pick = i);
      });
    }
    out.push(left.splice(pick, 1)[0]);
  }
  return out;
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
