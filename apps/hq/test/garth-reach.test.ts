// Boots a real HQ: the graph's purple pulse follows G.A.R.T.H.'s reads from tasks and outposts, and nothing else.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Sandbox, waitFor } from "./helpers.ts";

const sb = new Sandbox();
let key: string;
let ui: WebSocket;
const reached: string[] = [];

before(async () => {
  await sb.startHq();
  key = fs.readFileSync(path.join(sb.secretsDir, "garth-bridge.key"), "utf8");
  ui = new WebSocket(sb.url(`/ws/ui?token=${sb.token}`).replace(/^http/, "ws"));
  ui.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === "garth.reach") reached.push(msg.targetId);
  };
  await new Promise((resolve, reject) => ((ui.onopen = resolve), (ui.onerror = reject)));
});
after(() => {
  ui.close();
  return sb.dispose();
});

/** A tool call; these name things that don't exist, so they fail after the pulse without touching anything. */
const call = (name: string, input: object, headers: Record<string, string> = { "x-hq-garth-key": key }) =>
  sb.api(`/api/garth/tools/${name}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(input) });

/** Runs the calls, then one that does pulse: anything before that marker came from them. */
async function reachedBy(calls: () => Promise<unknown>) {
  reached.length = 0;
  await calls();
  await call("task_status", { taskId: "marker" });
  await waitFor("the marker pulse", () => reached.includes("marker"));
  return reached.slice(0, reached.indexOf("marker"));
}

test("reading a task or an outpost sends a pulse to it", async () => {
  const got = await reachedBy(async () => {
    await call("task_status", { taskId: "task-a" });
    await call("outpost_fs", { outpostId: "op-a", op: "read", path: "/x" });
    await call("outpost_fs", { outpostId: "op-b", op: "list", path: "/x" });
    await call("outpost_exec", { outpostId: "op-c", cmd: "true" });
  });
  assert.deepEqual(got, ["task-a", "op-a", "op-b", "op-c"]);
});

test("reading several tasks at once pulses each one, once, and an unknown id doesn't sink the rest", async () => {
  const got = await reachedBy(async () => {
    const r = await call("read_tasks", { taskIds: ["task-a", "task-b", "task-a", "task-c"] });
    assert.equal(r.status, 200);
    const { result } = (await r.json()) as { result: Array<{ id: string; error?: string }> };
    assert.deepEqual(result.map((t) => [t.id, t.error]), [["task-a", "no such task"], ["task-b", "no such task"], ["task-c", "no such task"]]);
  });
  assert.deepEqual(got, ["task-a", "task-b", "task-c"]);
});

test("a write or an overview doesn't", async () => {
  const got = await reachedBy(async () => {
    await call("outpost_fs", { outpostId: "op-a", op: "write", path: "/x", content: "" });
    await call("fleet_status", {});
  });
  assert.deepEqual(got, []);
});

test("only G.A.R.T.H.'s own calls show: HQ_TOKEN alone doesn't", async () => {
  const got = await reachedBy(() => call("task_status", { taskId: "task-a" }, {}));
  assert.deepEqual(got, []);
});
