/**
 * The operator's apartment gate, through the MyQ Community app in an Android emulator on this machine. MyQ has no usable
 * API, and the operator's phone can't be automated while it's locked, so the emulator keeps a screen of its own.
 *
 * One tap opens a real, shared gate with no confirmation. So: only this exact gate, its button read from the screen
 * within the last minute and a half with MyQ still in front; one tap per request, with no cooldown between fresh requests. The tool's gating in garth-tools.ts keeps it to turns the
 * operator started while present, never a task, an event or a schedule.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

/** The name of the gate button on MyQ's screen: GARTH_GATE_NAME in .env (the default is only a placeholder). */
export const GATE_NAME = process.env.GARTH_GATE_NAME || "Example Gate";
const PACKAGE = "com.chamberlain.myq.community";
/** Android Studio's place on a Mac. Elsewhere, the PATH: a service under WSL hasn't Windows' on it, so it needs HQ_ADB. */
export const defaultAdb = (platform: string = process.platform, home = os.homedir()) => (platform === "darwin" ? path.join(home, "Library/Android/sdk/platform-tools/adb") : "adb");

export interface GateButton { name: string; status: string; x: number; y: number }

const attr = (node: string, key: string) => new RegExp(`\\b${key}="([^"]*)"`).exec(node)?.[1] ?? "";
const bounds = (node: string) => {
  const m = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attr(node, "bounds"));
  return m ? { l: +m[1], t: +m[2], r: +m[3], b: +m[4] } : null;
};

/** The named gate on a `uiautomator dump`: an exact name, inside the panel it's the label of, with its status. */
export function findGate(xml: string, name = GATE_NAME): GateButton | null {
  const nodes = xml.match(/<node [^>]*>/g) ?? [];
  const label = nodes.find((n) => attr(n, "resource-id").endsWith("device_name") && attr(n, "text") === name);
  const at = label && bounds(label);
  if (!at) return null;
  const inside = (n: string) => {
    const b = bounds(n);
    return !!b && b.l <= at.l && b.t <= at.t && b.r >= at.r && b.b >= at.b;
  };
  const panel = nodes.find((n) => attr(n, "resource-id").endsWith("panel_access_point") && attr(n, "clickable") === "true" && inside(n));
  const box = panel && bounds(panel);
  if (!box) return null;
  const status = nodes.find((n) => {
    const b = bounds(n);
    return attr(n, "resource-id").endsWith("device_status") && !!b && b.l >= box.l && b.t >= box.t && b.r <= box.r && b.b <= box.b;
  });
  return { name, status: status ? attr(status, "text") : "unknown", x: Math.round((box.l + box.r) / 2), y: Math.round((box.t + box.b) / 2) };
}

/** Windows' adb.exe ends its lines with carriage returns. */
export const cleanAdbOutput = (out: string) => out.replace(/\r/g, "");

/**
 * spawn, not execFile: execFile ignores a stdio option and always gives the child a stdin pipe, and adb.exe through WSL
 * interop consumes stdin. No shell at either end: an argument with a pipe in it reaches the device's shell whole.
 */
export function runAdb(bin: string, args: string[], { timeout = 20_000, maxBuffer = 8 * 1024 * 1024 } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
    };
    // Doesn't wait for the close: something adb started may hold the pipe open long after it's killed.
    const giveUp = (why: string) => {
      child.kill();
      settle(() => reject(new Error(why)));
    };
    const timer = setTimeout(() => giveUp(`adb timed out after ${timeout} ms`), timeout);
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      out += d;
      if (out.length > maxBuffer) giveUp("adb's output was too long");
    });
    child.on("error", (e) => settle(() => reject(e)));
    child.on("close", (code, signal) => settle(() => (code === 0 ? resolve(cleanAdbOutput(out)) : reject(new Error(`adb exited (${signal ?? code})`)))));
  });
}

/** What the gate reaches outside itself: swapped for fakes in the tests, so they never touch a real emulator. */
interface GateDeps {
  adb(args: string[]): Promise<string>;
  wait(ms: number): Promise<void>;
  now(): number;
  /** One operator notification, set by watchGate: unset, nobody is told. */
  notify(title: string, body: string, level: "warn" | "info"): void;
  log(line: string): void;
  /** One PowerShell command on Windows, for the emulator's host process: only a full restart uses it. */
  powershell(command: string): Promise<string>;
}
export const DEFAULT_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
export const DEFAULT_EMULATOR_TASK = "MyQ Emulator";
const realDeps: GateDeps = {
  // Read on each call: index.ts imports this file before it loads .env, which is the only place a service's settings can be.
  adb: (args) => runAdb(process.env.HQ_ADB ?? defaultAdb(), ["-s", process.env.HQ_GATE_DEVICE ?? "emulator-5554", ...args]),
  powershell: (command) => runAdb(process.env.HQ_POWERSHELL || DEFAULT_POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", command], { timeout: 60_000 }),
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  notify: () => {},
  log: (line) => console.log(`[gate] ${line}`),
};
let deps: GateDeps = { ...realDeps };
const adb = (...args: string[]) => deps.adb(args);

/** Words on the screen, not the dump's attributes: every node has password="false". */
export const asksForLogin = (xml: string) => /\b(?:text|content-desc)="[^"]*(?:sign in|log in|password)[^"]*"/i.test(xml);

const dump = () => adb("exec-out", "uiautomator", "dump", "/dev/tty").catch(() => "");
const wait = (ms: number) => deps.wait(ms);

/** Whether these words, all of them, are simply a request to open the gate: HQ then presses without waiting for a brain. */
export const isOpenGate = (heard: string) =>
  /^(?:(?:hey|hi|okay|ok)\s+)?(?:g\.?a\.?r\.?t\.?h\.?[,\s]+)?(?:(?:please|can you|could you|would you)\s+)?open (?:the |my )?gate(?:,?\s*please)?[\s.!?]*$/i.test(heard.trim());

/**
 * Reading MyQ's screen takes nearly three seconds, too long to do on each press: so it's read every WATCH_MS, ahead of
 * time. A press may use a reading up to READY_MS old if MyQ is still in front, and otherwise reads the screen itself.
 */
const WATCH_MS = 30_000;
const READY_MS = 90_000;
let ready: { gate: GateButton; at: number } | null = null;

const isInFront = () => adb("shell", "dumpsys activity activities | grep -m1 topResumedActivity").then((out) => out.includes(`${PACKAGE}/`), () => false);

/**
 * Healing an emulator that has lost the internet. On 2026-11-06 it started with Wi-Fi and mobile data saved as off, and
 * MyQ showed only its Bluetooth notice, with no gate list. Checked only when a read can't find the gate (or the emulator
 * has just appeared), so a healthy 30-second read costs nothing more. Healing escalates: radios on; then, if they're on
 * but connect to nothing (2026-11-20: Wi-Fi "enabled", supplicant DISCONNECTED, no route), Wi-Fi and data cycled off
 * and on once; then MyQ restarted; and if it's still offline after all that, the full emulator restart below, under
 * its hourly limit and never during a gate request. It sends no input of any kind, so it can't press anything.
 */
const HEAL_GAP_MS = 3 * 60_000; // at most one healing attempt this often, whoever asks
const NOTIFY_AFTER_MS = 5 * 60_000; // offline this long despite healing: tell the operator, once
const BACKGROUND_HEAL_MS = 60_000; // how long a read ahead waits on healing
const HEAL_MS = 90_000; // how long healing itself may take, whoever waits on it: it carries on after a request's reply
const REQUEST_HEAL_MS = 20_000; // how long a gate request waits on healing before saying it's offline
/** One shell line, one adb call: the saved radio settings, one ping with a two-second limit, and whether any route leads out. */
export const NET_CHECK = "settings get global wifi_on; settings get global mobile_data; ping -c 1 -W 2 8.8.8.8 >/dev/null 2>&1 && echo ping-ok || echo ping-fail; ip route get 8.8.8.8 >/dev/null 2>&1 && echo route-ok || echo route-none";

/** route: null when the check didn't say. */
export interface NetState { wifi: boolean | null; data: boolean | null; ping: boolean; route: boolean | null }
export function parseNet(out: string): NetState {
  const [w, d] = out.split("\n").map((s) => s.trim());
  const flag = (s?: string) => (s === "1" ? true : s === "0" ? false : null);
  return { wifi: flag(w), data: flag(d), ping: /\bping-ok\b/.test(out), route: /\broute-ok\b/.test(out) ? true : /\broute-none\b/.test(out) ? false : null };
}
/** MyQ's own words when it has no internet. */
export const saysOffline = (xml: string) => /\btext="[^"]*not connected to the internet[^"]*"/i.test(xml);
/** Why the emulator counts as offline, or null. A failed ping alone doesn't count: an emulator may not pass ICMP. */
export function offlineReason(xml: string, net: NetState | null): string | null {
  if (saysOffline(xml)) return "MyQ says it isn't connected to the internet";
  if (net && !net.ping && net.wifi === false && net.data === false) return "Wi-Fi and mobile data are both off";
  return null;
}

const freshHealth = () => ({
  seen: false, // the emulator answered the last read
  offlineSince: null as number | null,
  reason: "",
  lastHeal: -Infinity,
  healing: null as Promise<GateButton | null> | null,
  notified: false,
  restartWanted: false, // healing failed during a gate request: the full restart waits for it to end
});
let health = freshHealth();

const netState = () => adb("shell", NET_CHECK).then(parseNet, () => null);

/**
 * Radios on; cycled off and on once if they're on but connected to nothing; then MyQ restarted if it still has no gate
 * list. The gate if MyQ shows it again, else null, and the caller escalates to a full restart.
 */
async function heal(net: NetState | null, xml: string, deadline: number): Promise<GateButton | null> {
  const left = () => deps.now() < deadline;
  let state = net;
  const poll = async (tries: number, ms: number) => {
    for (let i = 0; i < tries && !state?.ping && left(); i++) {
      await wait(ms);
      state = await netState();
    }
  };
  const radiosOn = async () => {
    await adb("shell", "svc", "wifi", "enable").catch(() => {});
    await adb("shell", "svc", "data", "enable").catch(() => {});
  };
  if (!state?.ping) {
    deps.log("healing: turning Wi-Fi and mobile data on");
    await radiosOn();
    await poll(4, 2500);
    if (!state?.ping && !state?.wifi && !state?.data) {
      deps.log("healing: Wi-Fi and data are still off");
      return null;
    }
  }
  // radios on that connect to nothing: enabling them again does nothing, so they're cycled, once
  if (!state?.ping && left() && (state?.route === false || saysOffline(xml))) {
    deps.log(`healing: the radios are on but there's no connection (${state?.route === false ? "no route out" : "MyQ says it's offline"}); cycling Wi-Fi and data off and on`);
    await adb("shell", "svc", "wifi", "disable").catch(() => {});
    await adb("shell", "svc", "data", "disable").catch(() => {});
    await wait(3000);
    await radiosOn();
    await poll(10, 3000);
    deps.log(state?.ping ? "healing: cycling the radios brought the network back" : "healing: still no connection after cycling the radios");
  }
  // no ping reply but a route out: maybe only ICMP is blocked, so MyQ gets its chance; no route, and it has none
  if (!left() || (!state?.ping && state?.route === false)) return null;
  let gate = findGate(await dump());
  if (gate) {
    deps.log("healing: the network is back and MyQ shows the gate");
    return gate;
  }
  deps.log(`healing: ${state?.ping ? "the network is back" : "no ping reply, but a radio is on"}; restarting MyQ`);
  await adb("shell", "am", "force-stop", PACKAGE).catch(() => {});
  await adb("shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1").catch(() => {});
  for (let i = 0; i < 4 && !gate && left(); i++) {
    await wait(i ? 1500 : 2500);
    gate = findGate(await dump());
  }
  deps.log(gate ? "healing: MyQ shows the gate again" : "healing: MyQ still has no gate list after a restart");
  return gate;
}

function backOnline() {
  if (health.offlineSince === null) return;
  deps.log(`back online after ${Math.round((deps.now() - health.offlineSince) / 1000)} s`);
  if (health.notified) deps.notify("The gate's emulator is back online", "MyQ shows the gate again, so G.A.R.T.H. can open it.", "info");
  health.offlineSince = null;
  health.notified = false;
}

const until = <T>(p: Promise<T>, deadline: number, otherwise: T) =>
  Promise.race([p, new Promise<T>((r) => setTimeout(() => r(otherwise), Math.max(0, deadline - deps.now())).unref())]);

/**
 * After a read without the gate: is the emulator offline, and if so heal it (rate-limited), waiting until the
 * deadline at most. gate is set only when healing brought MyQ's gate list back.
 */
async function checkNetwork(xml: string, deadline: number): Promise<{ offline: boolean; gate: GateButton | null }> {
  const net = await netState();
  const why = offlineReason(xml, net);
  if (!why) {
    backOnline();
    return { offline: false, gate: null };
  }
  if (health.offlineSince === null) {
    health.offlineSince = deps.now();
    deps.log(`offline: ${why}`);
  }
  health.reason = why;
  if (!health.healing && !freeze.running && deps.now() - health.lastHeal >= HEAL_GAP_MS) {
    health.lastHeal = deps.now();
    deps.log(`healing: starting (${why})`);
    // its own deadline, not the caller's: a request stops waiting long before escalation is due, and it still happens
    health.healing = heal(net, xml, deps.now() + HEAL_MS)
      .catch(() => null)
      .then((gate) => {
        if (!gate) restartOffline();
        return gate;
      })
      .finally(() => { health.healing = null; });
  }
  const gate = health.healing ? await until(health.healing, deadline, null) : null;
  if (gate) {
    backOnline();
    return { offline: true, gate };
  }
  if (!health.notified && !freeze.notified && deps.now() - health.offlineSince >= NOTIFY_AFTER_MS) {
    health.notified = true;
    deps.log("still offline after 5 minutes: telling the operator");
    deps.notify(
      "The gate's emulator is offline",
      `MyQ on the emulator has had no internet for over 5 minutes (${health.reason}), so G.A.R.T.H. can't open the gate. Turning Wi-Fi and data on, cycling them, restarting MyQ and restarting the emulator haven't brought it back yet; it keeps trying every few minutes.`,
      "warn",
    );
  }
  return { offline: true, gate: null };
}

/** Healing didn't bring the gate back: the full restart, unless a gate request is in progress, which it then follows. */
function restartOffline() {
  if (freeze.requests > 0) {
    if (!health.restartWanted) deps.log("still offline after healing, but a gate request is in progress: restarting the emulator after it");
    health.restartWanted = true;
    return;
  }
  health.restartWanted = false;
  if (freeze.running) return;
  freeze.reason = `offline: ${health.reason}`;
  deps.log(`still offline after healing (${health.reason}): a full restart`);
  startRestart("offline");
}

async function readAhead() {
  if (freeze.running) return void (ready = null); // a full restart owns the emulator until it's done
  if ((await adb("get-state").catch(() => "")).trim() !== "device") {
    ready = null;
    health.seen = false;
    badRead("adb doesn't see the emulator as a device");
    return;
  }
  // at HQ's start or the emulator's return: check the network even if the gate shows, as the 2026-11-06 outage began at startup
  const firstSeen = !health.seen;
  health.seen = true;
  const overloaded = deps.now() - freeze.lastRestartDone >= BOOT_GRACE_MS ? loadReason(await adb("shell", LOAD_CHECK).then(parseLoad, () => null)) : null;
  if (!(await isInFront())) {
    ready = null;
    await adb("shell", "input", "keyevent", "KEYCODE_WAKEUP").catch(() => {});
    await adb("shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1").catch(() => {});
    await wait(1000);
  }
  const xml = await dump();
  const why = frozenReason(xml) ?? overloaded;
  if (why) {
    // a screen that can't be read isn't an offline one: no network healing, which would only restart MyQ
    ready = null;
    badRead(why);
    return;
  }
  const gate = findGate(xml);
  goodRead(!!gate);
  ready = gate ? { gate, at: Date.now() } : null;
  if (gate && !firstSeen) return backOnline();
  const healed = await checkNetwork(xml, deps.now() + BACKGROUND_HEAL_MS);
  if (healed.gate) {
    ready = { gate: healed.gate, at: Date.now() };
    goodRead(true);
  }
}

/**
 * Recovering a frozen emulator. On 2026-11-08 the guest grew overloaded (load 10 to 47 on 4 vCPUs) and a "System UI
 * isn't responding" dialog covered MyQ, so dumps showed only that dialog or no root node at all. A reboot inside the
 * guest didn't clear it, nor did crashing System UI; a full restart of the host process did. So: a few bad reads in a
 * row (one slow read isn't enough), then the emulator is killed and started again through its scheduled task on
 * Windows. Recovery sends one input, the wake key, and never anything that could press: no taps, no swipes, and no
 * answer to an ANR dialog's buttons.
 */
const FREEZE_READS = 3; // consecutive bad read-aheads, 30 s apart: about 90 seconds
const LOAD_PER_CPU = 3; // a 1-minute load this many times the guest's CPUs counts as overloaded
const RESTARTS_PER_HOUR = 3;
const BOOT_LIMIT_MS = 3 * 60_000;
const BOOT_GRACE_MS = 5 * 60_000; // a cold boot is busy: load isn't held against it for a while
const DAILY_HOUR = 4; // local time
const ANIMATION_SCALES = ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"];
/** One shell line, one adb call: the guest's load averages and its CPU count. */
export const LOAD_CHECK = "cat /proc/loadavg; grep -c ^processor /proc/cpuinfo";

export function parseLoad(out: string): { load: number; cpus: number } | null {
  const [avg, cpus] = out.split("\n").map((s) => s.trim());
  const load = Number.parseFloat(avg?.split(/\s+/)[0] ?? "");
  const n = Number.parseInt(cpus ?? "", 10);
  return Number.isFinite(load) && n > 0 ? { load, cpus: n } : null;
}
const loadReason = (l: { load: number; cpus: number } | null) =>
  l && l.load >= LOAD_PER_CPU * l.cpus ? `the guest's load average is ${l.load} on ${l.cpus} CPUs` : null;

/** Why a screen dump says the emulator is frozen, or null. Any app's ANR dialog counts, as does an empty or failed dump. */
export function frozenReason(xml: string): string | null {
  if (/isn(?:'|&apos;|’)t responding/i.test(xml)) return "an app-not-responding dialog covers the screen";
  if (/null root node/i.test(xml)) return "the screen dump has no root node";
  if (!/<node\b/.test(xml)) return "the screen dump came back empty";
  return null;
}

export const FROZE_NOTE = "The gate's emulator froze, so nothing was pressed. I'm restarting it now; ask me again in about two minutes.";
const RESTARTING_NOTE = "The gate's emulator is restarting, so nothing was pressed. Ask me again in about two minutes.";
const LIMITED_NOTE = "The gate's emulator froze, so nothing was pressed. I've already restarted it as often as I'm allowed this hour, so it needs a look on the PC.";
export const OFFLINE_NOTE = "The gate's emulator is offline, so nothing was pressed. I'm bringing it back online now; ask me again in a minute or two.";
const OFFLINE_RESTARTING_NOTE = "The gate's emulator is offline, so nothing was pressed. I'm restarting it to bring it back; ask me again in about two minutes.";

type RestartWhy = "frozen" | "daily" | "offline";
const freshFreeze = () => ({
  strikes: 0,
  reason: "",
  restarts: [] as number[], // when each full restart began, for the hourly limit
  running: null as Promise<boolean> | null,
  runningWhy: "" as "" | RestartWhy,
  lastRestartDone: -Infinity,
  limitLogged: false,
  notified: false, // the operator was warned, and is owed one notice when the gate is back
  lastDaily: "",
  requests: 0, // gate requests in progress
});
let freeze = freshFreeze();

function badRead(why: string) {
  freeze.strikes++;
  freeze.reason = why;
  deps.log(`bad read ${freeze.strikes}/${FREEZE_READS}: ${why}`);
  if (freeze.strikes < FREEZE_READS) return;
  // never pulled out from under a request: it may be about to press
  if (freeze.requests > 0) return deps.log("frozen, but a gate request is in progress: restarting after it");
  startRestart("frozen");
}

function goodRead(gateShown: boolean) {
  if (freeze.strikes) deps.log(`the emulator answers again after ${freeze.strikes} bad read${freeze.strikes > 1 ? "s" : ""}`);
  freeze.strikes = 0;
  freeze.limitLogged = false;
  if (gateShown) gateBack();
}

function gateBack() {
  if (!freeze.notified) return;
  freeze.notified = false;
  deps.log("the gate is back: telling the operator");
  deps.notify("The gate's emulator is back", "MyQ shows the gate again, so G.A.R.T.H. can open it.", "info");
}

function warnOnce(title: string, body: string) {
  if (freeze.notified || health.notified) return; // one warning per outage, offline or frozen
  freeze.notified = true;
  deps.log(`telling the operator: ${title}`);
  deps.notify(title, body, "warn");
}

/** Starts a full restart unless one is running or the hourly limit is reached. Doesn't wait for it. */
function startRestart(why: RestartWhy): "started" | "running" | "limited" {
  if (freeze.running) return "running";
  const now = deps.now();
  freeze.restarts = freeze.restarts.filter((t) => now - t < 60 * 60_000);
  if (freeze.restarts.length >= RESTARTS_PER_HOUR) {
    if (!freeze.limitLogged) deps.log(`restart limit reached: ${RESTARTS_PER_HOUR} full restarts in the last hour`);
    freeze.limitLogged = true;
    if (why === "offline") {
      warnOnce(
        "The gate's emulator is offline",
        `MyQ on the emulator is still offline (${health.reason}) after ${RESTARTS_PER_HOUR} full restarts in the last hour, so G.A.R.T.H. can't open the gate. It keeps healing the network every few minutes, but it needs a look on the PC.`,
      );
    } else {
      warnOnce(
        "The gate's emulator is frozen",
        `The emulator for MyQ has frozen again (${freeze.reason || why}) after ${RESTARTS_PER_HOUR} full restarts in the last hour, so G.A.R.T.H. can't open the gate. It needs a look on the PC.`,
      );
    }
    return "limited";
  }
  freeze.restarts.push(now);
  freeze.runningWhy = why;
  freeze.running = restartEmulator(why)
    .catch((e) => { deps.log(`restart: failed (${e instanceof Error ? e.message : e})`); return false; })
    .then((ok) => {
      freeze.lastRestartDone = deps.now();
      // offline: the 5-minute warning, or the limit's, says so; one failed restart alone isn't news yet
      if (!ok && why !== "offline") {
        warnOnce(
          "The gate's emulator didn't come back",
          `G.A.R.T.H. restarted the emulator for MyQ (${why === "daily" ? "its daily restart" : freeze.reason}), but MyQ's gate list didn't come back, so the gate can't be opened. It tries again if it stays frozen, up to ${RESTARTS_PER_HOUR} times an hour.`,
        );
      }
      return ok;
    })
    .finally(() => { freeze.running = null; freeze.runningWhy = ""; });
  return "started";
}

const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** The full restart that fixed 2026-11-08: the host process killed and started again, then MyQ brought to its gate list. */
async function restartEmulator(why: RestartWhy): Promise<boolean> {
  const task = process.env.HQ_GATE_EMULATOR_TASK || DEFAULT_EMULATOR_TASK;
  ready = null;
  freeze.strikes = 0;
  deps.log(`restart (${why === "daily" ? "daily" : why === "offline" ? health.reason : `frozen: ${freeze.reason}`}): emu kill`);
  await adb("emu", "kill").catch(() => {});
  await wait(10_000);
  deps.log("restart: stopping any emulator.exe and qemu-system-x86_64-headless.exe left on Windows");
  await deps.powershell("Get-Process -Name emulator,qemu-system-x86_64-headless -ErrorAction SilentlyContinue | Stop-Process -Force").catch(() => {});
  await wait(3000);
  deps.log(`restart: starting the scheduled task ${task}`);
  await deps.powershell(`Start-ScheduledTask -TaskName ${psQuote(task)}`);
  const bootBy = deps.now() + BOOT_LIMIT_MS;
  let booted = false;
  while (!booted && deps.now() < bootBy) {
    await wait(5000);
    booted = (await adb("get-state").catch(() => "")).trim() === "device" && (await adb("shell", "getprop", "sys.boot_completed").catch(() => "")).trim() === "1";
  }
  if (!booted) {
    deps.log(`restart: the emulator didn't finish booting within ${BOOT_LIMIT_MS / 60_000} minutes`);
    return false;
  }
  deps.log("restart: booted; animation scales to 0");
  for (const scale of ANIMATION_SCALES) await adb("shell", "settings", "put", "global", scale, "0").catch(() => {});
  deps.log("restart: waking the screen and launching MyQ");
  await adb("shell", "input", "keyevent", "KEYCODE_WAKEUP").catch(() => {});
  await adb("shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1").catch(() => {});
  let gate: GateButton | null = null;
  for (let i = 0; i < 6 && !gate; i++) {
    await wait(i ? 2500 : 4000);
    gate = findGate(await dump());
  }
  if (!gate) {
    deps.log("restart: no gate list yet; healing the network");
    health.lastHeal = deps.now();
    gate = await heal(await netState(), await dump(), deps.now() + HEAL_MS).catch(() => null);
  }
  if (!gate) {
    deps.log("restart: MyQ shows no gate list after the restart");
    return false;
  }
  deps.log("restart: done, MyQ shows the gate");
  ready = { gate, at: Date.now() };
  freeze.strikes = 0;
  backOnline();
  gateBack();
  return true;
}

/** Once a day at DAILY_HOUR, a restart before the slow build-up of 2026-11-08 can happen: never during a request. */
function dailyRestart() {
  const at = new Date(deps.now());
  const day = at.toDateString();
  if (at.getHours() !== DAILY_HOUR || freeze.lastDaily === day) return;
  if (freeze.requests > 0) return deps.log("daily restart: a gate request is in progress, trying again in a minute");
  freeze.lastDaily = day;
  if (deps.now() - freeze.lastRestartDone < 60 * 60_000 || freeze.running) return deps.log("daily restart: skipped, the emulator was restarted within the hour");
  deps.log("daily restart: starting");
  startRestart("daily");
}

/** For the tests only: fakes in place of adb, the clock and notifications, and a fresh state. */
export const gateTesting = {
  use(d: Partial<GateDeps>) { deps = { ...deps, ...d }; },
  // PowerShell is never real in a test: a restart there would kill the operator's emulator
  reset() { deps = { ...realDeps, powershell: () => Promise.reject(new Error("no PowerShell in tests")) }; health = freshHealth(); freeze = freshFreeze(); ready = null; },
  readAhead,
  dailyRestart,
  healing: () => health.healing,
  restarting: () => freeze.running,
};

/** At boot. Quiet if the emulator isn't running. notify reaches the operator if the emulator stays offline. */
export function watchGate({ notify }: { notify?: GateDeps["notify"] } = {}) {
  if (notify) deps.notify = notify;
  let looking = false; // a read that waits on healing can outlast WATCH_MS: the next one waits its turn
  const look = () => {
    if (looking) return;
    looking = true;
    void readAhead().catch(() => { ready = null; }).finally(() => { looking = false; });
  };
  look();
  setInterval(look, WATCH_MS).unref();
  setInterval(dailyRestart, 60_000).unref();
}

/** Press the gate's button once. Errors come as sentences you can say. */
export async function gateOpen(now = Date.now()) {
  freeze.requests++;
  try {
    return await pressGate(now);
  } finally {
    // a full restart that healing wanted during this request starts once it's over
    if (--freeze.requests === 0 && health.restartWanted) restartOffline();
  }
}

async function pressGate(now: number) {
  const fail = (note: string) => ({ ok: false, pressed: false, note });
  // mid-restart the emulator may be gone or half booted: no waiting on it, and nothing pressed
  if (freeze.running) return fail(freeze.runningWhy === "daily" ? RESTARTING_NOTE : freeze.runningWhy === "offline" ? OFFLINE_RESTARTING_NOTE : FROZE_NOTE);
  let found: GateButton | null = ready && now - ready.at < READY_MS && (await isInFront()) ? ready.gate : null;
  if (!found) {
    const state = await adb("get-state").catch(() => "");
    if (state.trim() !== "device") return fail("The Android emulator isn't running on the Headquarters machine, so I can't reach MyQ.");
    await adb("shell", "input", "keyevent", "KEYCODE_WAKEUP").catch(() => {});
    await adb("shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1").catch(() => {});
    let xml = "";
    for (let attempt = 0; attempt < 5 && !found; attempt++) {
      await wait(attempt ? 1500 : 800);
      xml = await dump();
      found = findGate(xml);
      if (!found && asksForLogin(xml)) return fail("MyQ on the emulator is asking for a login, so nothing was pressed.");
      if (!found && saysOffline(xml)) break; // no use waiting: healing's turn
      if (!found && xml && frozenReason(xml)) break; // an ANR dialog or a missing root node doesn't clear by waiting
    }
    const frozen = found ? null : frozenReason(xml);
    if (frozen) {
      // one bad read alone could be a slow one; after a bad read ahead as well, it's a freeze, and the request doesn't wait out the restart
      freeze.reason = frozen;
      deps.log(`gate request: ${frozen}`);
      if (++freeze.strikes < 2) return fail("The gate's emulator isn't responding right now, so nothing was pressed. Ask me again in a minute.");
      return fail(startRestart("frozen") === "limited" ? LIMITED_NOTE : FROZE_NOTE);
    }
    if (!found) {
      // healing touches nothing that presses; a gate it brings back in time gets this request's one press, below
      const net = await checkNetwork(xml, deps.now() + REQUEST_HEAL_MS);
      if (net.offline && !net.gate) return fail(OFFLINE_NOTE);
      found = net.gate;
    }
  }
  if (!found) return fail(`I couldn't find ${GATE_NAME} on MyQ's screen, so nothing was pressed.`);
  // Fire and forget, as the operator asked: a press that lands counts, with no check that MyQ logged it.
  const landed = await adb("shell", "input", "tap", String(found.x), String(found.y)).then(() => true, () => false);
  return landed
    ? { ok: true, pressed: true, gate: found.name, note: "Pressed." }
    : fail("The press didn't reach the emulator, so the gate may not be opening.");
}
