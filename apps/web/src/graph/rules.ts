import type { Edge, Node } from "@xyflow/react";
import { obstacleOf, type Pt } from "./clearance";
import { AMPLITUDE } from "./drift";

/**
 * The operator's rules for the graph, as a checker over its final geometry. A visible line is straight, and never
 * touches another line, a task, an outpost, G.A.R.T.H. or a label, at any instant of the drift:
 *
 * - A node's drift is two waves per axis summing to its amplitude, so it can stray amplitude×√2 on a diagonal.
 * - Every point of a straight line is a mix of its two ends, so a line strays no further than the further of them.
 * - So two things kept further apart than the sum of how far each can stray can never meet. That's the whole proof,
 *   and why the margins below are worked out per pair rather than sampled.
 */
const SQRT2 = Math.SQRT2;
/** How far a node of this type can stray from its true place, in any direction. */
export const strayOf = (type: string | undefined): number => (AMPLITUDE[type ?? ""] ?? 0) * SQRT2;

/** Visible air kept between a line and anything it passes, on top of what the drift can use up. */
export const AIR = 3;
/** ...and between two lines. */
const LINE_AIR = 2;
/** The least angle between two lines leaving one node, on top of what the drift can swing them by. */
const SPREAD = (1.5 / 180) * Math.PI;

export type Body = {
  id: string;
  kind: "hub" | "hub-label" | "outpost" | "outpost-label" | "agent" | "task" | "task-label" | "cloud" | "cloud-label";
  /** A line ending at one of these may run over this body: its own node, or for a cloud's outline, any of its tasks. */
  owners: ReadonlySet<string>;
  /** What this belongs to, for overlaps: a node and its label, or a cloud, its tasks and their labels. */
  group: string;
  stray: number;
  /** A disc of radius r around (x, y), or the convex outline pts. */
  x: number;
  y: number;
  r?: number;
  pts?: Pt[];
  box: { x0: number; y0: number; x1: number; y1: number };
};

export type Line = { id: string; source: string; target: string; a: Pt; b: Pt; strayA: number; strayB: number };
export type Scene = { bodies: Body[]; lines: Line[] };

export type Violation = {
  kind: "line-crosses-line" | "lines-overlap" | "line-over-node" | "line-over-label" | "line-through-cloud" | "overlap";
  a: string;
  b: string;
};

const none: ReadonlySet<string> = new Set();

function bodyBox(x: number, y: number, r: number | undefined, pts: Pt[] | undefined) {
  if (r !== undefined) return { x0: x - r, y0: y - r, x1: x + r, y1: y + r };
  const xs = pts!.map((p) => p.x), ys = pts!.map((p) => p.y);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

export const disc = (b: Omit<Body, "box" | "pts">): Body => ({ ...b, box: bodyBox(b.x, b.y, b.r, undefined) });
export const shape = (b: Omit<Body, "box" | "r">): Body => ({ ...b, box: bodyBox(b.x, b.y, undefined, b.pts) });
export const rect = (cx: number, cy: number, w: number, h: number): Pt[] => [
  { x: cx - w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy + h / 2 }, { x: cx - w / 2, y: cy + h / 2 },
];

// ── measuring text ── the graph can't measure a node before it's placed, so these are generous estimates

/** Open tasks' names: JetBrains Mono at 10px with 0.04em tracking, with room for a fallback font. */
export const taskLabelSize = (text: string) => ({ w: text.length * 6.5 + 2, h: 14 });
const CLOUD_NAME_PX = { closed: 11.7, open: 13.8 }; // Chakra Petch's widest capital, as measured in Edge, with its tracking
const STATS_PX = 7.3; // 9px mono with 0.2em tracking
/** The stats are read from live statuses: the room is for the most they could ever say, so a status can't change the layout. */
export function statsLength(n: number): number {
  const count = String(n).length;
  const each = [` · ${"9".repeat(count)} running`, ` · ${"9".repeat(count)} need you`, ` · ${"9".repeat(count)} failed`];
  const shown = Math.min(n, each.length);
  return `${n} tasks`.length + each.slice(0, shown).reduce((total, s) => total + s.length, 0);
}
/** How wide a cloud's stats may run before they wrap. */
export const STATS_WRAP = 210;
export function cloudLabelSize(name: string, tasks: number, open: boolean) {
  const nameW = name.length * CLOUD_NAME_PX[open ? "open" : "closed"];
  const statsW = statsLength(tasks) * STATS_PX;
  const wraps = statsW > STATS_WRAP;
  // stacked: its name, its stats, and once it's open a close button
  return { w: Math.max(nameW, Math.min(statsW, STATS_WRAP)) + 8, h: (open ? 61 : 32) + (wraps ? 12 : 0) };
}

/** The hexagon alone, its label going wherever the layout puts it. */
export const OUTPOST_HEX = 21;
export const OUTPOST_LABEL = { w: 176, h: 32 };
/** Where an outpost's label sits by default: below its hexagon, as the stylesheet has it. */
const OUTPOST_LABEL_BELOW = { x: 0, y: 18 + 5 + OUTPOST_LABEL.h / 2 };

/** G.A.R.T.H., from the shape in clearance.ts: its orb, and what's written below it, which lines from the hub must miss too. */
function hubShape(): { all: Pt[]; label: { x0: number; y0: number; x1: number; y1: number } } {
  const all = obstacleOf({ id: "hq", type: "hq", position: { x: 0, y: 0 }, data: {} } as never)!.pts!;
  const bottom = Math.max(...all.map((p) => p.y));
  const low = all.filter((p) => p.y === bottom);
  return { all, label: { x0: Math.min(...low.map((p) => p.x)), x1: Math.max(...low.map((p) => p.x)), y0: 186, y1: bottom } }; // 186: .hub-label starts 6px below the 360px hub
}
export const HUB = hubShape();

export function hubBodies(): Body[] {
  const { x0, y0, x1, y1 } = HUB.label;
  return [
    shape({ id: "hq", kind: "hub", owners: new Set(["hq"]), group: "hq", stray: 0, x: 0, y: 0, pts: HUB.all }),
    shape({ id: "hq:label", kind: "hub-label", owners: none, group: "hq", stray: 0, x: 0, y: 0, pts: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] }),
  ];
}

export function outpostBodies(id: string, at: Pt, label: Pt): Body[] {
  const stray = strayOf("outpost");
  return [
    disc({ id, kind: "outpost", owners: new Set([id]), group: id, stray, x: at.x, y: at.y, r: OUTPOST_HEX }),
    shape({ id: `${id}:label`, kind: "outpost-label", owners: none, group: id, stray, x: at.x + label.x, y: at.y + label.y, pts: rect(at.x + label.x, at.y + label.y, OUTPOST_LABEL.w, OUTPOST_LABEL.h) }),
  ];
}

export function agentBody(id: string, at: Pt): Body {
  return shape({ id, kind: "agent", owners: new Set([id]), group: id, stray: strayOf("agent"), x: at.x, y: at.y, pts: rect(at.x, at.y, 200, 84) });
}

export function taskBody(id: string, cloud: string, at: Pt, dot: number): Body {
  return disc({ id, kind: "task", owners: new Set([id]), group: cloud, stray: strayOf("task"), x: at.x, y: at.y, r: dot });
}

export function taskLabelBody(id: string, cloud: string, at: Pt, label: { x: number; y: number; w: number; h: number }): Body {
  return shape({ id: `${id}:label`, kind: "task-label", owners: none, group: cloud, stray: strayOf("task"), x: at.x + label.x, y: at.y + label.y, pts: rect(at.x + label.x, at.y + label.y, label.w, label.h) });
}

export function cloudBodies(id: string, at: Pt, hull: Pt[], tasks: ReadonlySet<string>, label: { x: number; y: number; w: number; h: number }): Body[] {
  const stray = strayOf("cloud");
  return [
    shape({ id, kind: "cloud", owners: tasks, group: id, stray, x: at.x, y: at.y, pts: hull.map((p) => ({ x: at.x + p.x, y: at.y + p.y })) }),
    shape({ id: `${id}:label`, kind: "cloud-label", owners: none, group: id, stray, x: at.x + label.x, y: at.y + label.y, pts: rect(at.x + label.x, at.y + label.y, label.w, label.h) }),
  ];
}

// ── distances ──

export function segSegDist(a: Pt, b: Pt, c: Pt, d: Pt): number {
  const ux = b.x - a.x, uy = b.y - a.y, vx = d.x - c.x, vy = d.y - c.y;
  const side = (px: number, py: number, qx: number, qy: number) => px * qy - py * qx;
  const d1 = side(ux, uy, c.x - a.x, c.y - a.y), d2 = side(ux, uy, d.x - a.x, d.y - a.y);
  const d3 = side(vx, vy, a.x - c.x, a.y - c.y), d4 = side(vx, vy, b.x - c.x, b.y - c.y);
  if (d1 * d2 < 0 && d3 * d4 < 0) return 0;
  return Math.min(pointSeg(a, c, d), pointSeg(b, c, d), pointSeg(c, a, b), pointSeg(d, a, b));
}

export function pointSeg(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

export function inConvex(p: Pt, pts: Pt[]): boolean {
  let sign = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const c = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (c === 0) continue;
    if (sign === 0) sign = Math.sign(c);
    else if (Math.sign(c) !== sign) return false;
  }
  return true;
}

function segBodyDist(a: Pt, b: Pt, o: Body): number {
  if (o.r !== undefined) return Math.max(0, pointSeg(o, a, b) - o.r);
  const pts = o.pts!;
  if (inConvex(a, pts) || inConvex(b, pts)) return 0;
  let least = Infinity;
  for (let i = 0; i < pts.length; i++) least = Math.min(least, segSegDist(a, b, pts[i], pts[(i + 1) % pts.length]));
  return least;
}

/** How far apart two convex outlines are. */
export function polyDist(p: Pt[], q: Pt[]): number {
  if (inConvex(p[0], q) || inConvex(q[0], p)) return 0;
  let least = Infinity;
  for (let i = 0; i < p.length; i++) for (let j = 0; j < q.length; j++) {
    least = Math.min(least, segSegDist(p[i], p[(i + 1) % p.length], q[j], q[(j + 1) % q.length]));
    if (!least) return 0;
  }
  return least;
}

function bodyBodyDist(p: Body, q: Body): number {
  if (p.r !== undefined && q.r !== undefined) return Math.max(0, Math.hypot(p.x - q.x, p.y - q.y) - p.r - q.r);
  if (p.r !== undefined) return bodyBodyDist(q, p);
  const pts = p.pts!;
  if (q.r !== undefined) return inConvex(q, pts) ? 0 : Math.max(0, Math.min(...pts.map((a, i) => pointSeg(q, a, pts[(i + 1) % pts.length]))) - q.r);
  const qts = q.pts!;
  if (inConvex(pts[0], qts) || inConvex(qts[0], pts)) return 0;
  let least = Infinity;
  for (let i = 0; i < pts.length; i++) for (let j = 0; j < qts.length; j++) {
    least = Math.min(least, segSegDist(pts[i], pts[(i + 1) % pts.length], qts[j], qts[(j + 1) % qts.length]));
    if (!least) return 0;
  }
  return least;
}

// ── the checks, one pair at a time, so placement decides with the very rules this checks ──

const lineStray = (l: Line) => Math.max(l.strayA, l.strayB);

/** Whether a line breaks the rules against something it passes. */
export function lineHits(l: Line, o: Body): boolean {
  if (o.owners.has(l.source) || o.owners.has(l.target)) return false;
  const need = AIR + o.stray + lineStray(l);
  const x0 = Math.min(l.a.x, l.b.x) - need, x1 = Math.max(l.a.x, l.b.x) + need, y0 = Math.min(l.a.y, l.b.y) - need, y1 = Math.max(l.a.y, l.b.y) + need;
  if (x1 < o.box.x0 || x0 > o.box.x1 || y1 < o.box.y0 || y0 > o.box.y1) return false;
  return segBodyDist(l.a, l.b, o) < need;
}

/** How far a line's direction can swing as its ends drift. */
const swing = (l: Line) => {
  const len = Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y);
  return Math.asin(Math.min(1, (l.strayA + l.strayB) / (len || 1)));
};

/** Whether two visible lines break the rules against each other. */
export function linesClash(l: Line, m: Line): "line-crosses-line" | "lines-overlap" | null {
  const shared = l.source === m.source || l.source === m.target ? l.source : l.target === m.source || l.target === m.target ? l.target : null;
  if (shared) {
    if ((l.source === m.source && l.target === m.target) || (l.source === m.target && l.target === m.source)) return "lines-overlap";
    const lp = l.source === shared ? l.a : l.b, lq = l.source === shared ? l.b : l.a;
    const mq = m.source === shared ? m.b : m.a;
    const v1 = { x: lq.x - lp.x, y: lq.y - lp.y }, v2 = { x: mq.x - lp.x, y: mq.y - lp.y };
    const angle = Math.abs(Math.atan2(v1.x * v2.y - v1.y * v2.x, v1.x * v2.x + v1.y * v2.y));
    return angle > swing(l) + swing(m) + SPREAD ? null : "lines-overlap";
  }
  const need = LINE_AIR + lineStray(l) + lineStray(m);
  if (Math.min(l.a.x, l.b.x) - need > Math.max(m.a.x, m.b.x) || Math.max(l.a.x, l.b.x) + need < Math.min(m.a.x, m.b.x)) return null;
  if (Math.min(l.a.y, l.b.y) - need > Math.max(m.a.y, m.b.y) || Math.max(l.a.y, l.b.y) + need < Math.min(m.a.y, m.b.y)) return null;
  return segSegDist(l.a, l.b, m.a, m.b) < need ? "line-crosses-line" : null;
}

/** Whether two bodies sit on each other. A cloud's outline holds its own tasks, and a node's label belongs to it. */
export function bodiesOverlap(p: Body, q: Body): boolean {
  if (p.group === q.group) {
    if (p.kind === "cloud" || q.kind === "cloud") return false;
    if (p.kind !== "task" && p.kind !== "task-label" || q.kind !== "task" && q.kind !== "task-label") return false;
    if (p.id === `${q.id}:label` || q.id === `${p.id}:label`) return false;
  }
  const need = p.stray + q.stray;
  if (p.box.x1 + need < q.box.x0 || q.box.x1 + need < p.box.x0 || p.box.y1 + need < q.box.y0 || q.box.y1 + need < p.box.y0) return false;
  return bodyBodyDist(p, q) < need;
}

const bodyFault = (o: Body): Violation["kind"] =>
  o.kind === "cloud" ? "line-through-cloud" : o.kind.endsWith("-label") ? "line-over-label" : "line-over-node";

/** Everything wrong with this geometry. Nothing, under the operator's rules. */
export function check({ bodies, lines }: Scene): Violation[] {
  const out: Violation[] = [];
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const kind = linesClash(lines[i], lines[j]);
      if (kind) out.push({ kind, a: lines[i].id, b: lines[j].id });
    }
    for (const o of bodies) if (lineHits(lines[i], o)) out.push({ kind: bodyFault(o), a: lines[i].id, b: o.id });
  }
  for (let i = 0; i < bodies.length; i++) for (let j = i + 1; j < bodies.length; j++) {
    if (bodiesOverlap(bodies[i], bodies[j])) out.push({ kind: "overlap", a: bodies[i].id, b: bodies[j].id });
  }
  return out;
}

/** How a conduit is drawn: one straight run between two points, trimmed back from its node centres. Nothing else may make its path. */
export function conduitLine(sx: number, sy: number, tx: number, ty: number, trimStart: number, trimEnd: number) {
  const len = Math.hypot(tx - sx, ty - sy) || 1;
  const ux = (tx - sx) / len, uy = (ty - sy) / len;
  const a = { x: sx + ux * trimStart, y: sy + uy * trimStart }, b = { x: tx - ux * trimEnd, y: ty - uy * trimEnd };
  return { a, b, ux, uy, run: Math.max(0, len - trimStart - trimEnd), path: `M${a.x},${a.y} L${b.x},${b.y}` };
}

// ── reading a finished graph ──

/** A cloud's outline as the SVG path layout hands to its node. */
const parseOutline = (d: string): Pt[] => {
  const nums = d.replace(/[MLZ]/g, " ").trim().split(/\s+/).map(Number);
  return Array.from({ length: nums.length >> 1 }, (_, i) => ({ x: nums[i * 2], y: nums[i * 2 + 1] }));
};

type LooseData = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * The geometry a laid-out graph actually draws, from its nodes and edges: every visible line, and everything a line must
 * miss. A hidden line isn't drawn, so isn't here; nor is a task's name while it's tucked away until hovered.
 */
export function sceneOf(nodes: Node[], edges: Edge[]): Scene {
  const at = new Map(nodes.map((n) => [n.id, n.position]));
  const types = new Map(nodes.map((n) => [n.id, n.type]));
  const bodies: Body[] = [];
  const cloudOfTask = new Map<string, string>();
  for (const n of nodes) if (n.type === "cloud") for (const t of (n.data as LooseData).cloud.tasks) cloudOfTask.set(t.id, n.id);
  for (const n of nodes) {
    const d = n.data as LooseData;
    if (n.type === "hq") bodies.push(...hubBodies());
    else if (n.type === "outpost") bodies.push(...outpostBodies(n.id, n.position, d.label ?? OUTPOST_LABEL_BELOW));
    else if (n.type === "agent") bodies.push(agentBody(n.id, n.position));
    else if (n.type === "task") {
      const cloud = cloudOfTask.get(n.id) ?? n.id;
      bodies.push(taskBody(n.id, cloud, n.position, d.dot));
      if (d.open) {
        const shown: { x: number; y: number; w: number; h: number } | null | undefined = d.label === undefined
          ? (() => { const text = d.task.title.length > 24 ? d.task.title.slice(0, 23) + "…" : d.task.title; const { w, h } = taskLabelSize(text); return { x: 0, y: d.dot + 6 + h / 2, w, h }; })() // where the stylesheet puts it by default
          : d.label && !d.label.tucked ? d.label : null;
        if (shown) bodies.push(taskLabelBody(n.id, cloud, n.position, shown));
      }
    } else if (n.type === "cloud") {
      const size = cloudLabelSize(d.cloud.name, d.cloud.tasks.length, d.open);
      // by default the stylesheet puts it just above an open cloud's outline, and just below a closed one's
      const label = d.labelAt ? { ...d.labelAt, ...size } : { x: 0, y: d.open ? d.top - 8 - size.h / 2 : d.bottom + 6 + size.h / 2, ...size };
      bodies.push(...cloudBodies(n.id, n.position, parseOutline(d.outline), new Set(d.cloud.tasks.map((t: { id: string }) => t.id)), label));
    }
  }
  const lines: Line[] = [];
  for (const e of edges) {
    if (e.hidden) continue;
    const a = at.get(e.source), b = at.get(e.target);
    if (!a || !b) continue;
    lines.push({ id: e.id, source: e.source, target: e.target, a, b, strayA: strayOf(types.get(e.source)), strayB: strayOf(types.get(e.target)) });
  }
  return { bodies, lines };
}
