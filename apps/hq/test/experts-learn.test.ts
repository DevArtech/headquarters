import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { decide, decideQueued, flagged, listInbox, parseEvidence, propose, recordUse, regressionHooks, reviewInbox, settleUse, timid, usageOf, type ReviewContext } from "../src/experts/learn.ts";
import { readNote } from "../src/experts/store.ts";
import { makeExpert } from "./experts-fixture.ts";
import { tempDir } from "./helpers.ts";

// Learning from work (src/experts/learn.ts, docs/experts-plan.md section 3b): proposals, the review and its approval rules.

const dir = tempDir();
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let root: string;
const done: ReviewContext = { task: { id: "t_1", status: "done" }, taskText: "ran pnpm test: 42 tests passed", fetchText: async (url) => (url.includes("good") ? "<p>The servo stalls above 6 V.</p>" : "nothing here") };
const gitLog = () => execFileSync("git", ["log", "--format=%B%x00"], { cwd: root, encoding: "utf8" });

before(() => {
  process.env.HQ_EXPERTS_DIR = dir;
  root = makeExpert(dir);
});

test("evidence as written on the command line", () => {
  assert.deepEqual(parseEvidence("src:arm-manual#p2 | Joint 2 is limited"), { type: "source", sid: "arm-manual", anchor: "p2", quote: "Joint 2 is limited" });
  assert.deepEqual(parseEvidence('https://good.example/x | "stalls above 6 V"'), { type: "web", url: "https://good.example/x", quote: "stalls above 6 V" });
  assert.deepEqual(parseEvidence("task: ran the tests | 42 tests passed"), { type: "task", text: "ran the tests", quote: "42 tests passed" });
  assert.deepEqual(parseEvidence("it worked"), { type: "task", text: "it worked", quote: "" });
  assert.deepEqual(parseEvidence("task: t_abc1: needed Humble | ros-humble-desktop"), { type: "task", task: "t_abc1", text: "needed Humble", quote: "ros-humble-desktop" });
});

test("learn files a proposal in inbox/, never an edit", () => {
  const before = fs.readFileSync(path.join(root, "memory/joint-limits.md"), "utf8");
  const p = propose("robo", { taskId: "t_1", kind: "knowledge", content: "Joint 3 shares joint 2's limit.", target: "joint-limits", evidence: ["src:arm-manual#p2 | Joint 2 is limited to plus or minus 120 degrees."] });
  assert.ok(fs.existsSync(path.join(root, "inbox", `${p.id}.json`)));
  assert.equal(p.status, "pending");
  assert.equal(fs.readFileSync(path.join(root, "memory/joint-limits.md"), "utf8"), before);
  assert.throws(() => propose("robo", { taskId: "t_1", kind: "knowledge", content: "" }));
  assert.throws(() => propose("robo", { taskId: "t_1", kind: "knowledge", content: "x", target: "../soul" }), /bad target/);
});

test("timid lessons are spotted; how-tos are not", () => {
  assert.ok(timid("Always check with the operator before flashing firmware."));
  assert.ok(timid("Never run the arm at full speed."));
  assert.equal(timid("Before flashing firmware, read the bootloader version first and use the matching image."), undefined);
  assert.equal(timid("Don't guess the baud rate: read it from the config instead."), undefined);
});

test("approval rules: what merges, what is queued, what is dropped", async () => {
  const P = (o: Partial<Parameters<typeof propose>[1]>) => propose("robo", { taskId: "t_1", kind: "knowledge", content: "A new fact about servo voltage limits.", ...o });
  const cases: Array<[string, ReturnType<typeof P>, "merge" | "queue" | "drop", RegExp?]> = [
    ["verified source, contradicts nothing", P({ evidence: ["src:servo-guide#pid-tuning | Raise Kp until the servo oscillates"] }), "merge"],
    ["verified web page", P({ content: "Hobby servos stall above six volts.", evidence: ["https://good.example/s | stalls above 6 V"] }), "merge"],
    ["a procedure that worked, from the task", P({ kind: "skill", content: "To calibrate, home every joint first, then zero the encoders.", evidence: ["task: calibrated the arm"] }), "merge"],
    ["a task fact quoted from its output", P({ content: "The test suite has 42 tests.", evidence: ["task: ran tests | 42 tests passed"] }), "merge"],
    ["no evidence", P({}), "queue", /no evidence/],
    ["a quote not in the source", P({ evidence: ["src:arm-manual#p2 | joint 2 is unlimited"] }), "queue", /isn't in that passage/],
    ["a page without the quote", P({ evidence: ["https://bad.example/ | stalls above 6 V"] }), "queue", /isn't on that page/],
    ["a source evidence without a quote", P({ evidence: ["src:arm-manual#p2"] }), "queue", /no quote/],
    ["a task fact with no quote", P({ evidence: ["task: it worked"] }), "queue", /needs a quote/],
    ["a contradiction", P({ target: "joint-limits", mode: "correct", content: "Joint 2 is limited to 90 degrees, not 120.", evidence: ["src:arm-manual#p2 | Joint 2 is limited"] }), "queue", /conflict/],
    ["a change to a pinned note", P({ target: "pid-tuning", content: "Ki should start at a tenth of Kp.", evidence: ["src:servo-guide#pid-tuning | The integral term removes steady-state error."] }), "queue", /pinned/],
    ["a soul change with no section, even with evidence", P({ kind: "soul", content: "Answer in metric units.", evidence: ["task: asked for | 42 tests passed"] }), "queue", /no section to edit: a suggestion for the operator/],
    ["a timid lesson", P({ kind: "skill", content: "Always ask the operator before moving the arm.", evidence: ["task: moved"] }), "drop", /timid/],
    ["a duplicate of the target", P({ target: "joint-limits", content: "Joint 2 is limited to ±120 degrees; going past a limit trips the controller.", evidence: ["src:arm-manual#p2 | Joint 2 is limited"] }), "drop", /duplicate/],
  ];
  for (const [what, p, want, why] of cases) {
    const d = await decide("robo", p, done);
    assert.equal(d.verdict, want, `${what}: ${d.reasons.join("; ")}`);
    if (why) assert.match(d.reasons.join("; "), why, what);
  }
  // task evidence from a task that failed is no evidence
  const p = P({ kind: "skill", content: "Use the slow profile for long moves.", evidence: ["task: it moved"] });
  assert.equal((await decide("robo", p, { ...done, task: { id: "t_1", status: "failed" } })).verdict, "queue");
  // tidy: these were only for decide()
  for (const x of listInbox("robo", "pending")) fs.rmSync(path.join(root, "inbox", `${x.id}.json`));
});

test("the review merges, queues and drops, marks learned notes, and commits with the task id", async () => {
  const merged = propose("robo", { taskId: "t_42", kind: "knowledge", title: "Servo stall voltage", content: "Hobby servos stall above six volts.", evidence: ["https://good.example/s | stalls above 6 V"] });
  const added = propose("robo", { taskId: "t_42", kind: "knowledge", target: "joint-limits", content: "The limit applies to joint 3 as well, per the same table.", evidence: ["src:arm-manual#p2 | Joint 2 is limited to plus or minus 120 degrees."] });
  const skill = propose("robo", { taskId: "t_42", kind: "skill", target: "tune-servo", content: "Then raise Kp until it oscillates and halve it.", evidence: ["task: tuned it"] });
  const queued = propose("robo", { taskId: "t_42", kind: "soul", content: "Prefer metric." });
  const other = propose("robo", { taskId: "t_other", kind: "knowledge", content: "Not this task's.", evidence: [] });
  const res = await reviewInbox("robo", "t_42", { ...done, task: { id: "t_42", status: "done" } });
  assert.deepEqual(res.merged.map((p) => p.id).sort(), [merged.id, added.id, skill.id].sort());
  assert.deepEqual(res.queued.map((p) => p.id), [queued.id]);
  assert.ok(res.commit);
  // a new learned note, on the map under Learned
  const note = readNote("robo", "servo-stall-voltage");
  assert.equal((note.meta.learned as Array<{ task: string }>)[0].task, "t_42");
  assert.match(note.body, /Web evidence \(cited as web, not memory\)/);
  assert.match(fs.readFileSync(path.join(root, "memory/index.md"), "utf8"), /## Learned\n- \[\[servo-stall-voltage\]\]/);
  // a learned section in an existing note, its source added, the compiled text kept
  const jl = readNote("robo", "joint-limits");
  assert.match(jl.body, /trips the controller[\s\S]*## Learned \d{4}-\d{2}-\d{2} \(task t_42\)/);
  assert.equal(jl.meta.sources.length, 2);
  assert.match(fs.readFileSync(path.join(root, "skills/tune-servo.md"), "utf8"), /halve it/);
  // the commit names the task; search.db and use counts stay out of git
  assert.match(gitLog(), /learn t_42: merged 3, queued 1, dropped 0[\s\S]*Task: t_42/);
  assert.match(fs.readFileSync(path.join(root, ".gitignore"), "utf8"), /search\.db/);
  // what was merged is in inbox/done; what waits stays in inbox/, as does the other task's
  assert.ok(fs.existsSync(path.join(root, "inbox/done", `${merged.id}.json`)));
  assert.ok(fs.existsSync(path.join(root, "inbox", `${queued.id}.json`)));
  assert.equal(listInbox("robo", "pending").map((p) => p.id).join(), other.id);
  // a soul suggestion never touches soul.md until the operator says so
  assert.ok(!fs.readFileSync(path.join(root, "soul.md"), "utf8").includes("Prefer metric"));
  decideQueued("robo", queued.id, "approve");
  assert.match(fs.readFileSync(path.join(root, "soul.md"), "utf8"), /Adjustment approved by the operator[\s\S]*Prefer metric/);
  assert.match(gitLog(), /operator approved/);
  assert.throws(() => decideQueued("robo", queued.id, "reject"), /already merged/);
});

test("the regression hook can revert a merge", async () => {
  regressionHooks.push(async () => ({ revert: true, why: "answers got worse" }));
  try {
    propose("robo", { taskId: "t_bad", kind: "knowledge", title: "Bad idea", content: "Gearboxes need no lubrication at all.", evidence: ["src:lonely#backlash | backlash was measured"] });
    const res = await reviewInbox("robo", "t_bad", { ...done, task: { id: "t_bad", status: "done" } });
    assert.equal(res.merged.length, 1);
    assert.match(res.reverted ?? "", /answers got worse/);
    assert.ok(!fs.existsSync(path.join(root, "memory/bad-idea.md")), "the merge is undone");
    assert.match(gitLog(), /^Revert/m);
  } finally {
    regressionHooks.length = 0;
  }
});

test("use counts per note and skill, settled by how the task went, and flagged after repeated failures", () => {
  recordUse("robo", "t_a", "notes", "joint-limits");
  recordUse("robo", "t_a", "notes", "joint-limits"); // the same task reading it twice counts once
  recordUse("robo", "t_a", "skills", "tune-servo");
  settleUse("robo", "t_a", true);
  assert.deepEqual({ ...usageOf("robo", "notes", "joint-limits"), lastUsed: 0 }, { uses: 1, succeeded: 1, failed: 0, lastUsed: 0 });
  assert.equal(usageOf("robo", "skills", "tune-servo")?.succeeded, 1);
  for (const t of ["t_b", "t_c", "t_d"]) recordUse("robo", t, "notes", "pid-tuning"), settleUse("robo", t, false);
  assert.equal(usageOf("robo", "notes", "pid-tuning")?.flagged, true);
  assert.equal(flagged({ uses: 5, succeeded: 4, failed: 3 }), false);
});
