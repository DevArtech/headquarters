// A git worktree per task (apps/outpost/src/worktree.ts), against temp repos in /tmp: the snapshot carries uncommitted and
// untracked work without touching the main tree's index or stash, node_modules come over as links, and merging back
// applies only the task's files, 3-way, all or nothing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import * as wt from "../../outpost/src/worktree.ts";
import { tempDir } from "./helpers.ts";

const root = tempDir();
const saved = { dir: process.env.HQ_WORKTREES_DIR, iso: process.env.HQ_ISOLATE, free: process.env.HQ_WORKTREE_MIN_FREE_GB };
before(() => {
  process.env.HQ_WORKTREES_DIR = path.join(root, "worktrees");
  delete process.env.HQ_ISOLATE;
  process.env.HQ_WORKTREE_MIN_FREE_GB = "0";
});
after(() => {
  for (const [k, v] of [["HQ_WORKTREES_DIR", saved.dir], ["HQ_ISOLATE", saved.iso], ["HQ_WORKTREE_MIN_FREE_GB", saved.free]] as const) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  fs.rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const read = (file: string) => fs.readFileSync(file, "utf8");
let n = 0;

/** A repo with a committed history, then uncommitted, staged and untracked work on top, like the real one. */
function makeRepo() {
  const repo = path.join(root, `repo${++n}`);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  write(path.join(repo, ".gitignore"), "node_modules/\n.env\ndata/\n");
  write(path.join(repo, "apps/a/src/one.ts"), "export const one = 1;\n");
  write(path.join(repo, "docs/guide.md"), "# Guide\n\nline 1\nline 2\nline 3\nline 4\nline 5\nline 6\n");
  write(path.join(repo, "packages/b/index.ts"), "export const b = 'committed';\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  // uncommitted work, by "other agents"
  write(path.join(repo, "apps/a/src/one.ts"), "export const one = 1; // edited, not committed\n");
  write(path.join(repo, "apps/a/src/untracked.ts"), "export const fresh = true;\n");
  write(path.join(repo, "staged.txt"), "staged\n");
  git(repo, "add", "staged.txt");
  // ignored things: .env is copied, data/ is not, node_modules is linked
  write(path.join(repo, ".env"), "SECRET=x\n");
  write(path.join(repo, "data/state.json"), "{}\n");
  write(path.join(repo, "node_modules/.pnpm/lib@1/node_modules/lib/index.js"), "module.exports = 1;\n");
  fs.symlinkSync(".pnpm/lib@1/node_modules/lib", path.join(repo, "node_modules/lib"));
  fs.mkdirSync(path.join(repo, "apps/a/node_modules/@ws"), { recursive: true });
  fs.symlinkSync("../../../../packages/b", path.join(repo, "apps/a/node_modules/@ws/b"));
  return repo;
}

const mainState = (repo: string) => ({
  status: git(repo, "status", "--porcelain", "-uall"),
  index: fs.readFileSync(path.join(repo, ".git/index")).toString("base64"),
  head: git(repo, "rev-parse", "HEAD"),
  stash: git(repo, "stash", "list"),
});

test("the snapshot holds uncommitted, staged and untracked work, and leaves the main index, HEAD and stash alone", async () => {
  const repo = makeRepo();
  const before = mainState(repo);
  const snap = await wt.snapshot(repo);
  assert.deepEqual(mainState(repo), before);
  assert.equal(git(repo, "show", `${snap}:apps/a/src/one.ts`), "export const one = 1; // edited, not committed");
  assert.equal(git(repo, "show", `${snap}:apps/a/src/untracked.ts`), "export const fresh = true;");
  assert.equal(git(repo, "show", `${snap}:staged.txt`), "staged");
  const files = git(repo, "ls-tree", "-r", "--name-only", snap).split("\n");
  assert.ok(!files.some((f) => f.startsWith("data/") || f === ".env" || f.includes("node_modules")), files.join(","));
  assert.equal(git(repo, "rev-parse", `${snap}^`), before.head, "the snapshot's parent is HEAD");
});

test("a task's worktree: outside the repo, on hq/<taskId>, same relative cwd, with .env and linked node_modules", async () => {
  const repo = makeRepo();
  const before = mainState(repo);
  const info = await wt.prepare("t_wt1", path.join(repo, "apps/a"), { fresh: true });
  assert.ok(info);
  assert.equal(info.path, path.join(root, "worktrees", "t_wt1"));
  assert.equal(info.branch, "hq/t_wt1");
  assert.equal(info.cwd, path.join(info.path, "apps/a"));
  assert.equal(git(info.path, "rev-parse", "--abbrev-ref", "HEAD"), "hq/t_wt1");
  assert.equal(read(path.join(info.path, "apps/a/src/one.ts")), "export const one = 1; // edited, not committed\n");
  assert.ok(fs.existsSync(path.join(info.path, "apps/a/src/untracked.ts")));
  assert.equal(read(path.join(info.path, ".env")), "SECRET=x\n");
  assert.ok(!fs.existsSync(path.join(info.path, "data")), "ignored data stays behind");
  // the store is shared; a workspace package resolves to the worktree's own copy, not the main checkout's
  assert.equal(read(path.join(info.path, "node_modules/lib/index.js")), "module.exports = 1;\n");
  assert.equal(fs.realpathSync(path.join(info.path, "apps/a/node_modules/@ws/b")), fs.realpathSync(path.join(info.path, "packages/b")));
  assert.equal(git(info.path, "status", "--porcelain"), "", "the worktree starts clean: node_modules links are not work");
  assert.deepEqual(mainState(repo), before);
});

test("no worktree without a repo, with HQ_ISOLATE=0, or for a cwd in an ignored folder", async () => {
  const plain = path.join(root, "plain");
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(await wt.prepare("t_none1", plain, { fresh: true }), undefined);
  const repo = makeRepo();
  assert.equal(await wt.prepare("t_none2", path.join(repo, "data"), { fresh: true }), undefined);
  process.env.HQ_ISOLATE = "0";
  try {
    assert.equal(await wt.prepare("t_none3", repo, { fresh: true }), undefined);
  } finally {
    delete process.env.HQ_ISOLATE;
  }
});

test("merge back: only the task's files are written; others' edits made meanwhile stay; the worktree goes, the branch stays", async () => {
  const repo = makeRepo();
  const info = (await wt.prepare("t_m1", repo, { fresh: true }))!;
  write(path.join(info.path, "docs/guide.md"), read(path.join(info.path, "docs/guide.md")).replace("line 1", "line 1 (task)"));
  write(path.join(info.path, "docs/new.md"), "new\n");
  fs.rmSync(path.join(info.path, "staged.txt"));
  // meanwhile, in the main tree: another file changes, and another part of the same file
  write(path.join(repo, "apps/a/src/one.ts"), "export const one = 2; // someone else\n");
  write(path.join(repo, "docs/guide.md"), read(path.join(repo, "docs/guide.md")).replace("line 6", "line 6 (other agent)"));
  const indexBefore = fs.readFileSync(path.join(repo, ".git/index"));

  const st = await wt.status("t_m1");
  assert.deepEqual(st.files.map((f) => f.path).sort(), ["docs/guide.md", "docs/new.md", "staged.txt"]);
  assert.equal(st.lines, 4);
  const m = await wt.merge("t_m1");
  assert.ok(m.ok);
  assert.deepEqual([...m.files].sort(), ["docs/guide.md", "docs/new.md", "staged.txt"]);
  const guide = read(path.join(repo, "docs/guide.md"));
  assert.match(guide, /line 1 \(task\)/);
  assert.match(guide, /line 6 \(other agent\)/, "a 3-way merge keeps the other edit to the same file");
  assert.equal(read(path.join(repo, "docs/new.md")), "new\n");
  assert.ok(!fs.existsSync(path.join(repo, "staged.txt")));
  assert.equal(read(path.join(repo, "apps/a/src/one.ts")), "export const one = 2; // someone else\n");
  assert.ok(fs.readFileSync(path.join(repo, ".git/index")).equals(indexBefore), "the main index is untouched");
  assert.ok(!fs.existsSync(info.path), "the worktree is cleaned up");
  assert.equal(git(repo, "rev-parse", "--verify", "refs/heads/hq/t_m1"), st.head, "the branch is kept, at the task's final state");
  assert.ok(fs.existsSync(path.join(repo, "node_modules/lib/index.js")), "the shared node_modules survive the cleanup");
  // asked again (HQ restarted in between): the same answer, nothing written twice
  const again = await wt.merge("t_m1");
  assert.ok(again.ok && again.already);
  assert.deepEqual([...again.files].sort(), ["docs/guide.md", "docs/new.md", "staged.txt"]);
});

test("merge back: a conflict applies nothing, and keeps the worktree and branch", async () => {
  const repo = makeRepo();
  const info = (await wt.prepare("t_c1", repo, { fresh: true }))!;
  write(path.join(info.path, "docs/guide.md"), read(path.join(info.path, "docs/guide.md")).replace("line 3", "line 3 (task)"));
  write(path.join(info.path, "docs/fine.md"), "would merge cleanly\n");
  write(path.join(repo, "docs/guide.md"), read(path.join(repo, "docs/guide.md")).replace("line 3", "line 3 (someone else)"));
  const before = mainState(repo);
  const guideBefore = read(path.join(repo, "docs/guide.md"));
  const m = await wt.merge("t_c1");
  assert.equal(m.ok, false);
  assert.ok(!m.ok && m.conflicts.includes("docs/guide.md") && m.reason.includes("conflict in docs/guide.md"));
  assert.equal(read(path.join(repo, "docs/guide.md")), guideBefore);
  assert.ok(!fs.existsSync(path.join(repo, "docs/fine.md")), "all or nothing: the clean file isn't applied either");
  assert.deepEqual(mainState(repo), before);
  assert.ok(fs.existsSync(info.path), "the worktree stays");
  assert.equal(read(path.join(info.path, "docs/guide.md")).includes("line 3 (task)"), true);
  assert.ok(git(repo, "rev-parse", "--verify", "refs/heads/hq/t_c1"));
});

test("a follow-up after the merge gets a worktree again, at the same path, from the tree as it is now", async () => {
  const repo = makeRepo();
  const info = (await wt.prepare("t_f1", repo, { fresh: true }))!;
  write(path.join(info.path, "docs/a.md"), "a\n");
  assert.ok((await wt.merge("t_f1")).ok);
  const again = (await wt.prepare("t_f1", repo, { fresh: false }))!;
  assert.equal(again.path, info.path);
  assert.equal(read(path.join(again.path, "docs/a.md")), "a\n", "it starts from the merged tree");
  assert.notEqual(again.base, info.base);
  // reused while it is there
  const same = (await wt.prepare("t_f1", repo, { fresh: false }))!;
  assert.equal(same.base, again.base);
});

test("a restart puts the old branch aside rather than losing it", async () => {
  const repo = makeRepo();
  const info = (await wt.prepare("t_r1", repo, { fresh: true }))!;
  write(path.join(info.path, "docs/kept.md"), "work\n");
  await wt.status("t_r1");
  await wt.prepare("t_r1", repo, { fresh: true });
  const branches = git(repo, "branch", "--list", "hq/t_r1*").split("\n").map((b) => b.replace(/^[*+ ]+/, "").trim());
  assert.equal(branches.length, 2, branches.join(","));
  const aside = branches.find((b) => b !== "hq/t_r1")!;
  assert.equal(git(repo, "show", `${aside}:docs/kept.md`), "work");
});

test("remove: the worktree goes, and the branch with it when asked", async () => {
  const repo = makeRepo();
  const info = (await wt.prepare("t_x1", repo, { fresh: true }))!;
  await wt.remove("t_x1", true);
  assert.ok(!fs.existsSync(info.path));
  assert.equal(git(repo, "branch", "--list", "hq/t_x1"), "");
  assert.ok(fs.existsSync(path.join(repo, "node_modules/lib/index.js")));
});
