import { fromGarth, parentIdsOf, type Task } from "@hq/protocol";
import { linesCross, onLine, type Pt } from "./clearance";

/**
 * A cloud of related tasks: one topic, and where each of its tasks sits. Points are in the unit disk,
 * with +x pointing away from G.A.R.T.H.: tasks linked to it sit on the near side, the rest further out
 * the more steps they are from it.
 */
export interface Cloud { id: string; name: string; tasks: Task[]; points: Map<string, Pt>; links: ReadonlyArray<readonly [string, string]> }

/** Lines reaching into a cloud from outside it, as seen at one size of the cloud: `from` is in its unit disk. */
export type Outside = { from: Pt[]; lines: ReadonlyArray<readonly [number, string]> };

export const cloudId = (topic: string) => topic.trim().toLowerCase();

let cached: { sig: string; clouds: Array<Omit<Cloud, "tasks"> & { ids: string[] }> } | null = null;

/** Group tasks into clouds by topic. Only membership and links shape a cloud, so it's reused while tasks merely change status. */
export function buildClouds(tasks: Task[]): Cloud[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const hub = (t: Task) => fromGarth(t, parentIdsOf(t).flatMap((id) => byId.get(id) ?? []));
  const sig = tasks.map((t) => `${t.id}|${t.topic}|${parentIdsOf(t).join(",")}|${hub(t)}`).join(";");
  if (cached?.sig !== sig) cached = { sig, clouds: structure(tasks) };
  return cached.clouds.map(({ ids, ...c }) => ({ ...c, tasks: ids.map((id) => byId.get(id)!) }));
}

function structure(tasks: Task[]) {
  const ordered = [...tasks].sort((a, b) => a.createdAt - b.createdAt);
  const byId = new Map(ordered.map((t) => [t.id, t]));
  const groups = new Map<string, { name: string; tasks: Task[] }>();
  for (const t of ordered) {
    const name = t.topic?.trim() || "Unsorted";
    const g = groups.get(cloudId(name)) ?? { name, tasks: [] };
    g.tasks.push(t);
    groups.set(cloudId(name), g);
  }
  return [...groups].map(([id, g]) => {
    const mine = new Set(g.tasks.map((t) => t.id));
    const inside = (t: Task) => parentIdsOf(t).filter((id) => mine.has(id));
    const links = g.tasks.flatMap((t) => inside(t).map((id) => [id, t.id] as const));
    const parentsOf = (t: Task) => parentIdsOf(t).flatMap((id) => byId.get(id) ?? []);
    const hubbed = new Set(g.tasks.filter((t) => fromGarth(t, parentsOf(t))).map((t) => t.id));
    // how far each task sits from G.A.R.T.H.: the ones linked to it nearest, the rest a step beyond whatever
    // they're linked to that's nearer (with nothing linked to G.A.R.T.H., the ones the cloud starts from)
    const start = hubbed.size ? hubbed : new Set(g.tasks.filter((t) => !inside(t).length).map((t) => t.id));
    return { id, name: g.name, ids: g.tasks.map((t) => t.id), links, points: place(g.tasks.map((t) => t.id), links, hops(start, links), hubbed) };
  });
}

/** Steps from `start` to each task along the cloud's links, either way. */
function hops(start: Set<string>, links: ReadonlyArray<readonly [string, string]>): Map<string, number> {
  const out = new Map([...start].map((id) => [id, 0]));
  for (let frontier = [...start]; frontier.length; ) {
    const next: string[] = [];
    for (const [a, b] of links) for (const [from, to] of [[a, b], [b, a]]) {
      if (frontier.includes(from) && !out.has(to)) out.set(to, out.get(from)! + 1), next.push(to);
    }
    frontier = next;
  }
  return out;
}

/**
 * Lay a cloud's tasks out in the unit disk. They start on an arc facing G.A.R.T.H. (see `arc`), then a small force
 * simulation evens them out (points repel, parent and child pull together, the cloud holds them in, tasks more steps
 * from G.A.R.T.H. drift further from it) without letting any move tangle a line. It's all deterministic, so the same
 * tasks always land in the same places.
 */
function place(ids: string[], links: ReadonlyArray<readonly [string, string]>, steps: Map<string, number>, hubbed: Set<string>): Map<string, Pt> {
  const n = ids.length;
  const idx = new Map(ids.map((id, i) => [id, i]));
  const springs = links.map(([a, b]) => [idx.get(a)!, idx.get(b)!] as const);
  const furthest = Math.max(0, ...steps.values());
  // where along the axis away from G.A.R.T.H. each task belongs: the ones linked to it near, the most steps away far
  const lane = ids.map((id) => (furthest ? -0.45 + (1.05 * (steps.get(id) ?? furthest)) / furthest : 0));
  const p = arc(ids, springs, steps);
  if (n > 1) {
    const rest = spacing(n);
    const fromHub = ids.flatMap((id, i) => (hubbed.has(id) ? [[-1, i] as const] : []));
    const views: View[] = HUB_AT.map((x) => ({ from: [{ x, y: 0 }], lines: [...springs, ...fromHub] }));
    // while they settle, only an actual crossing stops a move: `untangle` tidies up after
    const seen = views.map((v) => crossingCount(p, v));
    const crossings = (i: number) => seen.reduce((n, count) => n + count(i), 0);
    for (let step = 0; step < SETTLE_STEPS; step++) {
      const cool = 1 - step / SETTLE_STEPS;
      const f = p.map(() => ({ x: 0, y: 0 }));
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const dx = p[i].x - p[j].x, dy = p[i].y - p[j].y;
        const d2 = Math.max(dx * dx + dy * dy, 1e-4);
        const k = (rest * rest * 0.1) / d2;
        f[i].x += dx * k, f[i].y += dy * k, f[j].x -= dx * k, f[j].y -= dy * k;
      }
      for (const [i, j] of springs) {
        const dx = p[j].x - p[i].x, dy = p[j].y - p[i].y;
        const d = Math.hypot(dx, dy) || 1e-3;
        const k = ((d - rest * 0.8) / d) * 0.1;
        f[i].x += dx * k, f[i].y += dy * k, f[j].x -= dx * k, f[j].y -= dy * k;
      }
      for (let i = 0; i < n; i++) {
        const home = p[i];
        const before = crossings(i);
        const x = home.x + Math.max(-0.08, Math.min(0.08, f[i].x + (lane[i] - home.x) * 0.3)) * cool;
        const y = home.y + Math.max(-0.08, Math.min(0.08, f[i].y - home.y * 0.3)) * cool;
        const d = Math.hypot(x, y);
        p[i] = d > REACH ? { x: (x * REACH) / d, y: (y * REACH) / d } : { x, y };
        if (crossings(i) > before) p[i] = home;
      }
    }
    untangle(p, views, rest);
  }
  return new Map(ids.map((id, i) => [id, p[i]]));
}

/**
 * Where a cloud's tasks start: along an arc bulging towards G.A.R.T.H., in the order a walk down each branch meets
 * them. Lines between points on a curve like that stay behind it, leaving every point in plain sight of G.A.R.T.H.,
 * and a branch's points are all next to each other, so the lines of a tree can't cross.
 */
function arc(ids: string[], springs: ReadonlyArray<readonly [number, number]>, steps: Map<string, number>): Pt[] {
  if (ids.length === 1) return [{ x: 0, y: 0 }];
  const near = springs.reduce<number[][]>((out, [a, b]) => (out[a].push(b), out[b].push(a), out), ids.map(() => []));
  const seat = ids.map(() => -1);
  let seats = 0;
  const walk = (i: number) => {
    seat[i] = seats++;
    for (const j of near[i]) if (seat[j] < 0) walk(j);
  };
  const first = ids.map((_, i) => i).sort((a, b) => (steps.get(ids[a]) ?? Infinity) - (steps.get(ids[b]) ?? Infinity));
  for (const i of first) if (seat[i] < 0) walk(i);
  return seat.map((k) => {
    const a = (k / (seats - 1) - 0.5) * 2 * ARC_SPREAD;
    return { x: -Math.cos(a) * REACH, y: Math.sin(a) * REACH };
  });
}

const settledCache = new Map<string, { base: Cloud["points"]; key: string; points: Cloud["points"] }>();

/** A cloud's points, moved only as far as it takes for lines reaching in from outside (seen at each of the cloud's sizes) to stay untangled too. */
export function settled(c: Cloud, outside: Outside[]): Cloud["points"] {
  const key = JSON.stringify(outside.map((v) => [v.from.map((q) => [Math.round(q.x * 1e3), Math.round(q.y * 1e3)]), v.lines]));
  const hit = settledCache.get(c.id);
  if (hit?.base === c.points && hit.key === key) return hit.points;
  const ids = c.tasks.map((t) => t.id);
  const idx = new Map(ids.map((id, i) => [id, i]));
  const springs = c.links.map(([a, b]) => [idx.get(a)!, idx.get(b)!] as const);
  const p = ids.map((id) => c.points.get(id)!);
  const views: View[] = outside.map((v) => ({ from: v.from, lines: [...springs, ...v.lines.map(([from, id]) => [-1 - from, idx.get(id)!] as const)] }));
  untangle(p, views, spacing(ids.length));
  const points = new Map(ids.map((id, i) => [id, p[i]]));
  settledCache.set(c.id, { base: c.points, key, points });
  return points;
}

/** The lines of a cloud as one size of it sees them; a negative end -1-k is `from[k]`, outside the cloud. */
type View = { from: Pt[]; lines: ReadonlyArray<readonly [number, number]> };

// how far from a cloud's centre its points may go
const REACH = 0.8;
// G.A.R.T.H., as seen from inside a cloud: along its axis, just over a radius back when it's open and more when closed
const HUB_AT = [-1.3, -2, -4];
// how far round from the axis the arc goes: its ends have to stay in sight of G.A.R.T.H. at its nearest
const ARC_SPREAD = (50 / 180) * Math.PI;
// one line over another is always worse than any number of lines passing close to points
const CROSSING = 1000;
const SETTLE_STEPS = 70;
// how many spots untangling may weigh up: a tangle that can't be undone (not every set of links can be drawn without one) mustn't hold up the page
const MAX_TRIES = 2500;
// how close a line may pass a point it doesn't end at, and how far apart points must stay
const NEAR = 0.08;
const ROOM = 0.5;
const spacing = (n: number) => 1.5 / Math.sqrt(n);
// where a tangled point may try: close by first, then anywhere in the cloud
const NUDGES = [0.1, 0.2, 0.35].flatMap((r) => Array.from({ length: 12 }, (_, k) => ({ x: Math.cos((k * Math.PI) / 6) * r, y: Math.sin((k * Math.PI) / 6) * r })));
const SPOTS = Array.from({ length: 240 }, (_, i) => {
  const r = REACH * Math.sqrt((i + 0.5) / 240);
  return { x: Math.cos(i * 2.39996) * r, y: Math.sin(i * 2.39996) * r };
});

/** For each line of point i, which other lines it runs over. */
function crossingCount(p: Pt[], { from, lines }: View) {
  const at = (k: number) => (k < 0 ? from[-1 - k] : p[k]);
  const mine = p.map((_, i) => lines.filter((l) => l[0] === i || l[1] === i));
  return (i: number) => {
    let n = 0;
    for (const l of mine[i]) {
      const a = at(l[0]), b = at(l[1]);
      for (const m of lines) if (m[0] !== l[0] && m[0] !== l[1] && m[1] !== l[0] && m[1] !== l[1] && linesCross(a, b, at(m[0]), at(m[1]))) n++;
    }
    return n;
  };
}

/** How badly point i tangles things in every view: the lines it makes run over another, then any line passing close to a point because of it. */
function tangleCount(p: Pt[], views: View[]) {
  const counts = views.map((v) => ({ v, crossings: crossingCount(p, v) }));
  return (i: number) => {
    let n = 0;
    for (const { v: { from, lines }, crossings } of counts) {
      n += crossings(i) * CROSSING;
      const at = (k: number) => (k < 0 ? from[-1 - k] : p[k]);
      for (const l of lines) {
        if (l[0] === i || l[1] === i) {
          for (let k = 0; k < p.length; k++) if (l[0] !== k && l[1] !== k && onLine(p[k], at(l[0]), at(l[1]), NEAR)) n++;
        } else if (onLine(p[i], at(l[0]), at(l[1]), NEAR)) n++;
      }
    }
    return n;
  };
}

/**
 * Move points until no line in the cloud runs over another or over a point it doesn't end at: each tangled point
 * tries other spots (anywhere in the cloud, if it's in a crossing) and keeps the least tangled, the nearest on a tie.
 * When that gets stuck on a crossing, one of its points jumps elsewhere to shake things up; the best arrangement seen wins.
 */
function untangle(p: Pt[], views: View[], rest: number) {
  const count = tangleCount(p, views);
  let tries = 0;
  const tangles = (i: number) => (tries++, count(i));
  const total = () => p.reduce((n, _, i) => n + tangles(i), 0);
  const free = (c: Pt, i: number) => Math.hypot(c.x, c.y) <= REACH && !p.some((q, k) => k !== i && Math.hypot(q.x - c.x, q.y - c.y) < rest * ROOM);
  let least = total(), kept = [...p];
  for (let pass = 0, jumps = 0; pass < 24 && least && tries < MAX_TRIES; pass++) {
    let moved = false;
    for (let i = 0; i < p.length; i++) {
      let best = tangles(i);
      if (!best) continue;
      const home = p[i];
      let pick = home, far = 0;
      const nearby = NUDGES.map((d) => ({ x: home.x + d.x, y: home.y + d.y }));
      for (const c of best >= CROSSING ? [...nearby, ...SPOTS] : nearby) {
        if (!free(c, i)) continue;
        p[i] = c;
        const n = tangles(i), d = Math.hypot(c.x - home.x, c.y - home.y);
        if (n < best || (n === best && pick !== home && d < far)) (best = n), (pick = c), (far = d);
      }
      p[i] = pick;
      moved ||= pick !== home;
    }
    const now = total();
    if (now < least) (least = now), (kept = [...p]);
    if (moved) continue;
    if (now < CROSSING) break;
    const stuck = p.flatMap((_, i) => (tangles(i) >= CROSSING ? [i] : []));
    const i = stuck[jumps++ % stuck.length];
    const spots = SPOTS.filter((c) => free(c, i));
    if (spots.length) p[i] = spots[(jumps * 97) % spots.length];
  }
  kept.forEach((q, i) => (p[i] = q));
}
