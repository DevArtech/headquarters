// tasks.ts dispatch() through the real Fleet, over a real socket: an agent that ends at once can have its result or error
// read in the same socket read as the reply to agent.run, so the event settles the task before dispatch() resumes. The task
// must stay settled. Before the fix it read "running" for good (twilio.test.ts's callOnFailure test saw it as 'running').
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { Fleet } from "../src/fleet.ts";
import { Tasks } from "../src/tasks.ts";
import { World } from "../src/world.ts";
import { tempDir, waitFor } from "./helpers.ts";

const dir = tempDir();
const world = new World(dir);
const fleet = new Fleet(world);
const tasks = new Tasks(world, fleet);
const finished: string[] = [];
world.on("task.finished", (t: { id: string }) => finished.push(t.id));

let wss: WebSocketServer;
let outpost: WebSocket;
/** How the pretend outpost answers agent.run: the reply, then at once (same tick, so the same read at HQ) the agent's end. */
let ending: { type: "result" | "error"; payload: string } = { type: "error", payload: "exit 3" };

before(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (ws) => fleet.attach(ws));
  await new Promise((r) => wss.once("listening", r));
  outpost = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
  await new Promise((r, j) => (outpost.once("open", r), outpost.once("error", j)));
  let n = 0;
  outpost.on("message", (raw) => {
    const req = JSON.parse(raw.toString());
    if (req.type !== "req") return;
    if (req.op !== "agent.run") return outpost.send(JSON.stringify({ type: "res", id: req.id, ok: true, data: {} }));
    const agentId = `a_${++n}`;
    outpost.send(JSON.stringify({ type: "res", id: req.id, ok: true, data: { agentId } }));
    outpost.send(JSON.stringify({ type: "event", taskId: req.args.taskId, agentId, event: { ts: Date.now(), ...ending } }));
  });
  outpost.send(JSON.stringify({ type: "hello", outpost: { id: "op_fast", name: "fast", platform: "linux", hostname: "h", home: "/tmp", harnesses: [] } }));
  await waitFor("the outpost online", () => fleet.online().includes("op_fast"));
});
after(() => {
  outpost.close();
  wss.close();
  world.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const [type, status] of [["error", "failed"], ["result", "done"]] as const) {
  test(`an agent whose ${type} arrives with agent.run's reply leaves its task ${status}, not running`, async () => {
    ending = { type, payload: type === "error" ? "exit 3" : "quick" };
    const t = tasks.create({ title: `Quick ${type}`, instruction: "x", outpostId: "op_fast", harness: "shell", createdBy: "garth" });
    const back = await tasks.dispatch(t);
    // the event really was handled first (else this proves nothing): it was announced before dispatch returned
    assert.deepEqual(finished.filter((id) => id === t.id), [t.id], "the end wasn't read before dispatch() resumed");
    assert.equal(back.status, status);
    assert.match(t.agentId ?? "", /^a_\d+$/);
    if (type === "error") assert.equal(t.error, "exit 3");
    else assert.equal(t.result, "quick");
  });
}

test("a task cancelled while agent.run is on its way stays cancelled", async () => {
  ending = { type: "result", payload: "late" };
  const t = tasks.create({ title: "Cancel early", instruction: "x", outpostId: "op_fast", harness: "shell", createdBy: "user" });
  const going = tasks.dispatch(t);
  t.status = "cancelled"; // as cancel() leaves it, before the reply is back
  await going;
  assert.equal(t.status, "cancelled");
});
