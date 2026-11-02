#!/usr/bin/env node
/**
 * The operator's phone, for G.A.R.T.H. only (apps/hq/src/phone.ts). Runs under Node on Termux with no dependencies:
 * `pkg install nodejs`, then this one file. Needs a global WebSocket client (stable since Node 22; Termux ships 24 LTS
 * and newer).
 *
 * This is NOT an outpost. It has no harnesses, shell or filesystem op, and no general exec. It does the four things in
 * OPS below and refuses everything else. Commands run through execFile with argument arrays, never a shell. Message
 * text, contacts and full numbers are never logged.
 *
 * Reads ~/.hq-phone/url and ~/.hq-phone/token (mode 600; HQ_PHONE_DIR moves the directory). The token only opens
 * HQ's /ws/phone: it is useless on /api and /ws/outpost.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = process.env.HQ_PHONE_DIR || path.join(os.homedir(), ".hq-phone");
const PID_FILE = path.join(DIR, "client.pid");
const E164 = /^\+[1-9]\d{6,14}$/;
const MAX_TEXT = 1600;
const HEARTBEAT_MS = 25_000;
const SILENCE_MS = 70_000; // HQ answers every heartbeat: this quiet means a half-open link
const MAX_BACKOFF_MS = 60_000;
const REFUSED_BACKOFF_MS = 5 * 60_000;
const TIMEOUTS = { sms: 30_000, call: 20_000, contacts: 30_000, status: 15_000 };
const opTimeout = (kind) => Number(process.env.HQ_PHONE_OP_TIMEOUT_MS) || TIMEOUTS[kind];
const COMMANDS = ["termux-sms-send", "termux-telephony-call", "termux-contact-list", "termux-battery-status", "termux-wake-lock"];

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
const mask = (n) => `•••${String(n).slice(-4)}`;

class OpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** What may go back to HQ from a command's output: never the message or number it was given, and no long digit runs. */
function scrub(raw, secrets) {
  let s = String(raw ?? "");
  for (const x of secrets) if (x) s = s.split(x).join("…");
  return s.replace(/\+?\d[\d\s().-]{4,}\d/g, "…").replace(/\s+/g, " ").trim().slice(0, 200);
}

const NO_ANSWER = (cmd, s) =>
  `${cmd} didn't answer within ${s} s. Usually the Termux:API app isn't installed (F-Droid build, matching Termux), or Android is waiting on a permission: open Termux:API's permissions in Android settings.`;
const MISSING = (cmd) => `${cmd} isn't installed on the phone. In Termux run: pkg install termux-api (the Termux:API app from F-Droid is needed as well).`;

/** The error a Termux:API command reported in its output (it can exit 0 with one), or null. */
function reported(out) {
  const text = String(out ?? "").trim();
  if (!text) return null;
  try {
    const j = JSON.parse(text);
    return j && typeof j === "object" && !Array.isArray(j) && typeof j.error === "string" ? j.error : null;
  } catch {
    return /please grant|permission denial|permission/i.test(text) ? text : null;
  }
}

/**
 * execFile with an argument array and no shell, and a deadline of our own: Termux:API can hang forever without its app
 * or a permission, and execFile's own timeout waits for pipes a grandchild may hold open. Resolves stdout or throws an
 * OpError. Codes: missing, permission and refused mean nothing was attempted; timeout and failed may have done it.
 */
function run(cmd, args, { timeoutMs, stdin, secrets = [] }) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer;
    const settle = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    };
    let child;
    try {
      child = execFile(cmd, args, { shell: false, detached: true, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && (err.code === "ENOENT" || err.code === "EACCES")) return settle(reject, new OpError("missing", MISSING(cmd)));
        const said = reported(stdout) ?? reported(stderr);
        if (said) {
          const permission = /permission/i.test(said);
          return settle(reject, new OpError(permission ? "permission" : "failed", permission ? `Android refused: ${scrub(said, secrets)}. Grant it to Termux:API in Android settings (Apps > Termux:API > Permissions).` : `${cmd} failed: ${scrub(said, secrets)}`));
        }
        if (err) return settle(reject, new OpError("failed", `${cmd} failed: ${scrub(stderr || err.message, [...secrets, ...args])}`));
        settle(resolve, stdout);
      });
    } catch (e) {
      return settle(reject, new OpError("failed", `${cmd} could not start: ${scrub(e.message, secrets)}`));
    }
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin ?? "");
    timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      settle(reject, new OpError("timeout", NO_ANSWER(cmd, Math.round(timeoutMs / 1000))));
    }, timeoutMs);
  });
}

function exactArgs(args, keys) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new OpError("refused", "bad arguments");
  for (const k of Object.keys(args)) if (!keys.includes(k)) throw new OpError("refused", `unexpected argument ${k.slice(0, 20)}`);
}

function number(n) {
  if (typeof n !== "string" || !E164.test(n)) throw new OpError("refused", "the number isn't in E.164 form (+ then country code and number)");
  return n;
}

const onPath = (cmd) =>
  (process.env.PATH ?? "").split(path.delimiter).some((d) => {
    try {
      fs.accessSync(path.join(d, cmd), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/** The whole of what this phone will do for HQ. A null prototype, so no inherited name such as "constructor" is an op. */
const OPS = Object.assign(Object.create(null), {
  async "sms.send"(args) {
    exactArgs(args, ["number", "text"]);
    const to = number(args.number);
    const text = args.text;
    if (typeof text !== "string" || !text.trim() || text.length > MAX_TEXT || text.includes("\0")) throw new OpError("refused", `the message must be 1 to ${MAX_TEXT} characters`);
    // termux-sms-send is a sh script that runs `echo "$@" | termux-api`. On Termux sh is dash, whose echo rewrites
    // backslashes (and swallows a lone -n), so those texts go by stdin, which it passes on untouched. `--` keeps a text
    // starting with a dash from being read as an option by its getopts.
    const viaStdin = text.includes("\\") || text === "-n";
    await run("termux-sms-send", viaStdin ? ["-n", to] : ["-n", to, "--", text], { timeoutMs: opTimeout("sms"), stdin: viaStdin ? text : undefined, secrets: [to, text] });
    log(`sms.send to ${mask(to)}: handed to Android`);
    return { handedToAndroid: true };
  },
  async "call.place"(args) {
    exactArgs(args, ["number"]);
    const to = number(args.number);
    await run("termux-telephony-call", [to], { timeoutMs: opTimeout("call"), secrets: [to] });
    log(`call.place to ${mask(to)}: asked Android`);
    return { askedAndroid: true };
  },
  async "contacts.list"(args) {
    exactArgs(args ?? {}, []);
    const out = await run("termux-contact-list", [], { timeoutMs: opTimeout("contacts") });
    let list;
    try {
      list = JSON.parse(out);
    } catch {
      throw new OpError("failed", "termux-contact-list returned something unreadable");
    }
    if (!Array.isArray(list)) throw new OpError("failed", "termux-contact-list returned something unreadable");
    const contacts = list.filter((c) => typeof c?.name === "string" && typeof c?.number === "string").map((c) => ({ name: c.name, number: c.number }));
    log(`contacts.list: ${contacts.length} entries`);
    return { contacts };
  },
  async status(args) {
    exactArgs(args ?? {}, []);
    const commands = Object.fromEntries(COMMANDS.map((c) => [c, onPath(c)]));
    const base = { commands, node: process.version };
    try {
      const b = JSON.parse(await run("termux-battery-status", [], { timeoutMs: opTimeout("status") }));
      return { ...base, termuxApi: "ok", battery: { percentage: b.percentage, status: b.status, plugged: b.plugged } };
    } catch (e) {
      return { ...base, termuxApi: e.code ?? "failed", termuxApiError: e.message };
    }
  },
});

/** One request from HQ, to one response frame. Anything not in OPS is refused and nothing runs. */
async function handle(msg) {
  const { id, op, args } = msg;
  try {
    if (typeof op !== "string" || !(op in OPS)) {
      log(`refused an unknown op: ${String(op).replace(/[^\w.-]/g, "").slice(0, 30)}`);
      throw new OpError("refused", "this phone doesn't do that");
    }
    return { type: "res", id, ok: true, data: await OPS[op](args) };
  } catch (e) {
    const code = e instanceof OpError ? e.code : "failed";
    if (code !== "refused") log(`${op} failed (${code})`);
    return { type: "res", id, ok: false, code, error: e instanceof OpError ? e.message : "the phone client hit an internal error" };
  }
}

function readFile(name) {
  try {
    return fs.readFileSync(path.join(DIR, name), "utf8").trim();
  } catch {
    return "";
  }
}

async function deviceName() {
  const given = process.env.HQ_PHONE_NAME?.trim();
  if (given) return given.slice(0, 40);
  try {
    return (await run("getprop", ["ro.product.model"], { timeoutMs: 2000 })).trim().slice(0, 40) || "Phone";
  } catch {
    return "Phone";
  }
}

/** One client per phone: a second start (Termux:Boot beside a manual one) would fight this one for the connection. */
function claimPidFile() {
  const old = Number(readFile("client.pid"));
  if (old && old !== process.pid) {
    let same = false;
    try {
      process.kill(old, 0);
      same = true;
      // a reused pid isn't us; where /proc is missing (not Android) trust the file
      same = fs.readFileSync(`/proc/${old}/cmdline`, "utf8").includes("phone-outpost");
    } catch {
      /* gone, or no /proc: as decided above */
    }
    if (same) {
      log(`already running as pid ${old}`);
      process.exit(0);
    }
  }
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(PID_FILE, String(process.pid), { mode: 0o600 });
  process.on("exit", () => {
    try {
      if (readFile("client.pid") === String(process.pid)) fs.unlinkSync(PID_FILE);
    } catch {
      /* best effort */
    }
  });
}

function dial(name) {
  let backoff = 1000;
  let hold = 0; // a longer wait HQ's close code asked for
  const connect = () => {
    const url = readFile("url");
    const token = readFile("token");
    if (!url || !token) {
      log(`not paired: no url or token in ${DIR}`);
      return retry();
    }
    let ws;
    try {
      // the token as a subprotocol: the standard WebSocket API can't set headers, and this keeps it out of the URL
      ws = new WebSocket(url, ["hq-phone", `token.${token}`]);
    } catch (e) {
      log(`bad HQ address: ${e.message}`);
      return retry();
    }
    let ended = false;
    let heard = Date.now();
    let beat;
    const end = () => {
      if (ended) return;
      ended = true;
      clearInterval(beat);
      retry();
    };
    ws.addEventListener("open", () => {
      heard = Date.now();
      log("connected to HQ");
      ws.send(JSON.stringify({ type: "hello", name, node: process.version }));
      ws.send(JSON.stringify({ type: "heartbeat" }));
      beat = setInterval(() => {
        if (Date.now() - heard > SILENCE_MS) {
          log("HQ has gone quiet; reconnecting");
          try {
            ws.close();
          } catch {
            /* already going */
          }
          return end();
        }
        try {
          ws.send(JSON.stringify({ type: "heartbeat" }));
        } catch {
          end();
        }
      }, HEARTBEAT_MS);
    });
    ws.addEventListener("message", async (ev) => {
      heard = Date.now();
      backoff = 1000; // only an answer from HQ proves the link works
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg?.type !== "req" || typeof msg.id !== "string") return;
      const res = await handle(msg);
      try {
        ws.send(JSON.stringify(res));
      } catch {
        log("the connection dropped before the result could be sent");
      }
    });
    ws.addEventListener("error", () => {}); // always followed by close
    ws.addEventListener("close", (ev) => {
      if (ev.code === 4401) {
        log("HQ says this phone is no longer paired; pair again with phone_pair");
        hold = REFUSED_BACKOFF_MS;
      } else if (ev.code === 4409) {
        log("another client connected with this token");
        hold = MAX_BACKOFF_MS;
      } else if (!ended) log("disconnected from HQ");
      end();
    });
  };
  const retry = () => {
    const wait = Math.max(hold, backoff) * (0.8 + Math.random() * 0.4);
    hold = 0;
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    setTimeout(connect, wait);
  };
  connect();
}

async function main() {
  if (typeof WebSocket !== "function") {
    console.error(`This Node (${process.version}) has no WebSocket client. In Termux run: pkg upgrade nodejs`);
    process.exit(1);
  }
  claimPidFile();
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
  // a bug here mustn't end the only way back to this phone; the message may quote what was being handled, so it stays out of the log
  process.on("uncaughtException", (e) => log(`internal error: ${e?.name ?? "unknown"}`));
  process.on("unhandledRejection", (e) => log(`internal error: ${e?.name ?? "unknown"}`));
  log(`starting (node ${process.version})`);
  run("termux-wake-lock", [], { timeoutMs: opTimeout("status") }).then(
    () => log("wake lock held"),
    (e) => log(`no wake lock (${e.code}): Android may suspend this client`),
  );
  dial(await deviceName());
}

main();
