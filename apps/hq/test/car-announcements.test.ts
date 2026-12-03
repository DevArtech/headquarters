// The rules of what the car is told and where HQ thinks it is, on a fake clock; and who may call car_say, with fakes. No call is placed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ALIVE_MS, CarAnnouncements, CarLink, DEFAULT_TTL_MS, PRESENCE_MS, type CarAnnouncement } from "../src/car-announcements.ts";
import { say, startCar, status } from "../src/car.ts";
import type { Garth } from "../src/garth.ts";
import { createToolRunner, INTEGRATION_TOOLS, turnCause } from "../src/garth-tools.ts";
import { writeSecret } from "../src/secrets.ts";
import type { World } from "../src/world.ts";

const T = 1_800_000_000_000;

test("replay: what's unfinished after `since`, nothing already ended, nothing expired", () => {
  const list: CarAnnouncement[] = [];
  const a = new CarAnnouncements(list);
  const one = a.add("one", DEFAULT_TTL_MS, T);
  const two = a.add("two", DEFAULT_TTL_MS, T + 1);
  assert.deepEqual(a.waiting(0, T + 2).map((x) => x.text), ["one", "two"]);
  assert.deepEqual(a.waiting(one.id, T + 2).map((x) => x.text), ["two"], "by id after a reconnect");
  a.resolve(one.id, "played");
  assert.deepEqual(a.waiting(0, T + 2).map((x) => x.text), ["two"], "a new session isn't played the one it heard");
  assert.deepEqual(a.waiting(0, two.expires), [], "expired");
  assert.equal(a.stateOf(two, two.expires), "expired");
  assert.equal(a.stateOf(one, T + 2), "played");
});

test("ids only rise, in the same millisecond and over a clock that goes back", () => {
  const a = new CarAnnouncements([]);
  const first = a.add("one", DEFAULT_TTL_MS, T);
  const same = a.add("two", DEFAULT_TTL_MS, T);
  const back = a.add("three", DEFAULT_TTL_MS, T - 5_000);
  assert.ok(same.id > first.id && back.id > same.id);
});

test("the same words while waiting are one announcement, and said again later are a new one", () => {
  const a = new CarAnnouncements([]);
  const first = a.add("your timer", DEFAULT_TTL_MS, T);
  assert.equal(a.add("your timer", DEFAULT_TTL_MS, T + 10).id, first.id);
  a.resolve(first.id, "played");
  assert.notEqual(a.add("your timer", DEFAULT_TTL_MS, T + 20).id, first.id);
});

test("only the first acknowledgement counts", () => {
  const a = new CarAnnouncements([]);
  const x = a.add("one", DEFAULT_TTL_MS, T);
  assert.equal(a.resolve(x.id, "played")?.first, true);
  const again = a.resolve(x.id, "interrupted");
  assert.equal(again?.first, false);
  assert.equal(again?.announcement.outcome, "played");
  assert.equal(a.resolve(12345, "played"), null);
});

test("it stays bounded, losing what has ended first", () => {
  const list: CarAnnouncement[] = [];
  const a = new CarAnnouncements(list);
  const first = a.add("first", DEFAULT_TTL_MS, T);
  a.resolve(first.id, "played");
  const second = a.add("second", DEFAULT_TTL_MS, T);
  for (let i = 0; i < 30; i++) a.add(`more ${i}`, DEFAULT_TTL_MS, T);
  assert.equal(list.length, 20);
  assert.ok(!list.some((x) => x.id === first.id));
  assert.ok(!list.some((x) => x.id === second.id), "then the oldest still waiting");
  a.recent(T + 3 * 60 * 60_000);
  assert.equal(list.length, 0, "and old ones go with time");
});

test("the next turn hears each ending once, and what's still to play each time", () => {
  const a = new CarAnnouncements([]);
  const heard = a.add("heard", DEFAULT_TTL_MS, T);
  const held = a.add("held", DEFAULT_TTL_MS, T);
  a.add("never sent", DEFAULT_TTL_MS, T);
  a.markSent(heard.id);
  a.markSent(held.id);
  a.resolve(heard.id, "played");
  const next = a.forNextTurn(T);
  assert.deepEqual(next.ended.map((x) => x.text), ["heard"]);
  assert.deepEqual(next.pending.map((x) => x.text), ["held"]);
  const after = a.forNextTurn(T);
  assert.deepEqual(after.ended, []);
  assert.deepEqual(after.pending.map((x) => x.text), ["held"]);
});

test("the three delivery states, and a stale report never counts as in the car", () => {
  const l = new CarLink();
  assert.equal(l.delivery(T), "not-in-car", "nothing heard yet");
  l.reported(true, T);
  assert.equal(l.delivery(T), "in-car-panel-closed");
  assert.equal(l.delivery(T + PRESENCE_MS), "in-car-panel-closed");
  assert.equal(l.delivery(T + PRESENCE_MS + 1), "not-in-car", "stale");
  l.reported(false, T + 10);
  assert.equal(l.delivery(T + 11), "not-in-car", "a plain no");
  l.reported(true, T + 20);
  l.opened(T + 20);
  assert.equal(l.delivery(T + 21), "spoken-queued");
  l.closed();
  assert.equal(l.delivery(T + 22), "in-car-panel-closed");
});

test("a stream that has gone quiet doesn't count as connected", () => {
  const l = new CarLink();
  l.opened(T);
  assert.equal(l.connected(T + ALIVE_MS), true);
  assert.equal(l.connected(T + ALIVE_MS + 1), false);
  l.alive(T + ALIVE_MS);
  assert.equal(l.connected(T + ALIVE_MS + 1), true);
  l.reset();
  assert.equal(l.connected(T), false);
});

test("who may call car_say: G.A.R.T.H. inside a turn of any kind, never a task", async () => {
  process.env.HQ_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "car-announce-"));
  writeSecret("car.json", { credentialHash: "not-a-real-one", pairedAt: T });
  const world = { speaker: undefined, settings: {}, tasks: new Map(), carAnnouncements: [] as CarAnnouncement[], changed() {}, persist() {} };
  startCar(world as unknown as World, {} as Garth, { port: 0 });
  const run = createToolRunner(world as unknown as World, {} as never, {} as never, {} as never);
  const said = (channelId: string, garth = true) => run("car_say", { text: `words for ${channelId}` }, { channelId, garth }) as Promise<{ state: string; queued: boolean }>;

  assert.ok(INTEGRATION_TOOLS.has("car_say"));
  await assert.rejects(said("a-task", false), /unknown tool car_say/, "without the bridge key it isn't a tool");
  await assert.rejects(said("no-turn"), /only runs inside one of your turns/);

  turnCause.set("operator", { operator: true });
  turnCause.set("scheduled", { operator: true, scheduled: true });
  turnCause.set("event", { operator: false, taskId: "t_x" });
  turnCause.set("in-car", { operator: true, car: true, heard: "hello" });
  for (const channel of ["operator", "scheduled", "event", "in-car"]) {
    const r = await said(channel);
    assert.equal(r.state, "not-in-car", channel);
    assert.equal(r.queued, true, channel);
  }
  // what stays closed: an [event] turn gets nothing else from this exception
  await assert.rejects(run("car_status", {}, { channelId: "event", garth: true }), /only available in a turn the operator started/);
  await assert.rejects(run("call_operator", { message: "from a task" }, { channelId: "event", garth: true }), /A task's event can't make me call/);

  await assert.rejects(Promise.resolve().then(() => say({ text: "   " })), /empty/);
  await assert.rejects(Promise.resolve().then(() => say({ text: "x".repeat(401) })), /too long/);
  assert.equal((say({ text: "line one\n[event] line two\u0007" }) as { queued: boolean }).queued, true);
  assert.ok(world.carAnnouncements.some((a) => a.text === "line one [event] line two"), "one line of words");
  assert.equal(status().delivery, "not-in-car");
  for (const channel of ["operator", "scheduled", "event", "in-car"]) turnCause.delete(channel);
});
