// The dependency guard for task worktrees (apps/outpost/src/pnpm-guard.ts): the pnpm, npm and npx wrappers refuse what
// changes dependencies and pass the rest to the real binary (a fake one here), and only a process whose cwd is in a
// worktree gets them on PATH. Temp folders only; the temp repo stages named files, never `git add -A`.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { lineProcess } from "../../outpost/src/harness/proc.ts";
import * as guard from "../../outpost/src/pnpm-guard.ts";
import * as wt from "../../outpost/src/worktree.ts";
import { tempDir } from "./helpers.ts";

const root = tempDir();
const realBin = path.join(root, "realbin");
const calls = path.join(root, "calls.log");
const saved = { dir: process.env.HQ_WORKTREES_DIR, iso: process.env.HQ_ISOLATE, free: process.env.HQ_WORKTREE_MIN_FREE_GB };
let dir: string;

before(() => {
  process.env.HQ_WORKTREES_DIR = path.join(root, "worktrees");
  delete process.env.HQ_ISOLATE;
  process.env.HQ_WORKTREE_MIN_FREE_GB = "0";
  // fake "real" binaries: print and log their name and arguments, one per line
  fs.mkdirSync(realBin);
  for (const n of ["pnpm", "npm", "npx"])
    fs.writeFileSync(path.join(realBin, n), `#!/bin/sh\necho "REAL ${n}" >> '${calls}'\necho "REAL ${n}"\nfor a in "$@"; do echo "[$a]"; done\n[ "$1" = fail ] && exit 7\nexit 0\n`, { mode: 0o755 });
  const d = guard.ensureGuard();
  assert.ok(d);
  dir = d;
});
after(() => {
  for (const [k, v] of [["HQ_WORKTREES_DIR", saved.dir], ["HQ_ISOLATE", saved.iso], ["HQ_WORKTREE_MIN_FREE_GB", saved.free]] as const) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  fs.rmSync(root, { recursive: true, force: true });
});

function run(tool: string, ...args: string[]) {
  fs.rmSync(calls, { force: true });
  const r = spawnSync(path.join(dir, tool), args, { cwd: root, encoding: "utf8", env: { PATH: [dir, realBin, "/usr/bin", "/bin"].join(":") } });
  return { code: r.status, out: r.stdout, err: r.stderr, ran: fs.existsSync(calls) };
}

const refused: string[][] = [
  ["pnpm", "install"], ["pnpm", "i"], ["pnpm", "add", "left-pad"], ["pnpm", "-r", "install"], ["pnpm", "--filter", "x", "add", "y"],
  ["pnpm", "--filter=x", "add", "y"], ["pnpm", "-F", "x", "remove", "y"], ["pnpm", "-C", "dir", "install"], ["pnpm", "--dir", "dir", "i"],
  ["pnpm", "-w", "add", "-D", "y"], ["pnpm", "install", "--frozen-lockfile"], ["pnpm", "rm", "y"], ["pnpm", "uninstall", "y"], ["pnpm", "un", "y"],
  ["pnpm", "update"], ["pnpm", "up", "-L"], ["pnpm", "upgrade"], ["pnpm", "prune"], ["pnpm", "dedupe"], ["pnpm", "link", "../x"],
  ["pnpm", "unlink"], ["pnpm", "import"], ["pnpm", "rebuild"], ["pnpm", "fetch"], ["pnpm", "-r", "--filter", "x", "update"],
  ["pnpm", "dlx", "pnpm", "install"], ["npm", "install"], ["npm", "i", "x"], ["npm", "ci"], ["npm", "-w", "a", "install", "x"], ["npm", "uninstall", "x"],
  ["npm", "exec", "pnpm", "add", "x"], ["npx", "pnpm", "install"], ["npx", "-y", "pnpm@10", "-r", "add", "x"], ["npx", "npm", "install"],
];
for (const [tool, ...args] of refused)
  test(`refuses: ${tool} ${args.join(" ")}`, () => {
    const r = run(tool, ...args);
    assert.equal(r.code, 1);
    assert.match(r.err, /is refused in an HQ task worktree/);
    assert.match(r.err, /the install happens in the main checkout after the merge/);
    assert.equal(r.ran, false, "the real binary must not run");
  });

const passed: string[][] = [
  ["pnpm", "-r", "typecheck"], ["pnpm", "test"], ["pnpm", "exec", "tsc"], ["pnpm", "run", "build"], ["pnpm", "--version"], ["pnpm"],
  ["pnpm", "--filter", "@hq/hq", "test"], ["pnpm", "-C", "apps/hq", "run", "build"], ["pnpm", "run", "install"], ["pnpm", "exec", "tsx", "add.ts"],
  ["pnpm", "list"], ["pnpm", "why", "zod"], ["pnpm", "run", "a b", "--flag='x y'"], ["npm", "run", "build"], ["npm", "--version"], ["npx", "tsc", "-p", "."],
];
for (const [tool, ...args] of passed)
  test(`passes through unchanged: ${tool} ${args.join(" ")}`, () => {
    const r = run(tool, ...args);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, [`REAL ${tool}`, ...args.map((a) => `[${a}]`), ""].join("\n"));
    assert.equal(r.err, "");
  });

test("the real binary's exit code comes back", () => assert.equal(run("pnpm", "fail").code, 7));

/** What `pnpm` resolves to for a harness process started at cwd, through the same spawn the harnesses use. */
function pnpmFor(cwd: string): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    lineProcess("sh", ["-c", "command -v pnpm || echo none"], { cwd }, (l) => (out += l), () => resolve(out));
  });
}

test("on PATH for a task in a worktree, first run and follow-up; not for an isolate:false task in the main checkout", async () => {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "package.json"), "{}\n");
  git("add", "package.json");
  git("commit", "-q", "-m", "first");

  const first = await wt.prepare("t_guard1", repo, { fresh: true });
  assert.ok(first);
  assert.equal(await pnpmFor(first.cwd), path.join(dir, "pnpm"));
  const again = await wt.prepare("t_guard1", repo, { fresh: false }); // a follow-up reuses it, with no setup step
  assert.equal(await pnpmFor(again!.cwd), path.join(dir, "pnpm"));
  // an old worktree folder with no record at all still gets it: the cwd decides
  const old = path.join(process.env.HQ_WORKTREES_DIR!, "t_old");
  fs.mkdirSync(old);
  assert.equal(await pnpmFor(old), path.join(dir, "pnpm"));

  assert.notEqual(await pnpmFor(repo), path.join(dir, "pnpm"));
  assert.deepEqual(guard.guardEnv(repo), {});
  assert.deepEqual(guard.guardEnv(undefined), {});
  assert.equal(guard.guardEnv(first.cwd).PATH?.split(":")[0], dir);
});

test("a guard that can't be written leaves the task to start, without it", () => {
  const file = path.join(root, "a-file");
  fs.writeFileSync(file, "");
  const prev = process.env.HQ_WORKTREES_DIR;
  const err = console.error;
  let logged = "";
  console.error = (m: string) => (logged += m);
  try {
    process.env.HQ_WORKTREES_DIR = file; // mkdir under a file fails
    assert.equal(guard.ensureGuard(), undefined);
    assert.deepEqual(guard.guardEnv(path.join(file, "t_x")), {});
    assert.match(logged, /WARNING: could not write the pnpm guard/);
  } finally {
    console.error = err;
    process.env.HQ_WORKTREES_DIR = prev;
  }
  assert.equal(guard.ensureGuard(), dir); // and it is written again once it can be
});
