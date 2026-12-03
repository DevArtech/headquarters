// How long a held claude result waits (apps/outpost/src/harness/claude.ts): silence, not the first result, starts the clock.
// Its own sandbox, so the outposts it restarts with short limits never meet the other finishing tests'. Copied from task-finishing.test.ts: A real HQ and outpost, and a stub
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

test("past the quiet limit, a task with its own background command still running stays running; silence after it ends finishes it", async () => {
  await sb.stop(outpost);
  ({ proc: outpost } = await sb.startOutpost({ CLAUDE_RESULT_HOLD_MS: "2500" }));
  const g = gate("busy");
  const id = "toolu_long";
  const t = await claudeTask("Busy", [INIT, backgroundCall(id, "sleep 600"), result("waiting on it"), g.step, backgroundEnd(id), INIT, result("all done")]);
  await waitFinishing(t.id, "waiting on it");
  await sleep(6000); // over twice the quiet limit, with its background command still going
  await assertHolding(t.id);
  g.release();
  await assertFinishedOnce(t.id, "Busy", (text) => assert.equal(text, "all done"));
});

test("a held result finishes at the maximum hold, even with background work still going", async () => {
  await sb.stop(outpost);
  ({ proc: outpost } = await sb.startOutpost({ CLAUDE_RESULT_HOLD_MS: "1500", CLAUDE_RESULT_MAX_HOLD_MS: "4000" }));
  const g = gate("max");
  const id = "toolu_forever";
  const t = await claudeTask("Max", [INIT, backgroundCall(id, "sleep 600"), result("still at it"), g.step]);
  await waitFinishing(t.id, "still at it");
  await assertFinishedOnce(t.id, "Max", (text) => assert.match(text, /^still at it\n\nWarning: the claude process was still running 4 seconds after its first result, the most a task waits/));
  g.release();
});
