// Where task events live (data/tasks/*.jsonl), the one-time move out of hq.json, retention and backups. Worlds in temp
// dirs, real kills for the crash cases, and a real HQ for the API and the boot check. Nothing here sees the real data dir.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import type { Snapshot, Task, TaskEvent } from "@hq/protocol";
import type { Fleet } from "../src/fleet.ts";
import { localDay } from "../src/data-retention.ts";
import { Tasks } from "../src/tasks.ts";
import { World } from "../src/world.ts";
import { repoRoot, Sandbox, sleep, tempDir, waitFor } from "./helpers.ts";

const DAY = 24 * 3_600_000;
const dirs: string[] = [];
const worlds: World[] = [];
const sandboxes: Sandbox[] = [];
after(async () => {
  for (const w of worlds) w.flush();
  for (const s of sandboxes) await s.dispose();
  await sleep(50);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const dataDir = () => {
  const d = tempDir();
  dirs.push(d);
  return d;
};
const open = (dir: string) => {
  const w = new World(dir);
  worlds.push(w);
  return w;
};
const fleetStub = { request: async () => ({ agentId: "a_1" }) } as unknown as Fleet;
const hqFile = (dir: string) => path.join(dir, "hq.json");
const saved = (dir: string) => JSON.parse(fs.readFileSync(hqFile(dir), "utf8")) as { tasks: Array<Task & { terminals?: string[] }>; notifications: Array<{ id: string }> };
const eventFile = (dir: string, id: string) => path.join(dir, "tasks", `${id}.jsonl`);
const lines = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);

/** Tool events shaped like an agent's: a call and its output, with a few hundred bytes each. */
function events(n: number, at = Date.now() - DAY, size = 300): TaskEvent[] {
  return Array.from({ length: n }, (_, i): TaskEvent => {
    const ts = at + i * 1000;
    if (i === n - 1) return { ts, type: "result", payload: `all done after ${n} events` };
    if (i % 2) return { ts, type: "tool_result", payload: { id: `call_${i}`, output: `line ${i} `.repeat(Math.ceil(size / 8)).slice(0, size) } };
    return { ts, type: "tool_use", payload: { name: "Bash", input: { command: `grep -rn "pattern ${i}" apps/hq/src` } } };
  });
}

function legacyTask(id: string, n: number, over: Partial<Task> = {}): Task {
  const at = over.updatedAt ?? Date.now() - DAY;
  return { id, title: `Task ${id}`, instruction: `Do the thing called ${id}`, outpostId: "op", harness: "shell", lane: "local", status: "done", createdBy: "garth", topic: "work", parentIds: [], result: "fine", createdAt: at - 60_000, updatedAt: at, events: events(n, at - n * 1000), ...over };
}

const writeState = (dir: string, tasks: Task[], rest: object = {}) => fs.writeFileSync(hqFile(dir), JSON.stringify({ tasks, notifications: [], ...rest }));
const original = (tasks: Task[]) => new Map(tasks.map((t) => [t.id, t.events]));

test("the move out of hq.json: nothing lost, tasks trimmed, a dated backup first, and a second boot changes nothing", async () => {
  const dir = dataDir();
  const tasks = [legacyTask("t_long", 300), legacyTask("t_mid", 40), legacyTask("t_short", 3), legacyTask("t_none", 0)];
  writeState(dir, tasks);
  const before = fs.readFileSync(hqFile(dir));
  const w = open(dir);

  const backup = path.join(dir, "backups", `hq-pre-migration-${localDay(Date.now())}.json`);
  assert.ok(before.equals(fs.readFileSync(backup)), "the backup isn't the file as it was");
  for (const t of tasks) {
    const live = w.tasks.get(t.id)!;
    assert.deepEqual(await w.taskEvents(live), t.events, t.id);
    assert.deepEqual(live.events, t.events.slice(-15), `${t.id}: the tail`);
    assert.equal(live.eventCount, t.events.length);
  }
  const file = saved(dir);
  assert.ok(file.tasks.every((t) => t.events.length <= 15));
  assert.equal(file.tasks.find((t) => t.id === "t_long")!.eventCount, 300);
  assert.ok(fs.statSync(hqFile(dir)).size < before.length / 5);

  const contents = () => tasks.flatMap((t) => (fs.existsSync(eventFile(dir, t.id)) ? [fs.readFileSync(eventFile(dir, t.id), "utf8")] : []));
  const first = contents();
  w.flush();
  const again = open(dir);
  assert.deepEqual(contents(), first, "a second boot rewrote event files");
  assert.deepEqual(await again.taskEvents(again.tasks.get("t_long")!), tasks[0].events);
  assert.equal(lines(eventFile(dir, "t_long")).length, 300);
  assert.ok(before.equals(fs.readFileSync(backup)), "the backup changed");
});

test("the move, killed at every step: no event is ever lost, and the next boot neither loses nor repeats any", async () => {
  const tasks = [legacyTask("t_a", 60), legacyTask("t_b", 30), legacyTask("t_c", 20)];
  const before = original(tasks);
  // renames, in order: the backup, one per event file, then the first daily backup and hq.json itself
  for (let at = 1; at <= 6; at++) {
    const dir = dataDir();
    writeState(dir, tasks);
    const script = path.join(dir, "crash.mts");
    fs.writeFileSync(
      script,
      `import fs from "node:fs";
let n = 0;
const rename = fs.renameSync;
fs.renameSync = (a, b) => { if (++n === ${at}) process.kill(process.pid, "SIGKILL"); return rename(a, b); };
const { World } = await import(${JSON.stringify(path.join(repoRoot, "apps/hq/src/world.ts"))});
new World(${JSON.stringify(dir)});
process.exit(0);
`,
    );
    const r = spawnSync(process.execPath, ["--import", "tsx", script], { cwd: path.join(repoRoot, "apps/hq"), env: { PATH: "/usr/bin:/bin", HOME: dir, HQ_NO_DOTENV: "1" }, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.signal, "SIGKILL", `crash point ${at} never fired: ${r.stderr}`);

    // on disk right after the crash, every event is in hq.json, or on file
    const state = saved(dir);
    for (const t of state.tasks) {
      if (t.events.length === before.get(t.id)!.length) continue;
      assert.equal(lines(eventFile(dir, t.id)).length, before.get(t.id)!.length, `crash point ${at}: ${t.id} was trimmed before its file was complete`);
    }
    fs.rmSync(script);
    const w = open(dir);
    for (const [id, evs] of before) assert.deepEqual(await w.taskEvents(w.tasks.get(id)!), evs, `crash point ${at}: ${id}`);
    for (const [id, evs] of before) assert.equal(lines(eventFile(dir, id)).length, evs.length, `crash point ${at}: ${id} has repeated lines`);
    w.flush();
  }
});

test("the move finding a half-written file from an earlier attempt finishes it without repeats", async () => {
  const dir = dataDir();
  const t = legacyTask("t_half", 50);
  writeState(dir, [t]);
  fs.mkdirSync(path.join(dir, "tasks"));
  const written = t.events.slice(0, 20).map((e, n) => JSON.stringify({ n, e }) + "\n").join("");
  fs.writeFileSync(eventFile(dir, t.id), written + '{"n":20,"e":{"ts":12');
  const w = open(dir);
  assert.deepEqual(await w.taskEvents(w.tasks.get(t.id)!), t.events);
  assert.equal(lines(eventFile(dir, t.id)).length, 50);
});

test("a task that can't be moved keeps its events in hq.json and goes on working, and the operator hears", async () => {
  const dir = dataDir();
  const stuck = legacyTask("t_stuck", 40);
  writeState(dir, [stuck, legacyTask("t_fine", 40)]);
  fs.mkdirSync(path.join(dir, "tasks"));
  fs.mkdirSync(eventFile(dir, stuck.id)); // a directory where its file should go: reading it fails
  const w = open(dir);
  const live = w.tasks.get(stuck.id)!;
  assert.equal(live.events.length, 40);
  w.addEvent(live, { ts: Date.now(), type: "text", payload: "more" });
  assert.equal((await w.taskEvents(live)).length, 41);
  assert.equal(w.tasks.get("t_fine")!.events.length, 15);
  assert.ok(w.notifications.some((n) => n.level === "error" && /could not be moved/.test(n.title)));
});

test("rolling back to the old code and forward again: what it added comes along, in order", async () => {
  const dir = dataDir();
  const t = legacyTask("t_back", 40);
  writeState(dir, [t]);
  const w = open(dir);
  w.flush();
  // the old code knows nothing of files: it pushes onto the saved tail and keeps eventCount as it found it
  const state = saved(dir);
  const added = events(5, Date.now());
  state.tasks[0].events.push(...added);
  fs.writeFileSync(hqFile(dir), JSON.stringify(state));
  const w2 = open(dir);
  const live = w2.tasks.get(t.id)!;
  assert.deepEqual(await w2.taskEvents(live), [...t.events, ...added]);
  assert.equal(live.eventCount, 45);
  assert.ok(live.events.length <= 15);
});

test("events go to the file in order, batched; flush writes the rest; the history survives a restart", async () => {
  const dir = dataDir();
  const w = open(dir);
  const tasks = new Tasks(w, fleetStub);
  const t = tasks.create({ title: "Live", instruction: "x", outpostId: "op", harness: "shell", createdBy: "user" });
  await tasks.dispatch(t);
  const sent: TaskEvent[] = [];
  const emit = (e: TaskEvent) => (sent.push(e), w.emit("agent.event", { taskId: t.id, agentId: "a_1", event: e }));
  for (let i = 0; i < 30; i++) emit({ ts: 1_000_000 + i, type: "text", payload: i });
  assert.equal(t.events.length, 15);
  assert.equal(t.eventCount, 30);
  assert.deepEqual(await w.taskEvents(t), sent, "readable before the batch reached the file");
  await waitFor("the batch", () => fs.existsSync(eventFile(dir, t.id)) && lines(eventFile(dir, t.id)).length === 30);
  // settled too: flush repeats a write still in flight (repeats are ignored on read), and the lines can show up just before that clears
  await waitFor("the batch to settle", () => !(w as unknown as { log: { busy(id: string): boolean } }).log.busy(t.id));
  for (let i = 30; i < 40; i++) emit({ ts: 1_000_000 + i, type: "text", payload: i });
  w.flush(); // as SIGTERM and SIGINT do
  assert.deepEqual(lines(eventFile(dir, t.id)).map((l) => JSON.parse(l).n), Array.from({ length: 40 }, (_, i) => i));
  w.saveNow();
  const w2 = open(dir);
  assert.deepEqual(await w2.taskEvents(w2.tasks.get(t.id)!), sent);
});

test("the 500-event cap holds: the file is rewritten now and then, and the count stays what the API returns", async () => {
  const dir = dataDir();
  const w = open(dir);
  const tasks = new Tasks(w, fleetStub);
  const t = tasks.create({ title: "Chatty", instruction: "x", outpostId: "op", harness: "shell", createdBy: "user" });
  await tasks.dispatch(t);
  for (let i = 0; i < 1234; i++) {
    w.emit("agent.event", { taskId: t.id, agentId: "a_1", event: { ts: 2_000_000 + i, type: "text", payload: i } });
    if (i % 200 === 199) await waitFor("the batch", () => fs.existsSync(eventFile(dir, t.id)) && JSON.parse(lines(eventFile(dir, t.id)).at(-1)!).n === i);
  }
  await waitFor("the last batch", () => JSON.parse(lines(eventFile(dir, t.id)).at(-1)!).n === 1233);
  await waitFor("the rewrite", () => lines(eventFile(dir, t.id)).length <= 600);
  const got = await w.taskEvents(t);
  assert.equal(got.length, 500);
  assert.equal(got[0].payload, 734);
  assert.equal(got.at(-1)!.payload, 1233);
  assert.equal(w.snapshot().tasks.find((x) => x.id === t.id)!.eventCount, 500);
  assert.equal(t.eventCount, 1234);
});

test("a re-sent result is still ignored once trimmed from the tail, also after a restart and after the move", async () => {
  const dir = dataDir();
  const old = legacyTask("t_old", 100, { agentId: "a_1", status: "running" });
  old.events[10] = { ts: 5_000, type: "result", payload: "an early result, long out of the tail" };
  writeState(dir, [old]);
  const w = open(dir);
  let tasks = new Tasks(w, fleetStub);
  const finished: string[] = [];
  w.on("task.finished", (t: Task) => finished.push(t.id));
  const send = (world: World, taskId: string, e: TaskEvent) => world.emit("agent.event", { taskId, agentId: "a_1", event: e });

  send(w, "t_old", { ts: 5_000, type: "result", payload: "an early result, long out of the tail" });
  assert.deepEqual(finished, [], "the move lost sight of a result");

  const t = tasks.create({ title: "Fresh", instruction: "x", outpostId: "op", harness: "shell", createdBy: "user" });
  await tasks.dispatch(t);
  const result = { ts: Date.now() - 60_000, type: "result", payload: "done" };
  send(w, t.id, result);
  for (let i = 0; i < 40; i++) send(w, t.id, { ts: result.ts + 1 + i, type: "text", payload: i });
  assert.ok(!t.events.some((e) => e.type === "result"), "the result should have left the tail");
  send(w, t.id, result);
  assert.deepEqual(finished, [t.id]);
  w.saveNow();
  w.flush();

  const w2 = open(dir);
  const again: string[] = [];
  w2.on("task.finished", (x: Task) => again.push(x.id));
  tasks = new Tasks(w2, fleetStub);
  w2.tasks.get(t.id)!.agentId = "a_1";
  send(w2, t.id, result);
  assert.deepEqual(again, []);
  const all = await w2.taskEvents(w2.tasks.get(t.id)!);
  assert.equal(all.filter((e) => e.type === "result").length, 1);
  // what goes to UIs doesn't carry the dedupe list
  assert.ok(!("terminals" in w2.snapshot().tasks[0]));
});

test("killed between the file and the save: the result on file doesn't swallow its re-send, which settles the task once", async () => {
  const dir = dataDir();
  const w = open(dir);
  const tasks = new Tasks(w, fleetStub);
  const t = tasks.create({ title: "Interrupted", instruction: "x", outpostId: "op", harness: "shell", createdBy: "user" });
  await tasks.dispatch(t);
  w.emit("agent.event", { taskId: t.id, agentId: "a_1", event: { ts: 100, type: "text", payload: "working" } });
  w.saveNow();
  w.flush();
  // reached the file, not hq.json
  const result = { ts: 200, type: "result", payload: "finished" };
  fs.appendFileSync(eventFile(dir, t.id), JSON.stringify({ n: 1, e: { ts: 150, type: "text", payload: "more" } }) + "\n" + JSON.stringify({ n: 2, e: result }) + "\n");

  const w2 = open(dir);
  const tasks2 = new Tasks(w2, fleetStub);
  const live = w2.tasks.get(t.id)!;
  assert.equal(live.status, "reconnecting");
  assert.equal(live.eventCount, 3);
  const finished: string[] = [];
  w2.on("task.finished", (x: Task) => finished.push(x.id));
  w2.emit("agent.event", { taskId: t.id, agentId: "a_1", event: result });
  assert.equal(live.status, "done");
  assert.deepEqual(finished, [t.id]);
  w2.emit("agent.event", { taskId: t.id, agentId: "a_1", event: result });
  assert.deepEqual(finished, [t.id]);
  w2.flush();
  assert.equal((await w2.taskEvents(live)).filter((e) => e.type === "result").length, 1);
  assert.equal(lines(eventFile(dir, t.id)).length, 3);
  void tasks2;
});

test("killed before the batch was written: hq.json's tail goes back on file", async () => {
  const dir = dataDir();
  const t = legacyTask("t_ahead", 40);
  writeState(dir, [t]);
  const w = open(dir);
  w.flush();
  const file = eventFile(dir, t.id);
  fs.writeFileSync(file, lines(file).slice(0, 35).join("\n") + "\n");
  const w2 = open(dir);
  assert.deepEqual(await w2.taskEvents(w2.tasks.get(t.id)!), t.events);
  assert.equal(lines(file).length, 40);
});

test("a partial last line is tolerated on read, and doesn't swallow the next append", async () => {
  const dir = dataDir();
  const t = legacyTask("t_torn", 30);
  writeState(dir, [t]);
  const w = open(dir);
  const live = w.tasks.get(t.id)!;
  const file = eventFile(dir, t.id);
  // read while the tear is there, in a running HQ
  fs.appendFileSync(file, '{"n":30,"e":{"ts":1,"ty');
  assert.deepEqual(await w.taskEvents(live), t.events);
  w.flush();
  // and across a restart, after which an append lands on its own line
  const w2 = open(dir);
  const live2 = w2.tasks.get(t.id)!;
  assert.deepEqual(await w2.taskEvents(live2), t.events);
  const more = { ts: Date.now(), type: "text", payload: "after the tear" };
  w2.addEvent(live2, more);
  w2.flush();
  assert.deepEqual(await w2.taskEvents(live2), [...t.events, more]);
  assert.deepEqual(lines(file).map((l) => JSON.parse(l).n), Array.from({ length: 31 }, (_, i) => i));
});

test("retention: tasks ended over 30 days ago go to the archive with their events; everything else stays", async () => {
  const dir = dataDir();
  const old = Date.now() - 40 * DAY;
  const parent = legacyTask("t_parent", 40, { updatedAt: old, status: "done" });
  const failed = legacyTask("t_failed", 5, { updatedAt: old, status: "failed" });
  const stillGoing = legacyTask("t_needs", 5, { updatedAt: old, status: "needs_input" });
  const recent = legacyTask("t_recent", 5, { updatedAt: Date.now() - 29 * DAY, status: "done" });
  const child = legacyTask("t_child", 5, { parentIds: ["t_parent", "t_recent"], topic: "work", status: "done" });
  writeState(dir, [parent, failed, stillGoing, recent, child]);
  const w = open(dir);
  assert.deepEqual([...w.tasks.keys()].sort(), ["t_child", "t_needs", "t_recent"]);
  const d = new Date(old);
  const archive = path.join(dir, "archive", `tasks-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}.jsonl`);
  const archived = lines(archive).map((l) => JSON.parse(l) as Task);
  assert.deepEqual(archived.map((t) => t.id).sort(), ["t_failed", "t_parent"]);
  assert.equal(archived.find((t) => t.id === "t_parent")!.eventCount, 40);
  assert.equal(lines(path.join(dir, "archive", "tasks", "t_parent.jsonl")).length, 40);
  assert.ok(!fs.existsSync(eventFile(dir, "t_parent")));
  assert.deepEqual(saved(dir).tasks.map((t) => t.id).sort(), ["t_child", "t_needs", "t_recent"]);
  assert.deepEqual(w.tasks.get("t_child")!.parentIds, ["t_parent", "t_recent"], "the child's lineage is left as it was");
});

test("archived, killed before hq.json was saved: archiving again repeats nothing and keeps the full event file", async () => {
  const dir = dataDir();
  const t = legacyTask("t_gone", 40, { updatedAt: Date.now() - 40 * DAY });
  writeState(dir, [t]);
  const pre = fs.readFileSync(hqFile(dir));
  open(dir).flush();
  const eventsFile = path.join(dir, "archive", "tasks", "t_gone.jsonl");
  const kept = fs.readFileSync(eventsFile, "utf8");
  fs.writeFileSync(hqFile(dir), pre); // what the crash would have left
  const w = open(dir);
  assert.ok(!w.tasks.has("t_gone"));
  assert.equal(fs.readFileSync(eventsFile, "utf8"), kept);
  const name = fs.readdirSync(path.join(dir, "archive")).find((n) => n.startsWith("tasks-"))!;
  assert.equal(lines(path.join(dir, "archive", name)).length, 1);
});

test("a child of an archived parent still works: linking, retries, follow-ups, topics, the snapshot and the graph", async () => {
  const dir = dataDir();
  const parent = legacyTask("t_parent", 3, { updatedAt: Date.now() - 40 * DAY, topic: "shared" });
  const other = legacyTask("t_other", 3, { createdAt: Date.now() - 3 * DAY, updatedAt: Date.now() - 2 * DAY, topic: "shared" });
  const child = legacyTask("t_child", 3, { parentIds: ["t_parent"], topic: "shared", createdAt: Date.now() - DAY });
  const orphanFailed = legacyTask("t_retry", 3, { parentIds: ["t_parent"], status: "failed", channelId: "c_1", title: "Build it", updatedAt: Date.now() - 1000, createdAt: Date.now() - 2000 });
  writeState(dir, [parent, other, child, orphanFailed]);
  const w = open(dir);
  const tasks = new Tasks(w, fleetStub);
  assert.ok(!w.tasks.has("t_parent"));

  // link_tasks: an archived parent already there stays, can be named again, and can be removed; a new one is refused plainly
  assert.deepEqual(tasks.link("t_child", ["t_other"]).parentIds, ["t_parent", "t_other"]);
  assert.deepEqual(tasks.link("t_child", ["t_parent"]).parentIds, ["t_parent", "t_other"]);
  assert.deepEqual(tasks.link("t_child", [], ["t_parent"]).parentIds, ["t_other"]);
  assert.throws(() => tasks.link("t_child", ["t_parent"]), /no task t_parent/);
  // and it can move a task to another cloud, leaving its links alone
  assert.equal(tasks.link("t_child", [], [], undefined, " Moved ").topic, "Moved");
  assert.deepEqual(tasks.link("t_child").parentIds, ["t_other"]);
  assert.equal(tasks.link("t_child").topic, "Moved");
  assert.throws(() => tasks.link("t_child", [], [], undefined, "  "), /can't be empty/);

  // dispatching with an archived parent named, and retry and follow-up detection walking past it
  const named = tasks.create({ title: "Another", instruction: "unrelated words entirely", outpostId: "op", harness: "shell", createdBy: "garth", parentIds: ["t_parent"], topic: "shared" });
  assert.deepEqual(named.parentIds, []);
  const retry = tasks.create({ title: "Build it", instruction: "again", outpostId: "op", harness: "shell", createdBy: "garth", channelId: "c_1" });
  assert.deepEqual(retry.parentIds, ["t_retry"]);

  // what the UI does with a snapshot whose tasks name a parent it doesn't have
  w.tasks.get("t_child")!.parentIds = ["t_parent"];
  const snap = w.snapshot() as Snapshot;
  assert.ok(snap.tasks.some((t) => t.id === "t_child"));
  const graph = "../../web/src/graph/";
  const { buildClouds } = (await import(`${graph}clusters.ts`)) as { buildClouds: (t: Task[]) => Array<{ tasks: Task[] }> };
  assert.ok(buildClouds(snap.tasks).flatMap((c) => c.tasks).some((t) => t.id === "t_child"));
  const { layout } = (await import(`${graph}layout.ts`)) as { layout: (s: Snapshot, ...rest: unknown[]) => { nodes: Array<{ id: string }>; edges: Array<{ source: string; target: string }> } };
  const { nodes, edges } = layout(snap, "shared");
  const ids = new Set(nodes.map((n) => n.id));
  assert.ok(ids.has("t_child"));
  assert.ok(!edges.some((e) => e.source === "t_parent" || e.target === "t_parent"), "an edge to a task that isn't there");
});

test("read notifications stop at the latest 200; unread ones and open decisions never go", () => {
  const dir = dataDir();
  const at = Date.now() - 100 * DAY;
  const read = Array.from({ length: 300 }, (_, i) => ({ id: `n_read_${i}`, ts: at + i * 1000, level: "info", title: "read", read: true }));
  const unread = Array.from({ length: 250 }, (_, i) => ({ id: `n_unread_${i}`, ts: at - i, level: "info", title: "unread", read: false }));
  const waiting = { id: "n_waiting", ts: at - 10_000, level: "warn", title: "decide", read: true, decision: { question: "Which?", options: ["a", "b"] } };
  const answered = { id: "n_answered", ts: at - 20_000, level: "warn", title: "decided", read: true, decision: { question: "Which?", options: ["a", "b"], answer: "a" } };
  writeState(dir, [], { notifications: [...read, ...unread, waiting, answered] });
  const w = open(dir);
  const ids = new Set(w.notifications.map((n) => n.id));
  assert.equal(w.notifications.filter((n) => n.read && !n.decision).length, 200);
  assert.ok(ids.has("n_read_299") && ids.has("n_read_100") && !ids.has("n_read_99"));
  assert.equal(w.notifications.filter((n) => !n.read).length, 250);
  assert.ok(ids.has("n_waiting"));
  assert.ok(!ids.has("n_answered"), "an answered decision is an ordinary read notification, and the oldest");

  // adding one keeps the cap, and however old the decision, the UI still gets it
  const added = w.notify({ level: "info", title: "new" });
  added.read = true;
  w.notify({ level: "info", title: "newer" });
  assert.equal(w.notifications.filter((n) => n.read && !n.decision).length, 200);
  assert.ok(w.snapshot().notifications.some((n) => n.id === "n_waiting"));
  assert.equal(w.garthState(), "alert");
});

test("daily backups: one a day at the first save, the latest 14 kept; a pre-migration backup keeps its own 14 days", () => {
  const dir = dataDir();
  const backups = path.join(dir, "backups");
  fs.mkdirSync(backups);
  const today = localDay(Date.now());
  const old = (daysAgo: number) => localDay(Date.now() - daysAgo * DAY);
  for (let i = 1; i <= 20; i++) fs.writeFileSync(path.join(backups, `hq-${old(i)}.json`), "{}");
  fs.writeFileSync(path.join(backups, `hq-pre-migration-${old(20)}.json`), "{}");
  fs.writeFileSync(path.join(backups, `hq-pre-migration-${old(13)}.json`), "{}");
  fs.writeFileSync(path.join(backups, "something-else.json"), "{}");
  writeState(dir, [], { lastSeen: 1 });
  const before = fs.readFileSync(hqFile(dir));
  const w = open(dir);
  w.lastSeen = 2;
  w.saveNow();
  const name = `hq-${today}.json`;
  assert.ok(before.equals(fs.readFileSync(path.join(backups, name))), "not the state as the day's first save found it");
  const left = fs.readdirSync(backups);
  assert.deepEqual(left.filter((n) => /^hq-\d/.test(n)).sort(), [today, ...Array.from({ length: 13 }, (_, i) => old(i + 1))].sort().map((d) => `hq-${d}.json`));
  assert.ok(left.includes(`hq-pre-migration-${old(13)}.json`), "a pre-migration backup went before its 14 days");
  assert.ok(!left.includes(`hq-pre-migration-${old(20)}.json`), "a pre-migration backup outlived its 14 days");
  assert.ok(left.includes("something-else.json"));

  // later saves today leave it alone, and .bak goes on following every save
  w.lastSeen = 3;
  w.saveNow();
  w.lastSeen = 4;
  w.saveNow();
  assert.ok(before.equals(fs.readFileSync(path.join(backups, name))));
  assert.equal(JSON.parse(fs.readFileSync(`${hqFile(dir)}.bak`, "utf8")).lastSeen, 3);
  // nor does another process, or a restart, the same day
  w.flush();
  const w2 = open(dir);
  w2.lastSeen = 5;
  w2.saveNow();
  assert.ok(before.equals(fs.readFileSync(path.join(backups, name))));
  assert.equal(fs.statSync(path.join(backups, name)).mode & 0o777, 0o600);
});

test("a copy of hq.json alone boots fine, shows recent events, and the original's files are untouched", async () => {
  const live = dataDir();
  const t = legacyTask("t_copy", 100);
  writeState(live, [t]);
  open(live).flush();
  const eventsBefore = fs.readFileSync(eventFile(live, t.id));
  const copy = dataDir();
  fs.copyFileSync(hqFile(live), hqFile(copy));
  const w = open(copy);
  const got = await w.taskEvents(w.tasks.get(t.id)!);
  assert.deepEqual(got, t.events.slice(-15));
  assert.equal(w.snapshot().tasks[0].eventCount, 100);
  w.addEvent(w.tasks.get(t.id)!, { ts: Date.now(), type: "text", payload: "on the copy" });
  w.saveNow();
  w.flush();
  assert.ok(eventsBefore.equals(fs.readFileSync(eventFile(live, t.id))));
  assert.equal((await w.taskEvents(w.tasks.get(t.id)!)).length, 16);
});

test("real HQ after the move: the API and task_status give the same events, and again after a restart", async () => {
  const s = new Sandbox();
  sandboxes.push(s);
  const tasks = [legacyTask("t_api", 200), legacyTask("t_small", 4)];
  writeState(s.dataDir, tasks, { channels: [{ id: "general", name: "General", createdAt: 1, updatedAt: 1, transcript: [] }] });
  const tool = async (input: object) => ((await (await s.api("/api/garth/tools/task_status", { json: input })).json()) as { result: Task & { terminals?: string[] } }).result;
  const check = async () => {
    assert.deepEqual(await s.taskEvents("t_api"), tasks[0].events);
    assert.deepEqual(await s.taskEvents("t_small"), tasks[1].events);
    const status = await tool({ taskId: "t_api" });
    assert.deepEqual(status.events, tasks[0].events.slice(-15));
    assert.equal(status.eventCount, 200);
    assert.equal(status.terminals, undefined);
    assert.deepEqual((await tool({ taskId: "t_api", allEvents: true })).events, tasks[0].events);
    const inState = await s.task("t_api");
    assert.deepEqual(inState!.events, tasks[0].events.slice(-10));
    assert.equal(inState!.eventCount, 200);
    assert.ok(fs.statSync(path.join(s.dataDir, "tasks", "t_api.jsonl")).size > 10_000);
  };
  const first = await s.startHq();
  await check();
  await s.stop(first);
  assert.ok(saved(s.dataDir).tasks.every((t) => t.events.length <= 15));
  await s.startHq();
  await check();
});

test("the boot check runs the move on its copy: the live hq.json and event files aren't touched, and it passes", async () => {
  const s = new Sandbox();
  sandboxes.push(s);
  const liveFile = path.join(s.dataDir, "hq.json");
  // the first restart onto this code: the file is still in the old format, with the running HQ's on the old code
  writeState(s.dataDir, [legacyTask("t_old_format", 120)], { channels: [{ id: "general", name: "General", createdAt: 1, updatedAt: 1, transcript: [] }] });
  const sentinel = path.join(s.dataDir, "tasks", "t_other.jsonl");
  fs.mkdirSync(path.dirname(sentinel));
  fs.writeFileSync(sentinel, '{"n":0,"e":{"ts":1,"type":"text","payload":"live"}}\n');
  const before = fs.readFileSync(liveFile);
  const listing = () => fs.readdirSync(s.dataDir).sort();
  const listed = listing();
  const evidence = path.join(s.root, "evidence.json");
  const entry = path.join(s.root, "entry.mjs");
  // the running child is a stub, which never writes: anything that touches the live dir would be the throwaway
  fs.writeFileSync(
    entry,
    `import fs from "node:fs";
if (process.env.HQ_BOOT_CHECK === "1") {
  const data = process.env.HQ_DATA_DIR;
  setInterval(() => {
    if (fs.existsSync(data + "/backups")) fs.writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({ data, tasks: fs.readdirSync(data + "/tasks"), backups: fs.readdirSync(data + "/backups"), hq: JSON.parse(fs.readFileSync(data + "/hq.json", "utf8")).tasks[0] }));
  }, 200);
  await import(${JSON.stringify(path.join(repoRoot, "apps/hq/src/index.ts"))});
} else {
  (await import("node:http")).createServer((q, r) => r.end("{}")).listen(Number(process.env.HQ_PORT), process.env.HQ_HOST, () => process.send({ type: "ready" }));
}
`,
  );
  const sup = await s.startSupervisedHq({ SUPERVISE_BOOT_CHECK_MS: "3000" }, { entry, bootCheck: true });
  await sleep(500);
  fs.writeFileSync(path.join(s.root, "watched", "fix.ts"), "1");
  await waitFor("the check to end", () => /boot check (passed|failed)/.test(sup.logs()), { timeout: 90_000, logs: sup.logs });
  assert.match(sup.logs(), /boot check passed/, sup.logs());
  assert.ok(before.equals(fs.readFileSync(liveFile)), "the live hq.json changed");
  assert.deepEqual(listing(), listed, "something appeared in the live data dir");
  assert.deepEqual(fs.readdirSync(path.dirname(sentinel)), ["t_other.jsonl"]);
  const seen = JSON.parse(fs.readFileSync(evidence, "utf8"));
  assert.notEqual(seen.data, s.dataDir);
  assert.deepEqual(seen.tasks, ["t_old_format.jsonl"], "the move didn't run on the copy");
  assert.ok(seen.backups.some((n: string) => n.startsWith("hq-pre-migration-")));
  assert.equal(seen.hq.eventCount, 120);
  assert.equal(seen.hq.events.length, 15);
  await s.stop(sup);
});

test("measured: hq.json's size and save time on a realistic file, before and after the move", (t) => {
  // synthetic, sized like data/hq.json when this was written: 24 tasks, 2.6 MB, nearly all of it tool events
  const dir = dataDir();
  const tasks = Array.from({ length: 24 }, (_, i) => {
    const n = 130 + (i * 37) % 340;
    return legacyTask(`t_${i}`, n, { result: "A paragraph of result. ".repeat(40), events: events(n, Date.now() - DAY - n * 1000, 500) });
  });
  const channels = [{ id: "general", name: "General", createdAt: 1, updatedAt: 1, transcript: Array.from({ length: 150 }, (_, i) => ({ id: `m_${i}`, ts: i, role: i % 2 ? "garth" : "user", text: "Something said in passing, at a natural length for a voice conversation. ".repeat(3) })) }];
  const notifications = Array.from({ length: 80 }, (_, i) => ({ id: `n_${i}`, ts: Date.now() - i, level: "success", title: `Done: task ${i}`, body: "A short summary of what was done.", read: true }));
  writeState(dir, tasks, { channels, notifications });
  const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const sizeBefore = fs.statSync(hqFile(dir)).size;

  // what every save did until now, on the old file: stringify, write, keep the last as .bak, rename
  const state = JSON.parse(fs.readFileSync(hqFile(dir), "utf8"));
  const oldFile = path.join(dir, "old-format.json");
  fs.copyFileSync(hqFile(dir), oldFile);
  const timesBefore = Array.from({ length: 30 }, () => {
    const at = performance.now();
    fs.writeFileSync(`${oldFile}.tmp`, JSON.stringify(state));
    fs.copyFileSync(oldFile, `${oldFile}.bak`);
    fs.renameSync(`${oldFile}.tmp`, oldFile);
    return performance.now() - at;
  });

  const bootAt = performance.now();
  const w = open(dir);
  const bootMs = performance.now() - bootAt;
  const timesAfter = Array.from({ length: 30 }, () => {
    w.lastSeen = Date.now();
    const at = performance.now();
    w.saveNow();
    return performance.now() - at;
  });
  const sizeAfter = fs.statSync(hqFile(dir)).size;
  const onFile = tasks.reduce((n, x) => n + fs.statSync(eventFile(dir, x.id)).size, 0);
  const report = { sizeBeforeKB: Math.round(sizeBefore / 1024), sizeAfterKB: Math.round(sizeAfter / 1024), eventFilesKB: Math.round(onFile / 1024), saveBeforeMs: +median(timesBefore).toFixed(2), saveAfterMs: +median(timesAfter).toFixed(2), bootWithMoveMs: Math.round(bootMs) };
  t.diagnostic(`hq.json measured: ${JSON.stringify(report)}`);
  assert.ok(sizeAfter < sizeBefore / 3, JSON.stringify(report));
  assert.ok(median(timesAfter) < median(timesBefore), JSON.stringify(report));
});
