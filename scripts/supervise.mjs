#!/usr/bin/env node
/**
 * Process supervisor for Headquarters and Outposts. No dependencies.
 *
 *   node scripts/supervise.mjs --entry src/index.ts --watch src,../outpost/src [--typecheck "pnpm -r typecheck"] [--root ../..]
 *
 * - Runs the entry with `node --import tsx` and restarts it when watched code changes.
 * - Defers restarts while the child reports busy (HQ: G.A.R.T.H. mid-turn or with turns queued, or agent runs
 *   on an embedded outpost; an outpost: agents alive or waiting on the operator), checking again after the typecheck, right before stopping it. A busy child is never stopped: after
 *   NOTICE_MS of continuous busy with a change waiting it is told ({type:"restart_pending"}) instead. Forcing
 *   anyway is opt-in (SUPERVISE_BUSY_CAP_MS).
 * - Drain handshake, for children that announce it in "ready" ({type:"ready", drain:true}): before stopping
 *   the child the supervisor sends {type:"prepare_restart"}; the child holds new work, finishes what is in
 *   flight, saves its state and answers {type:"drained"} (stop it now) or {type:"not_now"} (busy again: keep
 *   waiting). No answer within DRAIN_TIMEOUT_MS counts as drained.
 * - Optional typecheck gate: if it fails, the running process keeps its old code and is told why.
 * - Checkpoints, only with --checkpoint (HQ; SUPERVISE_CHECKPOINT=0 turns it off): each time the child reports "ready",
 *   the code it booted is recorded as refs/hq/last-good through a throwaway index, so the real index and working files
 *   are never touched. Outposts don't pass it: the local one shares HQ's checkout and would call HQ's broken code good
 *   whenever it came up itself. Without a .git directory (most outposts) nothing happens. See recordCheckpoint().
 * - Boot watchdog: if a restart caused by G.A.R.T.H.'s edits crashes before "ready", the watched code goes back to the
 *   checkpoint. Everything is saved first, as a ref under refs/hq/broken/. See rollBackToCheckpoint(). With no checkpoint,
 *   the files it changed are stashed with `git stash push` (recoverable) and the previous code is restarted.
 * - Crash back-off: only a child that stayed up for STABLE_MS clears the crash count, so one that dies soon after
 *   "ready" backs off too.
 * - Exit code 75 from the child means "restart me now".
 * - A child stopped by a SIGTERM this supervisor didn't send is restarted, and isn't a crash: it says nothing about the code.
 * - Hang detection, only with --hang-watch and for a child that announces it in "ready" ({type:"ready", ping:true}):
 *   the child answers {type:"ping"} with {type:"pong"} from its event loop. Nothing from it for SUPERVISE_HANG_MS and
 *   it gets SIGKILL and goes through the crash path above. This is the one exception to "a busy child is never
 *   stopped", for a process that has stopped responding altogether. A jump in this supervisor's own clock (the
 *   machine slept) restarts the wait instead. Outposts run without --hang-watch: killing one loses its agents.
 * - Giving up: after repeated crashes the child is tried again every SUPERVISE_RETRY_MS, or on a code change, with
 *   HQ_SAFE_MODE=1 until it has been up for STABLE_MS or says it left safe mode ({type:"safe_mode_left"}). A child
 *   that announces it ({type:"ready", safeMode:true}) is told {type:"leave_safe_mode"} once stable.
 * - Boot check, only with --boot-check (HQ; SUPERVISE_BOOT_CHECK=0 turns it off): before a running child is drained for a
 *   code change, the same entry boots as a throwaway child, cut off from everything real, on a sanitised copy of its
 *   state. It has to report "ready", stay alive for SUPERVISE_BOOT_CHECK_MS and answer an authenticated request. If it
 *   doesn't, the running child stays on its old code and is told ({type:"boot_check_failed"}). A restart after a crash
 *   has no running process left to protect, so it isn't gated. See runBootCheck().
 *
 * - A restart the child asks for ({type:"request_restart", reason, memory:true}; HQ, when its heap runs short): answered
 *   with {type:"restart_accepted"}, and it then goes the way a code change does, through the same gates and the same drain.
 *   If a gate refuses it the child is told ({type:"restart_refused"}), as it is holding turns for this.
 * - A child about to block its own event loop on purpose ({type:"blocking", ms}, for a heap snapshot) is answered
 *   {type:"blocking_ok"} and the hang watchdog waits out that time, at most BLOCKING_MAX_MS. Without the answer it doesn't block.
 *
 * Standalone on purpose: update_outpost copies this one file to outposts, so it can't import a sibling. (Outposts don't
 * pass --boot-check, so they never need scripts/boot-check-brain.mjs.)
 */
import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const entry = arg("entry", "src/index.ts");
const watch = (arg("watch", "src") || "").split(",").filter(Boolean).map((d) => path.resolve(d));
// The HQ machine's own outpost (OUTPOST_LOCAL=1) passes the same gates as HQ, through --local-typecheck and
// --local-boot-check. A remote outpost ignores them: it may have no tsc or only a slow machine to run it on, its code comes
// through update_outpost after passing here, and a failing gate there would leave it stuck where nobody is looking.
const localOutpost = process.env.OUTPOST_LOCAL === "1";
const typecheck = arg("typecheck") ?? (localOutpost ? arg("local-typecheck") : undefined);
const root = path.resolve(arg("root", "."));
const name = arg("name", path.basename(process.cwd()));
const log = (m) => console.log(`\x1b[36m[supervise:${name}]\x1b[0m ${m}`);
/** What the child is called in log lines (outposts report busy too: their agents defer restarts). */
const who = name === "hq" ? "Headquarters" : `the ${name}`;

let child = null;
let ready = false;
let busy = false;
let garthBusy = false;
let pending = null; // { reason, byGarth } when a restart is waiting
let changed = new Set(); // files changed since the running process started
let garthChanged = new Set(); // ...of which, changed while G.A.R.T.H. was mid-turn
let crashes = 0;
let lastStart = 0;
let stopping = false;
let restarting = false;
let stderrTail = "";
let ignoreUntil = 0; // ignore file events caused by our own git stash
let busySince = 0; // when the child last went from idle to busy (0 while idle)
let drainable = false; // the child speaks the prepare_restart / drained handshake
let attempting = false; // a restart attempt (typecheck, drain) is in progress
let deferLogged = false;
let capTimer = null;
// A busy child is never restarted under it: HQ is meant to run work around the clock. After NOTICE_MS of
// continuous busy with a code change waiting, the child is told ({type:"restart_pending"}) so the operator and
// G.A.R.T.H. can choose when to apply it (e.g. restart from the UI). Forcing a restart anyway is opt-in only:
// SUPERVISE_BUSY_CAP_MS (unset or 0 = never force).
const NOTICE_MS = Number(process.env.SUPERVISE_NOTICE_MS) || 30 * 60_000;
const BUSY_CAP_MS = Number(process.env.SUPERVISE_BUSY_CAP_MS) || 0;
let noticed = false; // told the child about the waiting change during this busy stretch
const DRAIN_TIMEOUT_MS = Number(process.env.SUPERVISE_DRAIN_TIMEOUT_MS) || 150_000; // the child waits up to 2 min for a turn; this leaves a margin
const MAX_CRASHES = Number(process.env.SUPERVISE_MAX_CRASHES) || 6;
const STABLE_MS = Number(process.env.SUPERVISE_STABLE_MS) || 60_000; // up this long, and an exit no longer counts toward the last crash
// The tree is mid-edit while a typecheck is failing (an agent's edits arrive seconds apart): wait for a pause before
// checking again, and don't report every attempt to the child, whose notifications reach the operator's phone.
const TYPECHECK_SETTLE_MS = Number(process.env.SUPERVISE_TYPECHECK_SETTLE_MS) || 15_000;
const TYPECHECK_NOTICE_MS = Number(process.env.SUPERVISE_TYPECHECK_NOTICE_MS) || 10 * 60_000;
let typecheckFailing = false;
let typecheckNoticed = 0; // when the child was last told about a failing typecheck
// A hung child: no answer to pings for HANG_MS. Opt-in per supervisor (--hang-watch) and per child (ping:true in "ready").
const HANG_WATCH = argv.includes("--hang-watch");
const HANG_MS = Number(process.env.SUPERVISE_HANG_MS) || 90_000;
const PING_MS = Math.max(50, Math.min(5000, Math.round(HANG_MS / 6)));
// our own timer firing this late means the whole machine stopped (sleep) or the clock moved: the child had no chance to answer
const SLEEP_GAP_MS = Number(process.env.SUPERVISE_SLEEP_GAP_MS) || PING_MS * 3;
let pingable = false; // this child announced ping support
let lastHeard = 0; // when the child last said anything, or when the wait for it last began
let lastResponsive = 0; // when it last really said something: unlike lastHeard, a sleep doesn't move this
let lastTick = Date.now();
let hungChild = null; // the process hang detection just killed
const BLOCKING_MAX_MS = 20 * 60_000;
let blockedUntil = 0; // the child said it would block its event loop until then
// Given up after repeated crashes: one attempt per RETRY_MS (or code change), in safe mode, until one stays up.
const RETRY_MS = Number(process.env.SUPERVISE_RETRY_MS) || 30 * 60_000;
let safeMode = false;
let retryTimer = null;
let safeStableTimer = null;
// Code that typechecks can still crash: try it in a throwaway child before giving up a working one. Opt-in per supervisor.
const OUTPOST_BOOT_CHECK = localOutpost && argv.includes("--local-boot-check");
const BOOT_CHECK = (argv.includes("--boot-check") || OUTPOST_BOOT_CHECK) && process.env.SUPERVISE_BOOT_CHECK !== "0";
const BOOT_CHECK_MS = Number(process.env.SUPERVISE_BOOT_CHECK_MS) || 20_000; // how long it must stay up after "ready"
const BOOT_CHECK_READY_MS = Number(process.env.SUPERVISE_BOOT_CHECK_READY_MS) || 60_000; // boot includes tsx compiling everything
const BOOT_CHECK_HTTP_MS = 10_000;
const BOOT_CHECK_PREFIX = "hq-boot-check-"; // then this supervisor's pid, so a dead supervisor's leftovers can be told apart
const REAL_HQ_PORT = 4800;
let bootCheck = null; // the one in progress: only maybeRestart starts one, and it holds `attempting` throughout
let bootCheckFailing = false; // the tree is mid-edit, as with a failing typecheck: wait for a pause before trying again
let bootCheckNoticed = 0; // when the child was last told to notify about a rejected change
let bootCheckSettling = false; // a check was aborted by an edit: the next one waits for a pause too
let changeGen = 0; // bumped by every code change
let checkedGen = -1; // the generation of the code that last passed
let abortedByGarth = false; // an aborted check's change was G.A.R.T.H.'s: the change that aborted it inherits that
// The last code that reached "ready", for rollback. Opt-in per supervisor, and needs a checkout of its own.
const CHECKPOINT = argv.includes("--checkpoint") && process.env.SUPERVISE_CHECKPOINT !== "0";
const CHECKPOINT_REF = "refs/hq/last-good";
const BROKEN_REF_PREFIX = "refs/hq/broken/";
const CHECKPOINT_DELAY_MS = Number(process.env.SUPERVISE_CHECKPOINT_DELAY_MS) || 5000; // after "ready": boot has enough to do, and a child dying at once isn't "working"
const CHECKPOINT_SETTLE_MS = 500; // file events arrive a little after the edit: wait for them before trusting a snapshot
const GIT_TIMEOUT_MS = 60_000;
const hasCheckout = () => fs.existsSync(path.join(root, ".git")); // here, not a repo further up: $HOME may be one
let startGen = 0; // changeGen when the running child was spawned: the code it booted, if changeGen still says so
let checkpointTimer = null;
let checkpointQueue = Promise.resolve(); // one at a time, and rollback waits for it
let rollingBack = false; // no start until the working tree is back

const crashLogPath = () => path.join(fs.existsSync(path.join(root, "data")) ? path.join(root, "data") : root, `crash-${name}.log`);
/** A crash log quotes whatever the child printed: credentials stay out of it, by shape and by this environment's token. */
function scrub(text) {
  let out = text
    .replace(/\b(Bearer\s+)[\w.~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/\b((?:token|api[_-]?key|secret|password|hq_auth)["']?\s*[=:]\s*["']?)[^\s"'&;,]{4,}/gi, "$1[redacted]")
    .replace(/\bsk-ant-[\w-]{8,}/g, "[redacted]")
    .replace(/\bsgnl:\/\/\S+/g, "sgnl://[redacted]");
  for (const v of [process.env.HQ_TOKEN, process.env.HQ_TOKEN_PREVIOUS]) if (v && v.length >= 8) out = out.split(v).join("[redacted]");
  return out;
}
/** What killed it: the terminal scrolls away, so keep it (in the checkout's gitignored data/ when there is one; *.log is ignored either way). */
function writeCrashLog(headline, tail = stderrTail) {
  try {
    fs.appendFileSync(crashLogPath(), `\n--- ${new Date().toISOString()} ${headline}\n${scrub(tail.trim())}\n`, { mode: 0o600 });
  } catch {}
}

function start(env = {}) {
  clearTimeout(retryTimer);
  clearTimeout(safeStableTimer);
  pingable = false;
  blockedUntil = 0;
  ready = false;
  busy = false;
  garthBusy = false;
  busySince = 0;
  noticed = false;
  drainable = false;
  stderrTail = "";
  lastStart = Date.now();
  startGen = changeGen;
  child = spawn(process.execPath, ["--import", "tsx", entry], {
    stdio: ["inherit", "inherit", "pipe", "ipc"],
    env: { ...process.env, ...env, ...(safeMode ? { HQ_SAFE_MODE: "1", HQ_CRASH_LOG: crashLogPath() } : {}) },
  });
  child.stderr.on("data", (d) => {
    process.stderr.write(d);
    stderrTail = (stderrTail + d.toString()).slice(-3000);
  });
  const me = child;
  child.on("message", (m) => {
    if (me !== child) return;
    lastHeard = lastResponsive = Date.now(); // anything at all comes from its event loop
    if (m?.type === "ready") {
      ready = true;
      drainable = !!m.drain;
      pingable = HANG_WATCH && !!m.ping;
      if (safeMode) watchSafeBoot(me, !!m.safeMode);
      else scheduleCheckpoint(me); // a safe-mode boot skips too much to vouch for the code: see leftSafeMode
      changed = new Set();
      garthChanged = new Set();
      if (pending) maybeRestart(); // a change that arrived while this process was booting
    } else if (m?.type === "blocking") {
      const wait = Math.min(BLOCKING_MAX_MS, Math.max(0, Number(m.ms) || 0));
      blockedUntil = Date.now() + wait;
      log(`${who} will block for up to ${Math.round(wait / 1000)} s (${m.reason ?? "no reason given"}); the hang watchdog waits`);
      if (me.connected) me.send({ type: "blocking_ok" }, () => {});
    } else if (m?.type === "request_restart") {
      log(`${who} asked for a restart: ${m.reason ?? "no reason given"}`);
      if (me.connected) me.send({ type: "restart_accepted" }, () => {});
      pending = { reason: m.reason ?? "it asked", byGarth: pending?.byGarth ?? false, memory: !!m.memory };
      maybeRestart();
    } else if (m?.type === "safe_mode_left") {
      leftSafeMode(`${who} left safe mode (${m.reason ?? "unknown"})`);
    } else if (m?.type === "busy") {
      if (m.busy && !busy) busySince = Date.now();
      busy = !!m.busy;
      if (!busy) (busySince = 0), (noticed = false);
      garthBusy = !!m.garth;
      deferLogged = false;
      if (!busy && pending) maybeRestart();
    }
  });
  child.on("exit", (code, signal) => onExit(me, code, signal));
}

/** Safe mode ends here: the next crash starts counting afresh, and the next start is a normal one. */
function leftSafeMode(why) {
  clearTimeout(safeStableTimer);
  if (!safeMode) return;
  safeMode = false;
  crashes = 0;
  log(why);
  if (child && ready) scheduleCheckpoint(child);
}

/** A safe-mode child that stays up for STABLE_MS is told it may leave; one that doesn't know about safe mode just counts as recovered. */
function watchSafeBoot(me, understands) {
  clearTimeout(safeStableTimer);
  safeStableTimer = setTimeout(() => {
    if (me !== child) return;
    if (!understands) return leftSafeMode(`${who} stayed up for ${Math.round(STABLE_MS / 1000)} s; recovered`);
    // it confirms with safe_mode_left, from its event loop: a process that hung meanwhile doesn't count as stable
    me.send({ type: "leave_safe_mode", reason: "stable" }, () => {});
  }, STABLE_MS);
}

/** Stop restarting at crash pace. Later attempts run in safe mode, so they can't reload whatever caused this. */
function giveUp(why) {
  safeMode = true;
  clearTimeout(retryTimer);
  log(`\x1b[41m\x1b[97m STOPPED \x1b[0m ${why}; trying again in safe mode in ${Math.round(RETRY_MS / 60_000)} min, or as soon as the code changes (crash log: ${crashLogPath()})`);
  retryTimer = setTimeout(() => {
    if (child || stopping) return;
    log("trying again in safe mode");
    start({ HQ_RESTART_REASON: "trying again after repeated crashes" });
  }, RETRY_MS);
}

/** Ping a child that asked for it, and kill it once it has stopped answering altogether. */
function hangTick() {
  const now = Date.now();
  const gap = now - lastTick;
  lastTick = now;
  if (gap > SLEEP_GAP_MS || gap < 0) {
    // the machine slept, or the clock moved: nobody had a chance to answer, so the wait starts over
    if (pingable && child) log(`no timer ran for ${Math.round(gap / 1000)} s (the machine slept?); restarting the wait for ${who} to answer`);
    lastHeard = now;
  }
  const me = child;
  if (!me || !pingable || restarting || stopping || hungChild === me) return;
  // it said it would: the wait for an answer starts over when that time is up, or as soon as it speaks again
  if (now < blockedUntil) {
    lastHeard = now;
    return;
  }
  const silent = now - lastHeard;
  if (silent >= HANG_MS) {
    hungChild = me;
    const secs = Math.round(silent / 1000);
    log(`\x1b[41m\x1b[97m HUNG \x1b[0m ${who} (pid ${me.pid}) hasn't answered for ${secs} s${busy ? " while busy" : ""}; killing it with SIGKILL`);
    writeCrashLog(`hung: no answer for ${secs} s${busy ? ", busy" : ""}; killing pid ${me.pid} with SIGKILL`);
    me.kill("SIGKILL");
    return;
  }
  // the callback swallows a closed channel, which would otherwise be an uncaught 'error' here
  if (me.connected) me.send({ type: "ping" }, () => {});
}
if (HANG_WATCH) setInterval(hangTick, PING_MS);

async function onExit(me, code, signal) {
  if (me !== child) return;
  child = null;
  pingable = false;
  clearTimeout(safeStableTimer);
  clearTimeout(checkpointTimer);
  if (stopping) process.exit(0);
  // nothing left to protect: this goes through the crash path below, not the gate
  if (!restarting) bootCheck?.abort("the running process exited");
  if (restarting) return; // a planned restart spawns the next process itself
  if (code === 75) return start({ HQ_RESTART_REASON: "restart requested" });

  const bootFailed = !ready;
  // Something outside this supervisor stopped it: planned restarts and our own shutdown returned above, and a hang is a
  // SIGKILL. That says nothing about the code, so it isn't a crash: no count, no crash log, no rollback. Not restarted at
  // once, as a signal sent to the whole service reaches this supervisor a moment later, and then this never runs.
  if (signal === "SIGTERM" && hungChild !== me) {
    log(`${who} was stopped by a signal (SIGTERM, not from this supervisor); restarting it`);
    if (!bootFailed && Date.now() - lastStart >= STABLE_MS) crashes = 0;
    setTimeout(() => !child && !stopping && start({ HQ_RESTART_REASON: "stopped by a signal" }), 1000);
    return;
  }
  log(`process exited (${signal ?? code})${bootFailed ? " before becoming ready" : ""}`);
  if (bootFailed && garthChanged.size) {
    const files = [...garthChanged];
    rollingBack = true;
    ignoreUntil = Date.now() + 60_000;
    const info = await rollBack(files);
    ignoreUntil = Date.now() + 1500;
    rollingBack = false;
    garthChanged = new Set();
    changed = new Set();
    const crash = stderrTail.trim().split("\n").slice(-12).join("\n");
    if (info === false) return giveUp("rollback failed");
    if (info) return start({ HQ_ROLLBACK: `${info}\nCrash output:\n${crash}` });
    // nothing was rolled back, so booting again at once would only crash the same way: the crash path below paces it
  }
  // crash loop protection: back off, and after repeated crashes stop trying at this pace.
  // A hung process only counts as up for as long as it answered: detecting a hang takes longer than STABLE_MS by
  // default, so measuring to the kill would call every hang stable and it would loop for ever, uncounted.
  const hung = hungChild === me;
  if (hung) hungChild = null;
  const upUntil = hung ? lastResponsive : Date.now();
  if (!bootFailed && upUntil - lastStart >= STABLE_MS) crashes = 0;
  crashes++;
  writeCrashLog(`exit ${signal ?? code}${hung ? " (hung)" : ""} (crash ${crashes})`);
  if (bootFailed && crashes >= 3) return giveUp(`failed to start ${crashes} times`);
  // a process that keeps dying soon after "ready" is a loop too, however slow
  if (crashes >= MAX_CRASHES) return giveUp(`crashed ${crashes} times without staying up for ${Math.round(STABLE_MS / 1000)} s`);
  const delay = Math.min(30_000, 1000 * 2 ** (crashes - 1));
  log(`restarting in ${delay}ms`);
  const reason = hung ? `it stopped responding and was killed after ${Math.round(HANG_MS / 1000)} s` : "recovered from a crash";
  setTimeout(() => !child && start({ HQ_RESTART_REASON: reason }), delay);
}

function git(args) {
  return new Promise((resolve) => execFile("git", args, { cwd: root }, (err, out, errOut) => {
    if (err) log(`git ${args[0]} failed: ${(errOut || err.message).trim()}`);
    resolve(!err);
  }));
}

/** Rejects with git's own message; resolves with its output. `input` goes to its stdin. */
function gitOut(args, { env = {}, input } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile("git", args, { cwd: root, env: { ...process.env, ...env }, timeout: GIT_TIMEOUT_MS, maxBuffer: 64_000_000 }, (err, out, errOut) => {
      if (err) reject(new Error(`git ${args[0]}: ${(errOut || err.message).trim()}`));
      else resolve(out);
    });
    // a git that died early must not take this process with it
    p.stdin?.on("error", () => {});
    p.stdin?.end(input);
  });
}

// ── checkpoints ──

/** The commit a ref or name points at, or null if it doesn't exist. */
const resolveCommit = (name) => gitOut(["rev-parse", "--quiet", "--verify", `${name}^{commit}`]).then((o) => o.trim(), () => null);

/** Run git through a throwaway index, so the real one is never read or written, whoever else is working in this checkout. */
async function withTempIndex(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hq-checkpoint-"));
  try {
    return await fn({ GIT_INDEX_FILE: path.join(tmp, "index") });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The working tree as git would keep it, as a tree id: tracked files and untracked ones that aren't ignored. It only adds
 * objects to the store. A checkpoint is free to fail if a file vanishes under it; a rollback retries (retries > 0).
 */
async function snapshotTree(retries = 0) {
  for (;;) {
    try {
      return await withTempIndex(async (env) => {
        const head = await resolveCommit("HEAD");
        if (head) await gitOut(["read-tree", head], { env });
        await gitOut(["add", "-A", "--", "."], { env });
        return (await gitOut(["write-tree"], { env })).trim();
      });
    } catch (e) {
      if (retries-- <= 0) throw e;
    }
  }
}

/** A commit needs a name, and a machine or a launchd job may have none configured. These commits are only ever read by ref. */
function commitTree(tree, parent, message) {
  const who = { GIT_AUTHOR_NAME: "hq-supervisor", GIT_AUTHOR_EMAIL: "hq-supervisor@localhost", GIT_COMMITTER_NAME: "hq-supervisor", GIT_COMMITTER_EMAIL: "hq-supervisor@localhost" };
  return gitOut(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], { env: who }).then((o) => o.trim());
}

/** After "ready", once the boot has had its moment. Failing here never touches the child; the worst case is an older checkpoint. */
function scheduleCheckpoint(me) {
  if (!CHECKPOINT || !hasCheckout()) return;
  clearTimeout(checkpointTimer);
  const gen = startGen;
  // edited since this child was spawned: what's on disk isn't what it booted, and calling it good could be a lie
  if (changeGen !== gen) return log("not recording a checkpoint: the code changed while this process was booting");
  checkpointTimer = setTimeout(() => {
    checkpointQueue = checkpointQueue.then(() => recordCheckpoint(me, gen)).catch((e) => log(`checkpoint failed; keeping the previous one: ${e.message}`));
  }, CHECKPOINT_DELAY_MS);
}

/**
 * Point refs/hq/last-good at the code this child booted, unless it has since gone away, or the watched code moved on.
 * Files outside the watched dirs may have changed since the boot: they don't decide whether it boots, and a rollback leaves them alone.
 */
async function recordCheckpoint(me, gen) {
  const stale = () => me !== child || !ready || safeMode || changeGen !== gen;
  if (stale()) return;
  const tree = await snapshotTree();
  const previous = await resolveCommit(CHECKPOINT_REF);
  if (previous && tree === (await gitOut(["rev-parse", `${previous}^{tree}`])).trim()) return;
  await new Promise((r) => setTimeout(r, CHECKPOINT_SETTLE_MS));
  if (stale()) return log("not recording a checkpoint: the code changed while it was being taken");
  const commit = await commitTree(tree, await resolveCommit("HEAD"), `hq checkpoint ${new Date().toISOString()}`);
  await gitOut(["update-ref", "-m", "hq checkpoint", CHECKPOINT_REF, commit]);
  log(`checkpoint recorded: ${CHECKPOINT_REF} is ${commit.slice(0, 10)}`);
}

/** The text for HQ_ROLLBACK; null if there was nothing to undo; false if it failed. */
async function rollBack(files) {
  await checkpointQueue; // the snapshot of a process that just died must not land after this
  const good = CHECKPOINT && hasCheckout() ? await resolveCommit(CHECKPOINT_REF) : null;
  const scope = watch.map((d) => path.relative(root, d) || ".").filter((r) => r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
  if (good && scope.length) {
    try {
      return await rollBackToCheckpoint(good, scope);
    } catch (e) {
      log(`rollback to ${CHECKPOINT_REF} failed: ${e.message}`);
      return false;
    }
  }
  if (CHECKPOINT && hasCheckout()) log(`no ${CHECKPOINT_REF} to go back to; stashing the changed files instead`);
  const msg = `hq-autorevert ${new Date().toISOString()}`;
  if (!(await git(["stash", "push", "--include-untracked", "-m", msg, "--", ...files]))) return false;
  log(`rolled back ${files.length} file(s) changed by G.A.R.T.H. into git stash "${msg}"`);
  return `Stashed as "${msg}" (git stash list; git stash show -p) — files: ${files.map((f) => path.relative(root, f)).join(", ")}`;
}

/**
 * Put the code the child boots back as it was at the checkpoint: every path under the watched dirs that differs from it,
 * whoever changed it, because going back on only some of them is how old and new code end up mixed. The rest of the
 * tree (the web UI, docs) stays as it is: the checkpoint may be days old, and none of that decides whether HQ boots.
 * Whole tree saved first, as a ref whose parent is the checkpoint, and nothing is changed if that fails. The real index
 * isn't touched: restored files are written through a throwaway one.
 */
async function rollBackToCheckpoint(good, scope) {
  const broken = await snapshotTree(2);
  const out = await gitOut(["diff-tree", "-r", "-z", "--no-renames", "--name-status", good, broken, "--", ...scope]);
  const fields = out.split("\0").filter(Boolean);
  const added = [];
  const restore = [];
  for (let i = 0; i + 1 < fields.length; i += 2) (fields[i] === "A" ? added : restore).push(fields[i + 1]);
  if (!added.length && !restore.length) {
    log(`the crash isn't from the code: it's the same as ${CHECKPOINT_REF}, so there's nothing to roll back`);
    return null;
  }
  const saved = `${BROKEN_REF_PREFIX}${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await gitOut(["update-ref", "-m", "hq rollback", saved, await commitTree(broken, good, `hq-autorevert: the code that crashed on boot`)]);
  log(`saved the broken code as ${saved}`);
  // files first, so a file that used to be a directory (or the reverse) has room
  for (const f of added) {
    fs.rmSync(path.join(root, f), { force: true });
    pruneEmptyDirs(path.dirname(f));
  }
  if (restore.length) {
    await withTempIndex(async (env) => {
      await gitOut(["read-tree", good], { env });
      await gitOut(["checkout-index", "--force", "-z", "--stdin"], { env, input: restore.join("\0") + "\0" });
    });
  }
  const paths = [...restore, ...added];
  log(`rolled back ${paths.length} file(s) to ${CHECKPOINT_REF}`);
  const list = paths.slice(0, 40).join(", ") + (paths.length > 40 ? `, and ${paths.length - 40} more` : "");
  return `Back on the last code that booted (${CHECKPOINT_REF}). The broken code is not in git stash: it is saved as ${saved} (git show ${saved}; to take a file back: git restore --source=${saved} -- <file>) — files: ${list}`;
}

/** Remove a directory left empty by a rollback, and its parents, up to the checkout. Anything else in one stays, and so does it. */
function pruneEmptyDirs(rel) {
  for (let d = rel; d && d !== "."; d = path.dirname(d)) {
    try {
      fs.rmdirSync(path.join(root, d));
    } catch {
      return;
    }
  }
}

function runTypecheck() {
  return new Promise((resolve) => {
    log(`typechecking: ${typecheck}`);
    execFile("/bin/sh", ["-c", typecheck], { cwd: root, maxBuffer: 4_000_000 }, (err, out, errOut) => {
      resolve({ ok: !err, output: `${out}\n${errOut}`.split("\n").filter((l) => /error|Error|failed/.test(l)).slice(-40).join("\n") });
    });
  });
}

// ── boot check ──

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => (port === REAL_HQ_PORT ? freePort().then(resolve, reject) : resolve(port)));
    });
  });

/** Where the running child keeps its state, by the same rules as apps/hq/src/index.ts: the environment, then .env, then data/. */
function liveDataDir() {
  if (process.env.HQ_DATA_DIR) return process.env.HQ_DATA_DIR;
  if (process.env.HQ_NO_DOTENV !== "1") {
    for (const f of [path.join(root, ".env"), path.resolve(".env")]) {
      try {
        const v = parseEnv(fs.readFileSync(f, "utf8")).HQ_DATA_DIR; // this one value, nothing else from the file
        if (v) return v;
      } catch {}
    }
  }
  return path.join(root, "data");
}

/**
 * What the throwaway boots on: the running child's saved state with everything that reaches the outside world taken
 * out. Push subscriptions and keys go, whatever else is named like a credential goes (none today: secrets live in
 * HQ_SECRETS_DIR). A file that doesn't parse is never copied, since it couldn't be sanitised: as HQ itself does, fall
 * back on the backup, then on no state at all. Only ever reads the live files.
 */
function copyLiveState(toDir) {
  const REAL_WORLD = /push|vapid|spotify|signal|secret|credential|token/i;
  const strip = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !REAL_WORLD.test(k)));
  for (const f of ["hq.json", "hq.json.bak"]) {
    let state;
    try {
      state = JSON.parse(fs.readFileSync(path.join(liveDataDir(), f), "utf8"));
    } catch {
      continue;
    }
    if (!state || typeof state !== "object" || Array.isArray(state)) continue;
    const clean = { ...strip(state), push: { subscriptions: [] }, settings: { ...strip(state.settings ?? {}), pushEnabled: false } };
    fs.writeFileSync(path.join(toDir, "hq.json"), JSON.stringify(clean), { mode: 0o600, flag: "wx" });
    return;
  }
}

/**
 * The throwaway's whole environment, built from nothing (like apps/hq/test/helpers.ts): process.env may hold real keys,
 * and HQ_NO_DOTENV keeps .env out. Temp port, data, secrets, $HOME and id file; a PATH that finds only stubs plus the
 * system's own tools; loopback only; a random token that exists for this one check. With no signal.json in the temp
 * secrets signal.ts starts no daemon, so its pkill never runs, and its pattern names the temp --config anyway.
 */
function bootCheckEnv(tmp, port, closedPort, token) {
  const dir = (name, mode = 0o755) => {
    const d = path.join(tmp, name);
    fs.mkdirSync(d, { mode });
    return d;
  };
  const data = dir("data");
  const secrets = dir("secrets", 0o700);
  const home = dir("home");
  const bin = dir("bin");
  if (!OUTPOST_BOOT_CHECK) copyLiveState(data); // an outpost keeps no state of HQ's
  // through a wrapper, since a shebang would need `node` on the PATH, and the directory node lives in often holds claude and codex too
  const stub = path.join(path.dirname(fileURLToPath(import.meta.url)), "boot-check-brain.mjs");
  if (!fs.existsSync(stub)) throw new Error(`${stub} is missing`);
  const sh = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  for (const name of ["claude", "codex", "signal-cli"]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec ${sh(process.execPath)} ${sh(stub)} "$@"\n`, { mode: 0o755 });
  }
  return {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: os.tmpdir(), // the real one for tsx's compile cache; a cold cache would add many seconds to every check
    LANG: "en_US.UTF-8",
    HQ_BOOT_CHECK: "1",
    HQ_NO_DOTENV: "1",
    HQ_PORT: String(port),
    HQ_HOST: "127.0.0.1",
    HQ_TOKEN: token,
    HQ_DATA_DIR: data,
    HQ_SECRETS_DIR: secrets,
    HQ_EMBED_OUTPOST: "0",
    HQ_DEV_UI_PORT: String(closedPort), // found free, left closed: nothing is proxied to the real Vite server
    OUTPOST_ID_FILE: path.join(tmp, "outpost-id"),
    // a throwaway outpost dials nothing real, and its temp $HOME and id mean no agent records of any real outpost: it never sweeps them
    ...(OUTPOST_BOOT_CHECK ? { HQ_URL: `ws://127.0.0.1:${closedPort}/ws/outpost` } : {}),
    GARTH_BRAIN: "claude-code",
    GARTH_CLAUDE_BIN: path.join(bin, "claude"),
    GARTH_CODEX_BIN: path.join(bin, "codex"),
    GARTH_ANTIGRAVITY_HOME: path.join(home, "antigravity"),
    GARTH_TTS: "browser",
    GARTH_STT: "off",
    SIGNAL_CLI_BIN: path.join(bin, "signal-cli"),
    // boot the way the restart would: in safe mode a code change must not have to survive the turns safe mode is holding
    ...(safeMode ? { HQ_SAFE_MODE: "1", HQ_CRASH_LOG: crashLogPath() } : {}),
  };
}

/** Why the throwaway failed the request, or null if it answered. */
async function bootCheckProbe(port, token) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(BOOT_CHECK_HTTP_MS) });
    await r.arrayBuffer();
    return r.ok ? null : `answered ${r.status} to GET /api/state`;
  } catch (e) {
    return `didn't answer GET /api/state: ${e.message}`;
  }
}

/** Boot it and watch it until it passes, fails or is aborted. */
function watchBootCheck(check, env, port) {
  return new Promise((resolve) => {
    let timer;
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const fail = (reason) => ({ outcome: "failed", reason });
    check.abort = (reason) => done({ outcome: "aborted", reason });
    // its own process group, so its brains go with it. stdio ignored or piped: it must not write to our terminal or read from it
    const p = spawn(process.execPath, ["--import", "tsx", entry], { env, detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    check.proc = p;
    const keep = (d) => (check.tail = (check.tail + d.toString()).slice(-3000));
    p.stdout.on("data", keep);
    p.stderr.on("data", keep);
    let readyAt = 0;
    p.on("error", (e) => done(fail(`could not start: ${e.message}`)));
    p.on("exit", (code, signal) => {
      const r = fail(readyAt ? `exited (${signal ?? code}) ${Math.round((Date.now() - readyAt) / 1000)} s after reporting ready` : `exited (${signal ?? code}) before reporting ready`);
      // the last of its output, which is what explains the exit, may still be in the pipes
      p.once("close", () => done(r));
      setTimeout(() => done(r), 500);
    });
    timer = setTimeout(() => done(fail(`didn't report ready within ${Math.round(BOOT_CHECK_READY_MS / 1000)} s`)), BOOT_CHECK_READY_MS);
    p.on("message", (m) => {
      if (m?.type !== "ready" || readyAt) return;
      readyAt = Date.now();
      clearTimeout(timer);
      timer = setTimeout(async () => {
        // an outpost serves nothing to ask: having stayed up is the test
        const why = OUTPOST_BOOT_CHECK ? null : await bootCheckProbe(port, check.token);
        done(why ? fail(why) : { outcome: "passed" });
      }, BOOT_CHECK_MS);
    });
  });
}

function killGroup(p, sig) {
  if (!Number.isInteger(p?.pid) || p.pid <= 1) return; // kill(-0) would hit our own group
  try {
    process.kill(-p.pid, sig);
  } catch {}
}

/** Stop it the way a restart stops HQ, then whatever is left of its group, and remove its files. */
async function endBootCheck(check) {
  const p = check.proc;
  if (p && p.exitCode === null && p.signalCode === null) {
    await new Promise((resolve) => {
      const force = setTimeout(() => killGroup(p, "SIGKILL"), 5000);
      p.once("exit", () => (clearTimeout(force), resolve()));
      p.kill("SIGTERM");
    });
  }
  killGroup(p, "SIGKILL");
  p?.stdout?.destroy();
  p?.stderr?.destroy();
  fs.rmSync(check.tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/** On the way out, whatever the reason: no time for a clean stop, and it must not survive us. */
process.on("exit", () => {
  if (!bootCheck) return;
  killGroup(bootCheck.proc, "SIGKILL");
  try {
    fs.rmSync(bootCheck.tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {}
});

/**
 * A supervisor killed outright can't clean up. Its throwaway exits by itself (HQ exits when its IPC channel closes), but
 * the temp dir holds a copy of HQ's state, so the next supervisor removes it. Dirs of live supervisors are left alone.
 */
function sweepBootChecks() {
  const tmp = os.tmpdir();
  let names = [];
  try {
    names = fs.readdirSync(tmp);
  } catch {}
  for (const n of names) {
    const m = n.startsWith(BOOT_CHECK_PREFIX) && /^(\d+)-/.exec(n.slice(BOOT_CHECK_PREFIX.length));
    if (!m || Number(m[1]) === process.pid) continue;
    try {
      process.kill(Number(m[1]), 0);
    } catch (e) {
      if (e.code === "ESRCH") fs.rmSync(path.join(tmp, n), { recursive: true, force: true });
    }
  }
}

/**
 * Boot the working tree's entry as a throwaway child: {outcome: "passed" | "failed" | "aborted", reason?, output?}. It
 * shares nothing with the running child, this supervisor's crash count and safe-mode state included. Whatever the
 * outcome, it is gone and its files removed when this returns. A check that can't even be set up counts as failed:
 * untested code doesn't replace a working HQ.
 */
async function runBootCheck() {
  const started = Date.now();
  const check = { tmp: null, proc: null, tail: "", token: crypto.randomBytes(24).toString("hex"), aborted: null, abort: (reason) => (check.aborted = reason) };
  let result;
  try {
    sweepBootChecks();
    check.tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${BOOT_CHECK_PREFIX}${process.pid}-`));
    fs.chmodSync(check.tmp, 0o700);
    bootCheck = check;
    const [port, closedPort] = [await freePort(), await freePort()];
    if (check.aborted) result = { outcome: "aborted", reason: check.aborted };
    else {
      log(`boot check: trying the new code in a throwaway ${who} (up to ${Math.round((BOOT_CHECK_READY_MS + BOOT_CHECK_MS) / 1000)} s)`);
      result = await watchBootCheck(check, bootCheckEnv(check.tmp, port, closedPort, check.token), port);
    }
  } catch (e) {
    result = { outcome: "failed", reason: `the check could not run: ${e.message}` };
  }
  try {
    if (check.tmp) await endBootCheck(check);
  } catch (e) {
    log(`boot check: could not clean up ${check.tmp}: ${e.message}`);
  }
  bootCheck = null;
  const secs = Math.round((Date.now() - started) / 1000);
  log(result.outcome === "passed" ? `boot check passed in ${secs} s` : `boot check ${result.outcome} after ${secs} s: ${result.reason}`);
  return { ...result, output: scrub(check.tail.split(check.token).join("[redacted]")).trim() };
}

/** A change was refused: on the record every time, and to the child as the typecheck's notices are. */
function bootCheckRejected(r, p) {
  log(`boot check failed; keeping the running process on its current code until the code changes again (crash log: ${crashLogPath()})`);
  if (r.output) log(`boot check output:\n${r.output.split("\n").slice(-12).join("\n")}`);
  writeCrashLog(`boot check rejected a code change (${p.reason}): ${r.reason}`, r.output);
  // G.A.R.T.H. hears every time, since it has to fix its own edits; the notification, which reaches the phone, now and then
  const notify = Date.now() - bootCheckNoticed >= TYPECHECK_NOTICE_MS;
  if (notify) bootCheckNoticed = Date.now();
  if (notify || p.byGarth) child?.send?.({ type: "boot_check_failed", reason: r.reason, output: r.output.split("\n").slice(-40).join("\n"), byGarth: p.byGarth, notify, crashLog: crashLogPath() }, () => {});
}

/** Busy without a break for longer than an opt-in cap (SUPERVISE_BUSY_CAP_MS): the restart goes ahead anyway. */
const overCap = () => BUSY_CAP_MS > 0 && busy && busySince > 0 && Date.now() - busySince >= BUSY_CAP_MS;

/** Wait for the child to go idle (its busy message calls maybeRestart). Never forces a restart unless a cap is set. */
function defer(why) {
  if (!deferLogged) log(`${why}; restart deferred until ${who} is idle`);
  deferLogged = true;
  clearTimeout(capTimer);
  const busyFor = busySince ? Date.now() - busySince : 0;
  // a change has waited a long time behind continuous work: tell the child once, so the operator can decide
  if (busySince && !noticed && busyFor >= NOTICE_MS && pending) {
    noticed = true;
    log(`a code change has waited ${Math.round(busyFor / 60_000)} minutes for ${who} to go idle; telling it (no forced restart)`);
    try {
      child?.send?.({ type: "restart_pending", minutes: Math.round(busyFor / 60_000), reason: pending.reason });
    } catch {}
  }
  // re-check at the notice point or the opt-in cap; and if the child claims idle but said "not now", poll now and then
  const next = [busySince && !noticed ? busySince + NOTICE_MS : 0, BUSY_CAP_MS > 0 && busySince ? busySince + BUSY_CAP_MS : 0].filter((t) => t > Date.now());
  const wait = next.length ? Math.min(...next) - Date.now() + 500 : 30_000;
  capTimer = setTimeout(maybeRestart, Math.max(1000, wait));
}

/** Put a restart back in line, merged with any change that arrived meanwhile. */
function requeue(p) {
  pending = pending ? { reason: pending.reason, byGarth: pending.byGarth || p.byGarth, memory: pending.memory || p.memory } : p;
}

/** The child is holding its turns for a restart it asked for, and has to hear that it isn't coming. */
function refuseRequested(p, reason) {
  if (p.memory) child?.send?.({ type: "restart_refused", reason }, () => {});
}

/** Ask the child to hold new work, finish what it's doing and save: "drained", "not_now", "timeout" or "exited". */
function drain(me) {
  return new Promise((resolve) => {
    let timer;
    const done = (r) => {
      clearTimeout(timer);
      me.off("message", onMsg);
      me.off("exit", onGone);
      resolve(r);
    };
    const onMsg = (m) => (m?.type === "drained" || m?.type === "not_now") && done(m.type);
    const onGone = () => done("exited");
    me.on("message", onMsg);
    me.once("exit", onGone);
    timer = setTimeout(() => done("timeout"), DRAIN_TIMEOUT_MS);
    log("asking Headquarters to finish its current turn and save its queue");
    try {
      me.send({ type: "prepare_restart" });
    } catch {
      done("exited");
    }
  });
}

async function maybeRestart() {
  if (!pending || restarting || attempting || rollingBack) return;
  if (!child) {
    const p = pending;
    pending = null;
    return start({ HQ_RESTART_REASON: p.reason });
  }
  if (busy && !overCap()) return defer("change detected");
  attempting = true;
  const old = child;
  const p = pending;
  pending = null;
  try {
    if (typecheck) {
      const tc = await runTypecheck();
      if (child !== old) return requeue(p); // the process died and was replaced meanwhile
      typecheckFailing = !tc.ok;
      if (!tc.ok) {
        log("typecheck failed; keeping the running process on its current code");
        refuseRequested(p, "the code on disk failed its typecheck");
        // G.A.R.T.H. is told every time, since it has to fix its own edits; otherwise, now and then
        if (p.byGarth || Date.now() - typecheckNoticed >= TYPECHECK_NOTICE_MS) {
          typecheckNoticed = Date.now();
          child?.send?.({ type: "typecheck_failed", output: tc.output, byGarth: p.byGarth });
        }
        return;
      }
      typecheckNoticed = 0;
      // more code changed while the typecheck ran: check that as well before restarting
      if (pending) return requeue(p);
    }
    // the typecheck takes seconds, and a G.A.R.T.H. turn or a local agent may have started meanwhile
    if (busy && !overCap()) {
      requeue(p);
      return defer("Headquarters became busy during the typecheck");
    }
    // the last gate before the working process is touched. Code that already passed isn't tried again, or a child
    // that keeps going busy for a moment could keep a good change waiting for ever.
    if (BOOT_CHECK && checkedGen !== changeGen) {
      const gen = changeGen;
      const check = await runBootCheck();
      if (stopping) return;
      if (child !== old) return requeue(p); // the process died meanwhile: its restart didn't wait for this
      if (check.outcome === "aborted") {
        // the edit that aborted it schedules the next attempt, after the settle delay (which may already have passed)
        if (pending) requeue(p);
        else abortedByGarth ||= p.byGarth;
        return;
      }
      bootCheckFailing = check.outcome !== "passed";
      if (bootCheckFailing) {
        refuseRequested(p, "the code on disk failed a trial boot");
        return bootCheckRejected(check, p);
      }
      checkedGen = gen;
      bootCheckNoticed = 0;
      if (pending) return requeue(p);
      if (busy && !overCap()) {
        requeue(p);
        return defer("Headquarters became busy during the boot check");
      }
    }
    const forced = overCap();
    if (forced) {
      const mins = Math.round((Date.now() - busySince) / 60_000);
      log(`\x1b[41m\x1b[97m WARNING \x1b[0m Headquarters has reported busy for ${mins} minutes without a break; restarting anyway (${p.reason}). Work in flight will be lost.`);
    }
    restarting = true; // from here on, an exit of the old process is ours to handle
    if (drainable && !forced) {
      const answer = await drain(old);
      if (answer === "not_now") {
        restarting = false;
        requeue(p);
        return defer("Headquarters is busy again"); // e.g. a local agent started during the drain
      }
      if (answer === "timeout") log("Headquarters did not confirm it had drained in time; restarting anyway");
    }
    log(`restarting (${p.reason})`);
    clearTimeout(capTimer);
    const alive = () => old.exitCode === null && old.signalCode === null;
    if (alive()) {
      await new Promise((resolve) => {
        old.once("exit", resolve);
        old.kill("SIGTERM");
        setTimeout(() => alive() && old.kill("SIGKILL"), 5000);
      });
    }
    restarting = false;
    // changes that arrived during the drain are in this process's code already; untypechecked ones are caught on the next round
    start({ HQ_RESTART_REASON: p.reason, ...(p.byGarth ? { HQ_RESTART_BY_GARTH: "1" } : {}) });
  } finally {
    attempting = false;
    // a change that came in during the attempt, with the same process still up and idle (or its replacement: one that
    // reported ready while this attempt was still cleaning up has already been and gone through maybeRestart)
    if (pending && (child === old || (child && ready)) && !busy) setTimeout(maybeRestart, 0);
  }
}

// ── file watching ──
let debounce = null;
for (const dir of watch) {
  if (!fs.existsSync(dir)) continue;
  fs.watch(dir, { recursive: true }, (_ev, file) => {
    if (!file || /node_modules|dist|\.DS_Store|~$|\.swp$/.test(file) || Date.now() < ignoreUntil) return;
    const full = path.join(dir, file);
    changed.add(full);
    if (garthBusy) garthChanged.add(full);
    changeGen++;
    if (bootCheck) {
      bootCheckSettling = true;
      bootCheck.abort("the code changed during the check");
    }
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const byGarth = garthChanged.size > 0 || abortedByGarth;
      abortedByGarth = false;
      bootCheckSettling = false;
      pending = { reason: byGarth ? "code changed by G.A.R.T.H." : "code changed", byGarth, memory: pending?.memory };
      crashes = 0;
      maybeRestart();
    }, typecheckFailing || bootCheckFailing || bootCheckSettling ? TYPECHECK_SETTLE_MS : 400);
  });
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    stopping = true;
    if (!child) process.exit(0);
    child.kill(sig);
    setTimeout(() => process.exit(0), 5000);
  });
}

log(`watching ${watch.map((d) => path.relative(root, d) || ".").join(", ")}`);
if (BOOT_CHECK) sweepBootChecks();
start();
