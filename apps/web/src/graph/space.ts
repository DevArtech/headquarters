import { fromGarth, lineageKind, parentIdsOf, type RunKind, type RunSummary, type Snapshot, type Task } from "@hq/protocol";
import { buildClouds } from "./clusters";
import { machines } from "./plan";

/**
 * The 3D graph's layout (behind the "3D graph" display option; the flat graph never loads this). G.A.R.T.H. sits at
 * the origin and everything else is pulled softly outward in tiers: outposts nearest, then tasks and sessions, then
 * each task's memory (its run record) furthest out. The tiers are radial pulls, not shells: a task sits further out
 * the deeper it is in a chain of tasks, so a long chain reaches into the memory tier. Each topic's tasks cover a patch
 * of the sphere of their own, sized by how many there are.
 *
 * Every line is treated as a thin tube, and no two tubes that don't share an end may come within MARGIN of each other
 * in true 3D distance: they may look as if they cross from some angle, but never touch. After placing everything, the
 * layout pushes apart whatever comes too close (untangle), and hides the rare line it can't free. checkSpace() proves
 * the result independently, by brute force.
 *
 * Deterministic: positions come only from ids and links (never status, time or Math.random), so the same graph lays
 * out the same way every time, and a live update moves only what it has to.
 */

export type V3 = [number, number, number];
export type SpaceKind = "garth" | "outpost" | "task" | "agent" | "memory" | "expert";
/** What a speck of a task's run memory stands for (files read, changed, commands run...: RUN_KINDS). */
export type MemoryKind = RunKind;
/** Each task's run memory, as HQ's /api/run-memory counts it: the kinds present decide its specks. */
export type RunMemory = Record<string, RunSummary>;
export type SpaceLineKind = "link" | "offline" | "cloud" | "lineage" | "retry" | "memory" | "expert";

export interface SpacePoint {
  id: string;
  kind: SpaceKind;
  at: V3;
  /** Its body's radius, for clearance. */
  r: number;
  /** The cloud it focuses with: a topic, an outpost, or HQ's own sessions. */
  cloud: string;
  /** A memory point's task. */
  owner?: string;
  /** An Expert point's Expert id. */
  expert?: string;
  memory?: MemoryKind;
  /** The furthest the animation may ever move it from `at` (see DRIFT and driftInto). */
  drift?: number;
}
/**
 * A link, drawn as a gently bowed fibre: the quadratic curve from a to b through (a + b) / 2 + bend, so it strays at
 * most `sag` (|bend| / 2) from the straight chord. The layout keeps every clearance with `sag` added (as it does drift),
 * which is what keeps curved fibres from touching. Straight when sag is 0.
 */
export interface SpaceLine { id: string; a: string; b: string; kind: SpaceLineKind; hidden?: boolean; sag?: number; bend?: V3 }
export interface SpaceCloud { id: string; name: string; members: string[]; centre: V3; radius: number }
export interface Space { points: SpacePoint[]; lines: SpaceLine[]; clouds: SpaceCloud[]; index: Map<string, number> }

export const GARTH = "hq";
/**
 * Everything is laid out at WORK scale, where the clearances below were tuned and untangling converges quickly, then
 * shrunk by SCALE as a whole: positions, point sizes, tubes and margins together, so a layout that was clear at WORK
 * scale is exactly as clear (in proportion) once shrunk. The operator wants it all clustered close round G.A.R.T.H.
 */
export const SCALE = 0.28;
/** Everything but G.A.R.T.H. is fine-grained against the tight tiers: points, tubes, margins and drift are all this much smaller. */
export const FINE = 0.38;
const TUBE0 = 0.45 * FINE, MARGIN0 = 1.2 * FINE;
/** A line's radius, and the clear space kept between two of them (and between a line and a point it doesn't end at), as drawn. */
export const TUBE = TUBE0 * SCALE;
export const MARGIN = MARGIN0 * SCALE;
/**
 * G.A.R.T.H. is big against the tiers (the operator wants everything packed close round it): the orb's faint outer
 * band reaches ORB_BAND, and everything sits in among its rings. Nothing but G.A.R.T.H.'s own lines enters its
 * clearance sphere (NODE_R.garth: the orb's bright core, its inner polyhedra); lines may cross its shell and rings.
 */
const ORB_BAND0 = 94;
export const ORB_BAND = ORB_BAND0 * SCALE;
const NODE_R: Record<SpaceKind, number> = { garth: ORB_BAND0 * (1.06 / 2.42), outpost: 4 * FINE, task: 2.6 * FINE, agent: 2.6 * FINE, memory: 0.7 * FINE, expert: 14 * FINE };
/**
 * The tiers' pulls at WORK scale, measured against the orb's bright core (CORE): outposts at 1.75 core radii, tasks
 * from 2.3 (a deeper chain only a little further out, up to about 3.9), memory just beyond its task. The operator's
 * values, set after trying touching distance (too close); change spacing relative to these. Jitter is kept small in
 * proportion. FINE shrinks everything else to fit.
 */
const CORE0 = ORB_BAND0 * (1.06 / 2.42);
// the operator, after trying it: a little further out than touching distance
// Experts: a tier of their own between the core and the outposts, each a small orb of G.A.R.T.H.'s family
const WORK = { expert: 1.4 * CORE0, outpost: 1.75 * CORE0, task: 2.3 * CORE0, taskStep: (1.6 * CORE0) / 9, maxDepth: 9, agent: 2.05 * CORE0, memoryNear: 10, memoryFar: 21 };
const JITTER = { expert: 3, outpost: 3, agent: 4, task: 3.5, memorySide: 7 };
/** The same, as drawn (G.A.R.T.H.'s clearance sphere is NODE_R.garth × SCALE ≈ 7). */
export const TIER = { ...WORK, ...Object.fromEntries(Object.entries(WORK).filter(([k]) => k !== "maxDepth").map(([k, v]) => [k, v * SCALE])) } as typeof WORK;
const SESSIONS = "sessions:hq";
/** An Expert's point, and the cloud it focuses with (itself; its tasks light up with it). */
export const expertPoint = (id: string) => `expert:${id}`;
/**
 * How far the animation may move each kind from its place, at WORK scale: a gentle drift for nodes, more for memory
 * specks swarming round their task. The layout keeps every clearance with these budgets added, so nothing touches at
 * any moment of the animation (checkSpace withDrift proves it). G.A.R.T.H. stays put.
 */
const DRIFT0: Record<SpaceKind, number> = { garth: 0, outpost: 0.4 * FINE, task: 0.5 * FINE, agent: 0.5 * FINE, memory: 1.1 * FINE, expert: 0.4 * FINE };
/** A fibre's bow, at WORK scale: a fraction of its length, at most `most` (its sag is half its bend). */
const SAG = { frac: 0.09, most: 3 }; // what a fibre would like; fitBows gives it only the room there is
/** The same, as drawn. */
export const DRIFT: Record<SpaceKind, number> = Object.fromEntries(Object.entries(DRIFT0).map(([k, v]) => [k, v * SCALE])) as Record<SpaceKind, number>;

// ───────────── seeded numbers ─────────────

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
/** A repeatable random source seeded by an id. */
function rng(id: string) {
  let s = hash(id);
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// ───────────── vectors ─────────────

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const addv = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** A uniform direction on the sphere, from an id. */
function seededDir(id: string): V3 {
  const r = rng(id);
  const z = r() * 2 - 1;
  const a = r() * Math.PI * 2;
  const s = Math.sqrt(1 - z * z);
  return [s * Math.cos(a), z, s * Math.sin(a)];
}
/** Two unit vectors at right angles to `d` and each other. */
function tangents(d: V3): [V3, V3] {
  const up: V3 = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const e1 = norm(cross(up, d));
  return [e1, cross(d, e1)];
}

/**
 * Directions for a set of things, each seeded by its id and then pushed apart on the sphere until neighbours are at
 * least the sum of their patch sizes apart (or the iterations run out). Adding one moves the others only a little.
 */
function spreadDirections(items: Array<{ id: string; size: number }>, iterations = 80): Map<string, V3> {
  const dirs = items.map((it) => seededDir(it.id));
  for (let k = 0; k < iterations; k++) {
    let moved = false;
    const push = dirs.map((): V3 => [0, 0, 0]);
    for (let i = 0; i < dirs.length; i++) {
      for (let j = i + 1; j < dirs.length; j++) {
        const want = items[i].size + items[j].size + 0.06;
        const ang = Math.acos(Math.max(-1, Math.min(1, dot(dirs[i], dirs[j]))));
        if (ang >= want) continue;
        moved = true;
        let away = sub(dirs[i], dirs[j]);
        if (len(away) < 1e-6) away = tangents(dirs[i])[0];
        const f = Math.min(0.2, (want - ang) * 0.5);
        const a = norm(away);
        push[i] = addv(push[i], scale(a, f));
        push[j] = addv(push[j], scale(a, -f));
      }
    }
    if (!moved) break;
    for (let i = 0; i < dirs.length; i++) dirs[i] = norm(addv(dirs[i], push[i]));
  }
  return new Map(items.map((it, i) => [it.id, dirs[i]]));
}

/**
 * Topic clouds' directions, spread evenly over the whole sphere: each starts where its id puts it, then every cloud
 * pushes every other along the sphere (a weighted Thomson problem), harder the bigger it is and the closer they are,
 * while a big cloud gives way less. It settles into an even spread with each cloud's patch (`size`, its angular
 * radius) holding its own share of the sphere and no large empty region. It always starts from the same seeds and
 * the forces change smoothly with the sizes, so a task coming or going shifts the clouds a little instead of
 * reshuffling them. Seeded starts, unequal sizes and patches' ragged edges keep it from looking like a grid.
 */
function spreadClouds(items: Array<{ id: string; size: number }>, iterations = 220): Map<string, V3> {
  const n = items.length;
  const dirs = items.map((it) => seededDir(it.id));
  if (n > 1) {
    // a cloud's "charge" is its patch's area share; its "mass" the same, so a small cloud moves most
    const q = items.map((it) => 1 - Math.cos(it.size) + 0.02);
    for (let k = 0; k < iterations; k++) {
      const cool = 0.12 * (1 - k / iterations) + 0.004;
      const push = dirs.map((): V3 => [0, 0, 0]);
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          let d = sub(dirs[i], dirs[j]);
          let l = len(d);
          if (l < 1e-6) (d = tangents(dirs[i])[0]), (l = 1e-6);
          const f = 1 / (l * l * l); // inverse square, along the unit vector d / l
          push[i] = addv(push[i], scale(d, (f * q[j]) / q[i] ** 0.5));
          push[j] = addv(push[j], scale(d, (-f * q[i]) / q[j] ** 0.5));
        }
      }
      // only along the sphere; the most-pushed cloud moves a cooling step, the rest in proportion
      const along = push.map((p, i) => sub(p, scale(dirs[i], dot(p, dirs[i]))));
      const most = Math.max(...along.map(len));
      if (most < 1e-12) break;
      for (let i = 0; i < n; i++) dirs[i] = norm(addv(dirs[i], scale(along[i], cool / most)));
    }
  }
  return new Map(items.map((it, i) => [it.id, dirs[i]]));
}

// ───────────── memory ─────────────

/** The kinds of a task's run memory: one speck each. Only which kinds, never how many, moves anything. */
export const memoryKinds = (memory: RunMemory | undefined, taskId: string): MemoryKind[] => (memory?.[taskId] ?? []).filter((m) => m.count > 0).map((m) => m.kind);
export const speckId = (taskId: string, kind: MemoryKind) => `${taskId}#${kind}`;

// ───────────── layout ─────────────

const sortTasks = (tasks: Task[]) => [...tasks].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

function linesOf(s: Snapshot, memory?: RunMemory): { lines: SpaceLine[]; remoteIds: Set<string> } {
  const { remote, orphans } = machines(s);
  const remoteIds = new Set(remote.map((o) => o.id));
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  const lines: SpaceLine[] = [];
  for (const o of remote) lines.push({ id: `${GARTH}-${o.id}`, a: GARTH, b: o.id, kind: o.status === "online" ? "link" : "offline" });
  for (const a of orphans) {
    const from = remoteIds.has(a.outpostId) ? a.outpostId : GARTH;
    lines.push({ id: `${from}-${a.id}`, a: from, b: a.id, kind: a.lane === "cloud" ? "cloud" : "link" });
  }
  for (const t of sortTasks(s.tasks)) {
    const parents = parentIdsOf(t).flatMap((id) => byId.get(id) ?? []);
    for (const p of parents) lines.push({ id: `${p.id}-${t.id}`, a: p.id, b: t.id, kind: lineageKind(p) });
    const via = remoteIds.has(t.outpostId) ? t.outpostId : GARTH;
    if (fromGarth(t, parents)) lines.push({ id: `${via}-${t.id}`, a: via, b: t.id, kind: t.lane === "cloud" ? "cloud" : "link" });
    for (const kind of memoryKinds(memory, t.id)) lines.push({ id: `${t.id}-${speckId(t.id, kind)}`, a: t.id, b: speckId(t.id, kind), kind: "memory" });
  }
  // each Expert hangs off G.A.R.T.H., and every task dispatched with it off the Expert too
  const experts = new Set((s.experts ?? []).map((e) => e.id));
  for (const id of experts) lines.push({ id: `${GARTH}-${expertPoint(id)}`, a: GARTH, b: expertPoint(id), kind: "expert" });
  for (const t of sortTasks(s.tasks)) if (t.expert && experts.has(t.expert)) lines.push({ id: `${expertPoint(t.expert)}-${t.id}`, a: expertPoint(t.expert), b: t.id, kind: "expert" });
  return { lines, remoteIds };
}

/** What the layout depends on: ids, links and topics, never status or time (beyond which lines fromGarth draws). */
function structureKey(s: Snapshot, lines: SpaceLine[]): string {
  const { remote, orphans } = machines(s);
  return JSON.stringify([
    remote.map((o) => o.id),
    orphans.map((a) => [a.id, a.outpostId]),
    s.tasks.map((t) => [t.id, t.topic ?? "", t.createdAt]),
    lines.map((l) => `${l.id}:${l.kind}`),
  ]);
}

/** A key that changes exactly when the layout would (a task's memory gaining a kind of speck included; a count, not). */
export const spaceKey = (s: Snapshot, memory?: RunMemory) => structureKey(s, linesOf(s, memory).lines);

/** Just what the layout reads from a snapshot (for the worker: no events, transcripts or settings). */
export function layoutInput(s: Snapshot): Snapshot {
  return {
    outposts: s.outposts.map((o) => ({ id: o.id, name: o.name, hostname: o.hostname, embedded: o.embedded, status: o.status })),
    agents: (s.agents ?? []).map((a) => ({ id: a.id, taskId: a.taskId, outpostId: a.outpostId, lane: a.lane })),
    tasks: s.tasks.map((t) => ({
      id: t.id, title: "", topic: t.topic, createdAt: t.createdAt, parentIds: t.parentIds, parentId: (t as { parentId?: string }).parentId,
      fromOperator: t.fromOperator, outpostId: t.outpostId, lane: t.lane, status: t.status, expert: t.expert,
    })),
    experts: (s.experts ?? []).map((e) => ({ id: e.id, name: e.name })),
  } as unknown as Snapshot;
}

let memo: { key: string; space: Space } | null = null;

/** The 3D layout for a snapshot, worked out again only when its structure changes. */
export function spaceFor(s: Snapshot, memory?: RunMemory): Space {
  const key = spaceKey(s, memory);
  if (memo?.key !== key) memo = { key, space: buildSpace(s, memory) };
  return memo.space;
}

export function buildSpace(s: Snapshot, memory?: RunMemory): Space {
  const { remote, orphans } = machines(s);
  const { lines, remoteIds } = linesOf(s, memory);
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  const points: SpacePoint[] = [{ id: GARTH, kind: "garth", at: [0, 0, 0], r: NODE_R.garth, cloud: GARTH }];

  // outposts: nearest tier, spread round G.A.R.T.H.
  const outDirs = spreadDirections(remote.map((o) => ({ id: o.id, size: 0.35 })));
  for (const o of remote) {
    const r = rng(`${o.id}#r`);
    points.push({ id: o.id, kind: "outpost", at: scale(outDirs.get(o.id)!, WORK.outpost + (r() - 0.5) * JITTER.outpost), r: NODE_R.outpost, cloud: o.id });
  }
  // sessions with no task: the task tier, near the outpost running them
  for (const a of orphans) {
    const r = rng(`${a.id}#a`);
    const base = remoteIds.has(a.outpostId) ? outDirs.get(a.outpostId)! : seededDir(SESSIONS);
    const [e1, e2] = tangents(base);
    const d = norm(addv(base, addv(scale(e1, (r() - 0.5) * 0.5), scale(e2, (r() - 0.5) * 0.5))));
    points.push({ id: a.id, kind: "agent", at: scale(d, WORK.agent + (r() - 0.5) * JITTER.agent), r: NODE_R.agent, cloud: remoteIds.has(a.outpostId) ? a.outpostId : SESSIONS });
  }

  // each topic's patch: its angular radius grows with the square root of its task count, so area follows count
  const clouds = buildClouds(s.tasks);
  // each patch a cap whose true area is its share of the tasks: together they cover COVER of the sphere, so the graph
  // wraps round G.A.R.T.H. evenly, however many tasks or topics there are
  const total = Math.max(1, s.tasks.length);
  const COVER = 1;
  const patch = (n: number) => Math.max(0.12, Math.acos(Math.max(-1, 1 - (2 * COVER * n) / total)));
  const cloudDirs = spreadClouds(clouds.map((c) => ({ id: `topic:${c.id}`, size: patch(c.tasks.length) })));

  // how deep each task is in its chain: a deeper task sits further out
  const depth = new Map<string, number>();
  const depthOf = (t: Task, seen = new Set<string>()): number => {
    const known = depth.get(t.id);
    if (known !== undefined) return known;
    if (seen.has(t.id)) return 0;
    seen.add(t.id);
    const parents = parentIdsOf(t).flatMap((id) => byId.get(id) ?? []);
    const d = parents.length ? Math.min(WORK.maxDepth, 1 + Math.max(...parents.map((p) => depthOf(p, seen)))) : 0;
    depth.set(t.id, d);
    return d;
  };

  // tasks: a task whose parent is in the same cloud grows out of it; any other takes the next seat of a sunflower
  // spread over the patch. Positions are tangent-plane offsets (u, v) from the cloud's direction.
  const uv = new Map<string, [number, number]>();
  const GOLDEN = Math.PI * (3 - Math.sqrt(5));
  for (const c of clouds) {
    const dir = cloudDirs.get(`topic:${c.id}`)!;
    const [e1, e2] = tangents(dir);
    const a = patch(c.tasks.length);
    const inCloud = new Set(c.tasks.map((t) => t.id));
    const seeded = c.tasks.filter((t) => !parentIdsOf(t).some((p) => inCloud.has(p)));
    const seatOf = new Map(seeded.map((t, k) => [t.id, k]));
    const step = (a / Math.sqrt(Math.max(1, c.tasks.length))) * 1.4;
    const spin = rng(`topic:${c.id}`)() * Math.PI * 2;
    // every task also has a seat of its own on a sunflower over the whole patch, in the order they came: a task that
    // grows out of a parent goes halfway between near its parent and its own seat, so a cloud of long chains still
    // spreads over its patch instead of bunching round its first few tasks
    const all = c.tasks.length;
    // seats even by area on the cap (not by angle, which crowds a big cap's middle)
    const seatAt = (k: number, of: number): [number, number] => {
      const rad = Math.acos(1 - ((k + 0.5) / Math.max(1, of)) * (1 - Math.cos(a * 0.97)));
      return [Math.cos(k * GOLDEN + spin) * rad, Math.sin(k * GOLDEN + spin) * rad];
    };
    c.tasks.forEach((t, own) => {
      const r = rng(`${t.id}#t`);
      let u: number, v: number;
      if (seatOf.has(t.id)) {
        [u, v] = seatAt(own, all);
      } else {
        const parent = parentIdsOf(t).find((p) => inCloud.has(p) && uv.has(p));
        const [pu, pv] = parent ? uv.get(parent)! : [0, 0];
        const ang = r() * Math.PI * 2;
        const [su, sv] = seatAt(own, all);
        u = (pu + Math.cos(ang) * step * (0.6 + r() * 0.6)) * 0.25 + su * 0.75;
        v = (pv + Math.sin(ang) * step * (0.6 + r() * 0.6)) * 0.25 + sv * 0.75;
      }
      // stay within the patch, loosely: organic, not a hard edge
      const off = Math.hypot(u, v);
      if (off > a) (u *= a / off), (v *= a / off);
      uv.set(t.id, [u, v]);
      // (u, v) as a true angle from the cloud's direction, so a patch's size is the angle it really spans
      const th = Math.hypot(u, v);
      const d = th < 1e-9 ? dir : norm(addv(scale(dir, Math.cos(th)), scale(addv(scale(e1, u), scale(e2, v)), Math.sin(th) / th)));
      const rad = WORK.task + depthOf(t) * WORK.taskStep + (r() - 0.5) * JITTER.task;
      points.push({ id: t.id, kind: "task", at: scale(d, rad), r: NODE_R.task, cloud: c.id });
    });
  }

  // memory: one speck per kind of thing its run did, spread evenly round the task on a small shell (Fibonacci over the
  // sphere, turned by a seeded rotation so no two tasks' look alike), leaning a little away from G.A.R.T.H.
  const taskAt = new Map(points.filter((p) => p.kind === "task").map((p) => [p.id, p]));
  const shell = (WORK.memoryNear + WORK.memoryFar) / 2;
  for (const t of sortTasks(s.tasks)) {
    const task = taskAt.get(t.id)!;
    const kinds = memoryKinds(memory, t.id);
    if (!kinds.length) continue;
    const out = norm(task.at);
    const r = rng(`${t.id}#shell`);
    const turn = seededDir(`${t.id}#turn`); // the shell's own orientation
    const [e1, e2] = tangents(turn);
    kinds.forEach((kind, i) => {
      // the i-th of K points spread evenly over a sphere
      const K = kinds.length;
      const z = K === 1 ? 1 : 1 - (2 * (i + 0.5)) / K;
      const q = Math.sqrt(Math.max(0, 1 - z * z));
      const a = i * Math.PI * (3 - Math.sqrt(5)) + r() * 0.3;
      const fib = addv(addv(scale(turn, z), scale(e1, q * Math.cos(a))), scale(e2, q * Math.sin(a)));
      const dir = norm(addv(fib, scale(out, K === 1 ? 1 : 0.45)));
      const dist = shell * (0.88 + 0.24 * r());
      points.push({ id: speckId(t.id, kind), kind: "memory", at: addv(task.at, scale(dir, dist)), r: NODE_R.memory, cloud: task.cloud, owner: t.id, memory: kind });
    });
  }

  // Experts: their own tier, between the core and the outposts. Each starts from a direction of its own (spread apart
  // from the others), leaning toward the tasks dispatched with it, so its lines to them stay short
  const experts = s.experts ?? [];
  const expertDirs = spreadDirections(experts.map((e) => ({ id: `expert:${e.id}#dir`, size: 0.3 })));
  for (const e of experts) {
    const r = rng(`${e.id}#x`);
    let d = expertDirs.get(`expert:${e.id}#dir`)!;
    const mine = s.tasks.filter((t) => t.expert === e.id).flatMap((t) => taskAt.get(t.id) ?? []);
    if (mine.length) d = norm(addv(scale(d, 0.6), norm(mine.map((p) => norm(p.at)).reduce(addv, [0, 0, 0] as V3))));
    points.push({ id: expertPoint(e.id), kind: "expert", at: scale(d, WORK.expert + (r() - 0.5) * JITTER.expert), r: NODE_R.expert, cloud: expertPoint(e.id), expert: e.id });
  }

  const index = new Map(points.map((p, i) => [p.id, i]));
  const kept = lines.filter((l) => index.has(l.a) && index.has(l.b));
  for (const p of points) p.drift = DRIFT0[p.kind];
  untangle(points, kept, index);
  fitBows(points, kept, index);
  bendFibres(points, kept, index);
  // shrink it all as one: every distance, size and clearance in proportion, so what was clear stays clear
  for (const p of points) (p.at = scale(p.at, SCALE)), (p.r *= SCALE), (p.drift! *= SCALE);
  for (const l of kept) (l.sag = (l.sag ?? 0) * SCALE), l.bend && (l.bend = scale(l.bend, SCALE));

  const cloudList: SpaceCloud[] = [];
  const members = new Map<string, string[]>();
  for (const p of points) {
    if (p.kind === "garth") continue;
    const list = members.get(p.cloud);
    if (list) list.push(p.id);
    else members.set(p.cloud, [p.id]);
  }
  const names = new Map<string, string>([[SESSIONS, "HQ sessions"], ...experts.map((e) => [expertPoint(e.id), e.name] as [string, string]), ...clouds.map((c) => [c.id, c.name] as [string, string]), ...remote.map((o) => [o.id, o.name.replace(".local", "")] as [string, string])]);
  for (const [id, ids] of members) {
    // an Expert's cloud is framed round it and its tasks, which light up with it when it's focused
    const framed = ids[0] && points[index.get(ids[0])!].kind === "expert" ? [...ids, ...kept.filter((l) => l.a === ids[0]).map((l) => l.b)] : ids;
    const pts = framed.map((m) => points[index.get(m)!].at);
    const centre = scale(pts.reduce(addv, [0, 0, 0] as V3), 1 / pts.length);
    cloudList.push({ id, name: names.get(id) ?? id, members: ids, centre, radius: Math.max(12 * SCALE, ...pts.map((p) => len(sub(p, centre)))) });
  }
  return { points, lines: kept, clouds: cloudList, index };
}

// ───────────── motion ─────────────

/** What driftInto needs per point, worked out once per layout: phases from the id, budget, and a memory speck's task. */
export interface DriftPlan { n: number; phase: Float32Array; budget: Float32Array; owner: Int32Array }

export function driftPlan(space: Pick<Space, "points" | "index">): DriftPlan {
  const n = space.points.length;
  const phase = new Float32Array(n * 3), budget = new Float32Array(n), owner = new Int32Array(n).fill(-1);
  space.points.forEach((p, i) => {
    const r = rng(`${p.id}#drift`);
    phase.set([r() * 6.2832, r() * 6.2832, r() * 6.2832], i * 3);
    budget[i] = p.drift ?? 0;
    if (p.owner !== undefined) owner[i] = space.index.get(p.owner) ?? -1;
  });
  return { n, phase, budget, owner };
}

/**
 * Where everything is at time `t` (seconds): each point wanders round its place in `base` on slow, out-of-step sines,
 * and a memory speck also swings round its task's outward axis, so a task's memory slowly swarms. Every offset stays
 * within the point's budget (times `amount`, 0 to 1): the guarantee checkSpace withDrift proves the layout against.
 */
export function driftInto(plan: DriftPlan, base: ArrayLike<number>, t: number, amount: number, out: Float32Array | Float64Array) {
  const { n, phase, budget, owner } = plan;
  const K = 0.57735; // 1/√3: three unit sines together stay within a unit ball
  for (let i = 0; i < n; i++) {
    const bx = base[i * 3], by = base[i * 3 + 1], bz = base[i * 3 + 2];
    const a = budget[i] * amount;
    if (a <= 0) {
      (out[i * 3] = bx), (out[i * 3 + 1] = by), (out[i * 3 + 2] = bz);
      continue;
    }
    const p0 = phase[i * 3], p1 = phase[i * 3 + 1], p2 = phase[i * 3 + 2];
    let dx = Math.sin(t * 0.37 + p0) * K, dy = Math.sin(t * 0.29 + p1) * K, dz = Math.sin(t * 0.23 + p2) * K;
    const o = owner[i];
    if (o >= 0) {
      // swing round the task's outward axis, as far as the budget allows at this speck's distance from that axis
      const ox = base[o * 3], oy = base[o * 3 + 1], oz = base[o * 3 + 2];
      const ol = Math.hypot(ox, oy, oz) || 1;
      const kx = ox / ol, ky = oy / ol, kz = oz / ol;
      const rx = bx - ox, ry = by - oy, rz = bz - oz;
      const along = rx * kx + ry * ky + rz * kz;
      const perp = Math.hypot(rx - kx * along, ry - ky * along, rz - kz * along);
      // a swing of θ moves the speck 2·perp·sin(θ/2): keep that, plus a little wander, inside the budget
      const most = perp > 1e-6 ? 2 * Math.asin(Math.min(1, (0.75 * a) / (2 * perp))) : 0;
      const th = Math.sin(t * 0.11 + p0) * most;
      const c = Math.cos(th), s = Math.sin(th);
      const cx = ky * rz - kz * ry, cy = kz * rx - kx * rz, cz = kx * ry - ky * rx;
      const sx = rx * c + cx * s + kx * along * (1 - c), sy = ry * c + cy * s + ky * along * (1 - c), sz = rz * c + cz * s + kz * along * (1 - c);
      // in units of the budget: 0.75 from the swing at most, 0.25 from the wander
      dx = (sx - rx) / a + dx * 0.25;
      dy = (sy - ry) / a + dy * 0.25;
      dz = (sz - rz) / a + dz * 0.25;
    }
    // never past the budget, whatever rounding does
    const l = Math.hypot(dx, dy, dz);
    const k = (l > 1 ? 1 / l : 1) * a;
    out[i * 3] = bx + dx * k;
    out[i * 3 + 1] = by + dy * k;
    out[i * 3 + 2] = bz + dz * k;
  }
}

// ───────────── fibres ─────────────

/** A point on a fibre: the quadratic curve from a to b bowed by `bend` (at t = 0.5 it is `bend / 2` off the chord). */
export function fibreAt(a: ArrayLike<number>, b: ArrayLike<number>, bend: ArrayLike<number> | undefined, t: number, out: V3 = [0, 0, 0]): V3 {
  const w = 2 * t * (1 - t);
  for (let j = 0; j < 3; j++) out[j] = a[j] + (b[j] - a[j]) * t + (bend ? bend[j] * w : 0);
  return out;
}
/** A fibre as a polyline of `steps` segments, for drawing and for checking bowed fibres directly. */
export function fibrePoints(a: V3, b: V3, bend: V3 | undefined, steps = 8): V3[] {
  return Array.from({ length: steps + 1 }, (_, i) => fibreAt(a, b, bend, i / steps));
}

/**
 * How far each fibre may bow, once the layout is untangled: what it would like (a little with its length) but never
 * more than half the spare room to anything near it, so two neighbours bowing toward each other still keep MARGIN
 * apart (checkSpace withDrift, which adds each fibre's sag, proves it). Cramped fibres stay straight, as do
 * G.A.R.T.H.'s own links (dozens meet at the orb) and memory threads (a crowd of them round every task).
 */
function fitBows(points: SpacePoint[], lines: SpaceLine[], index: Map<string, number>) {
  const vis = lines.filter((l) => !l.hidden);
  const seg = vis.map((l) => {
    const pa = points[index.get(l.a)!], pb = points[index.get(l.b)!];
    const a = pa.at, b = pb.at;
    return { l, a, b, rad: TUBE0 + Math.max(pa.drift ?? 0, pb.drift ?? 0), lo: [0, 1, 2].map((j) => Math.min(a[j], b[j])), hi: [0, 1, 2].map((j) => Math.max(a[j], b[j])) };
  });
  const want = (l: SpaceLine, a: V3, b: V3) => (l.a === GARTH || l.kind === "memory" ? 0 : Math.min(SAG.frac * len(sub(b, a)), SAG.most));
  const spare = seg.map((x) => want(x.l, x.a, x.b) * 2); // room it would need, at most
  const far = (x: (typeof seg)[number], lo: number[], hi: number[], by: number) => [0, 1, 2].some((j) => x.lo[j] > hi[j] + by || x.hi[j] < lo[j] - by);
  for (let i = 0; i < seg.length; i++) {
    const x = seg[i];
    if (!spare[i]) continue;
    for (let j = 0; j < seg.length; j++) {
      if (i === j) continue;
      const y = seg[j];
      if (x.l.a === y.l.a || x.l.a === y.l.b || x.l.b === y.l.a || x.l.b === y.l.b) continue;
      if (far(y, x.lo, x.hi, x.rad + y.rad + MARGIN0 + spare[i] + SAG.most)) continue;
      spare[i] = Math.min(spare[i], segSeg(x.a, x.b, y.a, y.b).dist - x.rad - y.rad - MARGIN0);
    }
    for (const p of points) {
      if (p.id === x.l.a || p.id === x.l.b) continue;
      const pr = p.r + (p.drift ?? 0);
      if (far(x, p.at, p.at, pr + x.rad + MARGIN0 + spare[i])) continue;
      spare[i] = Math.min(spare[i], segSeg(p.at, p.at, x.a, x.b).dist - pr - x.rad - MARGIN0);
    }
  }
  for (const l of lines) l.sag = 0;
  seg.forEach((x, i) => (x.l.sag = Math.max(0, Math.min(want(x.l, x.a, x.b), spare[i] * 0.475)))); // a hair under half: rounding never closes the gap
}

/**
 * Give every fibre with room to bow its bend: sideways to its chord in a direction seeded by its id, twice its sag
 * (so it strays exactly its sag at most). Two fibres meeting at one node aren't covered by the clearance (they share an
 * end): bowed, they could cross near it, so each such pair is sampled, and the later one straightened if they'd meet.
 */
function bendFibres(points: SpacePoint[], lines: SpaceLine[], index: Map<string, number>) {
  const at = (id: string) => points[index.get(id)!].at;
  for (const l of lines) {
    if (!l.sag) continue;
    const a = at(l.a), b = at(l.b);
    const d = sub(b, a);
    let side = cross(d, seededDir(`${l.id}#bow`));
    if (len(side) < 1e-6) side = tangents(norm(d))[0];
    l.bend = scale(norm(side), 2 * l.sag);
  }
  const byNode = new Map<string, SpaceLine[]>();
  for (const l of lines) for (const id of [l.a, l.b]) byNode.set(id, [...(byNode.get(id) ?? []), l]);
  const away = (l: SpaceLine, from: string) => {
    const pts = fibrePoints(at(l.a), at(l.b), l.bend, 10);
    return (l.a === from ? pts : pts.reverse()).slice(2); // leaving the shared node: skip right by it
  };
  for (const [node, ls] of byNode) {
    for (let i = 0; i < ls.length; i++)
      for (let j = i + 1; j < ls.length; j++) {
        const x = ls[i], y = ls[j];
        if (!x.bend && !y.bend) continue; // two straight lines from one point meet only there
        const px = away(x, node), py = away(y, node);
        let near = Infinity;
        for (let s = 0; s + 1 < px.length; s++) for (let u = 0; u + 1 < py.length; u++) near = Math.min(near, segSeg(px[s], px[s + 1], py[u], py[u + 1]).dist);
        if (near < 2 * TUBE0 + MARGIN0) {
          const straighten = y.bend ? y : x;
          (straighten.bend = undefined), (straighten.sag = 0);
        }
      }
  }
}

// ───────────── clearance ─────────────

/** The closest points of segments p1q1 and p2q2 (Ericson, Real-Time Collision Detection 5.1.9): their params and distance. */
export function segSeg(p1: V3, q1: V3, p2: V3, q2: V3): { s: number; t: number; dist: number } {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  const clamp = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const EPS = 1e-12;
  let s = 0, t = 0;
  if (a <= EPS && e <= EPS) {
    s = t = 0;
  } else if (a <= EPS) {
    t = clamp(f / e);
  } else {
    const c = dot(d1, r);
    if (e <= EPS) {
      s = clamp(-c / a);
    } else {
      const b = dot(d1, d2);
      const denom = a * e - b * b;
      s = denom > EPS ? clamp((b * f - c * e) / denom) : 0;
      t = (b * s + f) / e;
      if (t < 0) (t = 0), (s = clamp(-c / a));
      else if (t > 1) (t = 1), (s = clamp((b - c) / a));
    }
  }
  const c1 = addv(p1, scale(d1, s)), c2 = addv(p2, scale(d2, t));
  return { s, t, dist: len(sub(c1, c2)) };
}

export type Touch = { a: string; b: string; gap: number };

/**
 * The proof: every pair of visible lines that don't share an end, and every point against every visible line that
 * doesn't end at it, measured by brute force in true 3D (no grid, so it shares nothing with untangle's shortcuts).
 * `gap` is the clear space between their surfaces; anything under `margin` comes back.
 *
 * `withDrift`: grow every point by its drift budget and every tube by the larger budget of its two ends. If that
 * passes, no point can wander anywhere within its budget and bring two things closer than `margin` (every point of a
 * line moves no further than the further of its ends), so the animated graph keeps the rule at every moment.
 */
export function checkSpace(space: Pick<Space, "points" | "lines" | "index">, margin = MARGIN, tube = TUBE, withDrift = false): { lines: Touch[]; nodes: Touch[] } {
  const pt = (id: string) => space.points[space.index.get(id)!];
  const grow = (p: SpacePoint) => (withDrift ? (p.drift ?? 0) : 0);
  const segs = space.lines.filter((l) => !l.hidden).map((l) => {
    const pa = pt(l.a), pb = pt(l.b), a = pa.at, b = pb.at;
    const rad = tube + Math.max(grow(pa), grow(pb)) + (withDrift ? (l.sag ?? 0) : 0); // a fibre's bow, as its ends' drift
    return { l, a, b, rad, lo: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])], hi: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])] };
  });
  // boxes further apart than `by` can't hold anything closer than that: skip the exact distance
  const apart = (x: (typeof segs)[number], lo: number[], hi: number[], by: number) =>
    x.lo[0] > hi[0] + by || x.hi[0] < lo[0] - by || x.lo[1] > hi[1] + by || x.hi[1] < lo[1] - by || x.lo[2] > hi[2] + by || x.hi[2] < lo[2] - by;
  const lines: Touch[] = [];
  for (let i = 0; i < segs.length; i++) {
    const x = segs[i];
    for (let j = i + 1; j < segs.length; j++) {
      const y = segs[j];
      if (x.l.a === y.l.a || x.l.a === y.l.b || x.l.b === y.l.a || x.l.b === y.l.b) continue;
      if (apart(y, x.lo, x.hi, x.rad + y.rad + margin)) continue;
      const gap = segSeg(x.a, x.b, y.a, y.b).dist - x.rad - y.rad;
      if (gap < margin) lines.push({ a: x.l.id, b: y.l.id, gap });
    }
  }
  const nodes: Touch[] = [];
  for (const p of space.points) {
    const pr = p.r + grow(p);
    for (const x of segs) {
      if (x.l.a === p.id || x.l.b === p.id) continue;
      if (apart(x, p.at, p.at, pr + x.rad + margin)) continue;
      const gap = segSeg(p.at, p.at, x.a, x.b).dist - pr - x.rad;
      if (gap < margin) nodes.push({ a: p.id, b: x.l.id, gap });
    }
  }
  return { lines, nodes };
}

/** How the last untangle went, for tests and the page's timing note. */
export let lastUntangle = { rounds: 0, grids: 0, pairs: 0 };

/** How readily each kind moves to make room: G.A.R.T.H. never does, a memory point most of all. */
const MOBILITY: Record<SpaceKind, number> = { garth: 0, outpost: 0.25, task: 0.6, agent: 0.6, memory: 1, expert: 0.3 };
/** Lines the layout would rather hide, first. */
const HIDE_FIRST: Record<SpaceLineKind, number> = { memory: 0, expert: 0.5, retry: 1, lineage: 2, cloud: 3, link: 3, offline: 3 };

/**
 * Push apart every body (a line's tube, or a point's sphere) that comes within MARGIN of another it doesn't share an
 * end with, aiming a little wider so the proof never sees them that close. A uniform grid finds the near pairs. Whatever
 * still touches after the last round has its lower-priority line hidden, until nothing visible touches. No allocation
 * in the inner loop: this runs on the page, when the 3D graph opens and when the graph's structure changes.
 */
function untangle(points: SpacePoint[], lines: SpaceLine[], index: Map<string, number>, rounds = 90) {
  lastUntangle = { rounds: 0, grids: 0, pairs: 0 };
  const n = points.length;
  const X = new Float64Array(n), Y = new Float64Array(n), Z = new Float64Array(n), M = new Float64Array(n);
  points.forEach((p, i) => ((X[i] = p.at[0]), (Y[i] = p.at[1]), (Z[i] = p.at[2]), (M[i] = MOBILITY[p.kind])));
  // bodies: every point (a sphere: both ends the same), then every line (a tube)
  const B = n + lines.length;
  const BA = new Int32Array(B), BB = new Int32Array(B), BR = new Float64Array(B), BL = new Uint8Array(B);
  // every body grown by its drift budget (a tube by the larger of its ends'), so the clearance holds as things move
  points.forEach((p, i) => ((BA[i] = i), (BB[i] = i), (BR[i] = p.r + (p.drift ?? 0))));
  lines.forEach((l, k) => {
    const a = index.get(l.a)!, b = index.get(l.b)!;
    (BA[n + k] = a), (BB[n + k] = b), (BR[n + k] = TUBE0 + Math.max(points[a].drift ?? 0, points[b].drift ?? 0)), (BL[n + k] = 1); // bows come after (fitBows)
  });
  const AIM = MARGIN0 * 2;
  const CELL = 28, SAMPLE = 14, SLACK = 8;
  const DX = new Float64Array(n), DY = new Float64Array(n), DZ = new Float64Array(n);

  // the closest points of bodies x and y (as segSeg): their params, and the vector between them
  let cs = 0, ct = 0, cdx = 0, cdy = 0, cdz = 0;
  const cl = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const closest = (x: number, y: number) => {
    const p1 = BA[x], q1 = BB[x], p2 = BA[y], q2 = BB[y];
    const d1x = X[q1] - X[p1], d1y = Y[q1] - Y[p1], d1z = Z[q1] - Z[p1];
    const d2x = X[q2] - X[p2], d2y = Y[q2] - Y[p2], d2z = Z[q2] - Z[p2];
    const rx = X[p1] - X[p2], ry = Y[p1] - Y[p2], rz = Z[p1] - Z[p2];
    const a = d1x * d1x + d1y * d1y + d1z * d1z, e = d2x * d2x + d2y * d2y + d2z * d2z, f = d2x * rx + d2y * ry + d2z * rz;
    let s = 0, t = 0;
    if (a <= 1e-12 && e <= 1e-12) s = t = 0;
    else if (a <= 1e-12) t = cl(f / e);
    else {
      const c = d1x * rx + d1y * ry + d1z * rz;
      if (e <= 1e-12) s = cl(-c / a);
      else {
        const b = d1x * d2x + d1y * d2y + d1z * d2z;
        const den = a * e - b * b;
        s = den > 1e-12 ? cl((b * f - c * e) / den) : 0;
        t = (b * s + f) / e;
        if (t < 0) (t = 0), (s = cl(-c / a));
        else if (t > 1) (t = 1), (s = cl((b - c) / a));
      }
    }
    cs = s;
    ct = t;
    cdx = rx + d1x * s - d2x * t;
    cdy = ry + d1y * s - d2y * t;
    cdz = rz + d1z * s - d2z * t;
  };

  const cellKey = (x: number, y: number, z: number) => ((x + 1024) * 2048 + (y + 1024)) * 2048 + (z + 1024);
  const grid = new Map<number, number[]>();
  const LO = new Float64Array(B * 3), HI = new Float64Array(B * 3);
  const cells = new Set<number>();
  const seen = new Set<number>();
  /** Pairs of bodies that could be within AIM of each other, flat [x0, y0, x1, y1, ...] with x < y. */
  const pairsNear = (): number[] => {
    grid.clear();
    for (let k = 0; k < B; k++) {
      const a = BA[k], b = BB[k];
      const ex = X[b] - X[a], ey = Y[b] - Y[a], ez = Z[b] - Z[a];
      const l = Math.hypot(ex, ey, ez);
      const m = Math.max(1, Math.ceil(l / SAMPLE));
      // every point of the body is within l/m/2 of a sample: pad by that, its radius and the most another could need
      const pad = l / m / 2 + BR[k] + AIM + NODE_R.outpost + DRIFT0.memory + SLACK;
      cells.clear();
      for (let i = 0; i <= m; i++) {
        const cx = X[a] + (ex * i) / m, cy = Y[a] + (ey * i) / m, cz = Z[a] + (ez * i) / m;
        const x1 = Math.floor((cx + pad) / CELL), y1 = Math.floor((cy + pad) / CELL), z1 = Math.floor((cz + pad) / CELL);
        for (let x = Math.floor((cx - pad) / CELL); x <= x1; x++)
          for (let y = Math.floor((cy - pad) / CELL); y <= y1; y++)
            for (let z = Math.floor((cz - pad) / CELL); z <= z1; z++) cells.add(cellKey(x, y, z));
      }
      for (const c of cells) {
        const list = grid.get(c);
        if (list) list.push(k);
        else grid.set(c, [k]);
      }
    }
    seen.clear();
    const out: number[] = [];
    for (let k = 0; k < B; k++) {
      const a = BA[k], b = BB[k], g = BR[k] + AIM / 2 + SLACK / 2;
      LO[k * 3] = Math.min(X[a], X[b]) - g, LO[k * 3 + 1] = Math.min(Y[a], Y[b]) - g, LO[k * 3 + 2] = Math.min(Z[a], Z[b]) - g;
      HI[k * 3] = Math.max(X[a], X[b]) + g, HI[k * 3 + 1] = Math.max(Y[a], Y[b]) + g, HI[k * 3 + 2] = Math.max(Z[a], Z[b]) + g;
    }
    for (const list of grid.values()) {
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
          const x = list[i], y = list[j]; // each list is in body order, so x < y
          const a = BA[x], b = BB[x], c = BA[y], d = BB[y];
          if (a === c || a === d || b === c || b === d) continue;
          if (M[a] + M[b] + M[c] + M[d] === 0) continue;
          // boxes grown by half of what either could need: apart, they can't come close before the next grid
          if (LO[x * 3] > HI[y * 3] || LO[y * 3] > HI[x * 3] || LO[x * 3 + 1] > HI[y * 3 + 1] || LO[y * 3 + 1] > HI[x * 3 + 1] || LO[x * 3 + 2] > HI[y * 3 + 2] || LO[y * 3 + 2] > HI[x * 3 + 2]) continue;
          const h = x * B + y;
          if (seen.has(h)) continue;
          seen.add(h);
          out.push(x, y);
        }
    }
    return out;
  };

  const shove = (i: number, k: number) => ((DX[i] += cdx * k), (DY[i] += cdy * k), (DZ[i] += cdz * k));
  /** Move body p–r so its point at u moves by `share` along the push. */
  const move = (p: number, r: number, u: number, share: number) => {
    const kp = M[p] > 0 ? 1 : 0, kr = M[r] > 0 ? 1 : 0;
    if (p === r) return void (kp && shove(p, share));
    const den = Math.max(0.25, (1 - u) * (1 - u) * kp + u * u * kr);
    if (kp) shove(p, (share * (1 - u)) / den);
    if (kr) shove(r, (share * u) / den);
  };
  // the near pairs are found with SLACK to spare, so they hold until something has moved half of that
  let pairs: number[] = [];
  const drift = new Float64Array(n);
  let stale = true;
  let fewest = Infinity, since = 0;
  for (let round = 0; round < rounds; round++) {
    DX.fill(0), DY.fill(0), DZ.fill(0);
    let any = false;
    let tight = 0;
    if (stale) {
      pairs = pairsNear();
      drift.fill(0);
      stale = false;
      lastUntangle.grids++;
    }
    lastUntangle.rounds = round + 1;
    lastUntangle.pairs = pairs.length / 2;
    for (let q = 0; q < pairs.length; q += 2) {
      const x = pairs[q], y = pairs[q + 1];
      const need = BR[x] + BR[y] + (BL[x] || BL[y] ? AIM : 1.2); // two points need only not overlap
      closest(x, y);
      let dist = Math.hypot(cdx, cdy, cdz);
      if (dist >= need) continue;
      any = true;
      tight++;
      if (dist < 1e-6) {
        // right on top of each other: part along a direction fixed by the pair, so it's the same every time
        cdx = Math.sin(x * 12.9898 + y * 78.233);
        cdy = Math.cos(x * 4.1414 + y * 1.618);
        cdz = Math.sin(x + y * 0.5);
        dist = 0;
      }
      const l = Math.hypot(cdx, cdy, cdz) || 1;
      (cdx /= l), (cdy /= l), (cdz /= l);
      const a = BA[x], b = BB[x], c = BA[y], d = BB[y];
      const mx = (1 - cs) * M[a] + cs * M[b], my = (1 - ct) * M[c] + ct * M[d];
      if (mx + my === 0) continue;
      const over = (need - dist) * 0.55;
      move(a, b, cs, (over * mx) / (mx + my));
      move(c, d, ct, (-over * my) / (mx + my));
    }
    if (!any) break;
    // a handful of pairs it can't settle keep it going for nothing: stop once it's gone a while without getting better
    // (whatever is still too close is hidden below)
    if (tight < fewest) (fewest = tight), (since = 0);
    else if (++since >= 12) break;
    for (let i = 0; i < n; i++) {
      const l = Math.hypot(DX[i], DY[i], DZ[i]);
      if (!l) continue;
      const k = l > 6 ? 6 / l : 1; // a big tangle unwinds over a few rounds, not in one jump
      X[i] += DX[i] * k;
      Y[i] += DY[i] * k;
      Z[i] += DZ[i] * k;
      drift[i] += l * k;
      if (drift[i] > SLACK / 2) stale = true;
    }
  }
  points.forEach((p, i) => (p.at = [X[i], Y[i], Z[i]]));

  // whatever still touches: hide lines until no pair is left, each time the one in the most pairs (the less important
  // first on a tie). Hiding only ever removes pairs, so one measurement is enough; checkSpace proves it afterwards.
  let touching = checkSpace({ points, lines, index }, MARGIN0, TUBE0, true).lines;
  const byId = new Map(lines.map((l) => [l.id, l]));
  while (touching.length) {
    const count = new Map<string, number>();
    for (const t of touching) count.set(t.a, (count.get(t.a) ?? 0) + 1), count.set(t.b, (count.get(t.b) ?? 0) + 1);
    const [drop] = [...count.keys()].sort((p, q) => count.get(q)! - count.get(p)! || HIDE_FIRST[byId.get(p)!.kind] - HIDE_FIRST[byId.get(q)!.kind] || (p < q ? 1 : -1));
    byId.get(drop)!.hidden = true;
    touching = touching.filter((t) => t.a !== drop && t.b !== drop);
  }
}
