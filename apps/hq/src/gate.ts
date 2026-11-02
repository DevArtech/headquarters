/**
 * The operator's apartment gate, through the MyQ Community app in an Android emulator on this machine. MyQ has no usable
 * API, and the operator's phone can't be automated while it's locked, so the emulator keeps a screen of its own.
 *
 * One tap opens a real, shared gate with no confirmation. So: only this exact gate, its button read from the screen
 * within the last minute and a half with MyQ still in front; one tap per request; at most one press a minute. The tool's gating in garth-tools.ts keeps it to turns the
 * operator started while present, never a task, an event or a schedule.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

export const GATE_NAME = "Example Gate";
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

// Read on each call: index.ts imports this file before it loads .env, which is the only place a service's settings can be.
const adb = (...args: string[]) => runAdb(process.env.HQ_ADB ?? defaultAdb(), ["-s", process.env.HQ_GATE_DEVICE ?? "emulator-5554", ...args]);

/** Words on the screen, not the dump's attributes: every node has password="false". */
export const asksForLogin = (xml: string) => /\b(?:text|content-desc)="[^"]*(?:sign in|log in|password)[^"]*"/i.test(xml);

const COOLDOWN_MS = 60_000;
let lastPress = 0;

const dump = () => adb("exec-out", "uiautomator", "dump", "/dev/tty").catch(() => "");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

async function readAhead() {
  if (!(await isInFront())) {
    ready = null;
    await adb("shell", "input", "keyevent", "KEYCODE_WAKEUP").catch(() => {});
    await adb("shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1").catch(() => {});
    await wait(1000);
  }
  const gate = findGate(await dump());
  ready = gate ? { gate, at: Date.now() } : null;
}

/** At boot. Quiet if the emulator isn't running. */
export function watchGate() {
  const look = () => void readAhead().catch(() => { ready = null; });
  look();
  setInterval(look, WATCH_MS).unref();
}

/** Press the gate's button once. Errors come as sentences you can say. */
export async function gateOpen(now = Date.now()) {
  const fail = (note: string) => ({ ok: false, pressed: false, note });
  const since = now - lastPress;
  if (since < COOLDOWN_MS) return fail(`I pressed it ${Math.round(since / 1000)} seconds ago, so I won't press again for ${Math.ceil((COOLDOWN_MS - since) / 1000)} seconds.`);
  let found: GateButton | null = ready && now - ready.at < READY_MS && (await isInFront()) ? ready.gate : null;
  if (!found) {
    const state = await adb("get-state").catch(() => "");
    if (state.trim() !== "device") return fail("The Android emulator isn't running on the Headquarters machine, so I can't reach MyQ.");
    await adb("shell", "input", "keyevent", "KEYCODE_WAKEUP").catch(() => {});
    await adb("shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1").catch(() => {});
    for (let attempt = 0; attempt < 5 && !found; attempt++) {
      await wait(attempt ? 1500 : 800);
      const xml = await dump();
      found = findGate(xml);
      if (!found && asksForLogin(xml)) return fail("MyQ on the emulator is asking for a login, so nothing was pressed.");
    }
  }
  if (!found) return fail(`I couldn't find ${GATE_NAME} on MyQ's screen, so nothing was pressed.`);
  lastPress = Date.now(); // before the tap: a tap that errors may still have landed
  // Fire and forget, as the operator asked: a press that lands counts, with no check that MyQ logged it.
  const landed = await adb("shell", "input", "tap", String(found.x), String(found.y)).then(() => true, () => false);
  return landed
    ? { ok: true, pressed: true, gate: found.name, note: "Pressed." }
    : fail("The press didn't reach the emulator, so the gate may not be opening.");
}
