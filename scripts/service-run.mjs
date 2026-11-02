#!/usr/bin/env node
/**
 * What the LaunchAgent runs (scripts/install-service.mjs): `pnpm dev` from the repo root, with its output going to a
 * size-rotated log outside the repo. launchd's own redirects can't rotate, so they only catch this script failing to
 * start at all. No dependencies, and it never stops reading the child's output: a full pipe would freeze HQ.
 *
 *   node scripts/service-run.mjs --logs <dir> --root <repo> [-- <command> <args...>]
 *
 * Credentials are removed before anything reaches disk: the values of secret-looking variables in the repo's .env,
 * and anything shaped like one. The .env is read for that alone; HQ loads it itself, and it isn't passed on from here.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const own = split >= 0 ? argv.slice(0, split) : argv;
const command = split >= 0 ? argv.slice(split + 1) : ["pnpm", "dev"];
const opt = (k) => (own.includes(`--${k}`) ? own[own.indexOf(`--${k}`) + 1] : undefined);
const root = path.resolve(opt("root") ?? path.join(import.meta.dirname, ".."));
const logDir = path.resolve(opt("logs") ?? path.join(process.env.HOME ?? ".", "Library/Logs/Headquarters"));
const MAX_BYTES = Number(process.env.SERVICE_LOG_MAX_BYTES) || 20 * 1024 * 1024;
const KEEP = Number(process.env.SERVICE_LOG_KEEP) || 5;
const STOP_MS = Number(process.env.SERVICE_STOP_MS) || 15_000; // less than the plist's ExitTimeOut
const LINE_LIMIT = 64 * 1024; // a line longer than this is written in pieces, keeping a margin so no secret is cut in two
const logFile = path.join(logDir, "headquarters.log");

// ── what must never reach the log ──
const SECRET_NAME = /TOKEN|SECRET|KEY|PASSWORD|PASSPHRASE|CREDENTIAL|AUTH/i;
const PLACEHOLDER = new Set(["change-me", "dev-token", "changeme"]);
let secrets = [];
let envStamp = "";
function loadSecrets() {
  const file = path.join(root, ".env");
  try {
    const st = fs.statSync(file);
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (stamp === envStamp) return;
    envStamp = stamp;
    secrets = Object.entries(parseEnv(fs.readFileSync(file, "utf8")))
      .filter(([k, v]) => SECRET_NAME.test(k) && v.length >= 8 && !PLACEHOLDER.has(v))
      .map(([, v]) => v)
      .sort((a, b) => b.length - a.length);
  } catch {
    /* no .env (or none readable): the shapes below still apply */
  }
}

function redact(line) {
  let out = line;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join("[redacted]");
  return out
    .replace(/\b(Bearer\s+)[\w.~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/\b((?:token|api[_-]?key|secret|password|hq_auth|x-hq-garth-key)["']?\s*[=:]\s*["']?)[^\s"'&;,]{4,}/gi, "$1[redacted]")
    .replace(/\bsk-ant-[\w-]{8,}/g, "[redacted]")
    .replace(/\b(?:ghp|gho|github_pat|xox[abprs])[-_][\w-]{10,}/g, "[redacted]")
    .replace(/\bsgnl:\/\/\S+/g, "sgnl://[redacted]");
}

// ── the log file ──
let fd = null;
let size = 0;
function openLog() {
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  fd = fs.openSync(logFile, "a", 0o600);
  size = fs.fstatSync(fd).size;
}
function rotate() {
  if (fd !== null) fs.closeSync(fd);
  fd = null;
  fs.rmSync(`${logFile}.${KEEP}`, { force: true });
  for (let i = KEEP - 1; i >= 1; i--) if (fs.existsSync(`${logFile}.${i}`)) fs.renameSync(`${logFile}.${i}`, `${logFile}.${i + 1}`);
  fs.renameSync(logFile, `${logFile}.1`);
  openLog();
}
let lastFailure = 0;
function write(text) {
  try {
    if (fd === null) openLog();
    if (size > 0 && size + Buffer.byteLength(text) > MAX_BYTES) rotate();
    size += fs.writeSync(fd, text);
  } catch (e) {
    // a full disk or a lost directory must not stop the service, or even the reading: say so now and then
    if (Date.now() - lastFailure > 60_000) {
      lastFailure = Date.now();
      process.stderr.write(`[service] can't write ${logFile}: ${e.message}\n`);
    }
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
      fd = null;
    }
  }
}
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const writeLine = (line) => write(`${new Date().toISOString()} ${redact(line.replace(ANSI, ""))}\n`);
const note = (m) => writeLine(`[service] ${m}`);

/** Whole lines only, so a secret can't straddle two chunks; one stream's partial line waits for the rest of it. */
function lineWriter() {
  let buf = "";
  return {
    add(chunk) {
      buf += chunk;
      let at;
      while ((at = buf.indexOf("\n")) >= 0) {
        writeLine(buf.slice(0, at).replace(/\r$/, ""));
        buf = buf.slice(at + 1);
      }
      if (buf.length > LINE_LIMIT) {
        writeLine(buf.slice(0, -1024));
        buf = buf.slice(-1024);
      }
    },
    flush() {
      if (buf) writeLine(buf);
      buf = "";
    },
  };
}

// launchd's catch-all log can't be renamed while launchd holds it open, and only grows if this script can't start
function trimLaunchdLog() {
  const f = path.join(logDir, "launchd.log");
  try {
    if (fs.statSync(f).size > 1024 * 1024) fs.truncateSync(f, 0);
  } catch {
    /* not there: nothing has gone wrong yet */
  }
}

// ── the service ──
try {
  process.chdir(root);
} catch (e) {
  // the likely cause on macOS is the privacy prompt for ~/Documents being unanswered or refused; launchd.log shows this
  console.error(`[service] can't enter ${root}: ${e.message}. If it's under ~/Documents, allow access in System Settings > Privacy & Security.`);
  process.exit(78);
}
loadSecrets();
trimLaunchdLog();
setInterval(() => (loadSecrets(), trimLaunchdLog()), 60_000).unref();
note(`starting \`${command.join(" ")}\` in ${root} (pid ${process.pid})`);

const child = spawn(command[0], command.slice(1), {
  cwd: root,
  env: process.env,
  // its own process group, so stopping reaches pnpm's whole tree. stdin stays open and silent: launchd's is /dev/null,
  // and Vite shuts itself down when stdin ends.
  detached: true,
  stdio: ["pipe", "pipe", "pipe"],
});
child.stdin.on("error", () => {});
const out = lineWriter();
const err = lineWriter();
child.stdout.setEncoding("utf8").on("data", (d) => out.add(d));
child.stderr.setEncoding("utf8").on("data", (d) => err.add(d));
const finish = (code) => {
  out.flush();
  err.flush();
  note(`finished (${code})`);
  process.exit(code);
};
child.on("error", (e) => {
  note(`can't start \`${command[0]}\`: ${e.message}. PATH was captured when the service was installed: run \`pnpm service:install\` again if the tools moved.`);
  finish(127);
});
child.on("close", (code, signal) => {
  note(`\`${command.join(" ")}\` exited (${signal ?? code})`);
  finish(typeof code === "number" ? code : 1);
});

function signalTree(sig) {
  try {
    process.kill(-child.pid, sig);
  } catch {
    /* already gone */
  }
}
let stopping = false;
function stop(why) {
  if (stopping) return;
  stopping = true;
  note(`stopping (${why})`);
  signalTree("SIGTERM");
  setTimeout(() => {
    note(`still running after ${STOP_MS} ms; sending SIGKILL`);
    signalTree("SIGKILL");
    setTimeout(() => finish(1), 500);
  }, STOP_MS);
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGHUP", () => stop("SIGHUP"));
// caffeinate is launchd's job and this is its child. If caffeinate dies without passing the signal on, launchd is about
// to start a new service: this one must not be left holding the port.
const parent = process.ppid;
setInterval(() => process.ppid !== parent && stop("parent process gone"), 2000).unref();
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});
// logging must never be what stops the service: keep reading, and let launchd's log have the reason
process.on("uncaughtException", (e) => {
  try {
    process.stderr.write(`[service] ${e.stack ?? e}\n`);
  } catch {}
});
