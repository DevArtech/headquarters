// usage-limit.ts and usage-wakes.ts: recognising a run that stopped at a usage limit, and waking G.A.R.T.H. once per reset to
// resume what it dropped. Everything takes `now`, so these are unit tests against a World in a temp dir.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";
import type { Task } from "@hq/protocol";
import { FALLBACK_MS, detectUsageLimit, parseDuration, parseResetTime, zonedTime } from "../src/usage-limit.ts";
import { UsageWakes, WAKE_AFTER_MS, WAKE_MARK, lastActivity } from "../src/usage-wakes.ts";
import { Tasks, classifyFinish } from "../src/tasks.ts";
import type { StoredTask } from "../src/task-log.ts";
import { World } from "../src/world.ts";
import { tempDir } from "./helpers.ts";
import type { Fleet } from "../src/fleet.ts";

const LA = "America/Los_Angeles";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (s: string) => Date.parse(s);

const dirs: string[] = [];
const worlds: World[] = [];
after(() => {
  for (const w of worlds) w.flush();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
function newWorld(dir = tempDir()) {
  if (!dirs.includes(dir)) dirs.push(dir);
  const w = new World(dir);
  worlds.push(w);
  return { world: w, dir };
}

// ───────── the parser ─────────

test("reset times: a wall-clock time today, or tomorrow once it has passed, in the zone the text names", () => {
  const now = iso("2026-11-26T18:00:00Z"); // 10:00 in Los Angeles (PST, UTC-8)
  assert.equal(parseResetTime("10:40pm (America/Los_Angeles)", now), iso("2026-11-27T06:40:00Z"));
  assert.equal(parseResetTime("3pm (America/Los_Angeles)", now), iso("2026-11-26T23:00:00Z"));
  assert.equal(parseResetTime("9am (America/Los_Angeles)", now), iso("2026-11-27T17:00:00Z"), "9am has passed today: tomorrow");
  assert.equal(parseResetTime("9am", now, "Europe/London"), iso("2026-11-27T09:00:00Z"), "no zone in the text: the one given");
  assert.equal(parseResetTime("21:15 (UTC)", now), iso("2026-11-26T21:15:00Z"), "24-hour");
  assert.equal(parseResetTime("12am (America/Los_Angeles)", now), iso("2026-11-27T08:00:00Z"), "midnight");
  assert.equal(parseResetTime("12pm (America/Los_Angeles)", now), iso("2026-11-26T20:00:00Z"), "noon");
  assert.equal(parseResetTime("3pm (Mars/Olympus)", now), undefined, "a zone nobody knows");
  assert.equal(parseResetTime("soon", now), undefined);
  assert.equal(parseResetTime("9", now), undefined, "a bare number isn't a time");
});

test("reset times with a date: this year, next year when well behind us, or the year given", () => {
  const now = iso("2026-11-26T18:00:00Z");
  assert.equal(parseResetTime("Nov 30, 9am (America/Los_Angeles)", now), iso("2026-11-30T17:00:00Z"));
  assert.equal(parseResetTime("Nov 30 at 9am (America/Los_Angeles)", now), iso("2026-11-30T17:00:00Z"));
  assert.equal(parseResetTime("December 1, 2026 9:00 AM", now, LA), iso("2026-12-01T17:00:00Z"));
  assert.equal(parseResetTime("Nov 30th, 2026 9:00 AM", now, LA), iso("2026-11-30T17:00:00Z"), "Codex's ordinal");
  assert.equal(parseResetTime("Jan 2, 9am (America/Los_Angeles)", iso("2026-12-30T18:00:00Z")), iso("2027-01-02T17:00:00Z"), "across new year");
});

test("DST: a reset across the change gets that day's offset, not today's", () => {
  // autumn: Sat 2026-10-31 20:00 PDT (UTC-7); the clocks go back at 2am on Sun Nov 1
  const autumn = iso("2026-11-01T03:00:00Z");
  assert.equal(parseResetTime("Nov 1, 9am (America/Los_Angeles)", autumn), iso("2026-11-01T17:00:00Z"), "9am PST, UTC-8");
  assert.equal(parseResetTime("9am (America/Los_Angeles)", autumn), iso("2026-11-01T17:00:00Z"), "tomorrow, rolled over the change");
  // spring: Sat 2026-03-07 23:00 PST; the clocks go forward at 2am on Sun Mar 8
  const spring = iso("2026-03-08T07:00:00Z");
  assert.equal(parseResetTime("10am (America/Los_Angeles)", spring), iso("2026-03-08T17:00:00Z"), "10am PDT, UTC-7");
  // a time the spring gap skips still lands somewhere sane, just after the gap
  const gap = zonedTime(LA, 2026, 2, 8, 2, 30)!;
  assert.ok(gap >= iso("2026-03-08T09:30:00Z") && gap <= iso("2026-03-08T10:30:00Z"), new Date(gap).toISOString());
  // Europe changes on another day: London's 9am on 2026-03-29 is BST
  assert.equal(parseResetTime("Mar 29, 9am (Europe/London)", iso("2026-03-28T12:00:00Z")), iso("2026-03-29T08:00:00Z"));
});

test("durations: Codex's \"try again in\"", () => {
  assert.equal(parseDuration("4 days 2 hours 13 minutes"), 4 * DAY + 2 * HOUR + 13 * MIN);
  assert.equal(parseDuration("1 hour"), HOUR);
  assert.equal(parseDuration("45 min"), 45 * MIN);
  assert.equal(parseDuration("2h 5m"), 2 * HOUR + 5 * MIN);
  assert.equal(parseDuration("a while"), undefined);
});

test("detection: Claude's and Codex's messages, inside a task's error, with the reset read", () => {
  const now = iso("2026-11-26T18:00:00Z");
  const o = { now, timeZone: LA };
  let hit = detectUsageLimit("claude exited 1: You've hit your 5-hour limit · resets 10:40pm (America/Los_Angeles)\n", o);
  assert.deepEqual(hit, { service: "claude", resetsAt: iso("2026-11-27T06:40:00Z"), window: "5-hour" });
  hit = detectUsageLimit("You've hit your limit · resets 3pm (America/Los_Angeles)", o);
  assert.deepEqual(hit, { service: "claude", resetsAt: iso("2026-11-26T23:00:00Z") });
  hit = detectUsageLimit("You've hit your weekly limit · resets Nov 30, 9am (America/Los_Angeles)", o);
  assert.deepEqual(hit, { service: "claude", resetsAt: iso("2026-11-30T17:00:00Z"), window: "weekly" });
  hit = detectUsageLimit("Opus weekly limit reached ∙ resets Nov 30 at 9am", o);
  assert.equal(hit?.resetsAt, iso("2026-11-30T17:00:00Z"));
  assert.equal(hit?.window, "Opus weekly");
  hit = detectUsageLimit("Claude AI usage limit reached|1795748400", o);
  assert.deepEqual(hit, { service: "claude", resetsAt: 1795748400_000 });

  hit = detectUsageLimit("You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again in 2 hours 13 minutes.", o);
  assert.deepEqual(hit, { service: "codex", resetsAt: now + 2 * HOUR + 13 * MIN, window: "usage" });
  hit = detectUsageLimit("You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 3:04 PM.", o);
  assert.equal(hit?.service, "codex");
  assert.equal(hit?.resetsAt, iso("2026-11-26T23:04:00Z"));
  hit = detectUsageLimit("codex exited 1: You've hit your usage limit. Try again at Nov 30th, 2026 9:00 AM.", o);
  assert.equal(hit?.resetsAt, iso("2026-11-30T17:00:00Z"));
});

test("detection: no time, or one that can't be read, falls back to an hour; other errors aren't limits", () => {
  const now = iso("2026-11-26T18:00:00Z");
  assert.deepEqual(detectUsageLimit("You've hit your limit", { now }), { service: "claude", resetsAt: now + FALLBACK_MS, estimated: true });
  assert.deepEqual(detectUsageLimit("5-hour limit reached · resets whenever", { now }), { service: "claude", resetsAt: now + FALLBACK_MS, estimated: true, window: "5-hour" });
  assert.equal(detectUsageLimit("You've hit your usage limit.", { now, harness: "codex" })?.service, "codex");
  assert.equal(detectUsageLimit("Claude AI usage limit reached|99", { now })?.estimated, true, "an epoch that isn't one");
  for (const text of ["claude exited 1: ENOENT", "API Error: 429 rate limit exceeded, retry in 30s", "restart limit reached: 3 full restarts", "", undefined])
    assert.equal(detectUsageLimit(text, { now }), undefined, String(text));
});

// ───────── marking tasks ─────────

const task = (over: Partial<StoredTask> = {}): StoredTask => ({
  id: `t_${Math.random().toString(36).slice(2, 10)}`, title: "Build the thing", instruction: "build it", outpostId: "hq-local", harness: "claude", lane: "local",
  status: "failed", createdBy: "garth", channelId: "general", createdAt: 1, updatedAt: 1, events: [], parentIds: [], ...over,
});

test("classifyFinish: a limit is marked; a real failure, a shell task and a lost one are not; a bare limit 'result' is a failure", () => {
  const now = iso("2026-11-26T18:00:00Z");
  const limited = task({ error: "claude exited 1: You've hit your 5-hour limit · resets 10:40pm (America/Los_Angeles)" });
  classifyFinish(limited, undefined, now);
  assert.equal(limited.usageLimit?.service, "claude");
  assert.equal(limited.usageLimit?.resetsAt, iso("2026-11-27T06:40:00Z"));

  const real = task({ error: "claude exited 1: TypeError: x is undefined" });
  classifyFinish(real, undefined, now);
  assert.equal(real.usageLimit, undefined);
  const shell = task({ harness: "shell", error: "exit 1\nYou've hit your limit" });
  classifyFinish(shell, undefined, now);
  assert.equal(shell.usageLimit, undefined);
  const lost = task({ error: "You've hit your limit", lost: now });
  classifyFinish(lost, undefined, now);
  assert.equal(lost.usageLimit, undefined);

  const fake = task({ status: "done", result: "You've hit your limit · resets 3pm (America/Los_Angeles)" });
  classifyFinish(fake, undefined, now);
  assert.equal(fake.status, "failed");
  assert.equal(fake.result, undefined);
  assert.equal(fake.usageLimit?.resetsAt, iso("2026-11-26T23:00:00Z"));
  const long = task({ status: "done", result: `Done. ${"x".repeat(500)} I noted that you've hit your limit of 3 retries.` });
  classifyFinish(long, undefined, now);
  assert.equal(long.status, "done", "a real result that mentions a limit");
});

test("Tasks: an error event at the limit fails the task marked, and a restart clears the mark", async () => {
  const { world } = newWorld();
  const fleet = { request: async () => ({ agentId: "a_2" }) } as unknown as Fleet;
  const tasks = new Tasks(world, fleet);
  const t = task({ status: "running", agentId: "a_1" });
  world.tasks.set(t.id, t);
  let finished: Task | undefined;
  world.once("task.finished", (x: Task) => (finished = x));
  world.emit("agent.event", { taskId: t.id, agentId: "a_1", event: { ts: Date.now(), type: "error", payload: "claude exited 1: You've hit your limit · resets 3pm (America/Los_Angeles)" } });
  assert.equal(finished?.id, t.id);
  assert.equal(t.status, "failed");
  assert.equal(t.usageLimit?.service, "claude");
  await tasks.restart(t.id);
  assert.equal(t.usageLimit, undefined);
  assert.equal(t.status, "running");
});

// ───────── wakes ─────────

function rig(dir?: string) {
  const { world, dir: d } = newWorld(dir);
  const fired: Array<{ channelId: string; text: string }> = [];
  const wakes = new UsageWakes(world, (channelId, text) => fired.push({ channelId, text }), { notifyDelayMs: 30_000 });
  return { world, dir: d, wakes, fired };
}
const limitTask = (world: World, resetsAt: number, over: Partial<StoredTask> = {}) => {
  const t = task({ error: "You've hit your limit", usageLimit: { service: "claude", resetsAt }, ...over });
  world.tasks.set(t.id, t);
  return t;
};

test("one wake per reset: tasks dropping minutes apart share it; one notification; a wake per channel a minute after the reset", () => {
  const { world, wakes, fired } = rig();
  world.createChannel("Work");
  const other = [...world.channels.values()].find((c) => c.name === "Work")!.id;
  const t0 = iso("2026-11-26T18:00:00Z");
  const reset = iso("2026-11-27T06:40:00Z");
  const a = limitTask(world, reset, { title: "Alpha", events: [{ ts: 1, type: "tool_use", payload: { name: "Bash", input: { command: "pnpm test" } } }] });
  const b = limitTask(world, reset + MIN, { title: "Beta", channelId: other, worktree: { branch: "hq/t_beta", path: "/w/beta", base: "main" } });
  const c = limitTask(world, reset, { title: "Gamma" });
  const before = world.notifications.length;
  wakes.noteTask(a, t0);
  wakes.noteTask(b, t0 + 3 * MIN); // over the following minutes, a minute's difference in the reset
  wakes.noteTask(a, t0 + 3 * MIN); // a repeat
  assert.equal(world.usageWakes.length, 1);
  assert.equal(world.usageWakes[0].items.length, 2);

  wakes.tick(t0 + 10_000);
  assert.equal(world.notifications.length, before, "not before the burst has settled");
  wakes.tick(t0 + 3 * MIN + 1);
  assert.equal(world.notifications.length, before + 1, "one notification");
  const n = world.notifications.at(-1)!;
  assert.equal(n.level, "warn");
  assert.match(n.body!, /Alpha.*Beta/);
  wakes.noteTask(c, t0 + 5 * MIN);
  assert.equal(world.notifications.length, before + 1, "a later drop updates it, it doesn't add one");
  assert.match(world.notifications.at(-1)!.body!, /Gamma/);
  assert.match(n.title, /3 tasks paused/);

  wakes.tick(reset + WAKE_AFTER_MS - 1);
  assert.equal(fired.length, 0, "not before reset + 1 minute");
  wakes.tick(reset + WAKE_AFTER_MS);
  assert.equal(fired.length, 2, "one per channel");
  const general = fired.find((f) => f.channelId === "general")!;
  const work = fired.find((f) => f.channelId === other)!;
  assert.ok(general.text.startsWith(WAKE_MARK));
  assert.match(general.text, new RegExp(`${a.id} "Alpha" on hq-local \\(claude\\); last doing: Bash: pnpm test`));
  assert.match(general.text, new RegExp(c.id));
  assert.doesNotMatch(general.text, new RegExp(b.id));
  assert.match(work.text, /branch hq\/t_beta/);
  assert.match(general.text, /restart_task/);
  wakes.tick(reset + WAKE_AFTER_MS + HOUR);
  assert.equal(fired.length, 2, "fires once");
});

test("a task restarted, followed up or retried before the reset is left out; with nothing left there is no wake", () => {
  const { world, wakes, fired } = rig();
  const t0 = iso("2026-11-26T18:00:00Z");
  const reset = t0 + HOUR;
  const a = limitTask(world, reset);
  const b = limitTask(world, reset);
  const c = limitTask(world, reset);
  for (const t of [a, b, c]) wakes.noteTask(t, t0);
  a.status = "running", delete a.usageLimit; // restart_task
  world.tasks.set("t_retry", task({ id: "t_retry", status: "running", parentIds: [b.id], createdAt: t0 + MIN })); // a retry
  wakes.tick(reset + WAKE_AFTER_MS);
  assert.equal(fired.length, 1);
  assert.doesNotMatch(fired[0].text, new RegExp(`${a.id}|${b.id}`));
  assert.match(fired[0].text, new RegExp(c.id));

  const { world: w2, wakes: wakes2, fired: fired2 } = rig();
  const d = limitTask(w2, reset);
  wakes2.noteTask(d, t0);
  d.status = "done", delete d.usageLimit;
  wakes2.tick(reset + WAKE_AFTER_MS);
  assert.equal(fired2.length, 0, "nothing left: no wake");
  assert.ok(w2.usageWakes[0].firedAt, "and it isn't pending any more");
});

test("no dropped work, no wake: real failures, done tasks and reviewers make none", () => {
  const { world, wakes, fired } = rig();
  const now = iso("2026-11-26T18:00:00Z");
  wakes.noteTask(task({ error: "boom" }), now);
  wakes.noteTask(task({ status: "done", result: "ok" }), now);
  wakes.noteTask(task({ usageLimit: { service: "claude", resetsAt: now + HOUR }, reviewOf: "t_x" }), now);
  assert.equal(wakes.noteTurn("general", "hello", "network down", "claude", now), undefined);
  assert.equal(world.usageWakes.length, 0);
  wakes.tick(now + DAY);
  assert.equal(fired.length, 0);
  assert.equal(world.notifications.filter((n) => /usage limit/.test(n.title)).length, 0);
});

test("pending wakes survive a restart, and fire (late) after it", () => {
  const dir = tempDir();
  const t0 = iso("2026-11-26T18:00:00Z");
  const reset = t0 + 2 * HOUR;
  {
    const { world, wakes } = rig(dir);
    // ended just now: a task ended over 30 days ago would go to the archive at boot
    wakes.noteTask(limitTask(world, reset, { id: "t_keep", title: "Keep me", createdAt: Date.now(), updatedAt: Date.now() }), t0);
    world.flush();
  }
  const { world, wakes, fired } = rig(dir);
  assert.equal(world.usageWakes.length, 1);
  assert.equal(world.usageWakes[0].items[0].taskId, "t_keep");
  assert.equal(world.tasks.get("t_keep")?.usageLimit?.resetsAt, reset, "the mark is saved with the task");
  wakes.tick(reset + 3 * HOUR);
  assert.equal(fired.length, 1);
  assert.match(fired[0].text, /t_keep "Keep me"/);
  assert.match(fired[0].text, /late/);
});

test("an estimated reset joins a pending one for the same service; a real time replaces a guess; services stay apart", () => {
  const { world, wakes } = rig();
  const t0 = iso("2026-11-26T18:00:00Z");
  wakes.noteTask(limitTask(world, t0 + FALLBACK_MS, { usageLimit: { service: "claude", resetsAt: t0 + FALLBACK_MS, estimated: true } }), t0);
  wakes.noteTask(limitTask(world, t0 + 3 * HOUR), t0 + MIN);
  assert.equal(world.usageWakes.length, 1);
  assert.equal(world.usageWakes[0].resetsAt, t0 + 3 * HOUR);
  assert.equal(world.usageWakes[0].estimated, undefined);
  wakes.noteTask(limitTask(world, t0 + 3 * HOUR, { harness: "codex", usageLimit: { service: "codex", resetsAt: t0 + 3 * HOUR } }), t0 + MIN);
  wakes.noteTask(limitTask(world, t0 + 9 * HOUR), t0 + MIN); // the weekly limit, later
  assert.equal(world.usageWakes.length, 3);
});

test("G.A.R.T.H.'s own turn at the limit is kept and woken for; a wake turn that hits it again carries its work over", () => {
  const { world, wakes, fired } = rig();
  const t0 = iso("2026-11-26T18:00:00Z");
  const err = "You've hit your limit · resets 3pm (America/Los_Angeles)";
  const reset = iso("2026-11-26T23:00:00Z");
  const t = limitTask(world, reset);
  wakes.noteTask(t, t0);
  const w = wakes.noteTurn("general", "What's on my calendar?", err, "claude", t0 + MIN);
  assert.equal(w?.items.length, 2, "same reset, same wake");
  wakes.tick(reset + WAKE_AFTER_MS);
  assert.equal(fired.length, 1);
  assert.match(fired[0].text, /your own turn, cut off by the limit: "What's on my calendar\?"/);

  // the wake's own turn hits the limit again: its task and turn wait for the next reset, in a new wake
  const again = wakes.noteTurn("general", `[event] ${fired[0].text}`, "You've hit your limit · resets 8pm (America/Los_Angeles)", "claude", reset + 2 * MIN);
  assert.ok(again && !again.firedAt);
  assert.deepEqual(again.items.map((i) => i.kind).sort(), ["task", "turn"]);
  assert.equal(again.items.find((i) => i.kind === "task")?.taskId, t.id);
  assert.ok(!again.items.some((i) => i.text?.includes(WAKE_MARK)), "never the wake text itself");
});

test("lastActivity: the latest words or tool call, not the limit message itself", () => {
  assert.equal(lastActivity({ events: [{ ts: 1, type: "text", payload: "Running the tests now" }, { ts: 2, type: "text", payload: "You've hit your limit · resets 3pm" }] }), "Running the tests now");
  assert.equal(lastActivity({ events: [{ ts: 1, type: "tool_use", payload: { name: "Edit", input: { file_path: "/a/b.ts" } } }] }), "Edit: /a/b.ts");
  assert.equal(lastActivity({ events: [] }), undefined);
});
