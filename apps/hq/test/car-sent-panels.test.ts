// A sent message's panel on the car screen: up while the reply says it's sent, gone once that reply has played, with
// fallbacks. Pure logic with a fake clock; nothing is sent, spoken or shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CarSentPanels, FALLBACK_MS, GRACE_MS, MAX_MS, isSentMessagePanel, wavMs, type Clock } from "../src/car-sent-panels.ts";

function fakeClock() {
  let now = 1_000_000;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: Clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (h) => void timers.delete(h as number),
  };
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = until;
  };
  return { clock, advance };
}

function rig() {
  const { clock, advance } = fakeClock();
  const closed: string[] = [];
  const s = new CarSentPanels((id) => closed.push(id), clock);
  return { s, closed, advance };
}

/** A turn that says `sentences`, sends `panel` partway through, and finishes. */
function sendingTurn(s: CarSentPanels, turn: string, panel: string, sentences: string[]) {
  s.turnArrived(turn);
  s.said(turn, sentences[0]!);
  s.sent(panel, turn);
  for (const x of sentences.slice(1)) s.said(turn, x);
  s.finished(turn, true);
}

test("cleared once the last sentence's audio has played, not before", () => {
  const { s, closed, advance } = rig();
  sendingTurn(s, "t1", "ui_msg_d1", ["Sending.", "Sent to Ava."]);
  s.voiced("Sending.", 1_000);
  advance(500);
  s.voiced("Sent to Ava.", 2_000); // starts after the first ends: 1 s + 2 s from the first fetch
  advance(3_000 - 500 + GRACE_MS - 1);
  assert.deepEqual(closed, [], "still being spoken");
  advance(1);
  assert.deepEqual(closed, ["ui_msg_d1"]);
  assert.deepEqual(s.waiting(), []);
});

test("a gap between fetches counts from when the audio arrived", () => {
  const { s, closed, advance } = rig();
  sendingTurn(s, "t1", "ui_msg_d1", ["One.", "Two."]);
  s.voiced("One.", 1_000);
  advance(5_000); // the second sentence came late; the first had long finished
  s.voiced("Two.", 1_000);
  advance(1_000 + GRACE_MS - 1);
  assert.deepEqual(closed, []);
  advance(1);
  assert.deepEqual(closed, ["ui_msg_d1"]);
});

test("a sentence HQ couldn't voice, said by the phone, is reckoned from its length", () => {
  const { s, closed, advance } = rig();
  sendingTurn(s, "t1", "ui_msg_d1", ["Sent it."]);
  s.voiced("Sent it.", undefined);
  advance(GRACE_MS);
  assert.deepEqual(closed, [], "the phone's voice takes time too");
  advance(10_000);
  assert.deepEqual(closed, ["ui_msg_d1"]);
});

test("not cleared while the reply is still to come, and an announcement's audio doesn't count", () => {
  const { s, closed, advance } = rig();
  s.turnArrived("t1");
  s.said("t1", "Sending.");
  s.sent("ui_msg_d1", "t1");
  s.voiced("Sending.", 500);
  s.voiced("Your parcel arrived.", 500); // an announcement, not this reply
  advance(10_000);
  assert.deepEqual(closed, [], "the turn hasn't finished");
  s.said("t1", "Done.");
  s.finished("t1", true);
  advance(10_000);
  assert.deepEqual(closed, [], "its last sentence was never fetched");
});

test("fallback: cleared 60 s after sending when the reply never plays (app not connected, or cut short)", () => {
  const { s, closed, advance } = rig();
  sendingTurn(s, "t1", "ui_msg_d1", ["Sending.", "Sent."]);
  s.voiced("Sending.", 1_000); // Talk tapped: the app stops fetching
  advance(FALLBACK_MS - 1);
  assert.deepEqual(closed, []);
  advance(1);
  assert.deepEqual(closed, ["ui_msg_d1"]);
});

test("fallback: the next car turn clears it at once", () => {
  const { s, closed, advance } = rig();
  sendingTurn(s, "t1", "ui_msg_d1", ["Sent."]);
  advance(2_000);
  s.turnArrived("t2");
  assert.deepEqual(closed, ["ui_msg_d1"]);
  advance(FALLBACK_MS * 3);
  assert.deepEqual(closed, ["ui_msg_d1"], "and only once");
});

test("a turn that finished saying nothing clears it at once", () => {
  const { s, closed } = rig();
  s.turnArrived("t1");
  s.sent("ui_msg_d1", "t1");
  s.finished("t1", false);
  assert.deepEqual(closed, ["ui_msg_d1"]);
});

test("a long reply isn't cut off at the fallback, but never stays past the cap", () => {
  const { s, closed, advance } = rig();
  sendingTurn(s, "t1", "ui_msg_d1", ["A long one."]);
  s.voiced("A long one.", 70_000);
  advance(FALLBACK_MS + 1);
  assert.deepEqual(closed, [], "still being spoken past 60 s");
  advance(70_000 + GRACE_MS - FALLBACK_MS);
  assert.deepEqual(closed, ["ui_msg_d1"]);

  const b = rig();
  sendingTurn(b.s, "t1", "ui_msg_d2", ["Endless."]);
  b.s.voiced("Endless.", 10 * 60_000);
  b.advance(MAX_MS - 1);
  assert.deepEqual(b.closed, []);
  b.advance(1);
  assert.deepEqual(b.closed, ["ui_msg_d2"]);
});

test("a send outside a car turn, or in an older turn, waits only for the fallback", () => {
  const { s, closed, advance } = rig();
  s.turnArrived("t1");
  s.sent("ui_msg_d1", undefined);
  s.said("t1", "Hi.");
  s.finished("t1", true);
  s.voiced("Hi.", 100);
  advance(GRACE_MS + 200);
  assert.deepEqual(closed, []);
  advance(FALLBACK_MS);
  assert.deepEqual(closed, ["ui_msg_d1"]);
});

test("two messages sent in one turn both go when it's played", () => {
  const { s, closed, advance } = rig();
  s.turnArrived("t1");
  s.sent("ui_msg_a", "t1");
  s.sent("ui_msg_b", "t1");
  s.said("t1", "Both sent.");
  s.finished("t1", true);
  s.voiced("Both sent.", 1_000);
  advance(1_000 + GRACE_MS);
  assert.deepEqual(closed.sort(), ["ui_msg_a", "ui_msg_b"]);
});

test("only a sent message panel counts as one: never a draft, read-out messages or anything else", () => {
  const msg = (direction: string) => ({ type: "message" as const, direction, who: "Ava", via: "Signal", text: "hi" }) as never;
  assert.equal(isSentMessagePanel({ id: "ui_msg_d1", blocks: [msg("sent")] }), true);
  assert.equal(isSentMessagePanel({ id: "ui_msg_d1", blocks: [msg("draft")] }), false, "a draft awaiting a yes");
  assert.equal(isSentMessagePanel({ id: "ui_msg_d1", blocks: [msg("sent"), msg("draft")] }), false);
  assert.equal(isSentMessagePanel({ id: "ui_car_signal", blocks: [msg("sent")] }), false, "Signal messages read out");
  assert.equal(isSentMessagePanel({ id: "ui_msg_d1", blocks: [{ type: "text", text: "x" }] as never }), false);
});

test("wavMs reads a WAV's length from its header", () => {
  const wav = (rate: number, samples: number, dataSize = samples * 2) => {
    const b = Buffer.alloc(44 + samples * 2);
    b.write("RIFF", 0);
    b.writeUInt32LE(36 + samples * 2, 4);
    b.write("WAVE", 8);
    b.write("fmt ", 12);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(rate, 24);
    b.writeUInt32LE(rate * 2, 28);
    b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34);
    b.write("data", 36);
    b.writeUInt32LE(dataSize, 40);
    return new Uint8Array(b);
  };
  assert.equal(wavMs(wav(24_000, 24_000)), 1_000);
  assert.equal(wavMs(wav(24_000, 12_000, 0xffffffff)), 500, "a streamed size counts only what's there");
  assert.equal(wavMs(new Uint8Array(10)), undefined);
  assert.equal(wavMs(new TextEncoder().encode("not a wav file at all, honestly")), undefined);
});
