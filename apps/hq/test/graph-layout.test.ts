import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Outpost, Snapshot, Task } from "@hq/protocol";
import { driftAt, AMPLITUDE } from "../../web/src/graph/drift.ts";
import { layout, type AnyNode, type ConduitEdge } from "../../web/src/graph/layout.ts";
import { laneOverDrawn } from "../../web/src/graph/reach.ts";
import { focusLines } from "../../web/src/graph/reveal.ts";
import { check, conduitLine, pointSeg, sceneOf, segSegDist, strayOf, type Scene } from "../../web/src/graph/rules.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

type T = Partial<Task> & { id: string; parentIds?: string[] };

const task = (t: T, i = 0): Task => ({ title: `Task ${t.id}`, topic: "Work", status: "done", lane: "local", createdAt: 1000 + i, outpostId: "hq-local", ...t }) as unknown as Task;
const outpost = (id: string, extra: Partial<Outpost> = {}): Outpost => ({ id, name: id, hostname: `${id}-host`, status: "online", harnesses: [], ...extra }) as unknown as Outpost;
const LOCAL = outpost("hq-local", { embedded: true, hostname: "hq-host" });

function snapshot(tasks: Task[], outposts: Outpost[] = [], agents: unknown[] = []): Snapshot {
  return { hq: { name: "HQ" }, garth: { state: "idle" }, outposts: [LOCAL, ...outposts], tasks, agents } as unknown as Snapshot;
}

/** A small repeatable random source, so a failure here is a failure every run. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Tasks in `topics` clouds; each after the first few builds on an earlier one (sometimes more), and some come from the operator too. */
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
      id: `t${i}`,
      title: `Generated task number ${i} with a long title`,
      topic: `Topic ${Math.floor(r() * topics)}`,
      parentIds: parents,
      fromOperator: !parents.length || r() < 0.2,
      outpostId: outposts && r() < 0.15 ? `o${Math.floor(r() * outposts)}` : "hq-local",
      status: (["done", "running", "failed"] as const)[Math.floor(r() * 3)],
    }, i));
  }
  return snapshot(tasks, Array.from({ length: outposts }, (_, i) => outpost(`o${i}`)), agents);
}

/** The real graph's shape, with every id, title and topic replaced. */
function realShape(): Snapshot {
  const f = JSON.parse(fs.readFileSync(path.join(here, "fixtures/graph-shape.json"), "utf8")) as { outposts: string[]; tasks: T[] };
  return snapshot(f.tasks.map((t) => task(t)), [...f.outposts.map((id) => outpost(id)), outpost("hq-phone")]);
}

/** K3,3: three parents all feeding three children can't be drawn flat, so at least one line has to hide. */
function nonPlanar(): Snapshot {
  const parents = ["a", "b", "c"];
  return snapshot([
    ...parents.map((id, i) => task({ id, parentIds: [], fromOperator: true }, i)),
    ...["x", "y", "z"].map((id, i) => task({ id, parentIds: parents, fromOperator: false }, 3 + i)),
  ]);
}

const FIXTURES: Record<string, () => Snapshot> = {
  "real shape": realShape,
  "no tasks": () => snapshot([]),
  "no tasks, outposts": () => snapshot([], [outpost("o1"), outpost("o2"), outpost("o3"), outpost("o4"), outpost("o5"), outpost("o6")]),
  "one task": () => snapshot([task({ id: "t", parentIds: [], fromOperator: true })]),
  "one task, four outposts": () => snapshot([task({ id: "t", parentIds: [], outpostId: "o2", fromOperator: true })], ["o1", "o2", "o3", "o4"].map((id) => outpost(id))),
  "K3,3": nonPlanar,
  "K3,3 across clouds": () => {
    const s = nonPlanar();
    s.tasks.forEach((t, i) => (t.topic = `Topic ${i % 2}`));
    return s;
  },
  "12 tasks, 3 topics, 1 outpost": () => generated(12, 3, 1, 1),
  "30 tasks, 8 topics, 3 outposts": () => generated(30, 8, 3, 2),
  "60 tasks, 1 topic, 2 outposts": () => generated(60, 1, 2, 3),
  "60 tasks, 25 topics, 5 outposts": () => generated(60, 25, 5, 4),
  "120 tasks, 12 topics, 8 outposts": () => generated(120, 12, 8, 5),
  "200 tasks, 40 topics, 4 outposts": () => generated(200, 40, 4, 6),
  "200 tasks, 3 topics, 12 outposts": () => generated(200, 3, 12, 7),
  "60 tasks, 16 topics, 6 outposts, 6 sessions": () => generated(60, 16, 6, 4, 6),
  "20 tasks, 4 topics, 3 outposts, 24 sessions": () => generated(20, 4, 3, 8, 24),
  "sessions on HQ and an outpost": () => snapshot(
    [task({ id: "t", parentIds: [], fromOperator: true })],
    [outpost("o1"), outpost("o2")],
    [
      ...Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, outpostId: "o1", lane: "local", status: "running", harness: "claude" })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `h${i}`, outpostId: "hq-local", lane: i ? "cloud" : "local", status: "idle", harness: "claude" })),
    ],
  ),
};

const cloudsIn = (nodes: AnyNode[]) => nodes.filter((n) => n.type === "cloud").map((n) => n.id.slice("cloud:".length));
const states = (s: Snapshot) => [null, ...cloudsIn(layout(s, null).nodes)];
const report = (faults: ReturnType<typeof check>) => faults.slice(0, 8).map((v) => `${v.kind}: ${v.a} / ${v.b}`).join("\n") + (faults.length > 8 ? `\n…and ${faults.length - 8} more` : "");

for (const [name, make] of Object.entries(FIXTURES)) {
  test(`${name}: no violations in any state`, () => {
    const s = make();
    for (const open of states(s)) {
      const { nodes, edges } = layout(s, open);
      const faults = check(sceneOf(nodes, edges));
      assert.equal(faults.length, 0, `${faults.length} violations with ${open ?? "all clouds closed"}:\n${report(faults)}`);
    }
  });

  test(`${name}: a line from G.A.R.T.H. to an outpost is never hidden`, () => {
    const s = make();
    for (const open of states(s)) {
      const { nodes, edges } = layout(s, open);
      const outposts = nodes.filter((n) => n.type === "outpost");
      for (const o of outposts) {
        const line = edges.find((e) => e.source === "hq" && e.target === o.id);
        assert.ok(line && !line.hidden, `hq to ${o.id} hidden with ${open ?? "all clouds closed"}`);
      }
    }
  });

  test(`${name}: opening a cloud reveals nothing that was hidden`, () => {
    const s = make();
    const closed = new Set(layout(s, null).edges.filter((e) => e.hidden).map((e) => e.id));
    for (const open of states(s)) {
      for (const e of layout(s, open).edges) if (closed.has(e.id)) assert.ok(e.hidden, `${e.id} came back with ${open} open`);
    }
  });
}

test("no violations across a sweep of graph shapes, with every cloud open in turn", () => {
  for (let seed = 100; seed < 150; seed++) {
    const r = random(seed);
    const size = Math.floor(r() * 90), topics = 1 + Math.floor(r() * 14), outposts = Math.floor(r() * 9), sessions = r() < 0.3 ? Math.floor(r() * 9) : 0;
    const s = generated(size, topics, outposts, seed, sessions);
    for (const open of states(s)) {
      const { nodes, edges } = layout(s, open);
      const faults = check(sceneOf(nodes, edges));
      assert.equal(faults.length, 0, `seed ${seed} (${size} tasks, ${topics} topics, ${outposts} outposts, ${sessions} sessions), ${open ?? "closed"}:\n${report(faults)}`);
      for (const n of nodes) if (n.type === "outpost") assert.ok(!edges.find((e) => e.id === `hq-${n.id}`)?.hidden, `seed ${seed}: hq-${n.id} hidden`);
    }
  }
});

test("a cloud's node is centred on what it covers, so the camera frames it when it opens", () => {
  const s = realShape();
  for (const open of states(s)) {
    const { nodes } = layout(s, open);
    const tasksAt = new Map(nodes.filter((n) => n.type === "task").map((n) => [n.id, n.position]));
    for (const n of nodes) {
      if (n.type !== "cloud") continue;
      const { half, cloud } = n.data as { half: number; cloud: { tasks: Task[] } };
      const { x, y } = n.position;
      const pts = cloud.tasks.map((t) => tasksAt.get(t.id)!);
      for (const p of pts) assert.ok(Math.abs(p.x - x) <= half && Math.abs(p.y - y) <= half, `${t(p)} outside ${n.id}'s box`);
      // and it's snug: reaching far past its tasks on one side is what leaves the camera too far out and off centre
      const reach = Math.max(...pts.map((p) => Math.max(Math.abs(p.x - x), Math.abs(p.y - y))));
      const span = Math.max(Math.max(...pts.map((p) => p.x)) - Math.min(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.y)) - Math.min(...pts.map((p) => p.y)));
      assert.ok(reach <= span / 2 + 220, `${n.id} sits ${Math.round(reach)}px from its furthest task, across a span of ${Math.round(span)}px`);
    }
  }
  function t(p: { x: number; y: number }) { return `(${Math.round(p.x)}, ${Math.round(p.y)})`; }
});

test("the K3,3 fixtures really do have to hide something", () => {
  assert.ok(layout(nonPlanar(), null).edges.some((e) => e.hidden));
});

test("the real shape keeps every line it reasonably can", () => {
  const { edges } = layout(realShape(), null);
  assert.ok(edges.length >= 70, `only ${edges.length} lines: did the fixture lose its shape?`);
  assert.ok(edges.filter((e) => e.hidden).length <= 16, `${edges.filter((e) => e.hidden).length} of ${edges.length} lines hidden`);
});

// ── the checker itself ── a checker that passes everything is how the last guard went wrong

const hub = { id: "hq", type: "hq", position: { x: 0, y: 0 }, data: {} };
const dotNode = (id: string, x: number, y: number) => ({ id, type: "task", position: { x, y }, data: { dot: 4.5, open: false, task: { id } } });
const edge = (id: string, source: string, target: string, hidden?: boolean) => ({ id, source, target, hidden });
const scene = (nodes: unknown[], edges: unknown[]): Scene => sceneOf(nodes as never, edges as never);

test("the checker catches a line crossing a line", () => {
  const nodes = [dotNode("a", -100, 400), dotNode("b", 100, 400), dotNode("c", 0, 300), dotNode("d", 0, 500)];
  const faults = check(scene(nodes, [edge("ab", "a", "b"), edge("cd", "c", "d")]));
  assert.ok(faults.some((v) => v.kind === "line-crosses-line"), report(faults));
});

test("the checker catches a line within the drift of a dot, though it clears it at rest", () => {
  // the line's ends and the dot can each stray 2.5√2: 11.5px at rest isn't enough, and with the dot's 4.5 radius it's still not touching
  const nodes = [dotNode("a", 0, 400), dotNode("b", 300, 400), dotNode("c", 150, 400 + 4.5 + 7)];
  const faults = check(scene(nodes, [edge("ab", "a", "b")]));
  assert.ok(faults.some((v) => v.kind === "line-over-node" && v.b === "c"), report(faults));
});

test("the checker catches a line through G.A.R.T.H.'s usage area, even one ending at G.A.R.T.H.", () => {
  const nodes = [hub, dotNode("a", 0, 600)];
  const faults = check(scene(nodes, [edge("hq-a", "hq", "a")]));
  assert.ok(faults.some((v) => v.kind === "line-over-label" && v.b === "hq:label"), report(faults));
});

test("the checker catches a line through G.A.R.T.H. that doesn't end there", () => {
  const nodes = [hub, dotNode("a", -400, -50), dotNode("b", 400, -50)];
  const faults = check(scene(nodes, [edge("ab", "a", "b")]));
  assert.ok(faults.some((v) => v.kind === "line-over-node" && v.b === "hq"), report(faults));
});

test("the checker catches two lines from one node running together, and lets them meet at the node otherwise", () => {
  const together = [dotNode("a", 0, 400), dotNode("b", 300, 400), dotNode("c", 600, 405)];
  assert.ok(check(scene(together, [edge("ab", "a", "b"), edge("ac", "a", "c")])).some((v) => v.kind === "lines-overlap" || v.kind === "line-over-node"));
  const apart = [dotNode("a", 0, 400), dotNode("b", 300, 400), dotNode("c", 0, 700)];
  assert.deepEqual(check(scene(apart, [edge("ab", "a", "b"), edge("ac", "a", "c")])), []);
});

test("the checker catches a line through a cloud it has no end in, and over a cloud's name", () => {
  const cloud = {
    id: "cloud:x", type: "cloud", position: { x: 0, y: 400 },
    data: { cloud: { name: "X", tasks: [{ id: "t" }] }, open: false, outline: "M-50 -50 L50 -50 L50 50 L-50 50 Z", top: -50, bottom: 50, half: 52 },
  };
  const nodes = [cloud, dotNode("t", 0, 400), dotNode("a", -400, 400), dotNode("b", 400, 420)];
  const through = check(scene(nodes, [edge("ab", "a", "b")]));
  assert.ok(through.some((v) => v.kind === "line-through-cloud"), report(through));
  const name = [cloud, dotNode("t", 0, 400), dotNode("a", -400, 470), dotNode("b", 400, 470)];
  const over = check(scene(name, [edge("ab", "a", "b")]));
  assert.ok(over.some((v) => v.kind === "line-over-label" && v.b === "cloud:x:label"), report(over));
});

test("the checker ignores a hidden line", () => {
  const nodes = [dotNode("a", -100, 400), dotNode("b", 100, 400), dotNode("c", 0, 300), dotNode("d", 0, 500)];
  assert.deepEqual(check(scene(nodes, [edge("ab", "a", "b"), edge("cd", "c", "d", true)])), []);
});

test("the margins really do cover the drift: no instant of it breaks a clean graph", () => {
  // sampled, independently of the proof in rules.ts: the real drift, on the real shape's visible lines
  for (const open of [null, ...cloudsIn(layout(realShape(), null).nodes)]) {
    const { nodes, edges } = layout(realShape(), open);
    const { bodies, lines } = sceneOf(nodes, edges);
    const typeOf = new Map(nodes.map((n) => [n.id, n.type]));
    const moved = (id: string, at: { x: number; y: number }, t: number) => {
      const a = AMPLITUDE[typeOf.get(id) ?? ""];
      if (!a) return at;
      const d = driftAt(id, a, t);
      return { x: at.x + d.x, y: at.y + d.y };
    };
    for (let t = 0; t < 600; t += 13.7) {
      const now = lines.map((l) => ({ ...l, a: moved(l.source, l.a, t), b: moved(l.target, l.b, t) }));
      for (let i = 0; i < now.length; i++) {
        for (let j = i + 1; j < now.length; j++) {
          const l = now[i], m = now[j];
          const shared = l.source === m.source || l.source === m.target || l.target === m.source || l.target === m.target;
          if (!shared) assert.ok(segSegDist(l.a, l.b, m.a, m.b) > 0, `${l.id} touches ${m.id} at ${t}s`);
        }
        for (const o of bodies) {
          if (o.kind !== "task" || o.owners.has(now[i].source) || o.owners.has(now[i].target)) continue;
          const at = moved(o.id, o, t);
          assert.ok(pointSeg(at, now[i].a, now[i].b) > o.r!, `${now[i].id} touches ${o.id} at ${t}s`);
        }
      }
    }
  }
});

test("how far a node can stray allows for both axes peaking together", () => {
  assert.ok(Math.abs(strayOf("outpost") - 5 * Math.SQRT2) < 1e-9);
  let most = 0;
  for (let t = 0; t < 2000; t += 0.25) most = Math.max(most, Math.hypot(driftAt("x", 5, t).x, driftAt("x", 5, t).y));
  assert.ok(most > 5, `expected the diagonal to go past the amplitude, got ${most}`);
  assert.ok(most <= strayOf("outpost"), `strayed ${most}`);
});

// ── selection ──

const selected = (edges: ConduitEdge[], id: string | null) => focusLines(edges, { selected: id, selectedTask: id, open: new Set() });

test("selecting a task reveals all its lines, lit, and deselecting restores them", () => {
  for (const make of [realShape, nonPlanar, () => generated(60, 8, 3, 11)]) {
    const s = make();
    const { nodes, edges } = layout(s, null);
    const before = edges.map((e) => [e.id, !!e.hidden]);
    for (const n of nodes.filter((nd) => nd.type === "task")) {
      const shown = selected(edges, n.id);
      const mine = shown.filter((e) => e.source === n.id || e.target === n.id);
      const expected = (n.data as { task: Task }).task.parentIds?.length ?? 0;
      assert.ok(mine.length >= expected, `${n.id} has ${mine.length} lines, but ${expected} parents`);
      for (const e of mine) {
        assert.equal(e.hidden, false, `${e.id} stays hidden with ${n.id} selected`);
        assert.equal(e.className, "lit");
      }
      // and nothing else comes back with it
      const elsewhere = shown.filter((e) => e.source !== n.id && e.target !== n.id);
      for (const e of elsewhere) assert.equal(!!e.hidden, !!edges.find((o) => o.id === e.id)!.hidden);
    }
    assert.deepEqual(selected(edges, null).map((e) => [e.id, !!e.hidden]), before);
  }
});

test("the K3,3 fixture has a hidden line for a task, and selecting that task shows it", () => {
  const { edges } = layout(nonPlanar(), null);
  const line = edges.find((e) => e.hidden)!;
  assert.ok(line, "nothing was hidden");
  assert.equal(selected(edges, line.target).find((e) => e.id === line.id)!.hidden, false);
  assert.equal(selected(edges, null).find((e) => e.id === line.id)!.hidden, true);
});

test("selecting a task breaks the rules only with the lines it reveals", () => {
  const s = realShape();
  const { nodes, edges } = layout(s, null);
  for (const n of nodes.filter((nd) => nd.type === "task")) {
    const shown = selected(edges, n.id);
    const others = shown.filter((e) => e.source !== n.id && e.target !== n.id);
    assert.deepEqual(check(sceneOf(nodes, others)), []);
  }
});

test("an open cloud alone, or selecting something other than a task, shows nothing more", () => {
  const s = realShape();
  for (const open of states(s)) {
    const { nodes, edges } = layout(s, open);
    const inCloud = new Set(nodes.filter((n) => n.type === "task" && (n.data as { open: boolean }).open).map((n) => n.id));
    const opened = focusLines(edges, { selected: null, selectedTask: null, open: inCloud });
    assert.deepEqual(opened.map((e) => [e.id, !!e.hidden]), edges.map((e) => [e.id, !!e.hidden]));
    const outpostPicked = focusLines(edges, { selected: "o1", selectedTask: null, open: new Set() });
    assert.deepEqual(outpostPicked.map((e) => [e.id, !!e.hidden]), edges.map((e) => [e.id, !!e.hidden]));
  }
});

// ── G.A.R.T.H. reading from a task ──

test("a read follows drawn lines where it can, and skips a hidden hop rather than drawing it", () => {
  const at = new Map([["hq", { x: 0, y: 0 }], ["p", { x: 100, y: 0 }], ["t", { x: 200, y: 0 }]]);
  const direct = { id: "hq-t", source: "hq", target: "t", hidden: true };
  const viaParent = [{ id: "hq-p", source: "hq", target: "p" }, { id: "p-t", source: "p", target: "t" }];
  assert.deepEqual(laneOverDrawn([direct, ...viaParent], at, "t").map((h) => h.id), ["hq-p", "p-t"]);
  // no drawn way there: the lane runs by the hidden line, which isn't on the page, so nothing shows on it
  const hiddenHop = [{ id: "hq-p", source: "hq", target: "p" }, { id: "p-t", source: "p", target: "t", hidden: true }];
  assert.deepEqual(laneOverDrawn(hiddenHop, at, "t").map((h) => h.id), ["hq-p", "p-t"]);
});

test("a hidden line isn't given to the page to draw", () => {
  const { nodes, edges } = layout(nonPlanar(), null);
  const line = edges.find((e) => e.hidden)!;
  assert.ok(!sceneOf(nodes, edges).lines.some((l) => l.id === line.id));
  // React Flow doesn't render a hidden edge at all: no line, pulses or band, and they're back the moment it's revealed
  assert.equal(focusLines(edges, { selected: null, selectedTask: null, open: new Set() }).find((e) => e.id === line.id)!.hidden, true);
});

// ── straight lines ──

test("every line is drawn with exactly two points", () => {
  for (const make of Object.values(FIXTURES)) {
    const s = make();
    for (const open of states(s).slice(0, 3)) {
      const { nodes, edges } = layout(s, open);
      const at = new Map(nodes.map((n) => [n.id, n.position]));
      for (const e of edges) {
        const a = at.get(e.source)!, b = at.get(e.target)!;
        assert.ok(a && b, `${e.id} has a missing end`);
        const { path: d } = conduitLine(a.x, a.y, b.x, b.y, e.data?.trimStart ?? 0, e.data?.trimEnd ?? 0);
        assert.match(d, /^M[-\d.e]+,[-\d.e]+ L[-\d.e]+,[-\d.e]+$/, `${e.id}: ${d}`);
      }
    }
  }
});

test("the conduit view draws only that path", () => {
  const source = fs.readFileSync(path.join(here, "../../web/src/graph/edges.tsx"), "utf8");
  assert.match(source, /conduitLine\(/);
  assert.doesNotMatch(source, /getBezierPath|getSmoothStepPath|getStraightPath|getSimpleBezierPath/);
});

// ── stability ──

function geometry(s: Snapshot, open: string | null) {
  const { nodes, edges } = layout(s, open);
  return { at: Object.fromEntries(nodes.map((n) => [n.id, n.position])), hidden: edges.filter((e) => e.hidden).map((e) => e.id).sort() };
}

test("a status change moves nothing and hides nothing new", () => {
  const s = realShape();
  for (const open of states(s)) {
    const before = geometry(s, open);
    for (const status of ["running", "failed", "needs_input", "done", "queued"] as const) {
      const changed = { ...s, tasks: s.tasks.map((t) => ({ ...t, status })) } as Snapshot;
      const after = geometry(changed, open);
      assert.deepEqual(after.at, before.at, `something moved when every task went ${status}`);
      const present = new Set(layout(changed, open).edges.map((e) => e.id));
      // a task saved before fromOperator existed gets a line from G.A.R.T.H. by its parents' status, and may lose it: nothing else changes
      assert.deepEqual(after.hidden, before.hidden.filter((id) => present.has(id)), `which lines hide changed when every task went ${status}`);
    }
  }
});

test("the same tasks always land in the same places", () => {
  const a = geometry(generated(60, 8, 3, 21), null), b = geometry(generated(60, 8, 3, 21), null);
  assert.deepEqual(a, b);
  const c = geometry(realShape(), null);
  geometry(generated(30, 3, 1, 9), null); // something else in between
  assert.deepEqual(geometry(realShape(), null), c);
});

test("a new task doesn't rearrange everything", () => {
  const s = realShape();
  const before = geometry(s, null);
  const parent = s.tasks[s.tasks.length - 1];
  const grown = { ...s, tasks: [...s.tasks, task({ id: "new", topic: parent.topic, parentIds: [parent.id], fromOperator: false, createdAt: 99999 })] } as Snapshot;
  const after = geometry(grown, null);
  const far = Object.keys(before.at).filter((id) => Math.hypot(after.at[id].x - before.at[id].x, after.at[id].y - before.at[id].y) > 80);
  assert.ok(far.length <= Object.keys(before.at).length * 0.2, `${far.length} of ${Object.keys(before.at).length} nodes moved over 80px`);
  const flips = before.hidden.filter((id) => !after.hidden.includes(id)).length + after.hidden.filter((id) => !before.hidden.includes(id)).length;
  assert.ok(flips <= 6, `${flips} lines changed between hidden and shown`);
});

test("opening a cloud sends nothing flying", () => {
  const s = realShape();
  const closed = geometry(s, null);
  for (const open of states(s).slice(1)) {
    const after = geometry(s, open);
    const inside = new Set(layout(s, open).nodes.filter((n) => n.type === "task" && (n.data as { open: boolean }).open).map((n) => n.id));
    for (const [id, p] of Object.entries(closed.at)) {
      if (inside.has(id) || id === `cloud:${open}`) continue;
      const moved = Math.hypot(after.at[id].x - p.x, after.at[id].y - p.y);
      assert.ok(moved < 200, `${id} moved ${Math.round(moved)}px when ${open} opened`);
    }
  }
});

test("laying out the real shape from cold stays quick", () => {
  const s = realShape();
  const t0 = performance.now();
  layout({ ...s, tasks: s.tasks.map((t, i) => ({ ...t, id: t.id })), hq: { name: `cold-${t0}` } } as Snapshot, null);
  const fresh = generated(56, 4, 3, 31);
  const t1 = performance.now();
  layout(fresh, null);
  const ms = performance.now() - t1;
  assert.ok(ms < 1000, `${Math.round(ms)}ms on the main thread`);
});

test("an outpost stays beside the cloud that's all its own, however busy it gets in a shared one", () => {
  const spark = outpost("spark");
  const own = (i: number) => task({ id: `own${i}`, title: "Own work", topic: "Own", outpostId: "spark", status: "done" }, i);
  const base = [
    own(0),
    ...Array.from({ length: 4 }, (_, i) => task({ id: `h${i}`, title: "Other work", topic: `Other ${i}`, outpostId: "hq-local", status: "done" }, 10 + i)),
    task({ id: "s0", title: "Shared work", topic: "Shared", outpostId: "hq-local", status: "done" }, 20),
  ];
  const neighbour = (tasks: Task[]) => {
    const { nodes } = layout(snapshot(tasks, [spark]), null);
    const at = nodes.find((n) => n.id === "spark")!.position;
    const clouds = nodes.filter((n) => n.type === "cloud");
    const size = (n: AnyNode) => n.position;
    const near = clouds.reduce((a, b) => (Math.hypot(size(a).x - at.x, size(a).y - at.y) <= Math.hypot(size(b).x - at.x, size(b).y - at.y) ? a : b));
    return near.id;
  };
  const before = neighbour(base);
  assert.match(before, /Own/i, "beside its own cloud to begin with");
  const busier = [...base, ...Array.from({ length: 5 }, (_, i) => task({ id: `s${i + 1}`, title: "Shared work on the outpost", topic: "Shared", outpostId: "spark", status: "done" }, 30 + i))];
  assert.equal(neighbour(busier), before, "five tasks in a shared cloud didn't pull it away");
});

test("Experts: a small orb each just outside G.A.R.T.H., off the hub's lines, linked to its tasks only while picked", () => {
  const tasks = Array.from({ length: 12 }, (_, i) => task({ id: `t${i}`, fromOperator: true, topic: `Topic ${i % 3}`, ...(i % 4 === 0 ? { expert: "robotics" } : {}) }, i));
  const s = { ...snapshot(tasks, [outpost("o1")]), experts: [{ id: "robotics", name: "Robotics Expert", notes: 0, sources: 40, state: "building" }, { id: "idle", name: "Idle", notes: 3, sources: 1, state: "ready" }] } as Snapshot;
  const { nodes, edges } = layout(s, null);
  const xs = nodes.filter((n) => n.type === "expert");
  assert.deepEqual(xs.map((n) => n.id), ["expert:robotics", "expert:idle"]);
  const at = new Map(nodes.map((n) => [n.id, n.position]));
  const hubAngles = edges.filter((e) => e.source === "hq" && !e.hidden).map((e) => Math.atan2(at.get(e.target)!.y, at.get(e.target)!.x));
  for (const n of xs) {
    const r = Math.hypot(n.position.x, n.position.y);
    assert.ok(r > 180 && r < 225, `${n.id} sits between the orb and the clouds (${r.toFixed(0)})`);
    assert.ok(n.position.y < 0, `${n.id} sits in the top half, clear of G.A.R.T.H.'s label`);
    const a = Math.atan2(n.position.y, n.position.x);
    const near = Math.min(...hubAngles.map((h) => Math.abs(((a - h + 3 * Math.PI) % (2 * Math.PI)) - Math.PI)));
    assert.ok(near * r > 12, `${n.id} is ${(near * r).toFixed(0)}px off the nearest hub line`);
  }
  const mine = edges.filter((e) => e.source === "expert:robotics");
  assert.deepEqual(mine.map((e) => e.target).sort(), ["t0", "t4", "t8"]);
  assert.ok(mine.every((e) => e.hidden && e.data?.kind === "expert"), "hidden until picked");
  const lit = focusLines(edges, { selected: "t4", selectedTask: "t4", open: new Set() });
  assert.equal(lit.find((e) => e.id === "expert:robotics-t4")?.hidden, false, "shown with its task selected");
  assert.equal(lit.find((e) => e.id === "expert:robotics-t0")?.hidden, true);
});
