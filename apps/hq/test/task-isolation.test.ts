// End to end over the real wire: a real HQ and a real outpost with isolation on, the stub claude editing a file in a temp
// repo. The task runs in its own worktree, the main tree is untouched until the merge, the merge applies only that file,
// a small change gets no review, and the worktree is cleaned up. A review:true task gets a read-only reviewer in the
// task's worktree, linked under it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Sandbox, waitFor, type Proc } from "./helpers.ts";

const sb = new Sandbox();
let hq: Proc;
let outpost: Proc;
let outpostId: string;
const worktrees = path.join(sb.root, "worktrees");
const repo = path.join(sb.work, "repo");
const porcelain = () => execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean).sort();
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim();

before(async () => {
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "docs/note.md"), "# Note\n");
  fs.writeFileSync(path.join(repo, "docs/other.md"), "other\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  fs.writeFileSync(path.join(repo, "docs/other.md"), "other, uncommitted\n"); // someone else's work in progress
  hq = await sb.startHq();
  ({ proc: outpost, id: outpostId } = await sb.startOutpost({ HQ_ISOLATE: "1", HQ_WORKTREES_DIR: worktrees, HQ_WORKTREE_MIN_FREE_GB: "0" }));
});
after(() => sb.dispose());

const logs = () => `HQ:\n${hq.logs()}\nOUTPOST:\n${outpost.logs()}`;
const runs = () => (fs.existsSync(sb.runsFile) ? fs.readFileSync(sb.runsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; cwd: string }) : []);

async function claudeTask(title: string, instruction: string, extra: Record<string, unknown> = {}) {
  const r = await sb.api("/api/tasks", { json: { title, instruction, outpostId, harness: "claude", cwd: path.join(repo, "docs"), ...extra } });
  if (!r.ok) throw new Error(`/api/tasks answered ${r.status}: ${await r.text()}`);
  return (await r.json()) as Record<string, any>;
}

test("a small claude task runs in its worktree and its one file merges back, without review", async () => {
  const before = porcelain();
  const t = await claudeTask("Edit the note", "STUB-EDIT note.md a line from the task");
  assert.equal(t.worktree?.branch, `hq/${t.id}`);
  assert.equal(t.worktree?.path, path.join(worktrees, t.id));
  const done = await waitFor("the task to land", async () => {
    const x = await sb.task(t.id);
    return x && (x.status === "done" || x.status === "failed") && !x.landing && x;
  }, { logs, timeout: 30_000 });
  // it ran in the worktree, at the same relative cwd
  const run = runs().find((r) => r.argv.some((a) => a.includes("STUB-EDIT note.md")))!;
  assert.equal(run.cwd, path.join(worktrees, t.id, "docs")); // (gone by now, so compared as written)
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.match(done.result, new RegExp(`Merged back into the main working tree: 1 file\\(s\\) from branch hq/${t.id}: docs/note\\.md\\.`));
  assert.equal(fs.readFileSync(path.join(repo, "docs/note.md"), "utf8"), "# Note\na line from the task\n");
  assert.equal(fs.readFileSync(path.join(repo, "docs/other.md"), "utf8"), "other, uncommitted\n");
  assert.deepEqual(before, [" M docs/other.md"]);
  assert.deepEqual(porcelain(), [" M docs/note.md", " M docs/other.md"], "only that file changed in the main tree");
  assert.ok(!(await sb.state()).tasks.some((x: { reviewOf?: string }) => x.reviewOf === t.id), "no review for a small change");
  assert.ok(!fs.existsSync(path.join(worktrees, t.id)), "the worktree is cleaned up");
  assert.equal(git("rev-parse", "--abbrev-ref", "HEAD"), "main", "the main checkout stays on its branch");
});

test("review:true: a different model reviews (Codex for Claude's work), read-only in the worktree, and a failed review keeps the work back", async () => {
  const t = await claudeTask("Edit the other note", "STUB-EDIT other.md reviewed line", { review: true });
  const reviewer = await waitFor("a reviewer task", async () => (await sb.state()).tasks.find((x: { reviewOf?: string }) => x.reviewOf === t.id), { logs });
  assert.equal(reviewer.title, "Review: Edit the other note");
  assert.deepEqual(reviewer.parentIds, [t.id]);
  assert.equal(reviewer.harness, "codex", "Claude wrote it, so Codex reviews");
  assert.equal(reviewer.readOnly, true);
  assert.equal(fs.realpathSync(reviewer.cwd), fs.realpathSync(path.join(worktrees, t.id)));
  const done = await waitFor("the task to land", async () => {
    const x = await sb.task(t.id);
    return x && (x.status === "done" || x.status === "failed") && !x.landing && x;
  }, { logs, timeout: 30_000 });
  // the stub codex exits 1, so the review fails: never merged
  assert.equal(done.status, "failed");
  assert.match(done.error, /the review \(t_\w+\) failed.*so it was not merged/s);
  assert.equal(fs.readFileSync(path.join(repo, "docs/other.md"), "utf8"), "other, uncommitted\n");
  assert.ok(fs.existsSync(path.join(worktrees, t.id)), "kept for a look");
});

test("isolate:false edits the live tree directly", async () => {
  const t = await claudeTask("Edit in place", "STUB-EDIT note.md in place", { isolate: false });
  assert.equal(t.worktree, undefined);
  await waitFor("the task to finish", async () => (await sb.task(t.id))?.status === "done", { logs });
  assert.match(fs.readFileSync(path.join(repo, "docs/note.md"), "utf8"), /in place\n$/);
  const run = runs().find((r) => r.argv.some((a) => a.includes("STUB-EDIT note.md in place")))!;
  assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(path.join(repo, "docs")));
});
