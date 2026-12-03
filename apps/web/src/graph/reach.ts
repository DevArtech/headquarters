import { create } from "zustand";

/** One pulse on one conduit: its leading edge enters at `startsAt` (performance.now() time), moving at `speed` px/ms. */
export type ReachHop = { key: number; startsAt: number; speed: number };

/** How long the band of purple is, from its faded tail to its bright head. */
export const BAND_LENGTH = 180;

const SPEED = 0.5; // px/ms
const MOST_MS = 2000; // a long chain of tasks runs faster rather than dragging on
const CLEANUP_MARGIN_MS = 1500; // a busy page starts the animations late: don't take away a hop that hasn't played yet (a finished one is invisible)

/** The pulses on their way down each conduit, by edge id: each edge watches only its own. */
export const useReach = create<{ hops: Record<string, ReachHop[]> }>(() => ({ hops: {} }));

type Pt = { x: number; y: number };

/** The conduits from G.A.R.T.H. to a node, in order, with their lengths; none if it has no lane (HQ's own outpost, or something not on the graph). */
export function laneTo(edges: Array<{ id: string; source: string; target: string }>, at: Map<string, Pt>, targetId: string): Array<{ id: string; length: number }> {
  const via = new Map<string, { edge: string; from: string }>();
  const queue = ["hq"];
  for (const node of queue) {
    if (node === targetId) break;
    for (const e of edges) {
      if (e.source !== node || e.target === "hq" || via.has(e.target)) continue;
      via.set(e.target, { edge: e.id, from: node });
      queue.push(e.target);
    }
  }
  const lane: Array<{ id: string; length: number }> = [];
  for (let to = targetId, step = via.get(to); step; to = step.from, step = via.get(to)) {
    const a = at.get(step.from), b = at.get(to);
    lane.unshift({ id: step.edge, length: a && b ? Math.hypot(b.x - a.x, b.y - a.y) : 0 });
  }
  return lane;
}

/**
 * The lane to show a read along: by the lines actually drawn, if they reach it. If they don't, it runs by the hidden ones
 * too: a hidden line isn't on the page, so its hop draws nothing, and the band carries on from the next line in time, or
 * shows at once if the line is revealed while it's on its way.
 */
export function laneOverDrawn(edges: Array<{ id: string; source: string; target: string; hidden?: boolean }>, at: Map<string, Pt>, targetId: string) {
  const drawn = laneTo(edges.filter((e) => !e.hidden), at, targetId);
  return drawn.length ? drawn : laneTo(edges, at, targetId);
}

let nextKey = 0;

/** Sends one pulse down these conduits: each one's head enters as the last one's reaches the end, so the band flows on across the joins. */
export function sendPulse(lane: Array<{ id: string; length: number }>) {
  if (!lane.length) return;
  const key = ++nextKey;
  const total = lane.reduce((n, hop) => n + hop.length, 0);
  const speed = Math.max(SPEED, total / MOST_MS);
  const now = performance.now();
  useReach.setState(({ hops }) => {
    const next = { ...hops };
    let ahead = 0;
    for (const { id, length } of lane) {
      next[id] = [...(next[id] ?? []), { key, startsAt: now + ahead / speed, speed }];
      ahead += length;
    }
    return { hops: next };
  });
  setTimeout(() => {
    useReach.setState(({ hops }) => {
      const next = { ...hops };
      for (const { id } of lane) {
        const left = next[id]?.filter((h) => h.key !== key) ?? [];
        if (left.length) next[id] = left;
        else delete next[id];
      }
      return { hops: next };
    });
  }, (total + BAND_LENGTH) / speed + CLEANUP_MARGIN_MS);
}
