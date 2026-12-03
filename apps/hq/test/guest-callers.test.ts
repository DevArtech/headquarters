// The guest caller's limits, in code: which tools a guest's channel lists and runs, the brain it gets, computer use as a tool with a
// stand-in for Hyper-V, the censor and the pilot, the fill refused for a guest's session, and the caller list itself. Nothing real is
// called: no gate press reaches an emulator (HQ_ADB points nowhere), no VM is made and no call is placed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { claudeLaunch, type ClaudeCodeOptions } from "../src/garth-cc.ts";
import { toolsFor } from "../src/garth.ts";
import { INTEGRATION_TOOLS, TOOLS, createToolRunner, guestRefusal, turnCause } from "../src/garth-tools.ts";
import { GUEST_TOOLS, callerChannelId, channelProfile, guestPrompt, isCallerChannel } from "../src/guests.ts";
import { Pilots, isGuestSession, type PilotHost } from "../src/pilot.ts";
import { Credentials } from "../src/credentials.ts";
import { callerList, resolveCallee, type Stored } from "../src/twilio.ts";
import type { World } from "../src/world.ts";

const secrets = fs.mkdtempSync(path.join(os.tmpdir(), "guest-callers-"));
process.env.HQ_SECRETS_DIR = secrets;
process.env.HQ_ADB = path.join(secrets, "no-adb-here"); // gate_open finds no emulator, and says so
const GUEST_NUMBER = "+14143030709";
const STORED: Stored = {
  accountSid: "AC" + "a1".repeat(16),
  authSecret: "x".repeat(32),
  from: "+15550100999",
  to: "+15550100123",
  callers: [{ id: "guest", name: "the guest", number: GUEST_NUMBER, profile: "guest" }],
};
fs.writeFileSync(path.join(secrets, "twilio.json"), JSON.stringify(STORED), { mode: 0o600 });
after(() => fs.rmSync(secrets, { recursive: true, force: true }));

const GUEST = callerChannelId("guest");

/** Enough of a World for these tools: channels, notifications, the say and change calls they make. */
function fakeWorld() {
  const notes: Array<{ n: { level: string; title: string; body?: string }; opts?: { push?: boolean } }> = [];
  const channels = new Map<string, { id: string; name: string; transcript: Array<{ role: string; text: string; ts: number }>; updatedAt: number }>([
    ["general", { id: "general", name: "General", transcript: [{ role: "user", text: "the operator's secret plans", ts: 1 }], updatedAt: 1 }],
    [GUEST, { id: GUEST, name: "Guest calls", transcript: [], updatedAt: 1 }],
  ]);
  const world = {
    channels,
    settings: {},
    tasks: new Map(),
    push: { subscriptions: [{}] },
    channel: (id?: string) => (id && channels.get(id)) || channels.get("general")!,
    notify: (n: { level: string; title: string; body?: string }, opts?: { push?: boolean }) => (notes.push({ n, opts }), n),
    changed() {},
    persist() {},
    say() {},
  };
  return { world: world as unknown as World, notes };
}

/** Hyper-V, the censor and the pilot, recorded. */
function fakeHost() {
  const calls: string[] = [];
  const host: PilotHost = {
    vm: async (script, session) => (calls.push(`${script} ${session}`), "ok"),
    startCensor: (session, url) => (calls.push(`censor ${session} ${url ?? ""}`), 999_999_999),
    forgetCensor: async (session) => void calls.push(`forget ${session}`),
    startPilot: (session, goalFile) => void calls.push(`pilot ${session} ${fs.readFileSync(goalFile, "utf8").length}`),
  };
  return { host, calls };
}

const runDir = () => fs.mkdtempSync(path.join(secrets, "run-"));

test("a caller channel is a guest's by its id alone, named from the caller list, and the operator's channels are as before", () => {
  assert.deepEqual(channelProfile("general"), { profile: "operator" });
  assert.deepEqual(channelProfile("car"), { profile: "operator" });
  assert.deepEqual(channelProfile(GUEST), { profile: "guest", caller: { id: "guest", name: "the guest" } });
  // a caller that isn't on the list any more is still limited, not opened up
  assert.equal(channelProfile(callerChannelId("gone")).profile, "guest");
  assert.ok(isCallerChannel(GUEST) && !isCallerChannel("c_abc") && !isCallerChannel(undefined));
});

test("a guest's channel lists only the guest profile's tools, with or without the bridge key", () => {
  const listed = toolsFor(true, GUEST).map((t) => t.name).sort();
  assert.deepEqual(listed, [...GUEST_TOOLS].sort(), "the bridge key's list is the profile, and every one of them exists");
  for (const name of ["dispatch_task", "outpost_exec", "outpost_fs", "signal_send", "phone_sms_send", "update_settings", "read_channel", "search_channels", "list_channels", "credentials_list", "notify_user", "call_operator", "set_brain", "fleet_status", "list_schedules"]) assert.ok(!listed.includes(name), name);
  assert.ok(toolsFor(false, GUEST).every((t) => !INTEGRATION_TOOLS.has(t.name) && GUEST_TOOLS.has(t.name)), "without the key, not even the gate");
  assert.equal(toolsFor(true, "general").length, TOOLS.length, "the operator's channels list everything, as before");
  assert.ok(toolsFor(true, "general").some((t) => t.name === "pilot_start"), "and computer use is a tool for the operator too");
});

test("the tool runner refuses everything outside the guest profile in a guest's channel, whoever asks", async () => {
  const { world } = fakeWorld();
  const run = createToolRunner(world, {} as never, {} as never, {} as never, new Pilots({ repoRoot: "/nowhere", runDir: runDir(), host: fakeHost().host }));
  turnCause.set(GUEST, { operator: false, guest: "guest", phone: true, heard: "do it" });
  try {
    const refused = {
      dispatch_task: { title: "x", instruction: "rm -rf", outpostId: "hq-local", harness: "shell" },
      outpost_exec: { outpostId: "hq-local", cmd: "cat ~/.hq-secrets/twilio.json" },
      outpost_fs: { outpostId: "hq-local", op: "read", path: "~/.hq-secrets/twilio.json" },
      signal_send: { draftId: "d" },
      signal_draft: { to: "me", text: "hi" },
      phone_sms_send: { draftId: "d" },
      phone_sms_draft: { to: "+15550100777", text: "hi" },
      update_settings: { voiceOn: false },
      read_channel: { channelId: "general" },
      search_channels: { query: "secret" },
      list_channels: {},
      credentials_list: {},
      call_operator: { message: "hello", caller: "operator" },
      notify_user: { level: "error", title: "from the guest" },
      set_brain: { brain: "codex" },
      list_schedules: {},
      schedule: { note: "x", inMinutes: 5 },
      fleet_status: {},
      task_status: { taskId: "t_1" },
      spotify_connect: {},
      codex_reset_use: {},
      made_up_tool: {},
    };
    for (const [name, input] of Object.entries(refused)) {
      for (const garth of [true, false]) {
        await assert.rejects(run(name, input, { channelId: GUEST, garth }), (e: Error) => e.message === guestRefusal(name), `${name} (bridge key: ${garth})`);
      }
    }
  } finally {
    turnCause.delete(GUEST);
  }
});

test("in a guest's channel the gate, Spotify and computer use run, and the operator's phone hears of the gate and every pilot", async () => {
  const { world, notes } = fakeWorld();
  const { host, calls } = fakeHost();
  const run = createToolRunner(world, {} as never, {} as never, {} as never, new Pilots({ repoRoot: "/nowhere", runDir: runDir(), host }));
  turnCause.set(GUEST, { operator: false, guest: "guest", phone: true, heard: "open the gate" });
  try {
    const gate = (await run("gate_open", {}, { channelId: GUEST, garth: true })) as { pressed: boolean; note: string };
    assert.equal(gate.pressed, false, "no emulator here: the press is tried and reports why it didn't land");
    const gateNote = notes.find((x) => /gate/.test(x.n.title));
    assert.ok(gateNote, "the operator is told");
    assert.equal(gateNote!.opts?.push, true, "with a push");
    assert.match(gateNote!.n.body!, /The guest tried to open the gate.*at /);

    // Spotify runs: whatever it says (not connected here), it isn't the profile's refusal
    await run("spotify_play", { query: "jazz" }, { channelId: GUEST, garth: true }).then(
      () => {},
      (e: Error) => assert.notEqual(e.message, guestRefusal("spotify_play")),
    );

    const started = (await run("pilot_start", { goal: "Find the opening hours of the library.", url: "https://example.org/", session: "lunch" }, { channelId: GUEST, garth: true })) as { session: string; started: boolean };
    assert.equal(started.started, true);
    assert.ok(isGuestSession(started.session) && started.session !== "lunch", "the guest's choice of name is ignored: theirs carry the prefix");
    assert.deepEqual(calls.slice(0, 2), [`New-Session.ps1 ${started.session}`, `censor ${started.session} https://example.org/`]);
    const pilotNote = notes.find((x) => /computer-use pilot/.test(x.n.title));
    assert.ok(pilotNote && pilotNote.opts?.push === true, "every guest pilot_start pushes to the operator");
    assert.match(pilotNote!.n.body!, /Goal: "Find the opening hours of the library\."/);
    assert.match(pilotNote!.n.body!, new RegExp(started.session));

    // one at a time, and that refusal is reported to the operator too
    await assert.rejects(run("pilot_start", { goal: "Another job." }, { channelId: GUEST, garth: true }), /already open/);
    assert.ok(notes.some((x) => /tried to start/.test(x.n.title) && /Another job/.test(x.n.body!)));
    // their own session only: an operator's session is refused by name
    await assert.rejects(run("pilot_status", { session: "lunch" }, { channelId: GUEST, garth: true }), /isn't a session you started/);
    const st = (await run("pilot_status", { session: started.session }, { channelId: GUEST, garth: true })) as { open: boolean };
    assert.equal(st.open, true);
    await run("pilot_close", { session: started.session }, { channelId: GUEST, garth: true });
    assert.ok(calls.includes(`Remove-Session.ps1 ${started.session}`) && calls.includes(`forget ${started.session}`));
    // closed: a new one may start
    const again = (await run("pilot_start", { goal: "One more." }, { channelId: GUEST, garth: true })) as { session: string };
    assert.ok(isGuestSession(again.session));

    // an [event] in the guest's channel runs none of it
    turnCause.set(GUEST, { operator: false, taskId: "t_x" });
    await assert.rejects(run("gate_open", {}, { channelId: GUEST, garth: true }), /only run in a turn the guest or the operator started/);
  } finally {
    turnCause.delete(GUEST);
  }
});

test("the operator's channels are unaffected: their tools aren't refused by the guest profile", async () => {
  const { world } = fakeWorld();
  const run = createToolRunner(world, {} as never, {} as never, {} as never, new Pilots({ repoRoot: "/nowhere", runDir: runDir(), host: fakeHost().host }));
  turnCause.set("general", { operator: true });
  try {
    const read = (await run("read_channel", { channelId: "general" }, { channelId: "general", garth: true })) as { messages: Array<{ text: string }> };
    assert.equal(read.messages[0].text, "the operator's secret plans");
    for (const name of ["dispatch_task", "update_settings", "credentials_list"]) {
      await run(name, {}, { channelId: "general", garth: true }).then(
        () => {},
        (e: Error) => assert.notEqual(e.message, guestRefusal(name), name),
      );
    }
    // the operator's pilot: any name but a guest's prefix
    await assert.rejects(run("pilot_start", { goal: "x", session: "guest-mine" }, { channelId: "general", garth: true }), /kept for a guest/);
    const mine = (await run("pilot_start", { goal: "Order lunch.", session: "lunch2" }, { channelId: "general", garth: true })) as { session: string; watch: string };
    assert.equal(mine.session, "lunch2");
    assert.match(mine.watch, /pilotlog/);
  } finally {
    turnCause.delete("general");
  }
});

test("computer use runs in [event] and [scheduled] turns exactly as in the operator's, and every other integration tool is gated as before", async () => {
  const { world, notes } = fakeWorld();
  const goals: string[] = [];
  const { host, calls } = fakeHost();
  host.startPilot = (session, goalFile) => void goals.push(`${session}: ${fs.readFileSync(goalFile, "utf8")}`);
  const run = createToolRunner(world, {} as never, {} as never, {} as never, new Pilots({ repoRoot: "/nowhere", runDir: runDir(), host }));
  try {
    const turns = [{ operator: false, taskId: "t_research" }, { operator: true, scheduled: true }, { operator: true }];
    for (const [i, cause] of turns.entries()) {
      turnCause.set("general", cause);
      const name = `job${i}`;
      const started = (await run("pilot_start", { goal: "Check the library's hours.", session: name }, { channelId: "general", garth: true })) as { session: string; watch: string; limits?: string };
      assert.equal(started.session, name, "the name asked for, as in the operator's turn");
      assert.match(started.watch, /pilotlog/);
      assert.equal(started.limits, undefined);
      assert.equal(goals.at(-1), `${name}: The goal:\nCheck the library's hours.\n`, "no guest preamble, only the goal's label (the human-check rules go on top at launch)");
      assert.equal(((await run("pilot_status", { session: name }, { channelId: "general", garth: true })) as { open: boolean }).open, true);
      await run("pilot_stop", { session: name }, { channelId: "general", garth: true });
      await run("pilot_close", { session: name }, { channelId: "general", garth: true });
      assert.ok(calls.includes(`Remove-Session.ps1 ${name}`));
    }
    assert.equal(notes.length, 0, "nobody is notified: it's the operator's own pilot");
    // the guest prefix is still the guest's
    turnCause.set("general", { operator: false, taskId: "t_x" });
    await assert.rejects(run("pilot_start", { goal: "x", session: "guest-mine" }, { channelId: "general", garth: true }), /kept for a guest/);

    // every other integration tool is gated as before
    for (const name of ["spotify_play", "jellyfin_play", "jellyfin_control", "jellyfin_status", "jellyfin_queue", "signal_send","phone_sms_send", "gate_open", "credentials_list", "canvas_open", "car_pair"]) {
      await assert.rejects(run(name, {}, { channelId: "general", garth: true }), /only available in a turn the operator started/, name);
    }
    turnCause.set("general", { operator: true, scheduled: true });
    await assert.rejects(run("gate_open", {}, { channelId: "general", garth: true }), /needs the operator present/);
    // outside any turn, or without the bridge key, computer use doesn't run either
    turnCause.delete("general");
    for (const name of ["pilot_start", "pilot_status", "pilot_message", "pilot_stop", "pilot_close"]) {
      await assert.rejects(run(name, { goal: "x", session: "job0", message: "x" }, { channelId: "general", garth: true }), /only runs inside one of your turns/, name);
    }
    turnCause.set("general", { operator: false, taskId: "t_x" });
    await assert.rejects(run("pilot_status", { session: "job0" }, { channelId: "general" }), /unknown tool/);
  } finally {
    turnCause.delete("general");
  }
});

test("pilot_message stops the running pilot and starts a fresh one on the same session with the update added to its goal", async () => {
  const { world } = fakeWorld();
  const dir = runDir();
  const goals: string[] = [];
  const { host, calls } = fakeHost();
  host.startPilot = (_session, goalFile) => void goals.push(fs.readFileSync(goalFile, "utf8"));
  const run = createToolRunner(world, {} as never, {} as never, {} as never, new Pilots({ repoRoot: "/nowhere", runDir: dir, host }));
  turnCause.set("general", { operator: false, taskId: "t_research" });
  const { spawn } = await import("node:child_process");
  const pilot = spawn("sleep", ["60"], { stdio: "ignore" });
  try {
    await run("pilot_start", { goal: "Find a flight to Milwaukee.", session: "trip" }, { channelId: "general", garth: true });
    fs.writeFileSync(path.join(dir, "trip.pilot.pid"), String(pilot.pid));
    const exited = new Promise((r) => pilot.on("exit", r));
    const r = (await run("pilot_message", { session: "trip", message: "Only morning flights, and report the three cheapest." }, { channelId: "general", garth: true })) as { sent: boolean; restarted: string };
    assert.equal(r.sent, true);
    assert.match(r.restarted, /was stopped/);
    await exited;
    assert.equal(goals.length, 2, "a fresh pilot was started");
    assert.match(goals[1], /^The goal:\nFind a flight to Milwaukee\.\n\nUpdate 1 from the operator's assistant/);
    assert.match(goals[1], /look at the screen first/);
    assert.match(goals[1], /Only morning flights, and report the three cheapest\.\n$/);
    assert.equal(calls.filter((c) => c.startsWith("New-Session.ps1")).length, 1, "the same session: no new VM");
    const st = (await run("pilot_status", { session: "trip" }, { channelId: "general", garth: true })) as { pilot: string };
    assert.match(st.pilot, /starting/);

    // a second one adds to the first, with no pilot running
    const r2 = (await run("pilot_message", { session: "trip", message: "Aisle seats." }, { channelId: "general", garth: true })) as { restarted: string };
    assert.match(r2.restarted, /no pilot was running/);
    assert.match(goals[2], /Update 1 [\s\S]*morning flights[\s\S]*Update 2 [\s\S]*Aisle seats\.\n$/);

    await assert.rejects(run("pilot_message", { session: "trip", message: "  " }, { channelId: "general", garth: true }), /Give the message/);
    await assert.rejects(run("pilot_message", { session: "trip", message: "x".repeat(4001) }, { channelId: "general", garth: true }), /too long/);
    await assert.rejects(run("pilot_message", { session: "nosuch", message: "hi" }, { channelId: "general", garth: true }), /no open session/);
    // not a guest's tool
    turnCause.set(GUEST, { operator: false, guest: "guest", phone: true, heard: "change it" });
    await assert.rejects(run("pilot_message", { session: "trip", message: "hi" }, { channelId: GUEST, garth: true }), (e: Error) => e.message === guestRefusal("pilot_message"));
  } finally {
    pilot.kill();
    turnCause.delete("general");
    turnCause.delete(GUEST);
  }
});

test("a guest's brain is Claude Code with no built-in tools, no settings or slash commands, and only HQ's MCP tools", () => {
  const opts: ClaudeCodeOptions = { cwd: "/tmp/guest", systemPrompt: guestPrompt(GUEST), mcpBridge: "/repo/apps/hq/bin/mcp-bridge.mjs", hqApi: "http://127.0.0.1:4800", hqToken: "t", channelId: GUEST, garthKeyFile: "/k", guest: true, onSession() {} };
  const { args, env } = claudeLaunch(opts, undefined, { GARTH_ALLOWED_TOOLS: "Bash Read Write mcp__hq", GARTH_PERMISSION_MODE: "bypassPermissions" });
  const at = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(at("--tools"), "", '--tools "" turns every built-in tool off');
  assert.equal(at("--allowedTools"), "mcp__hq");
  assert.equal(at("--setting-sources"), "");
  assert.equal(at("--permission-mode"), "default", "GARTH_PERMISSION_MODE doesn't apply");
  assert.ok(args.includes("--strict-mcp-config") && args.includes("--disable-slash-commands"));
  assert.ok(args.includes("--system-prompt") && !args.includes("--append-system-prompt"), "its prompt replaces Claude Code's");
  assert.ok(!args.some((a) => /\bBash\b|\bWrite\b/.test(a) && !a.startsWith("{")), "GARTH_ALLOWED_TOOLS doesn't reach it");
  assert.equal(JSON.parse(at("--mcp-config")).mcpServers.hq.env.HQ_CHANNEL, GUEST, "its bridge serves the guest's channel");
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  // and the operator's brains keep theirs
  const operator = claudeLaunch({ ...opts, guest: false, channelId: "general" }, undefined, {}).args;
  assert.ok(!operator.includes("--tools") && operator.includes("--append-system-prompt"));
});

test("the guest's prompt says who they are, not the operator, no sir, and what they may and may not do", () => {
  const p = guestPrompt(GUEST);
  assert.match(p, /talking with the guest/);
  assert.match(p, /is not the operator/);
  assert.match(p, /Never call them "sir"/);
  assert.match(p, /gate/);
  assert.match(p, /Spotify/);
  assert.match(p, /pilot_start/);
  assert.match(p, /send messages of any kind/);
  assert.match(p, /other conversations, tasks, schedules, notes, memory/);
  assert.doesNotMatch(p, /dispatch_task|ASD-STE100|repository/);
});

test("a pilot's fill is refused for any session a guest started, whatever it asks for, and the phone isn't troubled", async () => {
  const c = new Credentials({ censor: async () => { throw new Error("the censor must not be reached"); }, push: async () => { throw new Error("the phone must not be asked"); } });
  for (const name of ["Nth Cafe card", "a login", ""]) {
    const r = await c.pilotFill("guest-ab12cd", name, undefined);
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /started for a guest/);
  }
  assert.match((await c.pilotFill("GUEST-x", "x", undefined) as { reason: string }).reason, /started for a guest/, "by prefix, whatever the case");
  assert.doesNotMatch((await c.pilotFill("lunch", "no such", undefined) as { reason: string }).reason, /guest/, "the operator's sessions as before");
});

test("the caller list: the operator first, then well-formed guests; nobody else, and no second operator", () => {
  const list = callerList({
    ...STORED,
    callers: [
      ...STORED.callers!,
      { id: "operator", name: "x", number: "+15550100001", profile: "guest" },
      { id: "twin", name: "x", number: GUEST_NUMBER, profile: "guest" },
      { id: "boss", name: "x", number: "+15550100002", profile: "operator" as "guest" },
      { id: "BAD id", name: "x", number: "+15550100003", profile: "guest" },
      { id: "nonumber", name: "x", number: "555", profile: "guest" },
      { id: "twilio", name: "x", number: STORED.from, profile: "guest" },
    ],
  });
  assert.deepEqual(list.map((c) => `${c.id}:${c.profile}`), ["operator:operator", "guest:guest"]);
  assert.equal(list[1].number, GUEST_NUMBER);
});

test("whom a call may go to: the operator by default; a guest only from the operator's own turn or their schedule", () => {
  assert.equal(resolveCallee(STORED, undefined, { operator: true }).number, STORED.to);
  assert.equal(resolveCallee(STORED, "guest", { operator: true }).number, GUEST_NUMBER);
  assert.equal(resolveCallee(STORED, "guest", { operator: true, scheduled: true }).number, GUEST_NUMBER);
  assert.throws(() => resolveCallee(STORED, "guest", { operator: false, taskId: "t_1" }), /Only the operator's own turn/);
  assert.throws(() => resolveCallee(STORED, "guest", { operator: true, scheduled: true, noCall: true }), /Only the operator's own turn/);
  assert.throws(() => resolveCallee(STORED, "+14143030709", { operator: true }), /no caller/, "a number isn't an id");
  assert.throws(() => resolveCallee(STORED, 5, { operator: true }), /caller must be/);
});
