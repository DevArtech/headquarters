import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Outpost, Snapshot, Task } from "@hq/protocol";
import { RUN_KINDS, type RunSummary } from "@hq/protocol";
import { GARTH, MARGIN, SCALE, TIER, TUBE, buildSpace as rawBuild, checkSpace, driftInto, driftPlan, fibrePoints, segSeg, spaceFor as rawSpaceFor, spaceKey, type RunMemory, type Space, type V3 } from "../../web/src/graph/space.ts";

/**
 * Run memory as HQ's /api/run-memory would count it, made up per task from its id: one to seven kinds, each with a count.
 * (The real grouping, from a task's saved events, is tested in run-memory.test.ts.)
 */
function fakeMemory(s: Snapshot): RunMemory {
  const out: RunMemory = {};
  for (const t of s.tasks) {
    let h = 2166136261;
    for (const ch of t.id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    const kinds: RunSummary = RUN_KINDS.filter((_, i) => ((h >>> (i * 3)) & 7) < 4 || i === 5).map((kind, i) => ({ kind, count: 1 + ((h >>> (i * 4 + 1)) & 15) }));
    out[t.id] = kinds;
  }
  return out;
}
const buildSpace = (s: Snapshot) => rawBuild(s, fakeMemory(s));
const spaceFor = (s: Snapshot) => rawSpaceFor(s, fakeMemory(s));

// The 3D graph's layout (apps/web/src/graph/space.ts), on the same kinds of fixture as graph-layout.test.ts.

const here = path.dirname(fileURLToPath(import.meta.url));
type T = Partial<Task> & { id: string; parentIds?: string[] };
const task = (t: T, i = 0): Task => ({ title: `Task ${t.id}`, topic: "Work", status: "done", lane: "local", createdAt: 1000 + i, outpostId: "hq-local", ...t }) as unknown as Task;
const outpost = (id: string, extra: Partial<Outpost> = {}): Outpost => ({ id, name: id, hostname: `${id}-host`, status: "online", harnesses: [], ...extra }) as unknown as Outpost;
const LOCAL = outpost("hq-local", { embedded: true, hostname: "hq-host" });
const snapshot = (tasks: Task[], outposts: Outpost[] = [], agents: unknown[] = []): Snapshot =>
  ({ hq: { name: "HQ" }, garth: { state: "idle" }, outposts: [LOCAL, ...outposts], tasks, agents }) as unknown as Snapshot;

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
/** The same generator as graph-layout.test.ts. */
function generated(size: number, topics: number, outposts: number, seed: number, sessions = 0): Snapshot {
  const r = random(seed);
  const agents = Array.from({ length: sessions }, (_, i) => ({
    id: `a${i}`, outpostId: outposts && i % 2 ? `o${i % outposts}` : "hq-local", lane: i % 3 ? "local" : "cloud", status: "running", harness: "claude",
  }));
  const tasks: Task[] = [];
  for (let i = 0; i < size; i++) {
    const parents: string[] = [];
    if (i > 0 && r() < 0.8) parents.push(`t${Math.floor(r() * i)}`);
    if (i > 2 && r() < 0.12) {
      const extra = `t${Math.floor(r() * i)}`;
      if (!parents.includes(extra)) parents.push(extra);
    }
    tasks.push(task({
      id: `t${i}`, title: `Generated task number ${i} with a long title`, topic: `Topic ${Math.floor(r() * topics)}`, parentIds: parents,
      fromOperator: !parents.length || r() < 0.2, outpostId: outposts && r() < 0.15 ? `o${Math.floor(r() * outposts)}` : "hq-local",
      status: (["done", "running", "failed"] as const)[Math.floor(r() * 3)],
    }, i));
  }
  return snapshot(tasks, Array.from({ length: outposts }, (_, i) => outpost(`o${i}`)), agents);
}
function realShape(): Snapshot {
  const f = JSON.parse(fs.readFileSync(path.join(here, "fixtures/graph-shape.json"), "utf8")) as { outposts: string[]; tasks: T[] };
  return snapshot(f.tasks.map((t) => task(t)), [...f.outposts.map((id) => outpost(id)), outpost("hq-phone")]);
}

const FIXTURES: Record<string, () => Snapshot> = {
  "real shape": realShape,
  "no tasks": () => snapshot([]),
  "one task": () => snapshot([task({ id: "a", fromOperator: true })]),
  "60 tasks, 8 topics, 3 outposts, sessions": () => generated(60, 8, 3, 3, 5),
  "200 tasks, 40 topics, 4 outposts": () => generated(200, 40, 4, 6),
  "200 tasks, 3 topics, 12 outposts": () => generated(200, 3, 12, 7),
  "200 tasks, 1 topic": () => generated(200, 1, 0, 11),
  "200 tasks, 12 topics, 2 outposts, sessions": () => generated(200, 12, 2, 13, 8),
  "60 tasks, 3 Experts": () => withExperts(generated(60, 8, 3, 3, 5), 3),
  "200 tasks, 5 Experts": () => withExperts(generated(200, 12, 2, 13, 8), 5),
};

/** The same, with Experts: every fifth task dispatched with one of them, and one Expert no task has used. */
function withExperts(s: Snapshot, n: number): Snapshot {
  const experts = Array.from({ length: n }, (_, i) => ({ id: `x${i}`, name: `Expert ${i}`, notes: i * 7, sources: i, state: "ready" as const }));
  s.tasks.forEach((t, i) => i % 5 === 0 && n > 1 && (t.expert = `x${i % (n - 1)}`));
  return { ...s, experts };
}

const radius = (p: V3) => Math.hypot(...p);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

for (const [name, make] of Object.entries(FIXTURES)) {
  test(`3D: no two lines touch, ${name}`, () => {
    const t0 = performance.now();
    const space = buildSpace(make());
    const ms = performance.now() - t0;
    const { lines, nodes } = checkSpace(space);
    const hidden = space.lines.filter((l) => l.hidden);
    console.log(`  ${name}: ${space.points.length} points, ${space.lines.length} lines, ${hidden.length} hidden, ${nodes.length} point-on-line, ${Math.round(ms)}ms`);
    assert.deepEqual(lines, [], `lines touch: ${JSON.stringify(lines.slice(0, 5))}`);
    // and with every point's drift budget added, so they can't touch at any moment of the animation either
    const moving = checkSpace(space, MARGIN, TUBE, true).lines;
    assert.deepEqual(moving, [], `lines could touch while drifting: ${JSON.stringify(moving.slice(0, 5))}`);
    assert.ok(hidden.length <= Math.max(2, space.lines.length * 0.02), `${hidden.length} of ${space.lines.length} lines had to hide`);
    assert.ok(ms < 3000, `layout took ${Math.round(ms)}ms`);
  });
}

test("3D: tiers' average radii run outposts < tasks < memory, while single points may overlap tiers", () => {
  for (const name of ["200 tasks, 40 topics, 4 outposts", "200 tasks, 3 topics, 12 outposts", "real shape"]) {
    const space = buildSpace(FIXTURES[name]());
    const r = (k: string) => space.points.filter((p) => p.kind === k).map((p) => radius(p.at));
    const out = mean(r("outpost")), tasks = mean(r("task")), mem = mean(r("memory"));
    assert.ok(out < tasks && tasks < mem, `${name}: outposts ${out.toFixed(0)}, tasks ${tasks.toFixed(0)}, memory ${mem.toFixed(0)}`);
    if (name !== "real shape") {
      // organic, not shells: the furthest task is further out than the nearest memory point
      assert.ok(Math.max(...r("task")) > Math.min(...r("memory")), `${name}: tiers never overlap`);
    }
  }
});

test("3D: a deeper task in a chain sits further out than where it started", () => {
  const tasks = Array.from({ length: 8 }, (_, i) => task({ id: `c${i}`, parentIds: i ? [`c${i - 1}`] : [], fromOperator: i === 0 }, i));
  const space = buildSpace(snapshot(tasks));
  const at = (id: string) => radius(space.points[space.index.get(id)!].at);
  assert.ok(at("c7") > at("c0") + 5 * TIER.taskStep,`c0 ${at("c0").toFixed(0)}, c7 ${at("c7").toFixed(0)}`);
});

test("3D: the same input lays out the same, and adding a task moves the rest only a little", () => {
  const a = buildSpace(generated(200, 12, 2, 13, 8));
  const b = buildSpace(generated(200, 12, 2, 13, 8));
  assert.deepEqual(a.points.map((p) => p.at), b.points.map((p) => p.at));
  const more = generated(201, 12, 2, 13, 8);
  const c = buildSpace(more);
  const moved = a.points.map((p) => {
    const q = c.points[c.index.get(p.id)!];
    return Math.hypot(p.at[0] - q.at[0], p.at[1] - q.at[1], p.at[2] - q.at[2]);
  }).sort((x, y) => x - y);
  const median = moved[Math.floor(moved.length / 2)];
  assert.ok(median < 5 * SCALE,`half the points moved more than ${median.toFixed(1)} when one task was added`);
});

test("3D: status changes don't re-lay out (the layout is memoised on structure)", () => {
  const s = generated(60, 8, 3, 3, 5);
  const first = spaceFor(s);
  const restatused = { ...s, tasks: s.tasks.map((t) => ({ ...t, status: t.status === "done" ? "running" : t.status })) } as Snapshot;
  // fromGarth reads a parent's status only when fromOperator is unset, and the generator always sets it
  assert.equal(spaceFor(restatused), first);
});

test("3D: a task's run memory is one speck per kind its run did, finer than the task, on a faint thread each", () => {
  const space = buildSpace(FIXTURES["one task"]());
  const mem = space.points.filter((p) => p.kind === "memory");
  assert.deepEqual(mem.map((p) => p.memory), fakeMemory(FIXTURES["one task"]()).a.map((m) => m.kind), "one speck per kind, in its order");
  assert.ok(mem.every((p) => p.owner === "a" && p.id === `a#${p.memory}` && p.r < space.points[space.index.get("a")!].r), "memory points are finer than their task");
  assert.ok(space.lines.filter((l) => l.kind === "memory").length === mem.length, "one faint thread per memory point");
  // no memory: no specks; and a count changing alone never moves anything
  assert.equal(rawBuild(FIXTURES["one task"]()).points.filter((p) => p.kind === "memory").length, 0);
  const s = FIXTURES["60 tasks, 8 topics, 3 outposts, sessions"]();
  const m = fakeMemory(s);
  const more = Object.fromEntries(Object.entries(m).map(([id, kinds]) => [id, kinds.map((k) => ({ ...k, count: k.count + 7 }))]));
  assert.equal(spaceKey(s, m), spaceKey(s, more), "counts aren't structure");
  const missing = RUN_KINDS.find((k) => !(m.t0 ?? []).some((x) => x.kind === k))!;
  assert.notEqual(spaceKey(s, m), spaceKey(s, { ...m, t0: [...(m.t0 ?? []), { kind: missing, count: 1 }] }), "a new kind is");
});

test("3D: a task's specks sit round it on a small shell, in every direction, not trailing off one way", () => {
  // a task whose run did every kind of thing: seven specks
  const t = task({ id: "busy", fromOperator: true });
  const all = { busy: [...RUN_KINDS].map((kind) => ({ kind, count: 3 })) };
  const space = rawBuild(snapshot([t]), all);
  const at = (id: string) => space.points[space.index.get(id)!].at;
  const centre = at("busy");
  const offs = space.points.filter((p) => p.owner === "busy").map((p) => p.at.map((v, i) => v - centre[i]) as V3);
  assert.equal(offs.length, 7);
  const dist = offs.map((o) => Math.hypot(...o));
  assert.ok(Math.max(...dist) / Math.min(...dist) < 1.6, `a shell, not a scatter: ${dist.map((d) => d.toFixed(2)).join(", ")}`);
  // they surround it: the mean of their directions is short, leaning only a little away from G.A.R.T.H.
  const unit = offs.map((o) => o.map((v) => v / Math.hypot(...o)));
  const mean = [0, 1, 2].map((i) => unit.reduce((a, u) => a + u[i], 0) / unit.length);
  const out = centre.map((v) => v / Math.hypot(...centre));
  const lean = mean[0] * out[0] + mean[1] * out[1] + mean[2] * out[2];
  assert.ok(Math.hypot(...mean) < 0.6, `their directions average to ${Math.hypot(...mean).toFixed(2)}: they trail off one way`);
  assert.ok(lean > 0, "they lean outward, away from G.A.R.T.H.");
  // every pair of specks well apart (spread evenly, not bunched)
  let closest = Infinity;
  for (let i = 0; i < unit.length; i++) for (let j = i + 1; j < unit.length; j++) closest = Math.min(closest, Math.acos(Math.max(-1, Math.min(1, unit[i][0] * unit[j][0] + unit[i][1] * unit[j][1] + unit[i][2] * unit[j][2]))));
  assert.ok(closest > 0.45, `two specks only ${closest.toFixed(2)} rad apart round their task`);
  assert.deepEqual(checkSpace(space, MARGIN, TUBE, true).lines, []);
});

test("3D: the checker catches lines that touch, and passes lines that only look crossed", () => {
  const p = (id: string, at: V3) => ({ id, kind: "task" as const, at, r: 1, cloud: "x" });
  const mk = (pts: ReturnType<typeof p>[], lines: Array<[string, string]>): Pick<Space, "points" | "lines" | "index"> => ({
    points: pts, index: new Map(pts.map((q, i) => [q.id, i])), lines: lines.map(([a, b]) => ({ id: `${a}-${b}`, a, b, kind: "lineage" as const })),
  });
  // an X in one plane: a real crossing
  const crossing = mk([p("a", [-50, 0, 0]), p("b", [50, 0, 0]), p("c", [0, -50, 0]), p("d", [0, 50, 0])], [["a", "b"], ["c", "d"]]);
  assert.equal(checkSpace(crossing).lines.length, 1);
  // the same X with one line lifted just under the margin: still too close
  const close = mk([p("a", [-50, 0, 0]), p("b", [50, 0, 0]), p("c", [0, -50, 2 * TUBE + MARGIN * 0.5]), p("d", [0, 50, 2 * TUBE + MARGIN * 0.5])], [["a", "b"], ["c", "d"]]);
  assert.equal(checkSpace(close).lines.length, 1);
  // lifted well clear: looks crossed from the front, but doesn't touch
  const clear = mk([p("a", [-50, 0, 0]), p("b", [50, 0, 0]), p("c", [0, -50, 10]), p("d", [0, 50, 10])], [["a", "b"], ["c", "d"]]);
  assert.deepEqual(checkSpace(clear).lines, []);
  // two lines from one point don't count
  const fan = mk([p("a", [0, 0, 0]), p("b", [50, 0, 0]), p("c", [50, 0.1, 0])], [["a", "b"], ["a", "c"]]);
  assert.deepEqual(checkSpace(fan).lines, []);
  // and a constructed violation inside a real layout is caught too
  const space = buildSpace(FIXTURES["200 tasks, 40 topics, 4 outposts"]());
  const lineage = space.lines.filter((l) => !l.hidden && l.kind === "lineage" && l.a !== GARTH);
  const x = lineage[0];
  const y = lineage.find((l) => ![x.a, x.b].includes(l.a) && ![x.a, x.b].includes(l.b))!;
  const broken = { ...space, points: space.points.map((q) => ({ ...q })) };
  const at = (id: string) => broken.points[broken.index.get(id)!];
  at(y.a).at = [...at(x.a).at.map((v, i) => (v + at(x.b).at[i]) / 2 + (i === 2 ? -20 : 0))] as V3;
  at(y.b).at = [...at(x.a).at.map((v, i) => (v + at(x.b).at[i]) / 2 + (i === 2 ? 20 : 0))] as V3;
  assert.ok(checkSpace(broken).lines.some((t) => (t.a === x.id && t.b === y.id) || (t.a === y.id && t.b === x.id)), "the planted crossing wasn't found");
});

test("3D: with the toggle off, nothing of the 3D graph loads or runs", async () => {
  const { saved3d, GRAPH_3D_KEY } = await import("../../web/src/graph/mode.ts");
  const store = (v: string | null) => ({ getItem: (k: string) => (k === GRAPH_3D_KEY ? v : null) });
  assert.equal(saved3d(store(null)), false, "off by default");
  assert.equal(saved3d(store("off")), false);
  assert.equal(saved3d(store("on")), true);
  assert.equal(saved3d({ getItem: () => { throw new Error("private mode"); } }), false);
  const web = path.join(here, "../../web/src");
  const src = (f: string) => fs.readFileSync(path.join(web, f), "utf8");
  // the page reaches the 3D code only through GraphSwitch's lazy import(), which runs only with the toggle on
  const sw = src("graph/GraphSwitch.tsx");
  assert.match(src("App.tsx"), /import \{ GraphView \} from "\.\/graph\/GraphSwitch"/);
  assert.doesNotMatch(sw, /^import .*(Graph3D|space|graph3d-view)/m, "GraphSwitch must not import the 3D code statically");
  assert.match(sw, /lazy\(\(\) => import\("\.\/Graph3D"\)\)/);
  assert.match(sw, /if \(!on \|\| failed\) return <Graph \/>;/, "off: the flat graph, as it was");
  // and nothing the page loads up front imports it either: walk the static imports from the entry (main.tsx), the
  // way the bundler does. import() and new Worker(...) are where loading stops, and `import type` is erased. VR
  // (xr/XrEntry, xr/xr-scene) uses the 3D layout on purpose, but App reaches it only through a lazy import(),
  // rendered only with VR on, so a walk (not a scan of every file) is the right check.
  const threeD = /graph\/(Graph3D|graph3d-view|space|space-worker|SpeckDetails|run-memory-client)\.tsx?$/;
  const resolve = (from: string, spec: string) => {
    const base = path.resolve(path.dirname(from), spec.replace(/\?.*$/, ""));
    return ["", ".ts", ".tsx", "/index.ts", "/index.tsx"].map((x) => base + x).find((p) => /\.tsx?$/.test(p) && fs.existsSync(p));
  };
  const reached = new Set<string>();
  const walk = (file: string) => {
    if (reached.has(file)) return;
    reached.add(file);
    const code = fs.readFileSync(file, "utf8");
    for (const m of code.matchAll(/^\s*(?:import|export)\s+(?!type\s)(?:[^"';]*?\s+from\s+)?"(\.{1,2}\/[^"]+)"/gm)) {
      const next = resolve(file, m[1]!);
      if (next) walk(next);
    }
  };
  walk(path.join(web, "main.tsx"));
  const rel = (p: string) => path.relative(web, p).replace(/\\/g, "/");
  assert.ok(reached.size > 30 && [...reached].some((p) => rel(p) === "graph/Graph.tsx"), "the walk reaches the page's code, including the flat graph");
  for (const f of reached) assert.doesNotMatch(rel(f), threeD, `${rel(f)} is loaded up front, but it's part of the 3D graph`);
  // the walk does find 3D code where it's statically imported (so a pass above means something)
  reached.clear();
  walk(path.join(web, "graph/Graph3D.tsx"));
  assert.ok([...reached].some((p) => /graph\/space\.ts$/.test(rel(p))), "the walk follows Graph3D's imports to space.ts");
  // VR, the other way in: only a lazy import() from App, rendered only while VR is on (off by default)
  const app = src("App.tsx");
  assert.match(app, /const XrEntry = lazy\(\(\) => import\("\.\/xr\/XrEntry"\)\);/);
  assert.match(app, /\{xrOn && \(\s*<Suspense fallback=\{null\}>\s*<XrEntry \/>/);
  assert.match(src("xr/mode.ts"), /on: read\(XR_KEY\) === "on"/, "VR is off unless turned on");
});

test("3D: the animation's drift stays inside each point's budget, and no lines touch at any sampled moment", () => {
  for (const name of ["real shape", "200 tasks, 40 topics, 4 outposts", "200 tasks, 1 topic"]) {
    const space = buildSpace(FIXTURES[name]());
    const plan = driftPlan(space);
    const base = new Float64Array(space.points.flatMap((p) => p.at));
    const out = new Float64Array(base.length);
    assert.ok(space.points.some((p) => p.kind === "memory" && (p.drift ?? 0) > 0) && space.points[space.index.get(GARTH)!].drift === 0);
    for (const t of [0, 3.7, 19.2, 43.1, 111.7, 1000.3]) {
      driftInto(plan, base, t, 1, out);
      let worst = 0;
      const moved = space.points.map((p, i) => {
        const d = Math.hypot(out[i * 3] - base[i * 3], out[i * 3 + 1] - base[i * 3 + 1], out[i * 3 + 2] - base[i * 3 + 2]);
        worst = Math.max(worst, d - (p.drift ?? 0));
        return { ...p, at: [out[i * 3], out[i * 3 + 1], out[i * 3 + 2]] as V3 };
      });
      assert.ok(worst <= 1e-9, `${name} at ${t}s: a point drifted ${worst} past its budget`);
      const touching = checkSpace({ points: moved, lines: space.lines, index: space.index }).lines;
      assert.deepEqual(touching, [], `${name} at ${t}s: ${JSON.stringify(touching.slice(0, 3))}`);
    }
    // the memory swarm really moves, and a memory speck moves more than its task
    driftInto(plan, base, 30, 1, out);
    const shift = (k: string) => mean(space.points.map((p, i) => (p.kind === k ? Math.hypot(out[i * 3] - base[i * 3], out[i * 3 + 1] - base[i * 3 + 1], out[i * 3 + 2] - base[i * 3 + 2]) : NaN)).filter((x) => !Number.isNaN(x)));
    assert.ok(shift("memory") > shift("task") && shift("task") > 0, `${name}: memory ${shift("memory")}, task ${shift("task")}`);
  }
});

/** How evenly the tasks wrap round G.A.R.T.H.: the biggest empty cap of sky, and the share of all directions near a task. */
function evenness(space: Space) {
  const dirs = space.points.filter((p) => p.kind === "task").map((p) => {
    const l = Math.hypot(...p.at);
    return p.at.map((v) => v / l) as V3;
  });
  let worst = 0, near = 0;
  const N = 1500;
  for (let i = 0; i < N; i++) {
    const z = 1 - (2 * (i + 0.5)) / N, a = i * Math.PI * (3 - Math.sqrt(5)), q = Math.sqrt(1 - z * z);
    const f = [q * Math.cos(a), z, q * Math.sin(a)];
    let best = Math.PI;
    for (const d of dirs) best = Math.min(best, Math.acos(Math.max(-1, Math.min(1, f[0] * d[0] + f[1] * d[1] + f[2] * d[2]))));
    worst = Math.max(worst, best);
    if (best < 0.45) near++;
  }
  return { worst, near: near / N };
}

test("3D: topic clouds spread evenly round G.A.R.T.H., with no big empty region", () => {
  for (const [name, most, least] of [
    ["real shape", 0.8, 0.8],
    ["60 tasks, 8 topics, 3 outposts, sessions", 0.65, 0.95],
    ["200 tasks, 40 topics, 4 outposts", 0.45, 0.99],
    ["200 tasks, 3 topics, 12 outposts", 0.65, 0.97],
    ["200 tasks, 1 topic", 0.55, 0.98],
    ["200 tasks, 12 topics, 2 outposts, sessions", 0.45, 0.99],
  ] as const) {
    const e = evenness(buildSpace(FIXTURES[name]()));
    assert.ok(e.worst <= most && e.near >= least, `${name}: biggest empty cap ${e.worst.toFixed(2)} rad, ${(e.near * 100).toFixed(0)}% of directions near a task`);
  }
});

test("3D: a whole new topic nudges the other clouds, it doesn't reshuffle them", () => {
  const before = buildSpace(FIXTURES["200 tasks, 12 topics, 2 outposts, sessions"]());
  const s = FIXTURES["200 tasks, 12 topics, 2 outposts, sessions"]();
  const after = buildSpace({ ...s, tasks: [...s.tasks, task({ id: "fresh", topic: "A brand new topic", fromOperator: true }, 999)] } as Snapshot);
  const angle = (a: V3, b: V3) => Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b)))));
  const turned = before.points.filter((p) => p.kind === "task").map((p) => angle(p.at, after.points[after.index.get(p.id)!].at)).sort((x, y) => x - y);
  const median = turned[Math.floor(turned.length / 2)];
  console.log(`  a new topic turns the median task by ${median.toFixed(3)} rad`);
  assert.ok(median < 0.15, `the median task turned ${median.toFixed(2)} rad round G.A.R.T.H. when one new topic appeared`);
});

test("3D: fibres bow gently, and checked as the curves they are, never touch", () => {
  for (const name of ["real shape", "200 tasks, 12 topics, 2 outposts, sessions", "200 tasks, 3 topics, 12 outposts"]) {
    const space = buildSpace(FIXTURES[name]());
    const at = (id: string) => space.points[space.index.get(id)!].at;
    const vis = space.lines.filter((l) => !l.hidden);
    const between = vis.filter((l) => l.a !== GARTH && l.kind !== "memory");
    const bowed = between.filter((l) => l.bend);
    assert.ok(bowed.length >= between.length * 0.5, `${name}: only ${bowed.length} of ${between.length} links between nodes bow`);
    assert.ok(vis.filter((l) => l.a === GARTH || l.kind === "memory").every((l) => !l.bend), "G.A.R.T.H.'s links and memory threads stay straight");
    const curves = vis.map((l) => {
      const pts = fibrePoints(at(l.a), at(l.b), l.bend, 8);
      return { l, pts, lo: [0, 1, 2].map((j) => Math.min(...pts.map((p) => p[j]))), hi: [0, 1, 2].map((j) => Math.max(...pts.map((p) => p[j]))) };
    });
    const polyDist = (p: V3[], q: V3[]) => {
      let d = Infinity;
      for (let i = 0; i + 1 < p.length; i++) for (let j = 0; j + 1 < q.length; j++) d = Math.min(d, segSeg(p[i], p[i + 1], q[j], q[j + 1]).dist);
      return d;
    };
    let worst = Infinity, worstShared = Infinity;
    for (let i = 0; i < curves.length; i++)
      for (let j = i + 1; j < curves.length; j++) {
        const x = curves[i], y = curves[j];
        if ([0, 1, 2].some((k) => x.lo[k] > y.hi[k] + 1 || y.lo[k] > x.hi[k] + 1)) continue;
        const shared = [x.l.a, x.l.b].find((id) => id === y.l.a || id === y.l.b);
        if (!shared) worst = Math.min(worst, polyDist(x.pts, y.pts) - 2 * TUBE);
        else if (x.l.bend || y.l.bend) {
          // fibres meeting at a node may only meet there: away from it they stay apart
          const away = (c: typeof x) => (c.l.a === shared ? c.pts : [...c.pts].reverse()).slice(2);
          worstShared = Math.min(worstShared, polyDist(away(x), away(y)) - 2 * TUBE);
        }
      }
    assert.ok(worst >= MARGIN * 0.999, `${name}: two curved fibres come within ${worst.toFixed(3)} (the margin is ${MARGIN.toFixed(3)})`);
    assert.ok(worstShared > 0, `${name}: two fibres from one node cross away from it (${worstShared.toFixed(3)})`);
  }
});

test("3D: segment distance is right on simple cases", () => {
  assert.equal(segSeg([0, 0, 0], [10, 0, 0], [5, -5, 3], [5, 5, 3]).dist, 3);
  assert.equal(segSeg([0, 0, 0], [10, 0, 0], [13, 0, 4], [20, 0, 4]).dist, 5);
  assert.equal(segSeg([0, 0, 0], [0, 0, 0], [0, 2, 0], [0, 2, 0]).dist, 2);
});

test("3D: Experts get their own tier between the core and the outposts, linked to G.A.R.T.H. and to their tasks", () => {
  const s = FIXTURES["60 tasks, 3 Experts"]();
  const space = buildSpace(s);
  const experts = space.points.filter((p) => p.kind === "expert");
  assert.deepEqual(experts.map((p) => p.expert).sort(), ["x0", "x1", "x2"]);
  const out = mean(space.points.filter((p) => p.kind === "outpost").map((p) => radius(p.at)));
  for (const p of experts) {
    assert.ok(radius(p.at) < out, `${p.id} at ${radius(p.at).toFixed(1)} is inside the outposts' ${out.toFixed(1)}`);
    assert.ok(space.lines.some((l) => l.a === GARTH && l.b === p.id && l.kind === "expert"), `${p.id} hangs off G.A.R.T.H.`);
    assert.equal(space.clouds.find((c) => c.id === p.cloud)?.name, `Expert ${p.expert!.slice(1)}`, "it focuses as its own cloud, by name");
  }
  for (const t of s.tasks.filter((t) => t.expert)) assert.ok(space.lines.some((l) => l.a === `expert:${t.expert}` && l.b === t.id), `${t.id} links to its Expert`);
  // the unused Expert has only its line to G.A.R.T.H.
  assert.equal(space.lines.filter((l) => l.a === "expert:x2" || l.b === "expert:x2").length, 1);
  // dispatching a task with an Expert changes the layout's key; a new note count doesn't
  const key = spaceKey(s);
  assert.equal(spaceKey({ ...s, experts: s.experts!.map((e) => ({ ...e, notes: e.notes + 5 })) }), key);
  const t = s.tasks.find((t) => !t.expert)!;
  t.expert = "x2";
  assert.notEqual(spaceKey(s), key);
});
