// A claude task with background work: its result waits for the process to close. A real HQ and outpost, and a stub
// `claude` that plays back the stream-json lines a test gives it (their shapes are those of a real `claude -p` 2.1.316).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Sandbox, sleep, waitFor, type Proc } from "./helpers.ts";

const sb = new Sandbox();
let hq: Proc;
let outpost: Proc;
let outpostId: string;

/** One step of a stub run: a line to print, a pause, or a wait until the test creates a file. */
type Step = { say: Record<string, unknown> } | { wait: number } | { until: string };

const STUB = (brain: string) => `#!${process.execPath}
// A task whose instruction is a list of steps plays them, then exits. Anything else is the sandbox's usual stub.
const fs = require("node:fs");
const argv = process.argv.slice(2);
const i = argv.indexOf("-p");
let steps;
try { steps = i >= 0 && !argv.includes("--input-format") && JSON.parse(argv[argv[i + 1] === "--resume" ? i + 3 : i + 1]).steps; } catch {}
if (!steps) require(${JSON.stringify(brain)});
else {
  setTimeout(() => process.exit(0), 150000); // never outlives the test by much
  (async () => {
    for (const s of steps) {
      if (s.say) console.log(JSON.stringify({ session_id: "stub-session", ...s.say }));
      if (s.wait) await new Promise((r) => setTimeout(r, s.wait));
      if (s.until) while (!fs.existsSync(s.until)) await new Promise((r) => setTimeout(r, 50));
    }
    process.exit(0);
  })();
}
`;

before(async () => {
  const claude = path.join(sb.bin, "claude");
  const brain = path.join(sb.bin, "claude-brain.cjs");
  fs.renameSync(claude, brain);
  fs.writeFileSync(claude, STUB(brain), { mode: 0o755 });
  hq = await sb.startHq();
  ({ proc: outpost, id: outpostId } = await sb.startOutpost());
});
after(() => sb.dispose());

const logs = () => `HQ:\n${hq.logs()}\nOUTPOST:\n${outpost.logs()}`;
const INIT: Step = { say: { type: "system", subtype: "init" } };
const result = (text: string): Step => ({ say: { type: "result", subtype: "success", is_error: false, result: text } });
const backgroundCall = (id: string, command: string): Step => ({ say: { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command, run_in_background: true } }] } } });
const backgroundEnd = (id: string): Step => ({ say: { type: "system", subtype: "task_notification", task_id: "b1", tool_use_id: id, status: "completed" } });

function gate(name: string) {
  const file = path.join(sb.work, `release-${name}`);
  return { step: { until: file } as Step, release: () => fs.writeFileSync(file, "") };
}

async function claudeTask(title: string, steps: Step[]) {
  const r = await sb.api("/api/tasks", { json: { title, instruction: JSON.stringify({ steps }), outpostId, harness: "claude", cwd: sb.work } });
  if (!r.ok) throw new Error(`/api/tasks answered ${r.status}: ${await r.text()}`);
  return (await r.json()) as Record<string, any>;
}

const events = async (id: string, type: string) => (await sb.taskEvents(id)).filter((e) => e.type === type);
const waitFinishing = (id: string, text: string) =>
  waitFor(`task ${id} to hold "${text}"`, async () => (await events(id, "finishing")).some((e) => (e.payload as { text: string }).text === text), { logs });

/** The agent as the outpost's busy check (apps/outpost/src/index.ts) sees it, and the task, while a result is held. */
async function assertHolding(id: string) {
  const state = await sb.state();
  assert.equal(state.tasks.find((t: { id: string }) => t.id === id).status, "running");
  assert.equal(state.tasks.find((t: { id: string }) => t.id === id).result, undefined);
  assert.equal(state.tasks.find((t: { id: string }) => t.id === id).held, undefined, "the held copy is HQ's own");
  assert.equal(state.agents.find((a: { taskId: string }) => a.taskId === id)?.status, "running", "the agent counts as busy");
  assert.equal((await events(id, "result")).length, 0, "no result yet");
}

/** A task's one and only finish, with this result: one result event, one "Done" notification. */
async function assertFinishedOnce(id: string, title: string, check: (text: string) => void) {
  const task = await waitFor(`task ${id} to be done`, async () => {
    const t = await sb.task(id);
    return t?.status === "done" && t;
  }, { logs });
  check(task.result);
  await sleep(500); // time for any repeat to land
  assert.equal((await sb.task(id))!.status, "done");
  assert.equal((await events(id, "result")).length, 1, "one result event");
  const done = (await sb.state()).notifications.filter((n: { title: string }) => n.title === `Done: ${title}`);
  assert.equal(done.length, 1, "one Done notification");
}

test("result then process exit: finishes with it, and an ordinary run shows no finishing", async () => {
  const t = await claudeTask("Plain", [INIT, result("all done")]);
  await assertFinishedOnce(t.id, "Plain", (text) => assert.equal(text, "all done"));
  assert.equal((await events(t.id, "finishing")).length, 0);
});

test("while a result is held the agent is busy and the task is finishing, not done; a follow-up waits for the process to close", async () => {
  const g = gate("busy");
  const t = await claudeTask("Hold", [INIT, result("first pass"), g.step]);
  await waitFinishing(t.id, "first pass");
  await assertHolding(t.id);

  const r = await sb.api(`/api/tasks/${t.id}/send`, { json: { text: JSON.stringify({ steps: [INIT, result("second pass")] }) } });
  assert.equal(r.ok, true, await r.clone().text());
  assert.deepEqual(await r.json(), { queued: true });
  await assertHolding(t.id);

  g.release();
  await assertFinishedOnce(t.id, "Hold", (text) => assert.equal(text, "second pass"));
  assert.ok((await events(t.id, "text")).some((e) => String(e.payload).includes("first pass")), "the held result is kept as text");
  await sleep(300);
  const agent = (await sb.state()).agents.find((a: { taskId: string }) => a.taskId === t.id);
  assert.notEqual(agent?.status, "running", "not busy once finished");
});

test("two results: the later text, one finish", async () => {
  const g = gate("two");
  const id = "toolu_two";
  const t = await claudeTask("Two results", [INIT, backgroundCall(id, "sleep 25"), result("STARTED"), g.step, backgroundEnd(id), INIT, result("FINISHED")]);
  await waitFinishing(t.id, "STARTED");
  await assertHolding(t.id);
  g.release();
  await assertFinishedOnce(t.id, "Two results", (text) => assert.equal(text, "FINISHED", "the end was seen, so there is no warning"));
});

test("a background call whose end was never seen gets a warning", async () => {
  const t = await claudeTask("No end seen", [INIT, backgroundCall("toolu_x", "sleep 120"), result("done, I think")]);
  await assertFinishedOnce(t.id, "No end seen", (text) => {
    assert.match(text, /^done, I think\n\nWarning: no end was seen for 1 background command/);
    assert.match(text, /sleep 120/);
  });
});

test("a background call that was refused isn't waited for or warned about", async () => {
  const id = "toolu_refused";
  const t = await claudeTask("Refused", [INIT, backgroundCall(id, "rm -rf x"), { say: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "denied" }] } } }, result("gave up")]);
  await assertFinishedOnce(t.id, "Refused", (text) => assert.equal(text, "gave up"));
});

test("a held result across an HQ restart: reconnecting, running again, finished once with the later text", async () => {
  const g = gate("hq-alive");
  const t = await claudeTask("HQ restart", [INIT, result("before"), g.step, result("after")]);
  await waitFinishing(t.id, "before");

  outpost.pause();
  await sb.stop(hq);
  hq = await sb.startHq();
  assert.equal((await sb.task(t.id))!.status, "reconnecting");
  outpost.resume();
  await sb.outpostOnline(outpost);
  await waitFor("the task to run again", async () => (await sb.task(t.id))?.status === "running", { logs });

  await sleep(6000); // past the wait for a lost agent: this one is alive, so nothing may finish it
  await assertHolding(t.id);
  g.release();
  await assertFinishedOnce(t.id, "HQ restart", (text) => assert.equal(text, "after"));
});

test("a follow-up that holds right after a finish isn't taken for a lost agent", async () => {
  const g = gate("followup");
  const t = await claudeTask("Follow up", [INIT, result("first run")]);
  // the first run listed its agent as done just before its result, so this lands inside the wait for a lost agent
  await waitFor("the first run to finish", async () => (await sb.task(t.id))?.status === "done", { logs });
  const r = await sb.api(`/api/tasks/${t.id}/send`, { json: { text: JSON.stringify({ steps: [INIT, result("second run"), g.step] }) } });
  assert.equal(r.ok, true, await r.clone().text());
  await waitFinishing(t.id, "second run");

  await sleep(6000); // past that wait: the agent is alive, so nothing may finish this run
  assert.equal((await sb.task(t.id))!.status, "running");
  assert.equal((await events(t.id, "result")).length, 1, "only the first run's result");

  g.release();
  const done = await waitFor("the second run to finish", async () => {
    const task = await sb.task(t.id);
    return task?.status === "done" && task;
  }, { logs });
  assert.equal(done.result, "second run");
});

test("a process that closes while HQ is down: the outpost's backlog finishes the task once", async () => {
  const g = gate("hq-down");
  const t = await claudeTask("HQ down", [INIT, result("before"), g.step, result("after")]);
  await waitFinishing(t.id, "before");

  outpost.pause();
  await sb.stop(hq);
  g.release();
  hq = await sb.startHq();
  outpost.resume();
  await assertFinishedOnce(t.id, "HQ down", (text) => assert.equal(text, "after"));
});

test("an outpost restart while holding: the task finishes once, with the held result and a warning", async () => {
  const g = gate("outpost");
  const t = await claudeTask("Outpost restart", [INIT, result("held text"), g.step]);
  await waitFinishing(t.id, "held text");

  await sb.stop(outpost, "SIGKILL");
  ({ proc: outpost } = await sb.startOutpost());
  await assertFinishedOnce(t.id, "Outpost restart", (text) => {
    assert.match(text, /^held text\n\nWarning: this agent was lost while it was finishing/);
  });
  g.release();
});

test("HQ and the outpost both restart while holding: the saved copy still finishes the task once", async () => {
  const g = gate("both");
  const t = await claudeTask("Both restart", [INIT, result("saved text"), g.step]);
  await waitFinishing(t.id, "saved text");

  await sb.stop(outpost, "SIGKILL");
  await sb.stop(hq);
  hq = await sb.startHq();
  assert.equal((await sb.task(t.id))!.status, "reconnecting");
  ({ proc: outpost } = await sb.startOutpost());
  await assertFinishedOnce(t.id, "Both restart", (text) => {
    assert.match(text, /^saved text\n\nWarning: this agent was lost while it was finishing/);
  });
  g.release();
});

test("at the cap: finishes with the held result and a warning, the process may linger, and a later result is no second finish", async () => {
  await sb.stop(outpost);
  ({ proc: outpost } = await sb.startOutpost({ CLAUDE_RESULT_HOLD_MS: "2500" }));
  const g = gate("cap");
  const t = await claudeTask("Cap", [INIT, result("so far"), g.step, INIT, result("much later")]);
  await waitFinishing(t.id, "so far");
  await assertFinishedOnce(t.id, "Cap", (text) => {
    assert.match(text, /^so far\n\nWarning: the claude process was still running but had shown no sign of work for 3 seconds after its result/);
  });
  const agent = (await sb.state()).agents.find((a: { taskId: string }) => a.taskId === t.id);
  assert.equal(agent?.status, "done", "past the cap the agent no longer holds up a restart");

  g.release();
  await waitFor("the later result to land as text", async () => (await events(t.id, "text")).some((e) => String(e.payload).includes("much later")), { logs });
  await assertFinishedOnce(t.id, "Cap", (text) => assert.match(text, /^so far/));
  assert.equal((await sb.state()).agents.find((a: { taskId: string }) => a.taskId === t.id)?.status ?? "done", "done", "a late init doesn't make it busy again");
});
