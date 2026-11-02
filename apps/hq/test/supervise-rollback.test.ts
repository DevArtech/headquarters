// scripts/supervise.mjs --checkpoint: a boot crash goes back to the last code that reached "ready", not to HEAD, and the
// broken code stays recoverable. Every git command here runs in a temp repository: repo() refuses anything else.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { repoRoot, sleep, tempDir, waitFor } from "./helpers.ts";

const dir = tempDir();
const stops: Array<() => void> = [];
after(() => {
  for (const s of stops) s();
  fs.rmSync(dir, { recursive: true, force: true });
});

const GIT_ENV = {
  PATH: "/usr/bin:/bin",
  HOME: dir,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/**
 * The child. Its code is src/index.mjs and src/lib.mjs, so an edit to lib.mjs can break its boot. It records each start in
 * data/ (ignored, so no checkpoint or rollback ever sees it). While <run>/garth exists it reports a G.A.R.T.H. turn in
 * flight, which is how edits come to count as G.A.R.T.H.'s. It holds "ready" back until <run>/go exists.
 */
const INDEX = (run: string) => `import fs from "node:fs";
import { value } from "./lib.mjs";
const run = ${JSON.stringify(run)};
const data = ${JSON.stringify(path.join(run, "repo/data"))};
const record = (o) => fs.appendFileSync(data + "/starts.jsonl", JSON.stringify(o) + "\\n");
if (fs.existsSync(data + "/crash-on-boot")) throw new Error("crashing on purpose, whatever the code");
record({ pid: process.pid, value, rollback: process.env.HQ_ROLLBACK ?? null });
let turn = false;
setInterval(() => {
  const now = fs.existsSync(run + "/garth");
  if (now === turn) return;
  turn = now;
  process.send({ type: "busy", busy: now, garth: now });
  record({ turn: now });
}, 25);
const hold = setInterval(() => {
  if (!fs.existsSync(run + "/go")) return;
  clearInterval(hold);
  process.send({ type: "ready" });
  record({ ready: process.pid });
}, 25);
`;

let n = 0;
function repo(opts: { git?: boolean } = {}) {
  const run = path.join(dir, `r${++n}`);
  const root = path.join(run, "repo");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(run, "go"), "");
  const write = (f: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  };
  const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
  const exists = (f: string) => fs.existsSync(path.join(root, f));
  const git = (...args: string[]) => {
    assert.notEqual(fs.realpathSync(root), fs.realpathSync(repoRoot));
    return execFileSync("git", args, { cwd: root, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  };
  write(".gitignore", "data/\n*.log\n");
  write("src/index.mjs", INDEX(run));
  write("src/lib.mjs", `export const value = "at-head";\n`);
  write("docs.md", "the docs at head\n");
  if (opts.git !== false) {
    git("init", "-q", "-b", "main");
    assert.equal(fs.realpathSync(git("rev-parse", "--show-toplevel").trim()), fs.realpathSync(root), "this must be its own repository");
    git("add", ".");
    git("commit", "-q", "-m", "at head");
  }
  const starts = (): Array<{ pid?: number; value?: string; rollback?: string | null; turn?: boolean; ready?: number }> =>
    exists("data/starts.jsonl") ? read("data/starts.jsonl").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { run, root, write, read, exists, git, starts, resolve: (ref: string) => git("for-each-ref", "--format=%(objectname)", ref).trim(), remove: (f: string) => fs.rmSync(path.join(root, f)) };
}
type Repo = ReturnType<typeof repo>;

function supervise(r: Repo, opts: { flag?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const c = spawn(
    process.execPath,
    [path.join(repoRoot, "scripts/supervise.mjs"), "--name", "test", "--entry", path.join(r.root, "src/index.mjs"), "--root", r.root, "--watch", path.join(r.root, "src"), ...(opts.flag === false ? [] : ["--checkpoint"])],
    // no git identity in this environment: a launchd job may have none, and checkpoints must not need one
    { cwd: path.join(repoRoot, "apps/hq"), env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", SUPERVISE_CHECKPOINT_DELAY_MS: "50", SUPERVISE_TYPECHECK_SETTLE_MS: "300", ...opts.env }, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  const kill = () => {
    try {
      process.kill(-c.pid!, "SIGKILL");
    } catch {}
  };
  stops.push(kill);
  let out = "";
  c.stdout!.on("data", (d) => (out += d));
  c.stderr!.on("data", (d) => (out += d));
  return { c, kill, logs: () => out };
}

const LAST_GOOD = "refs/hq/last-good";

/** Edits made in here count as G.A.R.T.H.'s, and take effect through a real restart when the turn ends, as they would in HQ. */
async function duringTurn(r: Repo, s: ReturnType<typeof supervise>, edit: () => void) {
  fs.writeFileSync(path.join(r.run, "garth"), "");
  await waitFor("the turn to reach the supervisor", () => r.starts().at(-1)?.turn === true, { logs: s.logs });
  await sleep(200);
  edit();
  await waitFor("the supervisor to see the edit and wait for the turn", () => s.logs().includes("restart deferred"), { logs: s.logs });
  fs.rmSync(path.join(r.run, "garth"));
}

const ready = (r: Repo) => r.starts().filter((x) => x.ready).length;

test("a staged boot crash goes back to the checkpoint, not HEAD, and the broken edit can be recovered", async () => {
  const r = repo();
  const head = r.git("rev-parse", "HEAD");

  // The code that works was never committed, and part of it is untracked: going back to HEAD would mix old with new.
  r.write("src/lib.mjs", `import { more } from "./extra.mjs";\nexport const value = "good " + more;\n`);
  r.write("src/extra.mjs", `export const more = "and uncommitted";\n`);
  r.write("src/doomed.mjs", `export const doomed = true;\n`);
  r.write("src/kept.log", "ignored, inside a watched dir\n");
  r.write("data/keep.txt", "ignored state\n");
  // Another agent's staged work, which nothing here may disturb.
  r.write("src/staged.mjs", `export const staged = "in the real index";\n`);
  r.git("add", "--", "src/staged.mjs");
  const realIndex = r.git("ls-files", "-s");
  const staged = r.git("diff", "--cached", "--name-only");

  const s = supervise(r);
  await waitFor("the first checkpoint", () => r.resolve(LAST_GOOD), { logs: s.logs });
  assert.equal(r.starts()[0]!.value, "good and uncommitted");
  assert.match(r.git("show", `${LAST_GOOD}:src/lib.mjs`), /"good "/);
  assert.match(r.git("show", `${LAST_GOOD}:src/extra.mjs`), /and uncommitted/);
  const inCheckpoint = r.git("ls-tree", "-r", "--name-only", LAST_GOOD).trim().split("\n");
  assert.ok(!inCheckpoint.some((f) => f.startsWith("data/") || f.endsWith(".log")), `ignored files in the checkpoint: ${inCheckpoint.join(", ")}`);

  // Recording it touched neither the real index nor the working files.
  assert.equal(r.git("ls-files", "-s"), realIndex);
  assert.equal(r.git("diff", "--cached", "--name-only"), staged);
  assert.equal(r.git("rev-parse", "HEAD"), head);

  const good = r.resolve(LAST_GOOD);
  const brokenLib = `throw new Error("broken on boot");\n`;
  await duringTurn(r, s, () => {
    r.write("src/lib.mjs", brokenLib);
    r.write("src/new-broken.mjs", `export const fresh = 1;\n`);
    r.write("src/sub/deep/also-new.mjs", `export const deep = 1;\n`);
    r.remove("src/doomed.mjs");
    r.write("docs.md", "someone else's unrelated edit\n");
  });

  const back = await waitFor("a start reporting the rollback", () => r.starts().find((x) => x.rollback), { timeout: 30_000, logs: s.logs });

  // the good code is back and running
  assert.equal(back.value, "good and uncommitted");
  assert.match(r.read("src/lib.mjs"), /"good "/);
  assert.match(r.read("src/extra.mjs"), /and uncommitted/);
  assert.equal(r.read("src/doomed.mjs"), `export const doomed = true;\n`);
  assert.ok(!r.exists("src/new-broken.mjs"), "a file added since the checkpoint is gone");
  assert.ok(!r.exists("src/sub"), "and so is the directory it left empty");

  // the broken edit is recoverable, added and removed files included
  const refs = r.git("for-each-ref", "--format=%(refname)", "refs/hq/broken/").trim().split("\n");
  assert.equal(refs.length, 1, refs.join(", "));
  const saved = refs[0]!;
  assert.match(back.rollback!, new RegExp(saved));
  assert.equal(r.git("show", `${saved}:src/lib.mjs`), brokenLib);
  assert.equal(r.git("show", `${saved}:src/new-broken.mjs`), `export const fresh = 1;\n`);
  assert.equal(r.git("show", `${saved}:src/sub/deep/also-new.mjs`), `export const deep = 1;\n`);
  assert.equal(r.git("rev-parse", `${saved}^`).trim(), good, "its parent is the checkpoint, so git show gives the edit");
  assert.ok(!r.git("ls-tree", "-r", "--name-only", saved).includes("src/doomed.mjs"));

  // and what it says about taking a file back works
  r.git("restore", `--source=${saved}`, "--", "src/new-broken.mjs");
  assert.equal(r.read("src/new-broken.mjs"), `export const fresh = 1;\n`);
  r.remove("src/new-broken.mjs");

  // nothing else was touched: the rest of the tree, ignored files, the real index, HEAD, the stash
  assert.equal(r.read("docs.md"), "someone else's unrelated edit\n");
  assert.equal(r.read("data/keep.txt"), "ignored state\n");
  assert.equal(r.read("src/kept.log"), "ignored, inside a watched dir\n");
  assert.equal(r.read("src/staged.mjs"), `export const staged = "in the real index";\n`);
  assert.equal(r.git("ls-files", "-s"), realIndex);
  assert.equal(r.git("diff", "--cached", "--name-only"), staged);
  assert.equal(r.git("rev-parse", "HEAD"), head);
  assert.equal(r.git("stash", "list"), "");
  s.kill();
});

test("code edited during the boot isn't recorded: the checkpoint is what really booted", async () => {
  const r = repo();
  fs.rmSync(path.join(r.run, "go"));
  const s = supervise(r);
  await waitFor("the child to be up, holding its ready back", () => r.starts().length === 1, { logs: s.logs });
  await sleep(300);
  r.write("src/lib.mjs", `export const value = "edited during the boot, never booted";\n`);
  await sleep(300);
  fs.writeFileSync(path.join(r.run, "go"), "");
  await waitFor("the refusal", () => s.logs().includes("not recording a checkpoint"), { logs: s.logs });
  await sleep(200);
  assert.equal(r.resolve(LAST_GOOD), "", "nothing recorded for that boot");
  // the edit restarts it, and that boot does vouch for it
  await waitFor("the next boot's checkpoint", () => r.resolve(LAST_GOOD), { timeout: 30_000, logs: s.logs });
  assert.equal(r.starts().filter((x) => x.pid).at(-1)!.value, "edited during the boot, never booted");
  assert.match(r.git("show", `${LAST_GOOD}:src/lib.mjs`), /never booted/);
  s.kill();
});

test("with no checkpoint yet, a boot crash stashes the changed files as it always did", async () => {
  const r = repo();
  const s = supervise(r, { env: { SUPERVISE_CHECKPOINT_DELAY_MS: "3600000" } });
  await waitFor("ready", () => ready(r) === 1, { logs: s.logs });
  await duringTurn(r, s, () => r.write("src/lib.mjs", `throw new Error("broken on boot");\n`));
  const back = await waitFor("a start reporting the rollback", () => r.starts().find((x) => x.rollback), { timeout: 30_000, logs: s.logs });
  assert.match(back.rollback!, /hq-autorevert/);
  assert.equal(back.value, "at-head");
  assert.equal(r.read("src/lib.mjs"), `export const value = "at-head";\n`);
  assert.match(r.git("stash", "list"), /hq-autorevert/);
  assert.equal(r.git("for-each-ref", "refs/hq"), "");
  s.kill();
});

test("a boot crash with the code already at the checkpoint saves nothing and goes through the crash path", async () => {
  const r = repo();
  const s = supervise(r);
  await waitFor("the first checkpoint", () => r.resolve(LAST_GOOD), { logs: s.logs });
  await duringTurn(r, s, () => {
    // the same bytes: an event for the watcher, and no difference for git. What breaks the boot is in ignored state.
    r.write("src/lib.mjs", r.read("src/lib.mjs"));
    r.write("data/crash-on-boot", "");
  });
  await waitFor("the crash path", () => s.logs().includes("restarting in 1000ms"), { timeout: 30_000, logs: s.logs });
  assert.match(s.logs(), /nothing to roll back/);
  assert.equal(r.git("for-each-ref", "refs/hq/broken/"), "");
  assert.equal(r.git("stash", "list"), "");
  r.remove("data/crash-on-boot");
  s.kill();
});

test("a child that reaches ready and dies isn't vouched for once it has gone", async () => {
  const r = repo();
  r.write("src/index.mjs", `process.send({ type: "ready" }); setTimeout(() => process.exit(1), 20);`);
  const s = supervise(r, { env: { SUPERVISE_CHECKPOINT_DELAY_MS: "1000" } });
  await waitFor("it to crash a few times", () => s.logs().includes("restarting in 2000ms"), { timeout: 20_000, logs: s.logs });
  assert.equal(r.resolve(LAST_GOOD), "");
  s.kill();
});

test("with no .git the flag does nothing, and says nothing", async () => {
  const r = repo({ git: false });
  const s = supervise(r);
  await waitFor("ready", () => ready(r) === 1, { logs: s.logs });
  await sleep(400);
  assert.ok(!fs.existsSync(path.join(r.root, ".git")));
  assert.doesNotMatch(s.logs(), /git|checkpoint|fatal/i);
  assert.equal(r.starts().filter((x) => x.pid).length, 1, "and the child is still its first process");
  s.kill();
});

test("a checkpoint that fails is logged and the child keeps running", async () => {
  const r = repo();
  fs.rmSync(path.join(r.root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(r.root, ".git")); // there, and not a repository
  const s = supervise(r);
  await waitFor("the failure on record", () => s.logs().includes("checkpoint failed"), { logs: s.logs });
  await sleep(200);
  assert.ok(s.c.exitCode === null);
  assert.equal(r.starts().filter((x) => x.pid).length, 1, "the child wasn't restarted");
  s.kill();
});

test("a supervisor without the flag records nothing: the local outpost shares HQ's checkout", async () => {
  const r = repo();
  const s = supervise(r, { flag: false });
  await waitFor("ready", () => ready(r) === 1, { logs: s.logs });
  await sleep(400);
  assert.equal(r.git("for-each-ref", "refs/hq"), "");
  s.kill();
  const dev = (app: string) => JSON.parse(fs.readFileSync(path.join(repoRoot, app, "package.json"), "utf8")).scripts.dev as string;
  assert.ok(dev("apps/hq").includes("--checkpoint"));
  assert.ok(!dev("apps/outpost").includes("--checkpoint"));
});
