// schedules.ts: tick() takes `now`, so firing, catch-up and weekdays are unit tests against a World in a temp dir.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, beforeEach, test } from "node:test";
import type { Schedule } from "@hq/protocol";
import { addSchedule, tick } from "../src/schedules.ts";
import { World } from "../src/world.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir();
const world = new World(dir);
after(() => {
  world.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => world.schedules.clear());

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 2026-11-02 is a Monday; local times, as schedules use. */
const local = (day: number, h = 9, m = 0) => new Date(2026, 10, day, h, m).getTime();

function put(s: Partial<Schedule>): Schedule {
  const full: Schedule = { id: `sch_${world.schedules.size}`, channelId: "general", note: "do the thing", createdAt: local(1), nextAt: 0, ...s };
  world.schedules.set(full.id, full);
  return full;
}

function fired(now: number) {
  const calls: Array<{ channelId: string; text: string; taskId?: string }> = [];
  tick(world, (channelId, text, taskId) => calls.push({ channelId, text, taskId }), now);
  return calls;
}

test("a one-off fires when due, in its channel, then is gone", () => {
  const due = local(2);
  const s = put({ at: due, nextAt: due, channelId: "c_1", note: "remember the milk" });
  assert.deepEqual(fired(due - 1), [], "not before it is due");
  assert.ok(world.schedules.has(s.id));

  const calls = fired(due);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].channelId, "c_1");
  assert.match(calls[0].text, /^remember the milk \(schedule /);
  assert.match(calls[0].text, /one-off, now removed/);
  assert.doesNotMatch(calls[0].text, /LATE/);
  assert.ok(!world.schedules.has(s.id));
  assert.deepEqual(fired(due + HOUR), [], "and never again");
});

test("a recurring schedule fires when due and moves to its next time", () => {
  const due = local(2);
  const s = put({ everyMinutes: 30, nextAt: due });
  assert.equal(fired(due).length, 1);
  assert.equal(s.nextAt, due + 30 * MIN);
  assert.equal(s.lastFiredAt, due);
  assert.deepEqual(fired(due + 29 * MIN), []);
  assert.equal(fired(due + 30 * MIN).length, 1);
});

test("catch-up: an interval schedule fires once after downtime, marked late, and keeps its cadence", () => {
  const due = local(2);
  const s = put({ everyMinutes: 30, nextAt: due });
  const now = due + 5 * HOUR + 10 * MIN; // ten intervals missed

  const calls = fired(now);
  assert.equal(calls.length, 1, "once, not once per missed interval");
  assert.match(calls[0].text, /LATE by 5 h 10 min/);
  assert.equal(s.nextAt, due + 5 * HOUR + 30 * MIN, "the next step of the old cadence after now");
  assert.deepEqual(fired(now), [], "and the catch-up isn't repeated");
});

test("catch-up: a daily schedule fires once after days of downtime", () => {
  const due = local(3);
  const s = put({ dailyAt: "09:00", nextAt: due });
  const now = local(6, 15);
  const calls = fired(now);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /LATE by 3 days 6 h/);
  assert.equal(s.nextAt, local(7));
});

test("catch-up: a missed one-off fires once and is gone", () => {
  const due = local(2);
  const s = put({ at: due, nextAt: due });
  assert.match(fired(due + 2 * DAY)[0].text, /LATE by 2 days/);
  assert.ok(!world.schedules.has(s.id));
});

test("a slightly late schedule isn't called late", () => {
  const due = local(2);
  put({ at: due, nextAt: due });
  assert.doesNotMatch(fired(due + MIN)[0].text, /LATE/);
});

test("weekdaysOnly: Friday's firing moves on to Monday", () => {
  const friday = local(6);
  const s = put({ dailyAt: "09:00", weekdaysOnly: true, nextAt: friday });
  assert.equal(fired(friday).length, 1);
  assert.equal(s.nextAt, local(9));
  assert.equal(new Date(s.nextAt).getDay(), 1);
});

test("weekdaysOnly: a Monday-to-Thursday firing moves to the next day", () => {
  const monday = local(2);
  const s = put({ dailyAt: "09:00", weekdaysOnly: true, nextAt: monday });
  fired(monday);
  assert.equal(s.nextAt, local(3));
});

test("weekdaysOnly: missed over a weekend, it fires once on the weekend's catch-up and resumes Monday", () => {
  const friday = local(6);
  const s = put({ dailyAt: "09:00", weekdaysOnly: true, nextAt: friday });
  assert.equal(fired(local(7, 12)).length, 1, "the catch-up, on Saturday");
  assert.equal(s.nextAt, local(9));
  assert.deepEqual(fired(local(8, 12)), [], "nothing on Sunday");
});

test("without weekdaysOnly a daily schedule runs through the weekend", () => {
  const friday = local(6);
  const s = put({ dailyAt: "09:00", nextAt: friday });
  fired(friday);
  assert.equal(s.nextAt, local(7));
});

test("several due schedules fire soonest first, and one that can't be delivered doesn't stop the rest", () => {
  const due = local(2);
  put({ id: "later", at: due, nextAt: due, note: "second" });
  put({ id: "sooner", at: due - HOUR, nextAt: due - HOUR, note: "first" });
  const notes: string[] = [];
  const quiet = console.error;
  console.error = () => {}; // tick logs the failed delivery
  try {
    tick(world, (_c, text) => {
      notes.push(text.split(" ")[0]);
      if (notes.length === 1) throw new Error("delivery failed");
    }, due);
  } finally {
    console.error = quiet;
  }
  assert.deepEqual(notes, ["first", "second"]);
});

test("a schedule's related task is passed on only while the task exists", () => {
  const due = local(2);
  put({ id: "gone", at: due, nextAt: due, taskId: "t_missing" });
  assert.equal(fired(due)[0].taskId, undefined);
});

test("addSchedule validates what it is given", () => {
  const base = { channelId: "general", note: "x" };
  assert.throws(() => addSchedule(world, { ...base }), /exactly one/);
  assert.throws(() => addSchedule(world, { ...base, inMinutes: 5, everyMinutes: 5 }), /exactly one/);
  assert.throws(() => addSchedule(world, { ...base, everyMinutes: 1 }), /at least 5/);
  assert.throws(() => addSchedule(world, { ...base, dailyAt: "25:00" }), /HH:MM/);
  assert.throws(() => addSchedule(world, { ...base, inMinutes: 5, weekdaysOnly: true }), /weekdaysOnly/);
  assert.throws(() => addSchedule(world, { ...base, at: "2020-01-01T08:00" }), /in the past/);
  assert.throws(() => addSchedule(world, { channelId: "general", note: "  ", inMinutes: 5 }), /note is empty/);
  const s = addSchedule(world, { ...base, dailyAt: "9:05", weekdaysOnly: true });
  assert.equal(s.dailyAt, "09:05");
  assert.ok(![0, 6].includes(new Date(s.nextAt).getDay()), "a weekdays-only schedule starts on a weekday");
});
