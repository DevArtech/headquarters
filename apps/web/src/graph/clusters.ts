import { taskTerms, termSimilarity, type Task } from "@hq/protocol";

/** Why two tasks are linked in the graph, and how strongly (≥ LINK). */
export interface Relation { a: string; b: string; weight: number; why: string[] }
/** A cloud of related tasks: one topic, its tasks as points in the unit disk, and the links between them. */
export interface Cloud { id: string; name: string; tasks: Task[]; links: Relation[]; points: Map<string, { x: number; y: number }> }
export interface CloudLink { a: string; b: string; weight: number; why: string[] }

const LINK = 0.45; // weakest relation drawn
const PER_TASK = 4; // most links drawn from one task, strongest first
const BETWEEN = 0.6; // weakest total relation that links two clouds

const termCache = new Map<string, Map<string, number>>();
const terms = (t: Task) => {
  let m = termCache.get(t.id);
  if (!m) termCache.set(t.id, (m = taskTerms(t)));
  return m;
};

/** How two tasks relate: an explicit link, the same project folder, the same conversation, similar wording. */
function relate(x: Task, y: Task): Relation | null {
  let weight = 0;
  const why: string[] = [];
  if (x.relatedTo?.includes(y.id) || y.relatedTo?.includes(x.id)) (weight += 1), why.push("builds on");
  if (x.cwd && x.cwd === y.cwd && x.cwd.split("/").filter(Boolean).length > 3) (weight += 0.35), why.push("same folder");
  if (x.channelId && x.channelId === y.channelId) (weight += 0.2), why.push("same conversation");
  const sim = termSimilarity(terms(x), terms(y));
  if (sim >= 0.15) (weight += sim * 1.4), why.push("similar work");
  return weight >= LINK ? { a: x.id, b: y.id, weight, why } : null;
}

const cloudId = (topic: string) => topic.trim().toLowerCase();

type Structure = { clouds: Array<Omit<Cloud, "tasks"> & { ids: string[] }>; between: CloudLink[] };
let cached: { sig: string; s: Structure } | null = null;

/**
 * Group tasks into clouds by topic and work out the knowledge graph: links between tasks inside a cloud,
 * and between clouds whose tasks relate. Only membership and wording matter, so the result is reused
 * across snapshots while tasks merely change status.
 */
export function buildClouds(tasks: Task[]): { clouds: Cloud[]; between: CloudLink[] } {
  const sig = tasks.map((t) => `${t.id}|${t.topic}|${t.relatedTo?.join(",") ?? ""}`).join(";");
  if (cached?.sig !== sig) cached = { sig, s: structure(tasks) };
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return {
    clouds: cached.s.clouds.map(({ ids, ...c }) => ({ ...c, tasks: ids.map((id) => byId.get(id)!) })),
    between: cached.s.between,
  };
}

function structure(tasks: Task[]): Structure {
  const ordered = [...tasks].sort((a, b) => a.createdAt - b.createdAt);
  const groups = new Map<string, { name: string; tasks: Task[] }>();
  for (const t of ordered) {
    const name = t.topic?.trim() || "Unsorted";
    const g = groups.get(cloudId(name)) ?? { name, tasks: [] };
    g.tasks.push(t);
    groups.set(cloudId(name), g);
  }
  const home = new Map<string, string>(); // task id → cloud id
  for (const [id, g] of groups) for (const t of g.tasks) home.set(t.id, id);

  // every relation, then each task keeps only its strongest few inside its cloud
  // (equally strong ones: tasks made closer together in time first, so look-alike tasks chain instead of clumping)
  const all: Array<Relation & { gap: number }> = [];
  for (let i = 0; i < ordered.length; i++) for (let j = i + 1; j < ordered.length; j++) {
    const r = relate(ordered[i], ordered[j]);
    if (r) all.push({ ...r, gap: j - i });
  }
  all.sort((p, q) => q.weight - p.weight || p.gap - q.gap);
  const degree = new Map<string, number>();
  const inside = new Map<string, Relation[]>();
  const cross = new Map<string, CloudLink>();
  for (const { gap: _, ...r } of all) {
    const ca = home.get(r.a)!, cb = home.get(r.b)!;
    if (ca !== cb) {
      const [a, b] = ca < cb ? [ca, cb] : [cb, ca];
      const l = cross.get(`${a}\n${b}`) ?? { a, b, weight: 0, why: [] };
      l.weight += r.weight;
      l.why = [...new Set([...l.why, ...r.why])];
      cross.set(`${a}\n${b}`, l);
      continue;
    }
    if ((degree.get(r.a) ?? 0) >= PER_TASK || (degree.get(r.b) ?? 0) >= PER_TASK) continue;
    degree.set(r.a, (degree.get(r.a) ?? 0) + 1);
    degree.set(r.b, (degree.get(r.b) ?? 0) + 1);
    inside.set(ca, [...(inside.get(ca) ?? []), r]);
  }

  return {
    clouds: [...groups].map(([id, g]) => {
      const links = inside.get(id) ?? [];
      return { id, name: g.name, ids: g.tasks.map((t) => t.id), links, points: place(g.tasks.map((t) => t.id), links) };
    }),
    between: [...cross.values()].filter((l) => l.weight >= BETWEEN),
  };
}

/**
 * Lay a cloud's tasks out in the unit disk: a small force simulation (points repel, links pull, the cloud
 * holds them in) from a golden-angle spiral, so the same tasks always land in the same places.
 */
function place(ids: string[], links: Relation[]): Map<string, { x: number; y: number }> {
  const n = ids.length;
  const p = ids.map((_, i) => {
    const r = n === 1 ? 0 : 0.75 * Math.sqrt((i + 0.5) / n);
    return { x: Math.cos(i * 2.39996) * r, y: Math.sin(i * 2.39996) * r };
  });
  if (n > 1) {
    const idx = new Map(ids.map((id, i) => [id, i]));
    const rest = 1.5 / Math.sqrt(n);
    const springs = links.map((l) => [idx.get(l.a)!, idx.get(l.b)!, Math.min(1, l.weight)] as const);
    for (let step = 0; step < 220; step++) {
      const cool = 1 - step / 220;
      const f = p.map(() => ({ x: 0, y: 0 }));
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const dx = p[i].x - p[j].x, dy = p[i].y - p[j].y;
        const d2 = Math.max(dx * dx + dy * dy, 1e-4);
        const k = (rest * rest * 0.1) / d2;
        f[i].x += dx * k, f[i].y += dy * k, f[j].x -= dx * k, f[j].y -= dy * k;
      }
      for (const [i, j, w] of springs) {
        const dx = p[j].x - p[i].x, dy = p[j].y - p[i].y;
        const d = Math.hypot(dx, dy) || 1e-3;
        const k = ((d - rest * 0.8) / d) * 0.12 * w;
        f[i].x += dx * k, f[i].y += dy * k, f[j].x -= dx * k, f[j].y -= dy * k;
      }
      for (let i = 0; i < n; i++) {
        const mx = Math.max(-0.08, Math.min(0.08, f[i].x - p[i].x * 0.3)) * cool;
        const my = Math.max(-0.08, Math.min(0.08, f[i].y - p[i].y * 0.3)) * cool;
        p[i].x += mx, p[i].y += my;
        const d = Math.hypot(p[i].x, p[i].y);
        if (d > 0.8) (p[i].x *= 0.8 / d), (p[i].y *= 0.8 / d);
      }
    }
  }
  return new Map(ids.map((id, i) => [id, p[i]]));
}
