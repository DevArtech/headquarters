import type { AnyNode } from "./layout";

export type Pt = { x: number; y: number };

/** Something a line shouldn't cross, centred on (x, y): a disc of radius r, or a convex outline (relative to the centre). */
export type Obstacle = { id: string; x: number; y: number; r?: number; pts?: Pt[] };

const box = (hw: number, hh: number): Pt[] => [{ x: -hw, y: -hh }, { x: hw, y: -hh }, { x: hw, y: hh }, { x: -hw, y: hh }];

/** The orb, widening below it to its name and status. rules.ts reads the label's area from this outline, so it must stay an outline. */
const HUB: Pt[] = [{ x: 0, y: -190 }, { x: 134, y: -134 }, { x: 190, y: 0 }, { x: 150, y: 250 }, { x: -150, y: 250 }, { x: -190, y: 0 }, { x: -134, y: -134 }];

/** What a machine, session or G.A.R.T.H. covers on the graph: its card, or the orb with its name below. */
export function obstacleOf(n: AnyNode): Obstacle | null {
  const { x, y } = n.position;
  if (n.type === "hq") return { id: n.id, x, y, pts: HUB };
  // the hexagon, widening to its name and details beneath
  if (n.type === "outpost") return { id: n.id, x, y, pts: [{ x: -18, y: -18 }, { x: 18, y: -18 }, { x: 80, y: 22 }, { x: 80, y: 52 }, { x: -80, y: 52 }, { x: -80, y: 22 }] };
  if (n.type === "agent") return { id: n.id, x, y, pts: box(100, 42) };
  return null;
}
