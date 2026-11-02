import type { AnyNode } from "./layout";

export type Pt = { x: number; y: number };

/** How far a line keeps from anything it passes. */
const CLEAR = 20;

/** Something a line shouldn't cross, centred on (x, y): a disc of radius r, or a convex outline (relative to the centre). */
export type Obstacle = { id: string; x: number; y: number; r?: number; pts?: Pt[] };

const box = (hw: number, hh: number): Pt[] => [{ x: -hw, y: -hh }, { x: hw, y: -hh }, { x: hw, y: hh }, { x: -hw, y: hh }];

/** What a machine, session or G.A.R.T.H. covers on the graph: its card, or the orb with its name below. */
export function obstacleOf(n: AnyNode): Obstacle | null {
  const { x, y } = n.position;
  if (n.type === "hq") return { id: n.id, x, y, r: 190 };
  // the hexagon, widening to its name and details beneath
  if (n.type === "outpost") return { id: n.id, x, y, pts: [{ x: -18, y: -18 }, { x: 18, y: -18 }, { x: 80, y: 22 }, { x: 80, y: 52 }, { x: -80, y: 52 }, { x: -80, y: 22 }] };
  if (n.type === "agent") return { id: n.id, x, y, pts: box(100, 42) };
  return null;
}

/** How far the obstacle reaches from its centre in direction (nx, ny). */
const reach = (o: Obstacle, nx: number, ny: number) => o.r ?? Math.max(...o.pts!.map((p) => p.x * nx + p.y * ny));

/** Whether the straight line a→b comes within CLEAR of `o` between its ends. */
export function crosses(a: Pt, b: Pt, o: Obstacle): boolean {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 1) return false;
  const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
  const nx = -uy, ny = ux;
  const along = (o.x - a.x) * ux + (o.y - a.y) * uy;
  if (along + reach(o, ux, uy) <= 0 || along - reach(o, -ux, -uy) >= len) return false;
  const off = (o.x - a.x) * nx + (o.y - a.y) * ny; // the obstacle's centre, to one side of the line
  return off + reach(o, nx, ny) >= -CLEAR && off - reach(o, -nx, -ny) <= CLEAR;
}

/** Whether two obstacles come within CLEAR of each other (along the line between their centres). */
export function overlaps(a: Obstacle, b: Obstacle): boolean {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  if (dist < 1) return true;
  const ux = (b.x - a.x) / dist, uy = (b.y - a.y) / dist;
  return reach(a, ux, uy) + reach(b, -ux, -uy) + CLEAR > dist;
}

/** Whether segments a→b and c→d cross each other (touching ends don't count). */
export function linesCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const side = (p: Pt, q: Pt, r: Pt) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}

/** Whether point p sits within `within` of segment a→b, between its ends. */
export function onLine(p: Pt, a: Pt, b: Pt, within: number): boolean {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 1e-6) return false;
  const along = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / len;
  if (along <= 0 || along >= len) return false;
  return Math.abs(((p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x)) / len) < within;
}
