// One process per session, no orphans, and a task's status staying true when outposts come and go. A real HQ, a real
// outpost and real long-lived processes. `claude` is a stand-in (a real one isn't possible here: the sandbox's PATH can't
// reach it, on purpose), so what these prove is process handling, not how real Claude Code treats --resume.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { identifyByPs, identify, sameCommand, sweepSurvivors } from "../../outpost/src/survivors.ts";
import { isAlive, Sandbox, sleep, waitFor, type Proc } from "./helpers.ts";

const sb = new Sandbox();
let hq: Proc;
let outpost: Proc;
let outpostId: string;
const procsFile = path.join(sb.root, "stand-in.jsonl");

/**
 * Stands in for `claude -p`. Records its start and end, with the prompt and the session it was asked to resume. An
 * instruction of {hold: file, result: text} stays alive until the file exists; a plain prompt answers at once. A real
 * process in every way that matters here: it outlives its parent, and it doesn't mind its stdout going away.
 */
const STAND_IN = (brain: string) => `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("--input-format")) require(${JSON.stringify(brain)});
else {
  process.stdout.on("error", () => {});
  setTimeout(() => process.exit(0), 200000); // never outlives the test by much
  const log = (o) => fs.appendFileSync(${JSON.stringify(procsFile)}, JSON.stringify({ pid: process.pid, at: Date.now(), ...o }) + "\\n");
  const r = argv.indexOf("--resume");
  const resume = r >= 0 ? argv[r + 1] : undefined;
  const prompt = r >= 0 ? argv[r + 2] : argv[argv.indexOf("-p") + 1];
  let plan = {};
  try { plan = JSON.parse(prompt); } catch {}
  log({ ev: "start", prompt, resume, cwd: process.cwd() });
  const say = (o) => console.log(JSON.stringify({ session_id: resume ?? "session-" + process.pid, ...o }));
  say({ type: "system", subtype: "init" });
  const end = () => {
    say({ type: "result", subtype: "success", is_error: false, result: plan.result ?? "reply to: " + prompt });
    log({ ev: "end" });
    process.exit(0);
  };
  if (plan.hold) { const t = setInterval(() => { if (fs.existsSync(plan.hold)) { clearInterval(t); end(); } }, 50); }
  else end();
}
`;

before(async () => {
  const claude = path.join(sb.bin, "claude");
  const brain = path.join(sb.bin, "claude-brain.cjs");
  fs.renameSync(claude, brain);
  fs.writeFileSync(claude, STAND_IN(brain), { mode: 0o755 });
  hq = await sb.startHq();
  ({ proc: outpost, id: outpostId } = await sb.startOutpost());
});
after(() => sb.dispose());

const logs = () => `HQ:\n${hq.logs()}\nOUTPOST:\n${outpost.logs()}`;
type Rec = { ev: string; pid: number; at: number; prompt?: string; resume?: string; cwd?: string };
const records = (): Rec[] => (fs.existsSync(procsFile) ? fs.readFileSync(procsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const started = (mark: string) => records().filter((r) => r.ev === "start" && (r.prompt?.includes(mark) ?? false));
const ledgerDir = () => path.join(sb.home, ".hq-outpost-agents", encodeURIComponent(outpostId));
const ledgerFiles = () => (fs.existsSync(ledgerDir()) ? fs.readdirSync(ledgerDir()).map((f) => path.join(ledgerDir(), f)) : []);

/** Unrelated processes a test started, to stand as whoever has a reused PID. Nothing else here is signalled by hand. */
const extras: ChildProcess[] = [];
after(() => {
  for (const c of extras) c.kill("SIGKILL");
});

function hold(name: string, result = `${name} finished`) {
  const file = path.join(sb.work, `release-${name}`);
  return { instruction: JSON.stringify({ hold: file, result }), release: () => fs.writeFileSync(file, ""), mark: `release-${name}` };
}

async function claudeTask(title: string, instruction: string) {
  const r = await sb.api("/api/tasks", { json: { title, instruction, outpostId, harness: "claude", cwd: sb.work } });
  if (!r.ok) throw new Error(`/api/tasks answered ${r.status}: ${await r.text()}`);
  return (await r.json()) as Record<string, any>;
}

const send = (id: string, text: string) => sb.api(`/api/tasks/${id}/send`, { json: { text } });
const status = (id: string, want: string, timeout = 20_000) => waitFor(`task ${id} to be ${want}`, async () => {
  const t = await sb.task(id);
  return t?.status === want && t;
}, { timeout, logs });
const eventsOf = async (id: string, type: string) => (await sb.taskEvents(id)).filter((e) => e.type === type);
const firstPid = (mark: string) => waitFor(`the process for ${mark}`, () => started(mark)[0]?.pid, { logs });
/** Started with the session id known to HQ, so a follow-up can name it. */
const sessionKnown = (id: string) => waitFor(`task ${id}'s session`, async () => (await eventsOf(id, "session")).length > 0, { logs });

async function restartOutpost() {
  await sb.stop(outpost, "SIGKILL");
  ({ proc: outpost } = await sb.startOutpost());
}

test("a follow-up sent mid-run waits for the process to close: one process at a time, delivered, one finish", async () => {
  const g = hold("midrun", "first run done");
  const t = await claudeTask("Mid run", g.instruction);
  const first = await firstPid(g.mark);
  await status(t.id, "running");
  await sessionKnown(t.id);

  const r = await send(t.id, "and another thing midrun");
  assert.equal(r.ok, true, await r.clone().text());
  await sleep(1500);
  assert.equal(started("another thing midrun").length, 0, "a second process started while the first was alive");
  assert.ok(isAlive(first));
  assert.equal((await sb.task(t.id))!.status, "running");

  const seen = new Set<string>();
  const watching = setInterval(async () => {
    const s = (await sb.task(t.id).catch(() => undefined))?.status;
    if (s) seen.add(s);
  }, 20);
  g.release();
  const second = await waitFor("the follow-up's process", () => started("another thing midrun")[0], { logs });
  const firstEnd = records().find((x) => x.pid === first && x.ev === "end")!;
  assert.ok(firstEnd.at <= second.at, "the follow-up started before the first process ended");
  assert.equal(second.resume, `session-${first}`, "resumes the same session");
  assert.equal(second.cwd, fs.realpathSync(sb.work), "in the task's directory");

  const done = await status(t.id, "done");
  clearInterval(watching);
  assert.equal(done.result, "reply to: and another thing midrun");
  assert.equal((await eventsOf(t.id, "result")).length, 1, "the first run's result isn't the task's finish");
  assert.ok((await eventsOf(t.id, "text")).some((e) => String(e.payload).includes("first run done")), "its text is kept");
  const notified = (await sb.state()).notifications.filter((n: { title: string }) => n.title === "Done: Mid run");
  assert.equal(notified.length, 1, "one Done notification");
  assert.ok(!isAlive(first));
  assert.ok(!isAlive(second.pid));
  // the task stayed open between the two processes: nobody was told it was done while a follow-up waited
  assert.equal([...(await sb.taskEvents(t.id))].filter((e) => e.type === "result").length, 1);
});

test("two follow-ups mid-run run one after the other, in order", async () => {
  const g = hold("twice");
  const t = await claudeTask("Twice", g.instruction);
  await firstPid(g.mark);
  await sessionKnown(t.id);
  assert.equal((await send(t.id, "twice-one")).ok, true);
  assert.equal((await send(t.id, "twice-two")).ok, true);
  g.release();
  const done = await status(t.id, "done");
  assert.equal(done.result, "reply to: twice-two");
  const [a, b] = [started("twice-one")[0], started("twice-two")[0]];
  assert.ok(a && b);
  assert.ok(records().find((x) => x.pid === a.pid && x.ev === "end")!.at <= b.at, "they overlapped");
});

test("cancelling drops a waiting follow-up: nothing starts, and the task stays cancelled", async () => {
  const g = hold("cancelled");
  const t = await claudeTask("Cancelled", g.instruction);
  const pid = await firstPid(g.mark);
  await sessionKnown(t.id);
  assert.equal((await send(t.id, "cancelled-followup")).ok, true);
  assert.equal((await sb.api(`/api/tasks/${t.id}/cancel`, { method: "POST" })).status, 200);
  await waitFor("the process to stop", () => !isAlive(pid), { logs });
  await sleep(800);
  assert.equal(started("cancelled-followup").length, 0);
  assert.equal((await sb.task(t.id))!.status, "cancelled");
});

test("a follow-up after the agent has been dropped resumes the saved session, in the task's directory", async () => {
  const t = await claudeTask("Late", "late-first");
  const done = await status(t.id, "done");
  assert.equal(done.result, "reply to: late-first");
  const first = started("late-first")[0];
  await waitFor("the outpost to drop the agent", async () => !(await sb.state()).agents.some((a: { taskId: string }) => a.taskId === t.id), { timeout: 25_000, logs });

  const r = await send(t.id, "late-second");
  assert.equal(r.ok, true, await r.clone().text());
  const second = await waitFor("the follow-up's process", () => started("late-second")[0], { logs });
  assert.equal(second.resume, `session-${first.pid}`);
  assert.equal(second.cwd, fs.realpathSync(sb.work));
  await waitFor("the follow-up's result", async () => (await sb.task(t.id))?.result === "reply to: late-second", { logs });
  assert.equal((await sb.task(t.id))!.status, "done");
  assert.equal((await eventsOf(t.id, "result")).length, 2, "one finish per run");
});

test("a follow-up that can't be delivered puts the status back", async () => {
  const t = await claudeTask("Undeliverable", "undeliverable-first");
  await status(t.id, "done");
  await sb.stop(outpost, "SIGKILL");
  await waitFor("HQ to see it go", async () => !(await sb.state()).outposts.some((o: { id: string; status: string }) => o.id === outpostId && o.status === "online"), { logs });

  const r = await send(t.id, "undeliverable-second");
  assert.equal(r.ok, false);
  assert.match(await r.text(), /offline/);
  const task = (await sb.task(t.id))!;
  assert.equal(task.status, "done", "a finished task must not show as running");
  assert.equal(task.result, "reply to: undeliverable-first");
  ({ proc: outpost } = await sb.startOutpost());
});

test("kill -9 of the outpost: the next boot finds the survivor, checks it is the same process, and stops it; HQ says so", async () => {
  const g = hold("survivor");
  const t = await claudeTask("Survivor", g.instruction);
  const pid = await firstPid(g.mark);
  await status(t.id, "running");
  await sessionKnown(t.id);

  const dead = outpost;
  await sb.stop(dead, "SIGKILL");
  assert.ok(isAlive(pid), "it survives the outpost: this is the orphan");
  assert.equal(ledgerFiles().length, 1, "the agent's PID is on disk");
  const entry = JSON.parse(fs.readFileSync(ledgerFiles()[0], "utf8")).agents.find((a: { pid: number }) => a.pid === pid);
  assert.ok(entry?.start && entry.command, "with its start time and command line");

  ({ proc: outpost } = await sb.startOutpost());
  await waitFor("the survivor to be reaped", () => !isAlive(pid), { timeout: 2000, logs }); // it was signalled before the outpost came online; init reaps it a moment later
  assert.match(outpost.logs(), new RegExp(`stopped a surviving agent process: pid ${pid}`));
  assert.deepEqual(ledgerFiles().filter((f) => JSON.parse(fs.readFileSync(f, "utf8")).owner.pid !== outpost.pid), [], "the dead outpost's record is gone");

  // the task's status after an outpost restart with HQ up: failed, truthfully, and not running for ever
  const failed = await status(t.id, "failed", 30_000);
  assert.match(failed.error, /outpost restarted/);
  assert.ok((await sb.taskEvents(t.id)).some((e) => String(e.payload).includes(`stopped a surviving agent process: pid ${pid}`)), "the task's history says so");

  // and it can still be followed up, with no second process on the session possible now
  const r = await send(t.id, "survivor-followup");
  assert.equal(r.ok, true, await r.clone().text());
  const again = await waitFor("the resumed process", () => started("survivor-followup")[0], { logs });
  assert.equal(again.resume, `session-${pid}`);
  await waitFor("the follow-up's result", async () => (await sb.task(t.id))?.result === "reply to: survivor-followup" && (await sb.task(t.id))?.status === "done", { logs });
});

test("a PID now held by an unrelated process is left alone, whichever part of the identity differs", async () => {
  const g = hold("reused");
  const t = await claudeTask("Reused", g.instruction);
  const pid = await firstPid(g.mark);
  await sessionKnown(t.id);
  await sb.stop(outpost, "SIGKILL");
  assert.ok(isAlive(pid));

  // real unrelated processes the test started itself. Same command line, later start: a PID reused by a process that looks the part.
  const lookalike = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)", sb.root], { stdio: "ignore" });
  const stranger = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)", sb.root, "stranger"], { stdio: "ignore" });
  extras.push(lookalike, stranger);
  await sleep(300);

  const file = ledgerFiles().find((f) => JSON.parse(fs.readFileSync(f, "utf8")).agents.some((a: { pid: number }) => a.pid === pid))!;
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const real = saved.agents.find((a: { pid: number }) => a.pid === pid);
  const startOf = (p: number) => fs.readFileSync(`/proc/${p}/stat`, "utf8").split(") ")[1].split(" ")[19];
  const realStartPrefix = String(real.start).replace(/\d+$/, "");
  saved.agents = [
    // right command line, wrong start time
    { ...real, pid: lookalike.pid, command: fs.readFileSync(`/proc/${lookalike.pid}/cmdline`, "utf8").split("\0").join(" ").trim() },
    // right start time, wrong command line (`claude` nowhere in it, and not its own)
    { ...real, pid: stranger.pid, start: `${realStartPrefix}${startOf(stranger.pid!)}` },
    // the real one, which should still go
    real,
  ];
  fs.writeFileSync(file, JSON.stringify(saved));

  ({ proc: outpost } = await sb.startOutpost());
  assert.ok(isAlive(lookalike.pid!), "killed a process whose start time differs");
  assert.ok(isAlive(stranger.pid!), "killed a process whose command line differs");
  await waitFor("the real survivor to be stopped", () => !isAlive(pid), { timeout: 2000, logs });
  assert.match(outpost.logs(), new RegExp(`left pid ${lookalike.pid} alone`));
  assert.match(outpost.logs(), new RegExp(`left pid ${stranger.pid} alone`));
});

test("the sweep leaves a live outpost's file alone, and what it can't identify; only real test processes are involved", async () => {
  const dir = path.join(sb.root, "sweep");
  fs.mkdirSync(dir);
  const owner = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)", sb.root, "owner"], { stdio: "ignore" });
  const agent = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)", sb.root, "claude"], { stdio: "ignore" });
  extras.push(owner, agent);
  await sleep(300);
  const id = identify(agent.pid!)!;
  const rec = { pid: agent.pid!, agentId: "a_x", harness: "claude", start: id.start, command: id.command };

  // the owner lives: its agent is its own business, even though the record matches perfectly
  fs.writeFileSync(path.join(dir, `${owner.pid}.json`), JSON.stringify({ owner: { pid: owner.pid, start: identify(owner.pid!)!.start }, agents: [rec] }));
  assert.deepEqual(await sweepSurvivors(dir), []);
  assert.ok(isAlive(agent.pid!));
  assert.ok(fs.existsSync(path.join(dir, `${owner.pid}.json`)));
  fs.rmSync(path.join(dir, `${owner.pid}.json`));

  // no start time on record, and PIDs that are never an agent: nothing is signalled
  const deadOwner = { pid: 2 ** 22 + 7, start: "linux:gone:1" };
  fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ owner: deadOwner, agents: [{ ...rec, start: undefined }, { ...rec, pid: process.pid }, { ...rec, pid: 1 }] }));
  const found = await sweepSurvivors(dir);
  assert.deepEqual(found.map((f) => f.outcome), ["left", "left", "left"]);
  assert.ok(isAlive(agent.pid!));
  assert.ok(isAlive(process.pid));
  assert.deepEqual(fs.readdirSync(dir), [], "a dead outpost's file is forgotten once dealt with");

  // an agent that ignores SIGTERM isn't let off
  const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},60000)", sb.root, "claude"], { stdio: "ignore" });
  extras.push(stubborn);
  await sleep(400);
  const sid = identify(stubborn.pid!)!;
  fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify({ owner: deadOwner, agents: [{ pid: stubborn.pid, agentId: "a_y", harness: "claude", start: sid.start, command: sid.command }] }));
  const started2 = Date.now();
  assert.equal((await sweepSurvivors(dir))[0].outcome, "stopped");
  assert.ok(Date.now() - started2 >= 4000, "it had its chance to stop on SIGTERM first");
  await new Promise((r) => (stubborn.exitCode !== null || stubborn.signalCode !== null ? r(undefined) : stubborn.once("exit", r)));
  assert.equal(stubborn.signalCode, "SIGKILL");
});

test("identity: ps reads the same process as /proc does, and a retitled or exec'd harness still counts", async () => {
  const p = spawn(process.execPath, ["-e", "setInterval(()=>{},60000)", sb.root], { stdio: "ignore" });
  extras.push(p);
  await sleep(300);
  const byPs = identifyByPs(p.pid!)!;
  assert.match(byPs.start, /^ps:\w{3} \w{3} \d+ [\d:]+ \d{4}$/);
  assert.equal(byPs.command, identify(p.pid!)!.command);
  assert.equal(byPs.zombie, false);
  assert.equal(identifyByPs(2 ** 22 + 7), undefined);

  const claude = { harness: "claude", command: "/home/x/bin/claude -p hello" };
  assert.ok(sameCommand(claude, "claude"), "claude retitles itself");
  assert.ok(sameCommand(claude, "node /home/x/bin/claude -p hello"));
  assert.ok(!sameCommand(claude, "vim notes about claude"), "a word in the arguments isn't the program");
  assert.ok(!sameCommand(claude, ""), "nothing to compare");
  const shell = { harness: "shell", command: "/bin/sh -c exec sleep 100" };
  assert.ok(sameCommand(shell, "sleep 100"), "a shell may exec into its command");
  assert.ok(!sameCommand(shell, "sleep 200"));
});

test("a stopping outpost takes its agents with it: SIGTERM, and when its supervisor dies", async () => {
  const g = hold("sigterm");
  const t = await claudeTask("Sigterm", g.instruction);
  const pid = await firstPid(g.mark);
  await sb.stop(outpost);
  await waitFor("the agent to stop with its outpost", () => !isAlive(pid), { timeout: 8000, logs });

  const sup = await sb.startSupervisedOutpost();
  outpost = sup.proc;
  const failed = await status(t.id, "failed", 30_000);
  assert.match(failed.error, /outpost restarted/);

  const g2 = hold("supervisor");
  const t2 = await claudeTask("Supervisor gone", g2.instruction);
  const pid2 = await firstPid(g2.mark);
  await status(t2.id, "running");
  await sb.stop(sup.proc, "SIGKILL"); // the supervisor alone: its outpost hears the IPC channel close
  await waitFor("the agent to stop", () => !isAlive(pid2), { timeout: 10_000, logs });
  await waitFor("the outpost to go", async () => !(await sb.state()).outposts.some((o: { id: string; status: string }) => o.id === outpostId && o.status === "online"), { timeout: 40_000, logs });
  ({ proc: outpost } = await sb.startOutpost());
});

test("a link that drops with HQ up doesn't fail a live task, and a task that finished meanwhile gets its result", async () => {
  const live = hold("blip-live");
  const ending = hold("blip-ending");
  const a = await claudeTask("Blip live", live.instruction);
  const b = await claudeTask("Blip ending", ending.instruction);
  const pid = await firstPid(live.mark);
  await status(a.id, "running");
  await status(b.id, "running");

  outpost.pause(); // agents go on; HQ stops hearing it and drops the socket after 30 s
  await waitFor("HQ to drop it", async () => !(await sb.state()).outposts.some((o: { id: string; status: string }) => o.id === outpostId && o.status === "online"), { timeout: 45_000, logs });
  ending.release();
  await waitFor("its process to end", () => records().some((r) => r.ev === "end" && r.pid === started(ending.mark)[0]?.pid), { logs });
  outpost.resume();
  await sb.outpostOnline(outpost);

  const bDone = await status(b.id, "done");
  assert.equal(bDone.result, "blip-ending finished");
  await sleep(12_000); // past every grace period for a task its list leaves out: this one is on the list
  assert.equal((await sb.task(a.id))!.status, "running");
  assert.ok(isAlive(pid));
  assert.equal((await sb.state()).notifications.filter((n: { title: string }) => n.title.startsWith("Lost: Blip")).length, 0);
  live.release();
  await status(a.id, "done");
});

test("asleep past the timeout after an HQ restart: Lost, and running again when the outpost comes back with the agent alive", async () => {
  const g = hold("asleep", "woke and finished");
  const t = await claudeTask("Asleep", g.instruction);
  const pid = await firstPid(g.mark);
  await status(t.id, "running");

  // frozen, as a closed lid freezes it. The 10 minutes are a setting, cut short here; the agent lives on.
  outpost.pause();
  await sb.stop(hq);
  hq = await sb.startHq({ HQ_RECONNECT_TIMEOUT_MS: "2000" });
  const lost = await status(t.id, "failed", 10_000);
  assert.match(lost.error, /did not reconnect/);
  assert.ok((await sb.state()).notifications.some((n: { title: string }) => n.title === "Lost: Asleep"));

  outpost.resume();
  await sb.outpostOnline(outpost);
  const back = await status(t.id, "running");
  assert.equal(back.error, undefined, "the failure is taken back");
  assert.ok(isAlive(pid), "the same process");
  assert.ok((await sb.taskEvents(t.id)).some((e) => /alive/.test(String(e.payload))));

  g.release();
  const done = await status(t.id, "done");
  assert.equal(done.result, "woke and finished");
  assert.equal((await eventsOf(t.id, "result")).length, 1);
});

test("asleep past the timeout, and HQ restarts again before the outpost returns: still restored", async () => {
  const g = hold("asleep2", "woke after two restarts");
  const t = await claudeTask("Asleep twice", g.instruction);
  await firstPid(g.mark);
  await status(t.id, "running");

  outpost.pause();
  await sb.stop(hq);
  hq = await sb.startHq({ HQ_RECONNECT_TIMEOUT_MS: "1000" });
  await status(t.id, "failed", 10_000);
  await sleep(1800); // past the coalesced save
  await sb.stop(hq);
  hq = await sb.startHq();
  assert.equal((await sb.task(t.id))!.status, "failed");

  outpost.resume();
  await sb.outpostOnline(outpost);
  await status(t.id, "running");
  g.release();
  assert.equal((await status(t.id, "done")).result, "woke after two restarts");
});

test("an outpost whose list leaves out a lost-then-gone agent doesn't bring the task back", async () => {
  const g = hold("gone");
  const t = await claudeTask("Gone", g.instruction);
  const pid = await firstPid(g.mark);
  await status(t.id, "running");
  await sb.stop(outpost, "SIGKILL");
  await sb.stop(hq);
  hq = await sb.startHq({ HQ_RECONNECT_TIMEOUT_MS: "1000" });
  await status(t.id, "failed", 10_000);
  ({ proc: outpost } = await sb.startOutpost());
  assert.ok(!isAlive(pid));
  await sleep(1000);
  assert.equal((await sb.task(t.id))!.status, "failed");
  await sb.stop(hq);
  hq = await sb.startHq();
  await sb.outpostOnline(outpost);
});
