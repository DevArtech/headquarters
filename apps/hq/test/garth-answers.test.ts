// Every turn answers: "No response requested" is never passed on, and a turn with no words gets one reminder, then a fixed
// notice. A stub brain and a stand-in for web-push's send: no real harness, and nothing leaves this machine.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { repoRoot, Sandbox, sleep, waitFor } from "./helpers.ts";
import { ReplyFilter, couldBeNoResponse, isNoResponse } from "../src/garth-reply-filter.ts";

const sandboxes: Sandbox[] = [];
const pages: WebSocket[] = [];
const clean = async () => {
  for (const p of pages.splice(0)) p.close();
  for (const s of sandboxes.splice(0)) await s.dispose();
};
afterEach(clean);
after(clean);

const LONGER = "No response requested by anyone, sir.";
const RESCUED = "Answered on being reminded.";

/** Its words depend on what the turn says; a reminder ([system]) does what the file "nudge" says, and nothing by default. */
function sandbox() {
  const s = new Sandbox();
  sandboxes.push(s);
  const nudge = path.join(s.root, "nudge");
  const go = path.join(s.root, "go");
  fs.writeFileSync(
    path.join(s.bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
const say = (o) => console.log(JSON.stringify({ session_id: "stub-session", ...o }));
const deltas = (...pieces) => pieces.forEach((text) => say({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } }));
const text = (t) => say({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const respond = (turn) => {
  say({ type: "system", subtype: "init" });
  const mode = turn.startsWith("[system]") ? (fs.existsSync(${JSON.stringify(nudge)}) ? fs.readFileSync(${JSON.stringify(nudge)}, "utf8") : "silent") : "";
  if (mode === "hang") return;
  if (mode === "words") text(${JSON.stringify(RESCUED)});
  else if (mode === "phrase") text("No response requested.");
  else if (turn.includes("Headquarters went down")) text("A turn was interrupted, sir."); // it quotes the turn, whatever that said
  else if (mode === "silent" || turn.includes("SILENT")) { /* nothing at all */ }
  else if (turn.includes("HANG")) return;
  else if (turn.includes("WHOLE")) text("No response requested.");
  else if (turn.includes("SPLIT")) { deltas("No res", "PONSE req", "uested", ".\\n"); text("No RESPONSE requested.\\n"); }
  else if (turn.includes("LONGER")) { deltas("No response requested", " by anyone, sir."); text(${JSON.stringify(LONGER)}); }
  else if (turn.includes("WORK")) say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "true" } }] } });
  else if (turn.includes("WORDS")) text("The build is done, sir.");
  else text("stub reply");
  say({ type: "result", subtype: "success", is_error: false, result: "" });
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return; // an interrupt: the fake has nothing to cancel
  const turn = msg.message.content;
  fs.appendFileSync(${JSON.stringify(s.turnsFile)}, JSON.stringify({ turn }) + "\\n");
  if (!turn.includes("WAIT")) return respond(turn);
  const until = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(go)})) return;
    clearInterval(until);
    respond(turn);
  }, 20);
}).on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return { s, nudge: (mode: string) => fs.writeFileSync(nudge, mode), go: () => fs.writeFileSync(go, "") };
}

const saved = (s: Sandbox) => JSON.parse(fs.readFileSync(path.join(s.dataDir, "hq.json"), "utf8"));
const reminders = (s: Sandbox) => s.turns().filter((t) => t.startsWith("[system]"));
const transcript = async (s: Sandbox, id = "general") => (await s.state()).garth.channels.find((c: { id: string }) => c.id === id).transcript as Array<{ role: string; text: string }>;
const noAnswers = async (s: Sandbox) => (await s.state()).notifications.filter((n: { title: string }) => n.title === "G.A.R.T.H. didn't answer") as Array<{ body: string; level: string; taskId?: string }>;
const settled = (s: Sandbox) => {
  const state = saved(s);
  return !state.inFlightTurns && !Object.keys(state.pendingTurns ?? {}).length;
};

/** A page, as the UI opens one, keeping the text streamed to it. */
async function openPage(s: Sandbox) {
  const page = new WebSocket(s.url(`/ws/ui?token=${s.token}`).replace(/^http/, "ws"));
  pages.push(page);
  const streamed: string[] = [];
  page.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === "garth.delta") streamed.push(msg.text);
  };
  await new Promise((resolve, reject) => ((page.onopen = resolve), (page.onerror = reject)));
  return streamed;
}

/** The sandbox's hq.json before its first boot: queued turns start as soon as HQ does. */
function seed(s: Sandbox, pendingTurns: object[], extra: object = {}) {
  const now = Date.now();
  fs.writeFileSync(
    path.join(s.dataDir, "hq.json"),
    JSON.stringify({
      notifications: [],
      channels: [{ id: "general", name: "General", createdAt: now, updatedAt: now, transcript: [] }],
      pendingTurns: { general: pendingTurns },
      ...extra,
    }),
  );
}
const task = (id: string, status: string) => ({ id, title: `the ${id} job`, instruction: "x", outpostId: "remote-1", harness: "shell", status, createdAt: Date.now(), updatedAt: Date.now(), events: [], createdBy: "garth", channelId: "general" });
const event = (text: string, taskId?: string) => ({ text: `[event] ${text}`, cause: { operator: false, ...(taskId ? { taskId } : {}) }, ts: Date.now() });

/** HQ with web-push's send replaced by one that writes down each payload. */
async function startRecordingPush(s: Sandbox) {
  const file = path.join(s.root, "pushes.jsonl");
  const preload = path.join(s.root, "fake-push.mjs");
  const webpush = fs.realpathSync(path.join(repoRoot, "apps/hq/node_modules/web-push/src/index.js"));
  fs.writeFileSync(preload, `import fs from "node:fs";\nimport webpush from ${JSON.stringify(webpush)};\nwebpush.sendNotification = async (_sub, body) => (fs.appendFileSync(${JSON.stringify(file)}, body + "\\n"), { statusCode: 201 });\n`);
  const hq = await s.startHq({ NODE_OPTIONS: `--import ${preload}` });
  return { hq, pushes: () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { title: string; body?: string; tag: string; url: string }) : []) };
}
const phone = { push: { subscriptions: [{ endpoint: "https://push.invalid/phone", keys: { p256dh: "x", auth: "y" }, deviceLabel: "the phone", createdAt: 1 }] } };

// ── the filter, with no server ──

test("only the whole phrase matches, in any case, with any trailing punctuation", () => {
  for (const s of ["No response requested", "No response requested.", "no RESPONSE requested!", "  No response requested...\n", "No  response\nrequested…"]) assert.ok(isNoResponse(s), s);
  for (const s of ["", "No response", LONGER, "No response requested. But here's the answer.", "There was no response requested.", "No response requested 1"]) assert.ok(!isNoResponse(s), s);
});

test("streamed text is held only while it could still be the phrase", () => {
  for (const s of ["N", "No", "no ", "No response req", "No response requested", "No response requested."]) assert.ok(couldBeNoResponse(s), s);
  for (const s of ["Y", "No,", "Not", "No t", "No response requested b"]) assert.ok(!couldBeNoResponse(s), s);
  const out: string[] = [];
  const f = new ReplyFilter({ delta: (t) => out.push(t), message: (t) => out.push(`[${t}]`) });
  f.delta("Yes");
  assert.deepEqual(out, ["Yes"], "an ordinary reply isn't delayed at all");
  f.delta(", sir");
  f.message("Yes, sir");
  assert.deepEqual(out.splice(0), ["Yes", ", sir", "[Yes, sir]"]);
  f.delta("No");
  assert.deepEqual(out, []);
  f.delta(", sir");
  assert.deepEqual(out.splice(0), ["No, sir"], "let go at the first character that rules it out, with nothing lost");
  f.message("No, sir");
  assert.deepEqual(out.splice(0), ["[No, sir]"]);
});

test("split anywhere across chunks, the phrase never gets out; a longer reply split the same way does, whole", () => {
  for (const whole of ["No response requested.", "no response requested"]) {
    for (let at = 1; at < whole.length; at++) {
      for (const complete of [true, false]) {
        const out: string[] = [];
        const f = new ReplyFilter({ delta: (t) => out.push(t), message: (t) => out.push(t) });
        f.delta(whole.slice(0, at));
        f.delta(whole.slice(at));
        if (complete) f.message(whole);
        f.end();
        assert.deepEqual(out, [], `split at ${at}`);
      }
    }
  }
  for (let at = 1; at < LONGER.length; at++) {
    const out: string[] = [];
    const f = new ReplyFilter({ delta: (t) => out.push(t), message: () => {} });
    f.delta(LONGER.slice(0, at));
    f.delta(LONGER.slice(at));
    assert.equal(out.join(""), LONGER, `split at ${at}`);
  }
  // cut off partway, with no complete block coming: what's held wasn't the phrase, so it isn't lost
  const out: string[] = [];
  const f = new ReplyFilter({ delta: (t) => out.push(t), message: () => {} });
  f.delta("No response");
  f.end();
  assert.deepEqual(out, ["No response"]);
});

// ── a real HQ ──

for (const [name, say] of [["whole", "WHOLE"], ["split across stream chunks", "SPLIT"]]) {
  test(`the phrase, ${name}: not shown, not stored, and the one reminder gets the answer`, async () => {
    const { s, nudge } = sandbox();
    nudge("words");
    const hq = await s.startHq();
    const streamed = await openPage(s);
    await s.api("/api/garth", { json: { text: say } });
    await waitFor("the answer", async () => (await transcript(s)).some((m) => m.text === RESCUED), { logs: hq.logs });
    await waitFor("the turn to end", () => settled(s));
    assert.deepEqual((await transcript(s)).map((m) => [m.role, m.text]), [["user", say], ["garth", RESCUED]]);
    assert.ok(!/requested/i.test(streamed.join("")), `streamed: ${streamed.join("")}`);
    assert.equal(reminders(s).length, 1);
    assert.deepEqual(await noAnswers(s), []);
    await s.stop(hq);
  });
}

test("a longer reply containing the words passes through, streamed and stored, with no reminder", async () => {
  const { s } = sandbox();
  const hq = await s.startHq();
  const streamed = await openPage(s);
  await s.api("/api/garth", { json: { text: "LONGER" } });
  await waitFor("the reply", async () => (await transcript(s)).some((m) => m.text === LONGER), { logs: hq.logs });
  await waitFor("the turn to end", () => settled(s));
  await waitFor("the stream", () => streamed.join("") === LONGER);
  assert.deepEqual(reminders(s), []);
  await s.stop(hq);
});

test("no words after the one reminder: a fixed notification and a system line, no loop, and the channel carries on", async () => {
  const { s, nudge } = sandbox();
  const hq = await s.startHq();
  await s.api("/api/garth", { json: { text: "SILENT first" } });
  await waitFor("the notification", async () => (await noAnswers(s)).length === 1, { logs: hq.logs });
  await waitFor("the turn to end", () => settled(s));
  await sleep(300);
  assert.equal(reminders(s).length, 1, "one reminder, and no reminder of the reminder");
  const [notice] = await noAnswers(s);
  assert.equal(notice.level, "warn");
  assert.match(notice.body, /ended without an answer/);
  assert.ok((await transcript(s)).some((m) => m.role === "system" && m.text === notice.body));

  // a reminder answered with the phrase is no answer either; each turn gets its own
  nudge("phrase");
  await s.api("/api/garth", { json: { text: "SILENT second" } });
  await waitFor("the second notification", async () => (await noAnswers(s)).length === 2, { logs: hq.logs });
  assert.equal(reminders(s).length, 2);
  assert.ok(!(await transcript(s)).some((m) => /no response requested/i.test(m.text)));

  await s.api("/api/garth", { json: { text: "hello" } });
  await waitFor("the next reply", async () => (await transcript(s)).some((m) => m.text === "stub reply"), { logs: hq.logs });
  await s.stop(hq);
});

test("HQ dying during the reminder reports the turn once, and replays neither", async () => {
  const { s, nudge } = sandbox();
  nudge("hang");
  const hq = await s.startHq();
  await s.api("/api/garth", { json: { text: "SILENT then a crash" } });
  await waitFor("the reminder", () => reminders(s).length === 1, { logs: hq.logs });
  assert.equal(saved(s).inFlightTurns?.general?.text, "SILENT then a crash", "the turn is still in flight, not queued again");
  assert.deepEqual(saved(s).pendingTurns, {});
  hq.child.kill("SIGKILL");
  await hq.exited;

  fs.rmSync(path.join(s.root, "nudge"));
  const again = await s.startHq();
  await waitFor("the report", () => s.turns().some((t) => t.includes("Headquarters went down")), { logs: again.logs });
  await waitFor("the turn to end", () => settled(s));
  await sleep(300);
  assert.equal(s.turns().filter((t) => t === "SILENT then a crash").length, 1, "the turn ran again");
  assert.equal(s.turns().filter((t) => t.includes("Headquarters went down")).length, 1);
  assert.equal(reminders(s).length, 1, "the report said something, so nothing else was reminded");
  await s.stop(again);
});

test("a stopped turn isn't reminded: not by the watchdog, and not by a reboot", async () => {
  const { s } = sandbox();
  const hq = await s.startHq({ GARTH_TURN_STALL_MS: "1000", GARTH_TURN_TOOL_STALL_MS: "1000" });
  await s.api("/api/garth", { json: { text: "HANG for the watchdog" } });
  await waitFor("the stall", async () => (await s.state()).notifications.some((n: { title: string }) => n.title === "G.A.R.T.H. stopped a stuck turn"), { logs: hq.logs });
  await waitFor("the stall's report", () => s.turns().some((t) => t.includes("Your last turn got stuck")), { logs: hq.logs });
  assert.deepEqual(reminders(s), []);
  await s.stop(hq);

  const { s: other } = sandbox();
  const second = await other.startHq();
  const { id } = (await (await other.api("/api/channels", { json: {} })).json()) as { id: string };
  await other.api("/api/garth", { json: { text: "HANG for the reboot", channelId: id } });
  await waitFor("the turn", () => other.turns().includes("HANG for the reboot"), { logs: second.logs });
  await other.api("/api/garth", { json: { text: "reboot" } });
  await waitFor("the turn to stop", () => !saved(other).inFlightTurns, { logs: second.logs });
  await sleep(300);
  assert.deepEqual(reminders(other), []);
  assert.deepEqual(await noAnswers(other), []);
  await other.stop(second);
});

test("turns nobody was waiting on: tool work ends it quietly, and only a lost outcome gets the notification", async () => {
  const { s } = sandbox();
  const scheduled = { text: "[scheduled] WORK the check", cause: { operator: true, scheduled: true }, ts: Date.now() };
  seed(s, [event("WORK on a finished task", "t_done"), scheduled, event("SILENT, a task only gone quiet", "t_running"), event("SILENT, with no task"), event("SILENT, a finished task", "t_done")], { tasks: [task("t_done", "done"), task("t_running", "running")] });
  const hq = await s.startHq();
  await waitFor("all of them to run", () => s.turns().filter((t) => !t.startsWith("[system]")).length === 5 && settled(s), { logs: hq.logs });
  await sleep(300);
  assert.equal(reminders(s).length, 3, "reminded only those that did nothing");
  assert.ok(s.turns().every((t) => !t.startsWith("[system]") || t.includes("no words and no action")));
  const notes = await noAnswers(s);
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(notes[0].taskId, "t_done");
  assert.match(notes[0].body, /"the t_done job" \(done\)/);
  await s.stop(hq);
});

test("a schedule that came to nothing is reported; with a page open, a silent event isn't", async () => {
  const { s } = sandbox();
  seed(s, [{ text: "[scheduled] SILENT the reminder", cause: { operator: true, scheduled: true }, ts: Date.now() }]);
  const hq = await s.startHq();
  await waitFor("the notification", async () => (await noAnswers(s)).length === 1, { logs: hq.logs });
  assert.equal(reminders(s).length, 1);
  await s.stop(hq);

  const { s: other, go } = sandbox();
  seed(other, [event("WAIT SILENT, a finished task", "t_done")], { tasks: [task("t_done", "done")] });
  const second = await other.startHq();
  await openPage(other);
  go();
  await waitFor("the reminder", () => reminders(other).length === 1, { logs: second.logs });
  await waitFor("the turn to end", () => settled(other));
  await sleep(300);
  assert.deepEqual(await noAnswers(other), []);
  await other.stop(second);
});

// ── an [event]'s words, with nobody there ──

test("an event's words reach the phone when no page is open, by default settings, and don't when one is", async () => {
  const { s } = sandbox();
  seed(s, [event("WORDS the result", "t_done")], { tasks: [task("t_done", "done")], ...phone });
  const { hq, pushes } = await startRecordingPush(s);
  await waitFor("the push", () => pushes().length === 1, { logs: hq.logs });
  const [push] = pushes();
  assert.equal(push.body, "The build is done, sir.");
  assert.equal(push.tag, "task-t_done");
  assert.equal(push.url, "/?task=t_done");
  assert.deepEqual((await s.state()).notifications, [], "the transcript has the words: the inbox doesn't need them too");
  await s.stop(hq);

  const { s: other, go } = sandbox();
  seed(other, [event("WAIT WORDS the result", "t_done")], { tasks: [task("t_done", "done")], ...phone });
  const second = await startRecordingPush(other);
  await openPage(other);
  go();
  await waitFor("the reply", async () => (await transcript(other)).some((m) => m.text.startsWith("The build")), { logs: second.hq.logs });
  await waitFor("the turn to end", () => settled(other));
  await sleep(300);
  assert.deepEqual(second.pushes(), []);
  await other.stop(second.hq);
});

test("the event's push respects the settings, and only an event's words are pushed", async () => {
  const around = (mins: number) => new Date(Date.now() + mins * 60_000).toTimeString().slice(0, 5);
  for (const settings of [{ pushEnabled: false }, { quietHours: { start: around(-60), end: around(60) } }]) {
    const { s } = sandbox();
    seed(s, [event("WORDS the result")], { settings: { startupChannel: "last", voiceOn: true, ...settings }, ...phone });
    const { hq, pushes } = await startRecordingPush(s);
    await waitFor("the reply", async () => (await transcript(s)).some((m) => m.text.startsWith("The build")), { logs: hq.logs });
    await waitFor("the turn to end", () => settled(s));
    await sleep(300);
    assert.deepEqual(pushes(), [], JSON.stringify(settings));
    await s.stop(hq);
  }

  const { s, nudge } = sandbox();
  nudge("words");
  seed(s, [{ text: "WORDS from the operator", cause: { operator: true }, ts: Date.now() }, { text: "[scheduled] WORDS", cause: { operator: true, scheduled: true }, ts: Date.now() }, event("WHOLE")], phone);
  const { hq, pushes } = await startRecordingPush(s);
  await waitFor("the event's reply on reminder", async () => (await transcript(s)).some((m) => m.text === RESCUED), { logs: hq.logs });
  await waitFor("the push", () => pushes().length === 1, { logs: hq.logs });
  assert.equal(pushes()[0].body, RESCUED, "the phrase isn't pushed; what the reminder got is");
  await s.stop(hq);
});
