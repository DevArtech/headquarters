import assert from "node:assert/strict";
import { test } from "node:test";
import type { Snapshot, Surface } from "@hq/protocol";
import { FIT_RADIUS, FrameStats, HOLD_MS, ORB_DISTANCE, Press, SCALE_MAX, SCALE_MIN, gripDrag, nodeCard, pickRay, placeInFront, roomScale, surfaceLines, twoHandScale, voiceLines, wrap, yawOf } from "../../web/src/xr/place.ts";

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test("xr: the graph is scaled so most of it fits a living room round the orb", () => {
  const d = Array.from({ length: 100 }, (_, i) => i + 1); // 85th percentile: 86
  close(roomScale(d, 20) * 86, FIT_RADIUS);
  // an empty graph still gets a size from the orb's band
  close(roomScale([], 20) * 26, FIT_RADIUS);
  // outliers past the 85th percentile don't shrink everything
  close(roomScale([...d, 10_000], 20), roomScale(d, 20), 0.001 * roomScale(d, 20));
});

test("xr: the orb goes 1.5 m in front of the operator at eye height, the graph facing them", () => {
  const p = placeInFront([0, 1.6, 0], [0, -0.5, -1]); // looking forward and a little down
  close(p.at[0], 0);
  close(p.at[1], 1.6); // eye height, not dragged down by the gaze
  close(p.at[2], -ORB_DISTANCE);
  close(p.yaw, 0); // three.js: a group with yaw 0 faces +z, towards the operator here
  const side = placeInFront([1, 1.5, 2], [1, 0, 0]);
  close(side.at[0], 1 + ORB_DISTANCE);
  close(side.at[2], 2);
  // turned so its +z points back at the operator (-x): sin(yaw) = -1
  close(Math.sin(side.yaw), -1);
  const up = placeInFront([0, 1.6, 0], [0, 1, 0]); // straight up: in front is -z
  close(up.at[2], -ORB_DISTANCE);
});

test("xr: a ray picks the nearest point it passes close to, and nothing behind the hand", () => {
  const at = new Float32Array([0, 0, -1, 0.03, 0, -2, 0, 0, 1, 0.5, 0, -1]);
  const r = new Float32Array([0.01, 0.01, 0.01, 0.01]);
  assert.equal(pickRay([0, 0, 0], [0, 0, -1], at, r), 0);
  // skipping the nearest gives the next along the ray (slack grows with distance: 0.03 off at 2 m is in reach)
  assert.equal(pickRay([0, 0, 0], [0, 0, -1], at, r, (i) => i === 0), 1);
  // pointing backwards: the point behind (index 2), never the ones in front
  assert.equal(pickRay([0, 0, 0], [0, 0, 1], at, r), 2);
  // pointing off to nowhere
  assert.equal(pickRay([0, 0, 0], [0, 1, 0], at, r), -1);
  // an unnormalised direction works the same
  assert.equal(pickRay([0, 0, 0], [0, 0, -7], at, r), 0);
  // aimed at the side point
  assert.equal(pickRay([0, 0, 0], [0.5, 0, -1], at, r), 3);
});

test("xr: a grip drags and turns the graph about the hand, never tilting it", () => {
  const graph = { at: [0, 1.5, -1.5] as [number, number, number], yaw: 0 };
  const hand = { at: [0.2, 1.2, -0.4] as [number, number, number], yaw: 0 };
  // moved, not turned: the graph moves as far
  const moved = gripDrag(graph, hand, { at: [0.5, 1.4, -0.4], yaw: 0 });
  assert.deepEqual(moved.at.map((v) => +v.toFixed(6)), [0.3, 1.7, -1.5]);
  close(moved.yaw, 0);
  // turned a quarter about the vertical, in place: the graph swings round the hand by as much
  const turned = gripDrag(graph, hand, { at: hand.at, yaw: Math.PI / 2 });
  close(turned.yaw, Math.PI / 2);
  const before = Math.hypot(graph.at[0] - hand.at[0], graph.at[2] - hand.at[2]);
  close(Math.hypot(turned.at[0] - hand.at[0], turned.at[2] - hand.at[2]), before);
  close(turned.at[1], graph.at[1]);
  // three.js turns +90° about y, (x, z) → (z, -x): (-0.2, -1.1) off the hand becomes (-1.1, 0.2)
  close(turned.at[0], hand.at[0] - 1.1);
  close(turned.at[2], hand.at[2] + 0.2);
  // the turn takes the short way round
  close(gripDrag(graph, { ...hand, yaw: 3 }, { ...hand, yaw: -3 }).yaw, 2 * Math.PI - 6);
});

test("xr: both grips scale the graph within limits", () => {
  close(twoHandScale(0.02, 0.4, 0.8, 0.02), 0.04);
  close(twoHandScale(0.02, 0.4, 40, 0.02), 0.02 * SCALE_MAX);
  close(twoHandScale(0.02, 0.4, 0.001, 0.02), 0.02 * SCALE_MIN);
  close(twoHandScale(0.03, 0.001, 0.5, 0.02), 0.03); // hands together at the start: no wild jump
});

test("xr: yaw from a quaternion", () => {
  close(yawOf([0, 0, 0, 1]), 0);
  const h = Math.PI / 4; // 90° about y
  close(yawOf([0, Math.sin(h), 0, Math.cos(h)]), Math.PI / 2);
});

test("xr: a quick press picks, a hold talks until released", () => {
  const p = new Press();
  p.down(0);
  assert.equal(p.poll(100), null);
  assert.equal(p.up(200), "tap");
  assert.equal(p.up(300), null); // nothing was down
  p.down(1000);
  assert.equal(p.poll(1000 + HOLD_MS - 1), null);
  assert.equal(p.poll(1000 + HOLD_MS), "hold");
  assert.equal(p.poll(1000 + HOLD_MS + 50), null); // once
  assert.equal(p.up(3000), "release");
  assert.equal(p.pressed, false);
});

test("xr: card text wraps, and is cut with an ellipsis", () => {
  assert.deepEqual(wrap("the quick brown fox jumps", 10, 5), ["the quick", "brown fox", "jumps"]);
  assert.deepEqual(wrap("the quick brown fox jumps", 10, 2), ["the quick", "brown fox…"]);
  assert.deepEqual(wrap("abcdefghijklmnop", 6, 4), ["abcdef", "ghijkl", "mnop"]);
  assert.deepEqual(wrap("   ", 6, 2), []);
});

const snap = {
  tasks: [
    { id: "t1", title: "Fix the gate", status: "done", result: "Opened the **gate** at 9:02", expert: "e1" },
    { id: "t2", title: "Broken", status: "failed", error: "No such file" },
    { id: "t3", title: "Live", status: "running", expert: "e1" },
  ],
  outposts: [{ id: "o1", name: "Laptop.local", status: "online" }],
  agents: [{ id: "a1", harness: "codex", status: "running" }],
  experts: [{ id: "e1", name: "Robotics", notes: 12, sources: 3, state: "ready" }],
} as unknown as Snapshot;

test("xr: a picked node's card: title, status and a line of its result", () => {
  assert.deepEqual(nodeCard("t1", "task", snap), { title: "Fix the gate", status: "done", line: "Opened the gate at 9:02", tone: "good" });
  assert.equal(nodeCard("t2", "task", snap)?.line, "No such file");
  assert.equal(nodeCard("t2", "task", snap)?.tone, "bad");
  assert.equal(nodeCard("t3", "task", snap)?.tone, "live");
  // a memory speck shows its task's card
  assert.equal(nodeCard("t1#read", "memory", snap, "t1")?.title, "Fix the gate");
  assert.deepEqual(nodeCard("o1", "outpost", snap), { title: "Laptop", status: "online", line: "Outpost", tone: "good" });
  assert.equal(nodeCard("a1", "agent", snap)?.title, "codex session");
  assert.equal(nodeCard("expert:e1", "expert", snap)?.line, "12 notes, 3 sources, 1 live task");
  assert.equal(nodeCard("nope", "task", snap), null);
  assert.equal(nodeCard("t1", "task", null), null);
});

test("xr: the newest panel's title and first few lines", () => {
  const s = {
    id: "s1", title: "Morning", createdAt: 0, updatedAt: 0,
    blocks: [
      { type: "heading", text: "Today" },
      { type: "stats", items: [{ label: "Tasks", value: 3 }, { label: "Failed", value: 0 }] },
      { type: "list", items: ["one", "two", "three", "four"] },
    ],
  } as Surface;
  assert.deepEqual(surfaceLines(s, 5), { title: "Morning", lines: ["Today", "Tasks: 3", "Failed: 0", "• one", "• two"] });
  assert.equal(surfaceLines(undefined), null);
});

test("xr: the voice panel", () => {
  assert.equal(voiceLines("listening", "", "").status, "Listening… let go to send");
  assert.equal(voiceLines("off", "", "").status, "No speech model on HQ");
  assert.equal(voiceLines("idle", "open the `gate`", "Done.").you, "open the gate");
});

test("xr: frame stats average the frame time", () => {
  const s = new FrameStats(4);
  for (let t = 0; t <= 100; t += 12.5) s.tick(t);
  close(s.ms, 12.5);
  close(s.fps, 80);
});
