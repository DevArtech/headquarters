// A G.A.R.T.H. turn that crashes or hangs: it must never take Headquarters down in a loop, or block its channel for good.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { Sandbox, sleep, waitFor } from "./helpers.ts";

const sandboxes: Sandbox[] = [];
after(async () => {
  for (const s of sandboxes) await s.dispose();
});

function sandbox() {
  const s = new Sandbox();
  sandboxes.push(s);
  return s;
}

/** Saved state, as the next boot would read it. */
const saved = (s: Sandbox) => JSON.parse(fs.readFileSync(path.join(s.dataDir, "hq.json"), "utf8"));

/** A brain that hears a turn starting with HANG and then says nothing, ever; it answers anything else. */
function hangingBrain(s: Sandbox) {
  fs.writeFileSync(
    path.join(s.bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(s.turnsFile)}, JSON.stringify({ started: process.pid }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return; // an interrupt: the fake has nothing to cancel
  const text = msg.message.content;
  fs.appendFileSync(${JSON.stringify(s.turnsFile)}, JSON.stringify({ turn: text }) + "\\n");
  if (text.startsWith("HANG")) return;
  const say = (o) => console.log(JSON.stringify({ session_id: "stub-session", ...o }));
  say({ type: "system", subtype: "init" });
  say({ type: "result", subtype: "success", is_error: false, result: "recovered" });
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60000);
`,
    { mode: 0o755 },
  );
}

test("a turn in flight when HQ dies is reported once at the next boot and not replayed", async () => {
  const s = sandbox();
  hangingBrain(s);
  const hq = await s.startHq();
  const said = await s.api("/api/garth", { json: { text: "HANG the poison turn" } });
  assert.ok(said.ok, `message refused: ${said.status}`);
  await waitFor("the turn to reach the brain", () => s.turns().includes("HANG the poison turn"), { logs: hq.logs });
  // saved before the brain saw it, and off the queue: what a crash a moment later would leave behind
  const before = saved(s);
  assert.equal(before.inFlightTurns?.general?.text, "HANG the poison turn");
  assert.deepEqual(before.pendingTurns, {});

  hq.child.kill("SIGKILL");
  await hq.exited;
  const again = await s.startHq();
  const reported = await waitFor("the interruption to be reported", () => s.turns().find((t) => t.includes("Headquarters went down")), { logs: again.logs });
  assert.match(reported, /HANG the poison turn/);
  assert.match(reported, /has not been run again/);
  assert.equal(s.turns().filter((t) => t === "HANG the poison turn").length, 1, "the turn itself ran again");
  await waitFor("nothing left in flight", () => !saved(s).inFlightTurns);
  await s.stop(again);
});

test("the report of an interrupted turn dying too ends it: nothing loops", async () => {
  const s = sandbox();
  hangingBrain(s);
  const hq = await s.startHq();
  await s.api("/api/garth", { json: { text: "HANG the poison turn" } });
  await waitFor("the turn to reach the brain", () => s.turns().includes("HANG the poison turn"), { logs: hq.logs });
  hq.child.kill("SIGKILL");
  await hq.exited;

  // from now on, every turn is one the brain hangs on: each boot would die the same way
  fs.writeFileSync(path.join(s.bin, "claude"), `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => JSON.parse(line).type !== "control_request" && fs.appendFileSync(${JSON.stringify(s.turnsFile)}, JSON.stringify({ turn: JSON.parse(line).message.content }) + "\\n"));
setInterval(() => {}, 60000);
`, { mode: 0o755 });
  const second = await s.startHq();
  await waitFor("the report to start", () => s.turns().some((t) => t.includes("Headquarters went down")), { logs: second.logs });
  second.child.kill("SIGKILL");
  await second.exited;
  const third = await s.startHq();
  await waitFor("the operator to be told", async () => (await s.state()).notifications.some((n: { title: string }) => n.title === "Headquarters went down during a report"), { logs: third.logs });
  await sleep(1000);
  assert.equal(s.turns().filter((t) => t.includes("Headquarters went down")).length, 1, "the report was repeated");
  assert.equal(s.turns().filter((t) => t === "HANG the poison turn").length, 1, "the turn itself ran again");
  assert.equal(saved(s).inFlightTurns, undefined);
  await s.stop(third);
});

test("the watchdog stops a stuck turn, tells the operator, and the channel carries on", async () => {
  const s = sandbox();
  hangingBrain(s);
  const hq = await s.startHq({ GARTH_TURN_STALL_MS: "1000", GARTH_TURN_TOOL_STALL_MS: "1000" });
  await s.api("/api/garth", { json: { text: "HANG this one" } });
  await waitFor("the turn to reach the brain", () => s.turns().includes("HANG this one"), { logs: hq.logs });
  const notice = await waitFor(
    "the stall notification",
    async () => (await s.state()).notifications.find((n: { title: string }) => n.title === "G.A.R.T.H. stopped a stuck turn"),
    { logs: hq.logs },
  );
  assert.equal(notice.level, "warn");
  // the report is a new turn on a fresh process, so the queue moved on; the stuck turn was not retried
  await waitFor("the report to reach a fresh brain", () => s.turns().some((t) => t.includes("Your last turn got stuck")), { logs: hq.logs });
  assert.ok(s.brainStarts() >= 2, "the brain process was not replaced");
  assert.equal(s.turns().filter((t) => t === "HANG this one").length, 1, "the stuck turn was retried");
  await s.stop(hq);
});

/** A channel's transcript, as the UI gets it. */
const transcript = async (s: Sandbox, id: string) =>
  (await s.state()).garth.channels.find((c: { id: string }) => c.id === id).transcript as Array<{ role: string; text: string }>;

test("reboot stops every channel's work, and runs General's last message again", async () => {
  const s = sandbox();
  hangingBrain(s);
  const hq = await s.startHq();
  const { id } = (await (await s.api("/api/channels", { json: {} })).json()) as { id: string };
  await s.api("/api/garth", { json: { text: "HANG in the other channel", channelId: id } });
  await s.api("/api/garth", { json: { text: "HANG in General" } });
  await waitFor("both turns to reach their brains", () => s.turns().includes("HANG in the other channel") && s.turns().includes("HANG in General"), { logs: hq.logs });
  const startsBefore = s.brainStarts();
  // these go into the turns under way, on the same processes
  await s.api("/api/garth", { json: { text: "steered into it", channelId: id } });
  await s.api("/api/garth", { json: { text: "the last message" } });
  await waitFor("both steers to reach the running brains", () => s.turns().includes("steered into it") && s.turns().includes("the last message"), { logs: hq.logs });
  assert.equal(s.brainStarts(), startsBefore, "a steer started a process of its own");

  await s.api("/api/garth", { json: { text: "Reboot.", channelId: id } });

  await waitFor("General's last message to run on a new process", () => s.turns().filter((t) => t === "the last message").length === 2 && s.brainStarts() > startsBefore, { logs: hq.logs });
  await waitFor("nothing left in flight", () => !saved(s).inFlightTurns);
  await sleep(500);
  const turns = s.turns();
  assert.equal(turns.filter((t) => t === "the last message").length, 2, "once steered into the stopped turn, once run again");
  assert.equal(turns.filter((t) => t === "steered into it").length, 1, "another channel's message ran again");
  assert.equal(turns.filter((t) => t === "HANG in General").length, 1, "the stopped turn was retried");
  assert.ok(!turns.some((t) => /reboot/i.test(t)), "the command reached a brain");
  assert.deepEqual(saved(s).pendingTurns, {});

  const general = await transcript(s, "general");
  assert.match(general.find((m) => m.role === "system" && m.text.includes("rebooted"))?.text ?? "", /in 2 channels.*"the last message"/);
  const other = await transcript(s, id);
  assert.ok(other.some((m) => m.role === "system" && m.text.includes("rebooted")), "the other channel wasn't told");
  for (const m of [...general, ...other]) {
    assert.ok(!m.text.startsWith("G.A.R.T.H. error"), `reported as an error: ${m.text}`);
    assert.ok(!(m.role === "user" && /reboot/i.test(m.text)), "the command became the last message");
  }
  await s.stop(hq);
});

test("reboot works on the turn it restarted, and says so when there's no message to run", async () => {
  const s = sandbox();
  hangingBrain(s);
  const hq = await s.startHq();
  await s.api("/api/garth", { json: { text: "reboot" } });
  await waitFor("the operator to be told", async () => (await transcript(s, "general")).some((m) => m.text.includes("no message to run again")), { logs: hq.logs });
  assert.deepEqual(s.turns(), []);

  await s.api("/api/garth", { json: { text: "HANG again and again" } });
  await waitFor("the turn to reach the brain", () => s.turns().includes("HANG again and again"), { logs: hq.logs });
  for (const times of [2, 3]) {
    await s.api("/api/garth", { json: { text: "/reboot" } });
    await waitFor(`the message to run ${times} times`, () => s.turns().filter((t) => t === "HANG again and again").length === times, { logs: hq.logs });
  }
  // only the whole message is the command
  await s.api("/api/garth", { json: { text: "reboot the DGX please" } });
  assert.equal((await transcript(s, "general")).at(-1)?.text, "reboot the DGX please");
  await s.stop(hq);
});
