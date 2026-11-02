// Boots a real HQ on the stub brain: an operator message or decision sent twice starts one turn.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Sandbox, sleep, waitFor, type Proc } from "./helpers.ts";

const sb = new Sandbox();
let hq: Proc;

before(async () => {
  hq = await sb.startHq();
});
after(() => sb.dispose());

const say = async (text: string, messageId: string) => {
  const r = await sb.api("/api/garth", { json: { text, messageId } });
  assert.equal(r.status, 200);
  return (await r.json()) as { ok: boolean; duplicate?: boolean };
};
const transcript = async (text: string) => (await sb.state()).garth.channels.flatMap((c: { transcript: Array<{ role: string; text: string }> }) => c.transcript).filter((m: { role: string; text: string }) => m.role === "user" && m.text === text);
const turnsMatching = (text: string) => sb.turns().filter((t) => t.includes(text));

test("the same messageId twice: one transcript entry, one turn, and duplicate:true", async () => {
  const text = "first message, resent by the outbox";
  assert.deepEqual(await say(text, "msg-1"), { ok: true });
  assert.deepEqual(await say(text, "msg-1"), { ok: true, duplicate: true });

  await waitFor("the turn", () => turnsMatching(text).length > 0);
  await sleep(300); // time for a second turn, were there one
  assert.equal(turnsMatching(text).length, 1);
  assert.equal((await transcript(text)).length, 1);
});

test("the same text under a new messageId is a new message", async () => {
  const text = "said twice on purpose";
  assert.deepEqual(await say(text, "msg-2a"), { ok: true });
  assert.deepEqual(await say(text, "msg-2b"), { ok: true });
  await waitFor("both turns", () => turnsMatching(text).length === 2);
  assert.equal((await transcript(text)).length, 2);
});

test("concurrent resends of one messageId still start one turn", async () => {
  const text = "resent from two tabs at once";
  const answers = await Promise.all([say(text, "msg-3"), say(text, "msg-3"), say(text, "msg-3")]);
  assert.equal(answers.filter((a) => a.duplicate).length, 2);
  await waitFor("the turn", () => turnsMatching(text).length > 0);
  await sleep(300);
  assert.equal(turnsMatching(text).length, 1);
});

test("a messageId is still remembered after an HQ restart", async () => {
  const text = "acknowledged just before a restart";
  assert.deepEqual(await say(text, "msg-4"), { ok: true });
  await waitFor("the turn", () => turnsMatching(text).length > 0);
  await sb.stop(hq);
  hq = await sb.startHq();
  assert.deepEqual(await say(text, "msg-4"), { ok: true, duplicate: true });
  await sleep(300);
  assert.equal(turnsMatching(text).length, 1);
  assert.equal((await transcript(text)).length, 1);
});

test("a bad messageId is refused", async () => {
  for (const messageId of ["", "x".repeat(129), 42]) {
    assert.equal((await sb.api("/api/garth", { json: { text: "never", messageId } })).status, 400);
  }
  assert.equal((await transcript("never")).length, 0);
});

test("a decision answered twice: the first answer stands and starts the only turn", async () => {
  const question = "Which way, for the test?";
  const asked = await sb.api("/api/garth/tools/request_decision", { json: { question, options: ["Left", "Right"] } });
  assert.equal(asked.status, 200);
  const note = (await sb.state()).notifications.find((n: { decision?: { question: string } }) => n.decision?.question === question);
  assert.ok(note, "the decision should be in the inbox");

  const answer = async (a: string) => (await (await sb.api(`/api/notifications/${note.id}/answer`, { json: { answer: a } })).json()) as Record<string, unknown>;
  assert.deepEqual(await answer("Left"), { ok: true, answer: "Left" });
  assert.deepEqual(await answer("Right"), { ok: true, answer: "Left", alreadyAnswered: true });

  await waitFor("the turn", () => turnsMatching(question).length > 0);
  await sleep(300);
  assert.equal(turnsMatching(question).length, 1);
  assert.match(turnsMatching(question)[0], /→ Left/);
  assert.equal((await transcript("Right")).length, 0);
  assert.equal((await transcript("Left")).length, 1);

  // nor does a restart reopen it
  await sb.stop(hq);
  hq = await sb.startHq();
  assert.deepEqual(await answer("Right"), { ok: true, answer: "Left", alreadyAnswered: true });
  await sleep(300);
  assert.equal(turnsMatching(question).length, 1);
});
