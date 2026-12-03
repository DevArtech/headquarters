import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { censorDir, censorSeenBefore, censorSeenFile, censorSocket, type CensorFillField, type CensorSample, type CredentialValues, type FillRule } from "./censor-client.js";
import { CensorEngine } from "./censor-finder.js";
import { desktopSessionName } from "./desktop-view.js";

/**
 * One session's censor, as a process of its own, so that HQ restarting leaves it running and the pilot's tools need no route to HQ.
 *
 *   tsx apps/hq/src/censor-daemon.ts --session x [--url <first page>] [--no-setup] [--no-switch] [--no-lockdown] [--forget]
 *
 * It prepares the guest's Edge (censor-setup.ps1), keeps a relay into the guest (censor-relay.ps1), runs the finder, and serves a
 * Unix socket in a 0700 directory: samples, a field list without values, and fills. The pilot has no shell on this host, and its
 * tools go through nothing but pilotScreenshot, which asks for samples.
 *
 * Starting it for a session prepares that session, which closes any Edge running there, so it never starts by itself: HQ's viewers
 * only connect if it's already up.
 */

const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const here = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));
const windowsPath = (p: string) => execFileSync("wslpath", ["-w", p], { encoding: "utf8", timeout: 5000 }).trim();

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const session = desktopSessionName(option("session"));
if (!session) {
  console.error("--session must be the short name of a session");
  process.exit(2);
}

fs.mkdirSync(censorDir(), { recursive: true, mode: 0o700 });
fs.chmodSync(censorDir(), 0o700);
const portFile = path.join(censorDir(), `${session.toLowerCase()}.port`);
const socketPath = censorSocket(session);
const filledFile = path.join(censorDir(), `${session.toLowerCase()}.filled`);

function readFilled(): string[] {
  try {
    return fs.readFileSync(filledFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string);
  } catch {
    return [];
  }
}

if (flag("forget")) {
  for (const f of [portFile, censorSeenFile(session), filledFile]) fs.rmSync(f, { force: true });
  console.log(`forgot session ${session}`);
  process.exit(0);
}

function alreadyRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(socketPath);
    probe.once("connect", () => (probe.destroy(), resolve(true)));
    probe.once("error", () => resolve(false));
  });
}

function setup(port: number, keepEdge: boolean) {
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", windowsPath(here("censor-setup.ps1")), "-Session", session!, "-Port", String(port)];
  const url = option("url");
  if (url) args.push("-StartUrl", url);
  if (keepEdge) args.push("-KeepEdge");
  if (flag("no-lockdown")) args.push("-NoLockdown");
  const out = execFileSync(POWERSHELL, args, { encoding: "utf8", cwd: "/mnt/c", timeout: 300_000 });
  const line = out.trim().split(/\r?\n/).pop() ?? "";
  const result = JSON.parse(line) as { ok: boolean; error?: string; browser?: string; listen?: string[]; ms?: number };
  if (!result.ok) throw new Error(result.error ?? "the guest could not be prepared");
  console.log(`[censor] ${session}: Edge ${result.browser} listening on ${result.listen?.join(",")} (${result.ms} ms to prepare)`);
}

// Serves before anything else, so a pilot asking during the guest's boot is told why rather than finding nothing
const subscribers = new Set<net.Socket>();
const engine = new CensorEngine({
  send: (line) => relay?.stdin?.writable && relay.stdin.write(line + "\n"),
  switchTypes: !flag("no-switch"),
  seenBefore: censorSeenBefore(session),
  onSeen: () => {
    fs.writeFileSync(censorSeenFile(session!), `${new Date().toISOString()}\n`, { mode: 0o600 });
    console.log(`[censor] ${session}: a sensitive field has been seen`);
  },
  // Which fields, by origin, name and id, and never what's in them: a restart mustn't stop censoring a field with no sensitive name
  filledBefore: readFilled(),
  onFilled: (sig) => fs.appendFileSync(filledFile, `${JSON.stringify(sig)}\n`, { mode: 0o600 }),
  onSample: (s: CensorSample) => {
    const line = JSON.stringify({ sample: s }) + "\n";
    for (const c of subscribers) if (!c.destroyed && c.writableLength < 1 << 20) c.write(line);
    report(s);
  },
});

let lastReason: string | undefined;
function report(s: CensorSample) {
  const reason = s.ok ? undefined : s.reason;
  if (reason !== lastReason) console.log(`[censor] ${session}: ${reason ?? `sampling (browser ${s.browser})`}`);
  lastReason = reason;
}

async function answer(socket: net.Socket, m: { id?: number; op?: string; field?: CensorFillField; value?: string; rule?: FillRule; values?: CredentialValues }) {
  const reply = (result: unknown) => socket.destroyed || socket.write(JSON.stringify({ id: m.id, result }) + "\n");
  switch (m.op) {
    case "subscribe":
      subscribers.add(socket);
      if (engine.last) socket.write(JSON.stringify({ sample: engine.last }) + "\n");
      break;
    case "sample":
      reply(await engine.nextSample());
      break;
    case "fields":
      reply(engine.fieldList());
      break;
    case "timings":
      reply({ durations: engine.durations });
      break;
    case "fill":
      if (!m.field || typeof m.value !== "string") return reply({ ok: false, error: "a fill needs a field and a value" });
      reply(await engine.fill(m.field, m.value));
      break;
    case "page":
      // the page showing, for the human-check gate's skip (pilot-gate.ts): an address, nothing of what's on it
      reply(await engine.topPage());
      break;
    case "survey":
      if (!m.rule) return reply({ ok: false, error: "a survey needs a rule" });
      reply(await engine.surveyFill(m.rule));
      break;
    case "fillset":
      if (!m.rule || !m.values) return reply({ ok: false, error: "a fill needs a rule and values" });
      reply(await engine.fillSet(m.rule, m.values));
      break;
    default:
      reply({ error: "unknown request" });
  }
}

let relay: ChildProcess | undefined;
let relayFailures = 0;
let stopping = false;

function startRelay(port: number) {
  const started = Date.now();
  const child = spawn(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", windowsPath(here("censor-relay.ps1")), "-Session", session!, "-Port", String(port)], { cwd: "/mnt/c", stdio: ["pipe", "pipe", "pipe"] });
  relay = child;
  child.on("error", () => {});
  child.stdin!.on("error", () => {});
  readline.createInterface({ input: child.stdout! }).on("line", (line) => {
    if (line.startsWith('{"bridge":"up"')) engine.link(true);
    engine.heard(line);
  });
  child.stderr!.on("data", (d: Buffer) => {
    const text = d.toString().replace(/^pid=\d+\s*/gm, "").trim();
    // the relay carries fills: an error quoting what it was sending never reaches a log
    if (text && !/insertText|dispatchKeyEvent|callFunctionOn/.test(text)) console.warn(`[censor] ${session}: relay says: ${text.slice(0, 300)}`);
  });
  child.once("close", () => {
    if (relay === child) relay = undefined;
    engine.link(false);
    if (stopping) return;
    relayFailures = Date.now() - started > 30_000 ? 0 : relayFailures + 1;
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(relayFailures, 5));
    console.warn(`[censor] ${session}: the relay stopped; trying again in ${wait} ms`);
    setTimeout(() => startRelay(port), wait);
  });
}

async function main() {
  if (await alreadyRunning()) {
    console.log(`[censor] ${session}: already running`);
    return;
  }
  fs.rmSync(socketPath, { force: true });

  const server = net.createServer((socket) => {
    socket.once("close", () => subscribers.delete(socket));
    socket.on("error", () => {}); // a client that gave up: its close is all there is to do about it
    // readline passes its input's errors on to itself, and an unheard error there ends this process
    readline.createInterface({ input: socket }).on("error", () => {}).on("line", (line) => {
      let m: { id?: number; op?: string };
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      void answer(socket, m).catch(() => {});
    });
  });
  const oldMask = process.umask(0o177);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  process.umask(oldMask);
  engine.start();

  const stop = () => {
    stopping = true;
    engine.stop();
    server.close();
    fs.rmSync(socketPath, { force: true });
    relay?.stdin?.destroy();
    relay?.kill();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  const known = fs.existsSync(portFile) ? Number(fs.readFileSync(portFile, "utf8")) : 0;
  // A new port for each session: anything that guesses at it, an address typed in Edge among them, has to find it first
  const port = known || 20_000 + crypto.randomInt(40_000);
  fs.writeFileSync(portFile, String(port), { mode: 0o600 });
  if (!flag("no-setup")) setup(port, !!known);
  startRelay(port);
}

void main().catch((e) => {
  console.error(`[censor] ${session}: ${(e as Error).message}`);
  fs.rmSync(socketPath, { force: true });
  process.exit(1);
});
