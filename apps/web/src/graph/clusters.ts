import { fromGarth, parentIdsOf, type Task } from "@hq/protocol";

/**
 * A cloud of related tasks: one topic, and where each of its tasks sits. Points are in the unit disk,
 * with +x pointing away from G.A.R.T.H.: tasks it started sit on the near side, the tasks they led to
 * further out.
 */
export interface Cloud { id: string; name: string; tasks: Task[]; points: Map<string, { x: number; y: number }> }

export const cloudId = (topic: string) => topic.trim().toLowerCase();

let cached: { sig: string; clouds: Array<Omit<Cloud, "tasks"> & { ids: string[] }> } | null = null;

/** Group tasks into clouds by topic. Only membership and lineage shape a cloud, so it's reused while tasks merely change status. */
export function buildClouds(tasks: Task[]): Cloud[] {
  const sig = tasks.map((t) => `${t.id}|${t.topic}|${parentIdsOf(t).join(",")}|${t.fromOperator ?? ""}`).join(";");
  if (cached?.sig !== sig) cached = { sig, clouds: structure(tasks) };
  const byId = new Map(tasks.map((t) => [t.id, t]));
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
    // lineage inside the cloud: a task sits one step beyond the deepest of its parents that share the cloud
    // (parents are always older, so they're placed first)
    const mine = new Set(g.tasks.map((t) => t.id));
    const inside = (t: Task) => parentIdsOf(t).filter((id) => mine.has(id));
    const depth = new Map<string, number>();
    for (const t of g.tasks) depth.set(t.id, Math.max(-1, ...inside(t).map((id) => depth.get(id) ?? 0)) + 1);
    const links = g.tasks.flatMap((t) => inside(t).map((id) => [id, t.id] as const));
    // follow-ups the operator asked for hang off G.A.R.T.H. and their parents both: off to one side, so
    // G.A.R.T.H.'s line to them doesn't run over the tasks before them
    const parentsOf = (t: Task) => parentIdsOf(t).flatMap((id) => byId.get(id) ?? []);
    const aside = new Set(g.tasks.filter((t) => parentsOf(t).length && fromGarth(t, parentsOf(t))).map((t) => t.id));
    return { id, name: g.name, ids: g.tasks.map((t) => t.id), points: place(g.tasks.map((t) => t.id), links, depth, aside) };
  });
}

/**
 * Lay a cloud's tasks out in the unit disk: a small force simulation (points repel, parent and child pull
 * together, the cloud holds them in, deeper tasks drift away from G.A.R.T.H.) from a golden-angle spiral,
 * so the same tasks always land in the same places.
 */
function place(ids: string[], links: ReadonlyArray<readonly [string, string]>, depth: Map<string, number>, aside: Set<string>): Map<string, { x: number; y: number }> {
  const n = ids.length;
  const p = ids.map((_, i) => {
    const r = n === 1 ? 0 : 0.75 * Math.sqrt((i + 0.5) / n);
    return { x: Math.cos(i * 2.39996) * r, y: Math.sin(i * 2.39996) * r };
  });
  if (n > 1) {
    const idx = new Map(ids.map((id, i) => [id, i]));
    const rest = 1.5 / Math.sqrt(n);
    const springs = links.map(([a, b]) => [idx.get(a)!, idx.get(b)!] as const);
    const deepest = Math.max(...depth.values());
    // where along the axis away from G.A.R.T.H. each depth belongs: roots near, the last generation far
    const lane = ids.map((id) => (deepest ? -0.45 + (1.05 * (depth.get(id) ?? 0)) / deepest : 0));
    // sideways: tasks set aside alternate between the two sides of the axis
    let sides = 0;
    const side = ids.map((id) => (aside.has(id) ? (sides++ % 2 ? -0.5 : 0.5) : null));
    for (let step = 0; step < 220; step++) {
      const cool = 1 - step / 220;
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
        const gx = deepest ? (lane[i] - p[i].x) * 0.3 : -p[i].x * 0.3;
        const mx = Math.max(-0.08, Math.min(0.08, f[i].x + gx)) * cool;
        const gy = side[i] === null ? -p[i].y * 0.3 : (side[i]! - p[i].y) * 0.3;
        const my = Math.max(-0.08, Math.min(0.08, f[i].y + gy)) * cool;
        p[i].x += mx, p[i].y += my;
        const d = Math.hypot(p[i].x, p[i].y);
        if (d > 0.8) (p[i].x *= 0.8 / d), (p[i].y *= 0.8 / d);
      }
    }
  }
  return new Map(ids.map((id, i) => [id, p[i]]));
}
