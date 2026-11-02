import type { Edge, Node } from "@xyflow/react";
import { fromGarth, lineageKind, parentIdsOf, type Agent, type Outpost, type Snapshot, type Task } from "@hq/protocol";
import { buildClouds, settled, type Cloud, type Outside } from "./clusters";
import { crosses, linesCross, obstacleOf, overlaps, type Obstacle, type Pt } from "./clearance";

/** link/cloud/offline: G.A.R.T.H. to a machine or a task (via its outpost, if remote); lineage: a task to one it led to (retry: after it failed). */
export type ConduitData = { kind: "link" | "cloud" | "offline" | "lineage" | "retry"; active: boolean; trimStart?: number; trimEnd?: number };
export type ConduitEdge = Edge<ConduitData, "conduit">;

export type HqNode = Node<{ name: string; garthState: string; online: number; outpost?: Outpost }, "hq">;
export type OutpostNode = Node<{ outpost: Outpost; active: number }, "outpost">;
export type AgentNode = Node<{ agent: Agent }, "agent">;
export type TaskNode = Node<{ task: Task; open: boolean; dot: number }, "task">;
/** A cloud's faint outline: `outline` is an SVG path around its points, relative to the node's centre. */
export type CloudNode = Node<{ cloud: Cloud; open: boolean; outline: string; half: number; top: number; bottom: number }, "cloud">;
export type AnyNode = HqNode | OutpostNode | AgentNode | TaskNode | CloudNode;

const R_OUTPOST = 340;
const R_LOCAL = 230;
const R_CLOUD = 350;
// work on the HQ machine itself fans straight out from the hub (its outpost is part of HQ, not a separate node)
const R_HQ_LOCAL = 310;
const R_HQ_CLOUD = 430;
// task clouds sit on a ring just outside the hub, in among any outposts
const RING_HQ = 225;
const RING_GAP = 50;

export const CLOUD_NODE = "cloud:";
/** A cloud's radius on the graph: it grows with its tasks, and a lot more once opened. */
export const cloudRadius = (n: number, open: boolean) => (open ? 120 + 48 * Math.sqrt(n) : 40 + 22 * Math.sqrt(n));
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
  // every line from the hub runs all the way into G.A.R.T.H.'s centre
  const link = (id: string, source: string, target: string, kind: ConduitData["kind"], active: boolean, trimEnd = 0): ConduitEdge => ({
    id, source, target, type: "conduit", data: { kind, active, trimEnd },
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
        edges.push(link(`${from}-${it.id}`, from, it.id, it.lane === "cloud" ? "cloud" : "link", it.status === "running"));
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
  const cloudById = new Map(clouds.map((c) => [c.id, c]));
  const cloudOf = new Map(clouds.flatMap((c) => c.tasks.map((t) => [t.id, c] as const)));
  const dotOf = (taskId: string) => (cloudOf.get(taskId)?.id === openCloud ? DOT.open : DOT.closed);
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  // each task hangs off every task it came from, in whichever cloud; and off G.A.R.T.H. too when the operator
  // asked for it, by way of the outpost running it when that's another machine
  const taskEdges: ConduitEdge[] = clouds.flatMap((c) => c.tasks).flatMap((t) => {
    const dot = dotOf(t.id);
    const parents = parentIdsOf(t).flatMap((id) => byId.get(id) ?? []);
    const out: ConduitEdge[] = parents.map((parent) => ({
      id: `${parent.id}-${t.id}`, source: parent.id, target: t.id, type: "conduit",
      data: { kind: lineageKind(parent), active: t.status === "running", trimStart: dot + 3, trimEnd: dot + 3 },
    }));
    const via = remote.some((o) => o.id === t.outpostId) ? t.outpostId : "hq";
    if (fromGarth(t, parents)) out.push(link(`${via}-${t.id}`, via, t.id, t.lane === "cloud" ? "cloud" : "link", t.status === "running", dot + 3));
    return out;
  });

  /** A closed cloud centred on `at`: where its points land, and its outline. */
  const shapes = new Map<string, ReturnType<typeof shape>>();
  const cloudAt = (c: Cloud, at: Pt) => {
    const key = `${c.id}@${at.x},${at.y}`;
    if (!shapes.has(key)) shapes.set(key, shape(c, at, false));
    return shapes.get(key)!;
  };
  function shape(c: Cloud, at: Pt, open: boolean) {
    const r = cloudRadius(c.tasks.length, open);
    // the cloud's own axis points away from the hub: tasks linked to it on the near side, the rest further out
    const ux = at.x / (Math.hypot(at.x, at.y) || 1), uy = at.y / (Math.hypot(at.x, at.y) || 1);
    const local = c.tasks.map((t) => {
      const p = c.points.get(t.id) ?? { x: 0, y: 0 };
      return { t, x: (p.x * ux - p.y * uy) * r, y: (p.x * uy + p.y * ux) * r };
    });
    const line = outline(local, OUTLINE_PAD[open ? "open" : "closed"]);
    const points = new Map(local.map(({ t, x, y }) => [t.id, { x: at.x + x, y: at.y + y }]));
    const obstacle: Obstacle = { id: CLOUD_NODE + c.id, x: at.x, y: at.y, pts: line.hull };
    return { local, line, points, obstacle };
  }

  // everything placed before the clouds, which their lines must keep clear of
  const fixed = new Map(nodes.map((nd) => [nd.id, nd.position]));
  const blocks = nodes.flatMap((nd) => obstacleOf(nd) ?? []);
  const fixedEdges = [...edges];
  /** The clouds a line's ends are in: lines that only reach into one cloud are untangled inside it (see clusters). */
  const cloudsOf = (e: ConduitEdge) => new Set([e.source, e.target].flatMap((id) => cloudOf.get(id)?.id ?? []));
  const inOneCloud = (l: ConduitEdge, m: ConduitEdge) => {
    const a = cloudsOf(l), b = cloudsOf(m);
    return a.size === 1 && b.size === 1 && [...a][0] === [...b][0];
  };
  const shareEnd = (l: ConduitEdge, m: ConduitEdge) => l.source === m.source || l.source === m.target || l.target === m.source || l.target === m.target;
  /**
   * How many straight lines would cross something or another line, plus how many things the cloud would sit on,
   * with cloud `id` at `at` among those placed so far. A line may run through the clouds of its own ends.
   */
  function clashes(id: string, at: Pt, placed: Map<string, Pt>): number {
    const me = cloudAt(cloudById.get(id)!, at);
    const before = [...placed].map(([cid, p]) => cloudAt(cloudById.get(cid)!, p));
    const pos = new Map(fixed);
    for (const c of [...before, me]) for (const [tid, p] of c.points) pos.set(tid, p);
    const all = [...blocks, ...before.map((c) => c.obstacle), me.obstacle];
    let n = all.filter((o) => o !== me.obstacle && overlaps(me.obstacle, o)).length;
    // it has to be able to open where it sits, too
    const big = grown(cloudById.get(id)!, at);
    const wide: Obstacle = { id: me.obstacle.id, x: big.x, y: big.y, r: extent(cloudById.get(id)!, true) };
    n += blocks.filter((o) => overlaps(wide, o)).length;
    for (const e of fixedEdges) if (crosses(pos.get(e.source)!, pos.get(e.target)!, me.obstacle)) n++;
    for (const e of taskEdges) {
      const a = pos.get(e.source), b = pos.get(e.target);
      if (!a || !b) continue; // not placed yet: counted once it is
      const own = new Set([e.source, e.target, CLOUD_NODE + cloudOf.get(e.source)?.id, CLOUD_NODE + cloudOf.get(e.target)?.id]);
      // a line this cloud just completed must clear everything; one already in place only has this cloud to clear
      const mine = me.points.has(e.source) || me.points.has(e.target);
      for (const o of mine ? all : [me.obstacle]) if (!own.has(o.id) && crosses(a, b, o)) n++;
    }
    // and no line over another: each pair counted once, when the later of them is complete
    const lines = [...fixedEdges, ...taskEdges].flatMap((e) => {
      const a = pos.get(e.source), b = pos.get(e.target);
      return a && b ? [{ e, a, b, mine: me.points.has(e.source) || me.points.has(e.target) }] : [];
    });
    for (const [i, l] of lines.entries()) {
      if (!l.mine) continue;
      for (const [j, m] of lines.entries()) {
        if ((m.mine && j <= i) || shareEnd(l.e, m.e) || inOneCloud(l.e, m.e)) continue;
        if (linesCross(l.a, l.b, m.a, m.b)) n++;
      }
    }
    return n;
  }

  // placed as if all were closed, so that opening one can't send anything flying; and only tasks coming, going or
  // being linked can move them, not every update of a task's status
  const ringKey = JSON.stringify([clouds.map((c) => c.id), taskEdges.map((e) => e.id), [...fixed]]);
  if (ringMemo?.key !== ringKey) ringMemo = { key: ringKey, at: ring(clouds.map((c) => ({ id: c.id, r: extent(c, false) })), RING_HQ, clashes) };
  const rest = ringMemo.at;

  // with the clouds in place, the lines reaching into each one can be untangled from the lines inside it
  const placedAt = new Map(fixed);
  for (const c of clouds) for (const [tid, p] of cloudAt(c, rest.get(c.id)!).points) placedAt.set(tid, p);
  for (const c of clouds) {
    const p = rest.get(c.id)!;
    const reaching = taskEdges.filter((e) => cloudOf.get(e.source) !== cloudOf.get(e.target)).flatMap((e) => {
      const here = cloudOf.get(e.target) === c ? e.target : cloudOf.get(e.source) === c ? e.source : null;
      return here ? [{ here, there: here === e.target ? e.source : e.target }] : [];
    });
    const ends = [...new Set(reaching.map((l) => l.there))];
    const lines = reaching.map((l) => [ends.indexOf(l.there), l.here] as const);
    const d = Math.hypot(p.x, p.y) || 1;
    const views: Outside[] = [false, true].map((open) => {
      const r = cloudRadius(c.tasks.length, open);
      const centre = open ? grown(c, p) : p;
      const from = ends.map((id) => {
        const q = placedAt.get(id)!;
        const dx = q.x - centre.x, dy = q.y - centre.y;
        return { x: ((dx * p.x + dy * p.y) / d) / r, y: ((dy * p.x - dx * p.y) / d) / r };
      });
      return { from, lines };
    });
    c.points = settled(c, views);
  }

  const opened = openCloud ? cloudById.get(openCloud) : undefined;
  const at = opened
    ? makeRoom(new Map(rest).set(opened.id, grown(opened, rest.get(opened.id)!)), clouds.map((c) => ({ id: c.id, reach: extent(c, c === opened) })), opened.id)
    : rest;
  for (const c of clouds) {
    const open = c.id === openCloud;
    const p = at.get(c.id)!;
    const { local, line } = shape(c, p, open);
    nodes.push({
      id: CLOUD_NODE + c.id, type: "cloud", position: p, zIndex: -1, className: "cloud-wrap",
      data: { cloud: c, open, outline: line.d, half: line.half, top: line.top, bottom: line.bottom },
    });
    for (const { t, x, y } of local) nodes.push({ id: t.id, type: "task", position: { x: p.x + x, y: p.y + y }, data: { task: t, open, dot: dotOf(t.id) } });
  }
  edges.push(...taskEdges);

  return { nodes, edges };
}

let ringMemo: { key: string; at: Map<string, Pt> } | null = null;

/** How far a cloud's outline reaches from its centre. */
function extent(c: Cloud, open: boolean) {
  const r = cloudRadius(c.tasks.length, open);
  return Math.max(...[...c.points.values()].map((p) => Math.hypot(p.x, p.y))) * r + OUTLINE_PAD[open ? "open" : "closed"];
}

/** Where a cloud at `at` is centred once open: its near edge stays put and it grows away from the hub, so it opens where it sits and clear of whatever it's linked to. */
function grown(c: Cloud, at: Pt): Pt {
  const d = Math.hypot(at.x, at.y) || 1, more = extent(c, true) - extent(c, false);
  return { x: at.x + (at.x / d) * more, y: at.y + (at.y / d) * more };
}

/**
 * An opening cloud grows where it sits, and the others turn aside around the hub until none is behind or beside it as
 * seen from there, so nothing sits on it and no line in from G.A.R.T.H. runs across it. They only move out if there's
 * no room left to turn into.
 */
function makeRoom(at: Map<string, Pt>, items: Array<{ id: string; reach: number }>, openId: string): Map<string, Pt> {
  const half = (reach: number, d: number) => Math.asin(Math.min(1, (reach + RING_GAP / 2) / d));
  const o = at.get(openId)!;
  const from = Math.atan2(o.y, o.x);
  const mine = half(items.find((c) => c.id === openId)!.reach, Math.hypot(o.x, o.y));
  const others = items.filter((c) => c.id !== openId).map((c) => {
    const p = at.get(c.id)!;
    // how far round from the open cloud, either way
    const off = ((Math.atan2(p.y, p.x) - from + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    return { ...c, off, d: Math.hypot(p.x, p.y) };
  }).sort((a, b) => Math.abs(a.off) - Math.abs(b.off));
  for (let tries = 0, scale = 1; ; tries++, scale *= 1.12) {
    const out = new Map([[openId, o]]);
    const edge = { up: mine, down: mine };
    for (const c of others) {
      const side = c.off >= 0 ? "up" : "down";
      const h = half(c.reach, c.d * scale);
      const a = Math.max(Math.abs(c.off), edge[side] + h);
      edge[side] = a + h;
      const angle = from + (side === "up" ? a : -a);
      out.set(c.id, { x: Math.cos(angle) * c.d * scale, y: Math.sin(angle) * c.d * scale });
    }
    if (edge.up + edge.down <= Math.PI * 2 || tries >= 30) return out;
  }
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
    hull,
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
const MAX_SPARE = 0.15;

// how finely to search the ring for a clear spot, and how much further out to look once one placement works
const STEP = (2 / 180) * Math.PI;
const EXTRA_TRIES = 2;

/**
 * Place circles of radius r around the hub, each clear of the `inner` radius and of its neighbours, in order.
 * Each goes to the spot nearest where it would sit next to the one before that `clashes` finds nothing in the way
 * of (no straight line through something). Big circles sit further out; if they don't all fit, or can't all be
 * placed clear, the whole ring moves out.
 */
function ring(
  items: Array<{ id: string; r: number }>,
  inner: number,
  clashes: (id: string, at: Pt, placed: Map<string, Pt>) => number,
): Map<string, Pt> {
  const arc = ARC_TO - ARC_FROM;
  let best: { placed: Map<string, Pt>; bad: number } | null = null;
  let extra = 0;
  for (let tries = 0, scale = 1; tries < 30 && items.length && extra <= EXTRA_TRIES; tries++, scale *= 1.12) {
    if (best) extra++;
    const d = items.map((c) => inner * scale + c.r);
    const span = items.map((c, i) => 2 * Math.asin(Math.min(1, (c.r + RING_GAP / 2) / d[i])));
    const used = span.reduce((a, b) => a + b, 0);
    if (used > arc) continue;
    const spare = Math.max(0, Math.min(MAX_SPARE, (arc - used) / items.length));
    const total = used + spare * items.length;
    let a = Math.max(ARC_FROM, Math.min(ARC_TO - total, PREFER - total / 2));
    const placed = new Map<string, Pt>();
    const taken: Array<{ mid: number; span: number }> = [];
    let bad = 0;
    for (const [i, c] of items.entries()) {
      const want = a + (span[i] + spare) / 2;
      let pick: { mid: number; at: Pt; n: number } | null = null;
      // search outward from where it would sit, alternating sides, for the nearest spot with nothing in the way
      for (let k = 0; k * STEP <= arc * 2; k++) {
        const mid = want + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * STEP;
        if (mid - span[i] / 2 < ARC_FROM || mid + span[i] / 2 > ARC_TO) continue;
        if (taken.some((t) => Math.abs(t.mid - mid) < (t.span + span[i]) / 2)) continue;
        const at = { x: Math.cos(mid) * d[i], y: Math.sin(mid) * d[i] };
        const n = clashes(c.id, at, placed);
        if (!pick || n < pick.n) pick = { mid, at, n };
        if (n === 0) break;
      }
      if (!pick) break;
      placed.set(c.id, pick.at);
      taken.push({ mid: pick.mid, span: span[i] });
      bad += pick.n;
      a = pick.mid + (span[i] + spare) / 2;
    }
    if (placed.size < items.length) continue;
    if (!best || bad < best.bad) best = { placed, bad };
    if (bad === 0) break;
  }
  return best?.placed ?? new Map();
}

const isActive = (t: Task) => t.status === "queued" || t.status === "running" || t.status === "needs_input" || t.status === "reconnecting";
