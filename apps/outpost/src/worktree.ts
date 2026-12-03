/**
 * A git worktree per task (docs/isolation.md). A claude or codex task whose cwd is inside a git repo runs in a worktree of
 * its own, made from a snapshot of the repo's CURRENT working tree (uncommitted and untracked files included), on branch
 * hq/<taskId>, in a folder outside the repo. When it ends, HQ asks for its changes (status) and, if they may land, for
 * them to be applied back to the main tree (merge): a 3-way merge per changed file, all or nothing.
 *
 * Never touched in the main checkout: its index, its HEAD, its branches and the stash list. The snapshot is built in a
 * temp index file; merging writes only the files the task changed, and only when every one of them merges cleanly.
 *
 * State lives beside the worktrees (<root>/<taskId>.json), so a follow-up after a restart finds its worktree again and a
 * merge asked for twice (HQ restarted in between) answers the same.
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface WorktreeRecord {
  taskId: string;
  repo: string; // the main checkout's top level
  path: string; // the worktree's top level
  branch: string; // hq/<taskId>
  base: string; // the snapshot commit the task started from
  relCwd: string; // the task's cwd, relative to the top level ("" for the top)
  state: "active" | "merged";
  createdAt: number;
  head?: string; // the task's final state, once recorded (status)
  merged?: { files: string[]; at: number };
}

export interface WorktreeInfo {
  branch: string;
  path: string;
  base: string;
  cwd: string; // where the harness runs: the worktree plus the task's relative cwd
}

export interface ChangedFile {
  path: string;
  added: number; // lines; 0 for a binary file
  removed: number;
  binary?: boolean;
}

export interface WorktreeStatus {
  branch: string;
  path: string;
  base: string;
  head: string;
  files: ChangedFile[];
  lines: number; // added + removed, over every file
  merged?: string[]; // set once merged
}

export type MergeResult =
  | { ok: true; branch: string; files: string[]; already?: boolean }
  | { ok: false; branch: string; path: string; conflicts: string[]; reason: string };

/** Where worktrees go: HQ_WORKTREES_DIR, else ~/.local/share/hq-worktrees. */
export function worktreesRoot() {
  return process.env.HQ_WORKTREES_DIR || path.join(os.homedir(), ".local", "share", "hq-worktrees");
}

/** HQ_ISOLATE=0 turns isolation off on this outpost (tasks then run in place, as before it existed). */
export function isolationEnabled() {
  return process.env.HQ_ISOLATE !== "0";
}

/** Below this much free disk (HQ_WORKTREE_MIN_FREE_GB, default 5) a worktree is refused: a full disk has crashed WSL before. */
function minFreeBytes() {
  const gb = Number(process.env.HQ_WORKTREE_MIN_FREE_GB);
  return (Number.isFinite(gb) && gb >= 0 ? gb : 5) * 1024 ** 3;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const NOT_OURS = ":(exclude,glob)**/node_modules"; // the worktree's node_modules are links to the main checkout's, never content
const IDENTITY = { GIT_AUTHOR_NAME: "HQ", GIT_AUTHOR_EMAIL: "hq@localhost", GIT_COMMITTER_NAME: "HQ", GIT_COMMITTER_EMAIL: "hq@localhost" };

function gitEnv(extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...IDENTITY, GIT_TERMINAL_PROMPT: "0", ...extra };
  // a variable left over from a hook or a parent git would point every command here at the wrong repo or index
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_PREFIX"]) if (!(k in extra)) delete env[k];
  return env;
}

function git(cwd: string, args: string[], extra?: Record<string, string>): Promise<string> {
  return gitBuf(cwd, args, extra).then((b) => b.toString("utf8"));
}

function gitBuf(cwd: string, args: string[], extra?: Record<string, string>): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    execFile("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnv(extra), maxBuffer: 256 * 1024 * 1024, encoding: "buffer" }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args.slice(0, 3).join(" ")} failed: ${(stderr.toString() || err.message).trim().slice(-600)}`));
      else resolve(stdout);
    }),
  );
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

/** Runs one at a time per repo: git's own locks would otherwise make two tasks starting together fail. */
const chains = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  chains.set(key, next);
  return next;
}

function recordFile(taskId: string) {
  return path.join(worktreesRoot(), `${taskId}.json`);
}

export async function loadRecord(taskId: string): Promise<WorktreeRecord | undefined> {
  if (!ID.test(taskId)) return undefined;
  try {
    return JSON.parse(await fs.readFile(recordFile(taskId), "utf8")) as WorktreeRecord;
  } catch {
    return undefined;
  }
}

async function saveRecord(rec: WorktreeRecord) {
  await fs.mkdir(worktreesRoot(), { recursive: true });
  const file = recordFile(rec.taskId);
  await fs.writeFile(file + ".tmp", JSON.stringify(rec, null, 2));
  await fs.rename(file + ".tmp", file);
}

const info = (rec: WorktreeRecord): WorktreeInfo => ({ branch: rec.branch, path: rec.path, base: rec.base, cwd: path.join(rec.path, rec.relCwd) });

/**
 * The repo a cwd is in, if a worktree makes sense for it: not when there is none, not for a home directory or / that
 * happens to be a repo, not inside another task's worktree, and not in an ignored folder (nothing of it would be there).
 */
export async function repoFor(cwd: string): Promise<{ top: string; relCwd: string } | undefined> {
  let real: string;
  try {
    real = await fs.realpath(cwd);
  } catch {
    return undefined; // a missing cwd: the harness reports that as it always has
  }
  let top: string;
  try {
    top = (await git(real, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return undefined;
  }
  if (!top) return undefined;
  const home = await fs.realpath(os.homedir()).catch(() => os.homedir());
  const root = await fs.realpath(worktreesRoot()).catch(() => worktreesRoot());
  if (top === "/" || top === home || top === root || top.startsWith(root + path.sep)) return undefined;
  const relCwd = path.relative(top, real);
  if (relCwd) {
    const ignored = await git(top, ["check-ignore", "-q", "--", relCwd]).then(() => true, () => false);
    if (ignored) return undefined;
  }
  return { top, relCwd };
}

/**
 * A commit holding the repo's working tree as it is now: tracked files with their uncommitted changes, plus untracked
 * files that aren't ignored. Built in a copy of the index, so the real index, HEAD and stash list are left alone.
 */
export async function snapshot(top: string, message = "HQ snapshot"): Promise<string> {
  const tmp = path.join(os.tmpdir(), `hq-snap-${crypto.randomBytes(6).toString("hex")}.idx`);
  try {
    const realIndex = path.resolve(top, (await git(top, ["rev-parse", "--git-path", "index"])).trim());
    // a copy keeps the stat cache, so only changed files are hashed; git replaces its index by rename, so the copy is whole
    await fs.copyFile(realIndex, tmp).catch(() => {});
    const env = { GIT_INDEX_FILE: tmp };
    await git(top, ["add", "-A", "--", ".", NOT_OURS], env);
    const tree = (await git(top, ["write-tree"], env)).trim();
    const head = (await git(top, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]).catch(() => "")).trim();
    return (await git(top, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message])).trim();
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** Ignored paths under the repo, folders collapsed (node_modules/ is one line). */
async function ignoredPaths(top: string): Promise<string[]> {
  const out = await git(top, ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"]).catch(() => "");
  return out.split("\0").filter(Boolean);
}

/**
 * The worktree's node_modules, without an install: a real folder per node_modules in the main checkout whose entries are
 * copies of its symlinks (pnpm's links are relative, so a workspace package resolves to the worktree's own copy) and
 * absolute links for everything else (the .pnpm store and any real package folder are shared, read as they are).
 */
async function mirrorModules(src: string, dst: string) {
  await fs.mkdir(dst, { recursive: true });
  for (const e of await fs.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (await exists(d)) continue;
    if (e.isSymbolicLink()) await fs.symlink(await fs.readlink(s), d);
    else if (e.isFile()) await fs.copyFile(s, d);
    else if (e.isDirectory()) {
      if (e.name === ".bin" || e.name.startsWith("@")) await mirrorModules(s, d);
      else await fs.symlink(s, d);
    }
  }
}

/** node_modules and .env files: what a task needs from the main checkout that git doesn't carry. */
async function bringOver(top: string, wt: string) {
  for (const rel of await ignoredPaths(top)) {
    const clean = rel.replace(/\/$/, "");
    const name = path.basename(clean);
    // only beside something the snapshot has (a package that was deleted gets no modules)
    if (!(await exists(path.join(wt, path.dirname(clean))))) continue;
    if (name === "node_modules" && rel.endsWith("/") && !clean.includes("node_modules/")) await mirrorModules(path.join(top, clean), path.join(wt, clean));
    else if (/^\.env(\..+)?$/.test(name) && !rel.endsWith("/")) await fs.copyFile(path.join(top, clean), path.join(wt, clean)).catch(() => {});
  }
}

async function freeBytes(dir: string): Promise<number> {
  let p = dir;
  for (;;) {
    try {
      const s = await fs.statfs(p);
      return s.bavail * s.bsize;
    } catch {
      const up = path.dirname(p);
      if (up === p) return Infinity;
      p = up;
    }
  }
}

async function branchExists(top: string, branch: string) {
  return git(top, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`]).then(() => true, () => false);
}

/** Take a worktree away: its node_modules links first (never followed), then git's own record of it. */
async function dropWorktree(top: string, wt: string) {
  if (await exists(wt)) {
    for (const rel of await ignoredPaths(wt).catch(() => [] as string[])) if (rel.endsWith("node_modules/")) await fs.rm(path.join(wt, rel), { recursive: true, force: true });
    await git(top, ["worktree", "remove", "--force", wt]).catch(() => {});
    await fs.rm(wt, { recursive: true, force: true });
  }
  await git(top, ["worktree", "prune"]).catch(() => {});
}

/**
 * The worktree a task runs in, or undefined to run in place (no repo at its cwd, or isolation is off here).
 * fresh: a new run of the task (agent.run): any worktree it had is put aside, its branch kept as hq/<id>-<time>.
 * Otherwise (a follow-up) the task's worktree is reused, or made again from the current tree if it was merged.
 */
export async function prepare(taskId: string, cwd: string, opts: { fresh: boolean }): Promise<WorktreeInfo | undefined> {
  if (!isolationEnabled() || !ID.test(taskId)) return undefined;
  const prev = await loadRecord(taskId);
  if (!opts.fresh && prev?.state === "active" && (await exists(prev.path))) return info(prev);
  const found = prev && !opts.fresh ? { top: prev.repo, relCwd: prev.relCwd } : await repoFor(cwd);
  if (!found) return undefined;
  const { top, relCwd } = found;
  const root = worktreesRoot();
  await fs.mkdir(root, { recursive: true });
  const free = await freeBytes(root);
  if (free < minFreeBytes())
    throw new Error(`not enough free disk for the task's worktree in ${root}: ${(free / 1024 ** 3).toFixed(1)} GB free, ${(minFreeBytes() / 1024 ** 3).toFixed(0)} GB needed. Free some space, or dispatch with isolate: false`);
  return serial(top, async () => {
    const wt = path.join(root, taskId);
    const branch = `hq/${taskId}`;
    if (prev) await dropWorktree(prev.repo, prev.path);
    else if (await exists(wt)) await dropWorktree(top, wt);
    // a branch is never lost: put aside as hq/<id>-<time> (merged or not, it is the record of that run)
    if (await branchExists(top, branch)) await git(top, ["branch", "-m", branch, `${branch}-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.(\d+).*/, "$1")}`]);
    const base = await snapshot(top, `HQ snapshot for task ${taskId}`);
    await git(top, ["worktree", "add", "-b", branch, wt, base]);
    await bringOver(top, wt);
    const rec: WorktreeRecord = { taskId, repo: top, path: wt, branch, base, relCwd, state: "active", createdAt: Date.now() };
    await fs.mkdir(path.join(wt, relCwd), { recursive: true });
    await saveRecord(rec);
    return info(rec);
  });
}

function parseNumstat(out: string): ChangedFile[] {
  // -z: "added\tremoved\tpath\0" (no renames, so one path each)
  return out
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [a, r, ...p] = line.split("\t");
      const binary = a === "-";
      return { path: p.join("\t"), added: binary ? 0 : Number(a), removed: binary ? 0 : Number(r), ...(binary ? { binary } : {}) };
    });
}

/** Record the task's worktree as it is now on its branch, and say what changed since its snapshot. */
export async function status(taskId: string): Promise<WorktreeStatus> {
  const rec = await loadRecord(taskId);
  if (!rec) throw new Error(`task ${taskId} has no worktree on this outpost`);
  return serial(rec.repo, async () => {
    let head = rec.head ?? rec.base;
    if (rec.state === "active" && (await exists(rec.path))) {
      const wt = rec.path;
      await git(wt, ["add", "-A", "--", ".", NOT_OURS]);
      const tree = (await git(wt, ["write-tree"])).trim();
      const current = (await git(wt, ["rev-parse", "HEAD"])).trim();
      head = current;
      if (tree !== (await git(wt, ["rev-parse", "HEAD^{tree}"])).trim()) {
        head = (await git(wt, ["commit-tree", tree, "-p", current, "-m", `HQ: the work of task ${taskId}`])).trim();
        await git(wt, ["update-ref", "-m", "HQ: task work", "HEAD", head, current]);
      }
      // the agent may have moved HEAD to another branch: the task's branch is what it ended with either way
      await git(wt, ["update-ref", `refs/heads/${rec.branch}`, head]);
      rec.head = head;
      await saveRecord(rec);
    }
    const files = parseNumstat(await git(rec.repo, ["diff", "--numstat", "-z", "--no-renames", rec.base, head, "--", ".", NOT_OURS]));
    return {
      branch: rec.branch,
      path: rec.path,
      base: rec.base,
      head,
      files,
      lines: files.reduce((n, f) => n + f.added + f.removed, 0),
      ...(rec.merged ? { merged: rec.merged.files } : {}),
    };
  });
}

interface RawChange {
  path: string;
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: string;
}

function parseRaw(out: string): RawChange[] {
  // -z: ":oldmode newmode oldsha newsha status\0path\0"
  const parts = out.split("\0");
  const changes: RawChange[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    if (!meta.startsWith(":")) break;
    const [oldMode, newMode, oldSha, newSha, status] = meta.slice(1).split(" ");
    changes.push({ path: parts[i + 1], oldMode, newMode, oldSha, newSha, status });
  }
  return changes;
}

const ZERO = /^0+$/;

/** What is at a path in the main tree: a file's bytes, a symlink's target, or nothing. */
async function current(file: string): Promise<{ kind: "none" } | { kind: "file"; data: Buffer; exec: boolean } | { kind: "link"; target: string } | { kind: "other" }> {
  try {
    const st = await fs.lstat(file);
    if (st.isSymbolicLink()) return { kind: "link", target: await fs.readlink(file) };
    if (st.isFile()) return { kind: "file", data: await fs.readFile(file), exec: (st.mode & 0o111) !== 0 };
    return { kind: "other" };
  } catch {
    return { kind: "none" };
  }
}

type Planned = { path: string; write?: { data: Buffer; mode: string }; link?: string; remove?: boolean };

async function mergeFile(ours: Buffer, base: Buffer, theirs: Buffer): Promise<Buffer | undefined> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hq-merge-"));
  try {
    const [o, b, t] = ["ours", "base", "theirs"].map((n) => path.join(dir, n));
    await Promise.all([fs.writeFile(o, ours), fs.writeFile(b, base), fs.writeFile(t, theirs)]);
    return await new Promise((resolve) =>
      execFile("git", ["merge-file", "-p", "-q", o, b, t], { env: gitEnv(), encoding: "buffer", maxBuffer: 256 * 1024 * 1024 }, (err, stdout) => resolve(err ? undefined : stdout)),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Apply the task's changes (snapshot → final state) to the main tree, touching only the files it changed. Each file is
 * merged 3-way against what the main tree holds now (others may have edited it meanwhile). Any conflict: nothing is
 * written, the worktree and branch stay. Success: the files are written, the worktree is removed and the branch kept.
 */
export async function merge(taskId: string): Promise<MergeResult> {
  const rec = await loadRecord(taskId);
  if (!rec) throw new Error(`task ${taskId} has no worktree on this outpost`);
  if (rec.state === "merged") return { ok: true, branch: rec.branch, files: rec.merged?.files ?? [], already: true };
  const head = rec.head ?? (await status(taskId)).head;
  return serial(rec.repo, async () => {
    const top = rec.repo;
    const changes = parseRaw(await git(top, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", rec.base, head, "--", ".", NOT_OURS]));
    const blob = (sha: string) => gitBuf(top, ["cat-file", "blob", sha]);
    const plan: Planned[] = [];
    const conflicts: string[] = [];
    for (const c of changes) {
      const abs = path.join(top, c.path);
      const ours = await current(abs);
      const baseGone = ZERO.test(c.oldSha);
      const theirsGone = ZERO.test(c.newSha);
      const isLink = (mode: string) => mode === "120000";
      if (c.oldMode === "160000" || c.newMode === "160000") {
        conflicts.push(`${c.path} (a submodule)`);
        continue;
      }
      // what the task wants there, and what was there when it started
      const want = theirsGone ? undefined : await blob(c.newSha);
      const had = baseGone ? undefined : await blob(c.oldSha);
      const same = (o: typeof ours, data: Buffer | undefined, mode: string) =>
        data === undefined ? o.kind === "none" : isLink(mode) ? o.kind === "link" && o.target === data.toString() : o.kind === "file" && o.data.equals(data);
      if (same(ours, want, c.newMode)) {
        // already so (someone made the same change): nothing to write, but it is the task's file all the same
        if (ours.kind === "file" && !isLink(c.newMode) && ours.exec !== (c.newMode === "100755")) plan.push({ path: c.path, write: { data: ours.data, mode: c.newMode } });
        else plan.push({ path: c.path });
        continue;
      }
      if (same(ours, had, c.oldMode)) {
        if (want === undefined) plan.push({ path: c.path, remove: true });
        else if (isLink(c.newMode)) plan.push({ path: c.path, link: want.toString() });
        else plan.push({ path: c.path, write: { data: want, mode: c.newMode } });
        continue;
      }
      // both sides changed it: merge text when all three are files
      if (ours.kind === "file" && had && want && !isLink(c.oldMode) && !isLink(c.newMode)) {
        const merged = await mergeFile(ours.data, had, want);
        if (merged) {
          plan.push({ path: c.path, write: { data: merged, mode: c.oldMode !== c.newMode ? c.newMode : ours.exec ? "100755" : "100644" } });
          continue;
        }
      }
      conflicts.push(c.path);
    }
    if (conflicts.length) return { ok: false, branch: rec.branch, path: rec.path, conflicts, reason: `conflict in ${conflicts.join(", ")}` };
    // everything merges: write it all, in one go (HQ's supervisor sees one burst of changes and restarts once)
    for (const p of plan) {
      const abs = path.join(top, p.path);
      if (p.remove) await fs.rm(abs, { force: true });
      else if (p.link !== undefined) {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.rm(abs, { force: true });
        await fs.symlink(p.link, abs);
      } else if (p.write) {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        const st = await fs.lstat(abs).catch(() => undefined);
        if (st?.isSymbolicLink()) await fs.rm(abs);
        await fs.writeFile(abs, p.write.data);
        await fs.chmod(abs, p.write.mode === "100755" ? 0o755 : 0o644);
      }
    }
    const files = plan.map((p) => p.path);
    rec.state = "merged";
    rec.head = head;
    rec.merged = { files, at: Date.now() };
    await saveRecord(rec);
    await dropWorktree(top, rec.path);
    return { ok: true, branch: rec.branch, files };
  });
}

/** Take a task's worktree away. dropBranch: its branch too (it held nothing worth keeping). */
export async function remove(taskId: string, dropBranch = false): Promise<{ ok: true }> {
  const rec = await loadRecord(taskId);
  if (!rec) return { ok: true };
  await serial(rec.repo, async () => {
    await dropWorktree(rec.repo, rec.path);
    if (dropBranch) await git(rec.repo, ["branch", "-D", rec.branch]).catch(() => {});
    await fs.rm(recordFile(taskId), { force: true });
  });
  return { ok: true };
}
