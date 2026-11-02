// tasks.ts: how agent events settle a task, driven directly through a World in a temp dir.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, beforeEach, test } from "node:test";
import type { Fleet } from "../src/fleet.ts";
import { Tasks } from "../src/tasks.ts";
import { World } from "../src/world.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir();
const world = new World(dir);
const tasks = new Tasks(world, { request: async () => ({ agentId: "a_1" }) } as unknown as Fleet);
const finished: string[] = [];
world.on("task.finished", (t: { id: string }) => finished.push(t.id));
after(() => {
  world.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  world.tasks.clear();
  finished.length = 0;
});

let ts = Date.now();
const event = (taskId: string, type: string, payload: unknown, at = ++ts) => world.emit("agent.event", { taskId, agentId: "a_1", event: { ts: at, type, payload } });

async function running() {
  const t = tasks.create({ title: "Work", instruction: "work", outpostId: "op", harness: "shell", createdBy: "user" });
  await tasks.dispatch(t);
  assert.equal(t.status, "running");
  return t;
}

test("a result finishes a task, and is announced once", async () => {
  const t = await running();
  event(t.id, "text", "working");
  event(t.id, "result", "all done");
  assert.equal(t.status, "done");
  assert.equal(t.result, "all done");
  assert.deepEqual(finished, [t.id]);
});

test("the same result re-sent is ignored", async () => {
  const t = await running();
  const at = ++ts;
  event(t.id, "result", "all done", at);
  event(t.id, "result", "all done", at);
  assert.equal(t.events.filter((e) => e.type === "result").length, 1);
  assert.deepEqual(finished, [t.id]);
});

test("an event arriving after the result doesn't announce the task's end again", async () => {
  const t = await running();
  event(t.id, "result", "all done");
  event(t.id, "text", "a late line of output");
  assert.equal(t.status, "done");
  assert.deepEqual(finished, [t.id]);
});

test("a status event arriving after the result doesn't reopen the task", async () => {
  const t = await running();
  event(t.id, "result", "all done");
  event(t.id, "status", "running");
  assert.equal(t.status, "done");
});

test("a late result can still correct a task given up as failed", async () => {
  const t = await running();
  t.status = "failed";
  t.error = "agent lost while HQ was down";
  event(t.id, "result", "it finished after all");
  assert.equal(t.status, "done");
  assert.equal(t.result, "it finished after all");
});

test("a cancelled task keeps a late result on record but stays cancelled", async () => {
  const t = await running();
  await tasks.cancel(t.id);
  event(t.id, "result", "finished just as it was cancelled");
  assert.equal(t.status, "cancelled");
  assert.equal(t.result, undefined);
  assert.equal(t.events.at(-1)!.type, "result");
  assert.deepEqual(finished, []);
});

test("a follow-up reopens a finished task, and its own result finishes it again", async () => {
  const t = await running();
  event(t.id, "result", "first");
  await tasks.send(t.id, "and another thing");
  assert.equal(t.status, "running");
  event(t.id, "text", "working on it");
  event(t.id, "result", "second");
  assert.equal(t.status, "done");
  assert.equal(t.result, "second");
  assert.deepEqual(finished, [t.id, t.id]);
});

test("events from a restarted task's previous agent are ignored", async () => {
  const t = await running();
  world.emit("agent.event", { taskId: t.id, agentId: "a_old", event: { ts: ++ts, type: "error", payload: "the old run failed" } });
  assert.equal(t.status, "running");
  assert.deepEqual(finished, []);
});
