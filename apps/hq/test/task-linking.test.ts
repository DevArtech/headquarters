// tasks.ts and inferTopic: which earlier task a new one retries or follows up, against small fixtures.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, beforeEach, test } from "node:test";
import { inferTopic, type Task } from "@hq/protocol";
import type { Fleet } from "../src/fleet.ts";
import { Tasks, type NewTask } from "../src/tasks.ts";
import { World } from "../src/world.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir();
const world = new World(dir);
const tasks = new Tasks(world, {} as Fleet); // only create() is used: nothing is dispatched
after(() => {
  world.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => world.tasks.clear());

const HOUR = 3_600_000;
let n = 0;

/** An earlier task, ended `ago` ms ago. */
function earlier(status: Task["status"], fields: Partial<Task> & { ago?: number } = {}): Task {
  const { ago = 60_000, ...rest } = fields;
  const at = Date.now() - ago;
  const t: Task = {
    id: `t_${++n}`, title: "Build the docs site", instruction: "Build the docs site with the static generator", outpostId: "op", harness: "shell", lane: "local",
    status, createdBy: "garth", channelId: "c_1", topic: "docs", parentIds: [], createdAt: at - 60_000, updatedAt: at, events: [], ...rest,
  };
  world.tasks.set(t.id, t);
  return t;
}

const create = (fields: Partial<NewTask> = {}) =>
  tasks.create({ title: "Build the docs site", instruction: "Build the docs site with the static generator", outpostId: "op", harness: "shell", createdBy: "garth", channelId: "c_1", ...fields });

test("retry: a task under the same title as one that just failed hangs off it", () => {
  const failed = earlier("failed", { instruction: "something quite different" });
  assert.deepEqual(create({ instruction: "try another way entirely" }).parentIds, [failed.id]);
});

test("retry: much the same instruction under a new title counts", () => {
  const failed = earlier("failed", { title: "Docs" });
  assert.deepEqual(create({ title: "Docs again", instruction: "Build the docs site with the static generator" }).parentIds, [failed.id]);
});

test("retry: a cancelled task can be retried too, and the title's case doesn't matter", () => {
  const cancelled = earlier("cancelled");
  assert.deepEqual(create({ title: "BUILD THE DOCS SITE" }).parentIds, [cancelled.id]);
});

test("retry: not across channels", () => {
  earlier("failed", { channelId: "c_other" });
  assert.deepEqual(create().parentIds, []);
});

test("retry: not after the three-hour window", () => {
  earlier("failed", { ago: 4 * HOUR });
  assert.deepEqual(create().parentIds, []);
});

test("retry: a failure something has already retried isn't retried again", () => {
  const failed = earlier("failed");
  earlier("running", { title: "An earlier retry", instruction: "unrelated words", parentIds: [failed.id] });
  assert.deepEqual(create().parentIds, []);
});

test("retry: the latest of several failures wins", () => {
  earlier("failed", { ago: 2 * HOUR });
  const latest = earlier("failed", { ago: HOUR });
  assert.deepEqual(create().parentIds, [latest.id]);
});

test("retry: unrelated work isn't one", () => {
  earlier("failed");
  assert.deepEqual(create({ title: "Rotate backups", instruction: "Rotate the nightly database backups on the NAS" }).parentIds, []);
});

test("follow-up: citing a file from a finished task's result links to it", () => {
  const done = earlier("done", { title: "Survey the logs", instruction: "Look through the nginx logs", result: "Wrote the summary to /Users/x/reports/summary.md" });
  assert.deepEqual(create({ title: "Email the findings", instruction: "Send /Users/x/reports/summary.md to the team" }).parentIds, [done.id]);
});

test("follow-up: reading like an earlier task's work links to it", () => {
  const done = earlier("done", { result: "ok" });
  assert.deepEqual(create({ title: "Build the docs site again", instruction: "Build the docs site with the static generator, with search" }).parentIds, [done.id]);
});

test("follow-up: not across channels, nor after a day, nor to unfinished work", () => {
  const result = "Wrote /Users/x/reports/summary.md";
  earlier("done", { channelId: "c_other", result });
  earlier("done", { ago: 25 * HOUR, result });
  earlier("running", { result });
  assert.deepEqual(create({ title: "Email the findings", instruction: "Send /Users/x/reports/summary.md to the team" }).parentIds, []);
});

test("follow-up: a task's result leading G.A.R.T.H. elsewhere isn't guessed at, but a retry still is", () => {
  earlier("done", { result: "ok" });
  assert.deepEqual(create({ fromOperator: false }).parentIds, []);
  const failed = earlier("failed");
  assert.deepEqual(create({ fromOperator: false, title: failed.title }).parentIds, [failed.id]);
});

test("named parents win over any guess, and the first parent lends its topic", () => {
  earlier("failed");
  const named = earlier("done", { title: "Unrelated", instruction: "other things", topic: "Other topic" });
  const t = create({ parentIds: [named.id] });
  assert.deepEqual(t.parentIds, [named.id]);
  assert.equal(t.topic, "Other topic");
});

test("a named topic reuses an existing one whatever its case", () => {
  earlier("done", { title: "Unrelated", instruction: "other things", topic: "Docs Site" });
  assert.equal(create({ title: "New", instruction: "words", topic: "docs site" }).topic, "Docs Site");
});

test("link: a parent must be older, so links can't loop", () => {
  const older = earlier("done", { ago: HOUR });
  const newer = earlier("done", { ago: 0, title: "Newer", createdAt: Date.now() });
  assert.deepEqual(tasks.link(newer.id, [older.id]).parentIds, [older.id]);
  assert.throws(() => tasks.link(older.id, [newer.id]), /not older/);
  assert.deepEqual(tasks.link(newer.id, [], [older.id]).parentIds, []);
});

test("restored tasks from before lineage are filed at boot", () => {
  const legacyDir = tempDir();
  try {
    const w = new World(legacyDir);
    const at = Date.now() - HOUR;
    const base = { outpostId: "op", harness: "shell", lane: "local", createdBy: "garth", channelId: "c_1", events: [] } as const;
    w.tasks.set("t_old", { ...base, id: "t_old", title: "Build the docs site", instruction: "x", status: "failed", createdAt: at, updatedAt: at + 1000 });
    w.tasks.set("t_new", { ...base, id: "t_new", title: "Build the docs site", instruction: "x", status: "done", createdAt: at + 2000, updatedAt: at + 3000 });
    new Tasks(w, {} as Fleet);
    assert.deepEqual(w.tasks.get("t_new")!.parentIds, ["t_old"]);
    assert.deepEqual(w.tasks.get("t_old")!.parentIds, []);
    assert.ok(w.tasks.get("t_old")!.topic);
    w.flush();
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});

test("inferTopic: the most similar earlier task's topic", () => {
  const earlierTasks = [
    { title: "Build the docs site", instruction: "Build the docs site with the static generator", topic: "Docs" },
    { title: "Rotate backups", instruction: "Rotate the nightly database backups", topic: "Backups" },
  ];
  assert.equal(inferTopic({ title: "Rotate the backups again", instruction: "Rotate nightly database backups" }, earlierTasks), "Backups");
});

test("inferTopic: earlier tasks without a topic lend nothing", () => {
  assert.equal(inferTopic({ title: "Rotate backups", instruction: "x" }, [{ title: "Rotate backups", instruction: "x" }]), "Rotate backups");
});

test("inferTopic: with nothing similar, the project folder it runs in", () => {
  assert.equal(inferTopic({ title: "Fix the thing", instruction: "words", cwd: "/Users/x/Documents/headquarters" }, []), "headquarters");
});

test("inferTopic: a generic or shallow folder says nothing, so the title's first words", () => {
  assert.equal(inferTopic({ title: "Check the disk space now please", instruction: "df", cwd: "/Users/x/Documents/src" }, []), "Check disk space");
  assert.equal(inferTopic({ title: "Check the disk space", instruction: "df", cwd: "/tmp" }, []), "Check disk space");
});

test("inferTopic: a title of nothing but stop words is Unsorted", () => {
  assert.equal(inferTopic({ title: "the", instruction: "" }, []), "Unsorted");
});
