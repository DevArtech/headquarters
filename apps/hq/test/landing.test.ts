// Landing an isolated task's work (tasks.ts + landing.ts): after its agent finishes, a small change merges back on its own,
// a major one waits for an independent read-only reviewer whose verdict gates the merge, a failed task or a conflict keeps
// its work on its branch, and isolate:false runs in place. The outpost side is the real worktree module on temp repos;
// only the agents are pretend (their events are emitted here).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Task } from "@hq/protocol";
import * as wt from "../../outpost/src/worktree.ts";
import { readOnlyArgs, permissionArgs } from "../../outpost/src/harness/claude.ts";
import type { Fleet } from "../src/fleet.ts";
import { parseVerdict, reviewReason, sensitiveAreas } from "../src/landing.ts";
import { Tasks, type NewTask } from "../src/tasks.ts";
import { World } from "../src/world.ts";
import { tempDir, waitFor } from "./helpers.ts";

const root = tempDir();
const saved = { dir: process.env.HQ_WORKTREES_DIR, free: process.env.HQ_WORKTREE_MIN_FREE_GB, iso: process.env.HQ_ISOLATE };
before(() => {
  process.env.HQ_WORKTREES_DIR = path.join(root, "worktrees");
  process.env.HQ_WORKTREE_MIN_FREE_GB = "0";
  delete process.env.HQ_ISOLATE;
});
const world = new World(path.join(root, "data"));
after(() => {
  world.flush();
  for (const [k, v] of [["HQ_WORKTREES_DIR", saved.dir], ["HQ_WORKTREE_MIN_FREE_GB", saved.free], ["HQ_ISOLATE", saved.iso]] as const) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  fs.rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const read = (file: string) => fs.readFileSync(file, "utf8");

let n = 0;
function makeRepo() {
  const repo = path.join(root, `repo${++n}`);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  write(path.join(repo, "docs/notes.md"), "# Notes\n\nalpha\nbeta\ngamma\n");
  for (let i = 0; i < 10; i++) write(path.join(repo, `src/f${i}.ts`), `export const f${i} = ${i};\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  write(path.join(repo, "src/f0.ts"), "export const f0 = 'uncommitted';\n"); // other agents' work in progress
  return repo;
}

/** What the outposts were asked, and a fleet that answers like an outpost: worktree ops are the real thing. */
const calls: Array<{ op: string; args: Record<string, unknown> }> = [];
let agents = 0;
const fleet = {
  async request(_outpostId: string, op: string, args: Record<string, unknown>) {
    calls.push({ op, args });
    switch (op) {
      case "agent.run": {
        const worktree = args.isolate ? await wt.prepare(String(args.taskId), String(args.cwd), { fresh: true }) : undefined;
        return { agentId: `a_${++agents}`, ...(worktree ? { worktree } : {}) };
      }
      case "worktree.status":
        return wt.status(String(args.taskId));
      case "worktree.merge":
        return wt.merge(String(args.taskId));
      case "worktree.remove":
        return wt.remove(String(args.taskId), !!args.dropBranch);
      case "agent.cancel":
        return { ok: true };
      default:
        throw new Error(`unexpected op ${op}`);
    }
  },
} as unknown as Fleet;
const tasks = new Tasks(world, fleet);

async function start(repo: string, fields: Partial<NewTask> = {}) {
  const t = tasks.create({ title: "Edit the notes", instruction: "Add a line to docs/notes.md", outpostId: "op", harness: "claude", cwd: repo, createdBy: "garth", channelId: "c_1", parentIds: [], ...fields });
  await tasks.dispatch(t);
  return t;
}

/** The task's agent finishes: a result (or error) event, as an outpost would send it. */
function finish(t: Task, type: "result" | "error" = "result", payload = "I did it") {
  world.emit("agent.event", { taskId: t.id, agentId: t.agentId, event: { ts: Date.now(), type, payload } });
}

const ended = (t: Task) => waitFor(`${t.id} to end`, () => (t.status === "done" || t.status === "failed") && !t.landing);
const reviewerOf = (t: Task) => [...world.tasks.values()].find((x) => x.reviewOf === t.id);
const finishedEvents: string[] = [];
world.on("task.finished", (t: Task) => finishedEvents.push(t.id));

test("the review decision: only with the operator's approval (review: true); mission-critical areas are only named", () => {
  const files = (paths: string[], lines = 2) => ({ files: paths.map((p) => ({ path: p, added: lines, removed: 0 })), lines: paths.length * lines });
  // the operator, 2026-11-28: a review only with his approval (review: true), never automatically
  assert.equal(reviewReason(undefined, files(["docs/a.md"])), undefined);
  assert.equal(reviewReason(true, files(["docs/a.md"])), "the operator approved a review");
  assert.equal(reviewReason(undefined, files(["apps/hq/src/auth.ts"])), undefined, "mission-critical code no longer calls for a review by itself");
  assert.equal(reviewReason(false, files(["apps/hq/src/auth.ts"])), undefined);
  assert.deepEqual(sensitiveAreas(files(["docs/research/security-review-auth.md", "apps/hq/src/auth.ts"])), ["auth"]);
  assert.deepEqual(sensitiveAreas(files(["docs/research/security-review-auth.md", "docs/vr.md", "notes/token-plan.md"])), [], "docs never count");
  for (const [p, area] of [
    ["apps/hq/src/credentials.ts", "credentials"],
    ["apps/hq/src/auth.ts", "auth"],
    ["apps/hq/src/token-store.ts", "tokens"],
    ["apps/hq/src/secrets.ts", "secrets"],
    ["apps/hq/src/order-items.ts", "payments"],
    ["apps/hq/src/pilot.ts", "the pilot"],
    ["packages/protocol/src/index.ts", "the protocol"],
    ["scripts/supervise.mjs", "restart and rollback"],
    ["apps/outpost/src/code.ts", "restart and rollback"],
    ["apps/outpost/src/worktree.ts", "the merge code"],
    ["apps/hq/src/landing.ts", "the merge code"],
  ])
    assert.deepEqual(sensitiveAreas(files([p])), [area], p);
  assert.equal(reviewReason(true, { files: [], lines: 0 }), undefined, "nothing changed: nothing to review");
});

test("the reviewer's verdict: its last JSON line, else a plain verdict, else none", () => {
  assert.deepEqual(parseVerdict('Looks fine.\n{"verdict":"pass","findings":[]}'), { pass: true, findings: [] });
  assert.deepEqual(parseVerdict('x\n```\n{"verdict":"fail","findings":["a.ts:3 off by one"]}\n```'), { pass: false, findings: ["a.ts:3 off by one"] });
  assert.deepEqual(parseVerdict('{"verdict":"pass","findings":[]}\nthen\n{"verdict":"fail","findings":["late"]}'), { pass: false, findings: ["late"] });
  assert.deepEqual(parseVerdict("VERDICT: FAIL"), { pass: false, findings: [] });
  assert.equal(parseVerdict("I could not decide"), undefined);
  assert.equal(parseVerdict(undefined), undefined);
});

test("a reviewer's claude run is read-only, whatever CLAUDE_ARGS or the task's extra tools say", () => {
  const before = process.env.CLAUDE_ARGS;
  process.env.CLAUDE_ARGS = "--permission-mode bypassPermissions";
  try {
    const args = permissionArgs(["Bash(rm:*)"], true);
    assert.deepEqual(args, readOnlyArgs());
    assert.equal(args[args.indexOf("--permission-mode") + 1], "default");
    const disallowed = args.slice(args.indexOf("--disallowedTools") + 1);
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) assert.ok(disallowed.includes(tool));
    assert.ok(!args.includes("Bash(rm:*)") && !args.includes("bypassPermissions"));
    assert.ok(!args.some((a) => /^Bash\((curl|git (add|commit|checkout|reset|stash))/.test(a)));
  } finally {
    if (before === undefined) delete process.env.CLAUDE_ARGS;
    else process.env.CLAUDE_ARGS = before;
  }
});

test("a small change: run in a worktree, merged back on success with no review, the worktree cleaned up", async () => {
  const repo = makeRepo();
  const t = await start(repo);
  const run = calls.findLast((c) => c.op === "agent.run")!;
  assert.equal(run.args.isolate, true);
  assert.ok(t.worktree && t.worktree.branch === `hq/${t.id}`);
  const wtNotes = path.join(t.worktree.path, "docs/notes.md");
  write(wtNotes, read(wtNotes) + "delta\n");
  assert.ok(!read(path.join(repo, "docs/notes.md")).includes("delta"), "the main tree is untouched while it runs");
  finish(t);
  await ended(t);
  assert.equal(t.status, "done");
  assert.match(t.result!, /^I did it\n\nMerged back into the main working tree: 1 file\(s\) from branch hq\/t_\w+: docs\/notes\.md\.$/);
  assert.ok(read(path.join(repo, "docs/notes.md")).endsWith("gamma\ndelta\n"));
  assert.equal(read(path.join(repo, "src/f0.ts")), "export const f0 = 'uncommitted';\n", "others' uncommitted work is still there");
  assert.equal(reviewerOf(t), undefined, "no review for a small change");
  assert.ok(!fs.existsSync(t.worktree.path), "the worktree is cleaned up");
  assert.equal(finishedEvents.filter((id) => id === t.id).length, 1, "finished once, after landing");
});

test("a failed task: nothing merged, its work kept on the branch and said so", async () => {
  const repo = makeRepo();
  const t = await start(repo);
  write(path.join(t.worktree!.path, "docs/notes.md"), "half done\n");
  finish(t, "error", "ran out of time");
  await ended(t);
  assert.equal(t.status, "failed");
  assert.match(t.error!, /^ran out of time\n\nChanges kept on branch hq\/t_\w+ \(worktree .+\): the task failed, so its 1 changed file\(s\) were not merged/);
  assert.ok(!read(path.join(repo, "docs/notes.md")).includes("half done"));
  assert.ok(fs.existsSync(t.worktree!.path), "the worktree stays for a look");
});

test("a conflict: nothing applied, the branch kept, and a clear line in the result", async () => {
  const repo = makeRepo();
  const t = await start(repo);
  write(path.join(t.worktree!.path, "docs/notes.md"), "# Notes\n\nalpha (task)\nbeta\ngamma\n");
  write(path.join(t.worktree!.path, "docs/other.md"), "fine\n");
  write(path.join(repo, "docs/notes.md"), "# Notes\n\nalpha (someone else)\nbeta\ngamma\n");
  finish(t);
  await ended(t);
  assert.equal(t.status, "done");
  assert.match(t.result!, /Changes kept on branch hq\/t_\w+ \(worktree .+\): conflict in docs\/notes\.md\. Nothing was applied/);
  assert.equal(read(path.join(repo, "docs/notes.md")), "# Notes\n\nalpha (someone else)\nbeta\ngamma\n");
  assert.ok(!fs.existsSync(path.join(repo, "docs/other.md")));
  assert.ok(fs.existsSync(t.worktree!.path));
});

test("review: an approved review (review: true) waits for a read-only reviewer; a pass merges it", async () => {
  const repo = makeRepo();
  const t = await start(repo, { title: "Rework all the f files", review: true });
  for (let i = 1; i < 9; i++) write(path.join(t.worktree!.path, `src/f${i}.ts`), `export const f${i} = ${i * 10};\n`);
  write(path.join(t.worktree!.path, "src/auth.ts"), "export const auth = 1;\n");
  finish(t);
  const r = await waitFor("a reviewer", () => reviewerOf(t));
  assert.equal(r.title, "Review: Rework all the f files");
  assert.deepEqual(r.parentIds, [t.id]);
  assert.equal(r.readOnly, true);
  assert.equal(r.isolate, false);
  assert.equal(r.cwd, t.worktree!.path);
  assert.match(r.instruction, /only job is to find why the work is wrong or incomplete/);
  assert.match(r.instruction, /Add a line to docs\/notes\.md/);
  assert.match(r.instruction, new RegExp(`git diff ${t.worktree!.base} [0-9a-f]{40}`));
  const run = calls.findLast((c) => c.op === "agent.run" && c.args.taskId === r.id)!;
  assert.equal(run.args.readOnly, true);
  assert.equal(run.args.isolate, undefined, "the reviewer runs in the task's worktree, not one of its own");
  assert.equal(t.status, "running");
  assert.equal(t.landing?.stage, "reviewing");
  assert.equal(read(path.join(repo, "src/f5.ts")), "export const f5 = 5;\n", "not merged before the verdict");
  finish(r, "result", 'Typecheck and tests pass.\n{"verdict":"pass","findings":[]}');
  await ended(t);
  assert.equal(t.status, "done");
  assert.match(t.result!, new RegExp(`Merged back into the main working tree after review \\(passed by ${r.id}\\): 9 file\\(s\\)`));
  assert.equal(read(path.join(repo, "src/f5.ts")), "export const f5 = 50;\n");
  assert.ok(!fs.existsSync(t.worktree!.path));
});

test("no approval, no reviewer: mission-critical code merges straight away and its result names the areas", async () => {
  const repo = makeRepo();
  const t = await start(repo, { title: "Touch auth" });
  write(path.join(t.worktree!.path, "src/auth.ts"), "export const auth = 1;\n");
  finish(t);
  await ended(t);
  assert.equal(t.status, "done");
  assert.equal(reviewerOf(t), undefined, "no reviewer without the operator's approval");
  assert.match(t.result!, /Merged back into the main working tree: 1 file\(s\)/);
  assert.match(t.result!, /It touches auth and was not reviewed: a review runs only with the operator's approval\./);
});

test("review: a fail keeps the work on its branch and fails the task with the findings", async () => {
  const repo = makeRepo();
  const t = await start(repo, { review: true });
  write(path.join(t.worktree!.path, "docs/notes.md"), "# Notes\n\nalpha\n");
  finish(t);
  const r = await waitFor("a reviewer", () => reviewerOf(t));
  finish(r, "result", '{"verdict":"fail","findings":["docs/notes.md: beta and gamma were deleted, not asked for"]}');
  await ended(t);
  assert.equal(t.status, "failed");
  assert.match(t.error!, new RegExp(`^Review failed \\(reviewer task ${r.id}\\):\\n- docs/notes\\.md: beta and gamma were deleted`));
  assert.match(t.error!, /Changes kept on branch hq\/t_\w+ .*: the review failed\. Nothing was applied/);
  assert.equal(t.result, "I did it", "the agent's own summary is kept");
  assert.equal(read(path.join(repo, "docs/notes.md")), "# Notes\n\nalpha\nbeta\ngamma\n");
  assert.ok(fs.existsSync(t.worktree!.path));
});

test("review: a reviewer that fails or gives no verdict never lets the work through", async () => {
  const repo = makeRepo();
  const t = await start(repo, { review: true });
  write(path.join(t.worktree!.path, "docs/notes.md"), "changed\n");
  finish(t);
  const r = await waitFor("a reviewer", () => reviewerOf(t));
  finish(r, "result", "Everything looks great to me!");
  await ended(t);
  assert.equal(t.status, "failed");
  assert.match(t.error!, /gave no verdict, so it was not merged/);
  assert.notEqual(read(path.join(repo, "docs/notes.md")), "changed\n");
});

test("review:false: even a major change merges without review", async () => {
  const repo = makeRepo();
  const t = await start(repo, { review: false });
  for (let i = 1; i < 9; i++) write(path.join(t.worktree!.path, `src/f${i}.ts`), `export const f${i} = -${i};\n`);
  write(path.join(t.worktree!.path, "src/auth.ts"), "export const auth = -1;\n");
  finish(t);
  await ended(t);
  assert.equal(reviewerOf(t), undefined);
  assert.match(t.result!, /Merged back .*: 9 file\(s\)/);
});

test("isolate:false runs in place: no worktree, no merge step, finished at once", async () => {
  const repo = makeRepo();
  const t = await start(repo, { isolate: false });
  const run = calls.findLast((c) => c.op === "agent.run" && c.args.taskId === t.id)!;
  assert.equal(run.args.isolate, undefined);
  assert.equal(t.worktree, undefined);
  assert.equal(t.isolate, false);
  finish(t);
  assert.equal(t.status, "done");
  assert.equal(t.result, "I did it");
  assert.ok(!calls.some((c) => c.op.startsWith("worktree.") && c.args.taskId === t.id));
});

test("no changes: the worktree and its branch are removed and the task finishes as it said", async () => {
  const repo = makeRepo();
  const t = await start(repo);
  finish(t);
  await ended(t);
  assert.equal(t.status, "done");
  assert.match(t.result!, /No files were changed/);
  assert.ok(!fs.existsSync(t.worktree!.path));
  assert.equal(git(repo, "branch", "--list", `hq/${t.id}`), "");
});

test("a shell task is never isolated", async () => {
  const repo = makeRepo();
  const t = await start(repo, { harness: "shell" });
  const run = calls.findLast((c) => c.op === "agent.run" && c.args.taskId === t.id)!;
  assert.equal(run.args.isolate, undefined);
});

test("the reviewer is a different model from the writer: Codex for Claude's work, Claude for anything else, with fallbacks", async () => {
  const { reviewerHarness } = await import("../src/landing.ts");
  const both = new Set(["claude", "codex", "shell"]);
  assert.equal(reviewerHarness("claude", both), "codex");
  assert.equal(reviewerHarness("codex", both), "claude");
  assert.equal(reviewerHarness("shell", both), "claude");
  assert.equal(reviewerHarness("claude", new Set(["claude"])), "claude", "no Codex on the outpost: Claude reviews");
  assert.equal(reviewerHarness("codex", new Set(["codex"])), "codex", "no Claude on the outpost: Codex reviews");
});

test("a read-only Codex run strips anything that loosens its sandbox and adds --sandbox read-only", async () => {
  const { codexArgs } = await import("../../outpost/src/harness/codex.ts");
  assert.deepEqual(codexArgs("--sandbox workspace-write -c sandbox_workspace_write.network_access=true -m gpt-5", false),
    ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "-m", "gpt-5"]);
  assert.deepEqual(codexArgs("--sandbox workspace-write -c sandbox_workspace_write.network_access=true -m gpt-5", true), ["-m", "gpt-5", "--sandbox", "read-only"]);
  assert.deepEqual(codexArgs("--dangerously-bypass-approvals-and-sandbox --full-auto -s danger-full-access", true), ["--sandbox", "read-only"]);
  assert.deepEqual(codexArgs(undefined, true), ["--sandbox", "read-only"]);
});
