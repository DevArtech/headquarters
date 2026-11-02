// Boots a real HQ and a real standalone outpost: shell tasks end to end, and across HQ restarts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Sandbox, sleep, waitFor, type Proc } from "./helpers.ts";

const sb = new Sandbox();
let hq: Proc;
let outpost: Proc;
let outpostId: string;

before(async () => {
  hq = await sb.startHq();
  ({ proc: outpost, id: outpostId } = await sb.startOutpost());
});
after(() => sb.dispose());

const logs = () => `HQ:\n${hq.logs()}\nOUTPOST:\n${outpost.logs()}`;
const waitStatus = (id: string, status: string) => waitFor(`task ${id} to be ${status}`, async () => (await sb.task(id))?.status === status && sb.task(id), { logs });

/** A shell command that runs until the test creates a file, so its timing is the test's rather than a sleep's. */
function heldTask(name: string) {
  const release = path.join(sb.work, `release-${name}`);
  return { command: `while [ ! -f ${release} ]; do sleep 0.1; done; echo finished-${name}`, release: () => fs.writeFileSync(release, "") };
}

/** A task's one and only finish: one result event, one "Done" notification, its result as given. */
async function assertFinishedOnce(id: string, title: string, result: string) {
  const task = await waitStatus(id, "done");
  assert.equal(task.result.trim(), result);
  await sleep(500); // time for any repeat to land
  assert.equal((await sb.task(id))!.status, "done");
  const results = (await sb.taskEvents(id)).filter((e) => e.type === "result");
  assert.equal(results.length, 1, "one result event");
  const done = (await sb.state()).notifications.filter((n: { title: string }) => n.title === `Done: ${title}`);
  assert.equal(done.length, 1, "one Done notification");
}

async function restartHq() {
  await sb.stop(hq);
  hq = await sb.startHq();
}

test("the outpost's id comes from its temp id file, and its harnesses from the stubs", async () => {
  assert.equal(fs.readFileSync(sb.idFile, "utf8").trim(), outpostId);
  const o = (await sb.state()).outposts.find((x: { id: string }) => x.id === outpostId);
  const claude = o.harnesses.find((h: { id: string }) => h.id === "claude");
  assert.equal(claude.version, "0.0.0 (stub)");
  assert.equal(o.home, sb.home);
  assert.deepEqual(await sb.unexpectedEnv(outpost), [], "nothing loaded from the repo's .env");
});

test("a shell task round trip: dispatched over the API, done with its result", async () => {
  const t = await sb.shellTask(outpostId, "Say hello", "echo hello");
  assert.equal(t.harness, "shell");
  await assertFinishedOnce(t.id, "Say hello", "hello");
});

test("a failing shell task ends failed with its exit code", async () => {
  const t = await sb.shellTask(outpostId, "Fail on purpose", "echo oops; exit 3");
  const task = await waitStatus(t.id, "failed");
  assert.match(task.error, /^exit 3\noops/);
});

test("a cancelled shell task stays cancelled, and nobody is told it failed", async () => {
  const held = heldTask("cancelled");
  const t = await sb.shellTask(outpostId, "Cancel me", held.command);
  await waitStatus(t.id, "running");
  const turnsBefore = sb.turns().length;

  assert.equal((await sb.api(`/api/tasks/${t.id}/cancel`, { method: "POST" })).status, 200);
  await waitFor("the agent to end", async () => !(await sb.state()).agents.some((a: { taskId: string; status: string }) => a.taskId === t.id && (a.status === "running" || a.status === "starting")), { logs });
  await sleep(500); // time for its last events to land

  const task = (await sb.task(t.id))!;
  assert.equal(task.status, "cancelled");
  assert.equal(task.error, undefined);
  assert.equal(sb.turns().length, turnsBefore, "G.A.R.T.H. isn't told a task the operator cancelled has failed");
});

test("a task still running survives an HQ restart: reconnecting, running again, done once", async () => {
  const held = heldTask("alive");
  const t = await sb.shellTask(outpostId, "Outlive a restart", held.command);
  await waitStatus(t.id, "running");

  // frozen, the outpost can't dial back in, so the new HQ can be seen before it reports; its agent keeps running
  outpost.pause();
  await restartHq();
  assert.equal((await sb.task(t.id))!.status, "reconnecting");
  outpost.resume();

  await sb.outpostOnline(outpost);
  await waitStatus(t.id, "running");
  assert.ok((await sb.taskEvents(t.id)).some((e) => e.payload === "reconnected after HQ restart"));

  held.release();
  await assertFinishedOnce(t.id, "Outlive a restart", "finished-alive");
});

test("a task that finishes while HQ is down gets its result from the outpost's backlog, once", async () => {
  const held = heldTask("meanwhile");
  const t = await sb.shellTask(outpostId, "Finish during a restart", held.command);
  await waitStatus(t.id, "running");

  outpost.pause();
  await sb.stop(hq);
  held.release(); // the agent ends with HQ down
  hq = await sb.startHq();
  assert.equal((await sb.task(t.id))!.status, "reconnecting");
  outpost.resume();

  await assertFinishedOnce(t.id, "Finish during a restart", "finished-meanwhile");
});

test("a result re-sent after a restart counts once", async (t) => {
  const task = await sb.shellTask(outpostId, "Finish just before a restart", "echo just-before");
  await waitStatus(task.id, "done");
  await sb.outpostOnline(outpost);

  // straight away, so HQ hasn't answered a ping yet and the outpost can't be sure the result arrived
  const logged = outpost.logs().length;
  await restartHq();
  await sb.outpostOnline(outpost);
  const resent = /sent \d+ buffered event/.test(await waitFor("the outpost's reconnect", () => (outpost.logs().slice(logged).match(/connected to .*/) ?? [])[0]));
  t.diagnostic(resent ? "the outpost did re-send the result" : "a ping confirmed the result first, so there was nothing to re-send this time");

  await assertFinishedOnce(task.id, "Finish just before a restart", "just-before");
});
