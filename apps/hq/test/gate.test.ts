import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { asksForLogin, cleanAdbOutput, DEFAULT_EMULATOR_TASK, DEFAULT_POWERSHELL, defaultAdb, findGate, FROZE_NOTE, frozenReason, GATE_NAME, gateOpen, gateTesting, isOpenGate, LOAD_CHECK, NET_CHECK, OFFLINE_NOTE, offlineReason, parseLoad, parseNet, runAdb } from "../src/gate.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir();
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A stand-in for adb: node running this script. */
function stubAdb(name: string, body: string) {
  const file = path.join(dir, `${name}.cjs`);
  fs.writeFileSync(file, body);
  return (args: string[] = [], opts?: { timeout?: number; maxBuffer?: number }) => runAdb(process.execPath, [file, ...args], opts);
}

const panel = (id: string, name: string, l: number) =>
  `<node resource-id="${id}panel_access_point" clickable="true" bounds="[${l},609][${l + 487},977]" />` +
  `<node resource-id="${id}device_status" text="Locked" bounds="[${l + 40},786][${l + 160},831]" />` +
  `<node resource-id="${id}device_name" text="${name}" bounds="[${l + 40},831][${l + 400},935]" />`;
const id = "com.chamberlain.myq.community:id/";

test("finds the right gate's panel among others", () => {
  const xml = panel(id, "Scott Ped Gate", 32) + panel(id, GATE_NAME, 561);
  assert.deepEqual(findGate(xml), { name: GATE_NAME, status: "Locked", x: 805, y: 793 });
});

test("a similar name doesn't count", () => {
  assert.equal(findGate(panel(id, "Example Gate 2", 32)), null);
  assert.equal(findGate(""), null);
});

test("only ever taps through the found gate, once", async () => {
  const { readFileSync } = await import("node:fs");
  const code = readFileSync(new URL("../src/gate.ts", import.meta.url), "utf8");
  assert.equal(code.match(/"tap"/g)?.length, 1);
  assert.match(code, /"tap", String\(found\.x\), String\(found\.y\)/);
  assert.doesNotMatch(code, /"swipe"|KEYCODE_ENTER|DPAD_CENTER/);
});

test("it can't be used by a schedule", async () => {
  const { readFileSync } = await import("node:fs");
  const code = readFileSync(new URL("../src/garth-tools.ts", import.meta.url), "utf8");
  assert.match(code, /OPERATOR_PRESENT = new Set\(\["gate_open"/);
});

test("a node's password attribute isn't a login screen; the words on it are", () => {
  assert.equal(asksForLogin('<node text="Scott Ped Gate" password="false" />'), false);
  assert.equal(asksForLogin('<node text="Log in to myQ" password="false" />'), true);
});

test("only a plain request to open the gate skips the brain", () => {
  for (const yes of ["Open the gate", "open the gate.", "Please open the gate", "Hey Garth, open the gate", "Can you open the gate?", "open gate", "open the gate please"]) assert.equal(isOpenGate(yes), true, yes);
  for (const no of ["Don't open the gate", "open the gate tomorrow at 8", "did you open the gate?", "how do I open the gate", "open the garage", "Text Avery to open the gate", ""]) assert.equal(isOpenGate(no), false, no);
});

test("carriage returns from Windows' adb.exe are stripped, single or doubled", () => {
  assert.equal(cleanAdbOutput("device\r\n"), "device\n");
  assert.equal(cleanAdbOutput("line one\r\r\nline two\r\n"), "line one\nline two\n");
  assert.equal(cleanAdbOutput("no returns\n"), "no returns\n");
});

test("a run of adb hands back clean output, so a device's state and its screen read as they do on a Mac", async () => {
  assert.equal(await stubAdb("state", `process.stdout.write(${JSON.stringify("device\r\n")})`)(), "device\n");
  const xml = panel(id, GATE_NAME, 561).replace(/></g, ">\r\n<");
  const seen = await stubAdb("dump", `process.stdout.write(${JSON.stringify(xml)})`)();
  assert.ok(!seen.includes("\r"));
  assert.deepEqual(findGate(seen), findGate(panel(id, GATE_NAME, 561)));
});

test("adb's stdin is ignored, not a pipe it could consume", async () => {
  const seen = await stubAdb("stdin", `const s = require("node:fs").fstatSync(0); console.log(s.isFIFO() || s.isSocket() ? "pipe" : s.isCharacterDevice() ? "null" : "other")`)();
  assert.equal(seen.trim(), "null");
});

test("the pipeline for the top activity arrives as one argument, for the device's shell and nothing before it", async () => {
  const line = "dumpsys activity activities | grep -m1 topResumedActivity";
  const seen = await stubAdb("argv", "console.log(JSON.stringify(process.argv.slice(2)))")(["-s", "emulator-5554", "shell", line]);
  assert.deepEqual(JSON.parse(seen), ["-s", "emulator-5554", "shell", line]);
});

test("a failed, missing, hung or runaway adb rejects, as the gate's guards expect", async () => {
  await assert.rejects(stubAdb("fails", "process.exit(1)")(), /adb exited \(1\)/);
  await assert.rejects(runAdb(path.join(dir, "no-such-adb"), []), /ENOENT/);
  await assert.rejects(stubAdb("hangs", "setInterval(() => {}, 1000)")([], { timeout: 200 }), /timed out/);
  await assert.rejects(stubAdb("floods", `process.stdout.write("x".repeat(5000)); setInterval(() => {}, 1000)`)([], { maxBuffer: 1000 }), /too long/);
});

test("HQ_ADB and HQ_GATE_DEVICE count when they're set after this file loads, as .env's are", async () => {
  // reports a device that isn't ready, so this never gets as far as a press, and it isn't a real adb anyway
  const stub = path.join(dir, "adb-offline");
  const calls = path.join(dir, "adb-offline-calls");
  fs.writeFileSync(stub, `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\nprintf 'offline\\r\\n'\n`, { mode: 0o755 });
  process.env.HQ_ADB = stub;
  process.env.HQ_GATE_DEVICE = "emulator-test";
  try {
    const r = await gateOpen();
    assert.equal(r.pressed, false);
    assert.match(r.note, /isn't running on the Headquarters machine/);
  } finally {
    delete process.env.HQ_ADB;
    delete process.env.HQ_GATE_DEVICE;
  }
  assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n"), ["-s emulator-test get-state"]);
});

test("adb's default is Android Studio's place on a Mac and the PATH elsewhere", () => {
  assert.equal(defaultAdb("darwin", "/Users/o"), "/Users/o/Library/Android/sdk/platform-tools/adb");
  assert.equal(defaultAdb("linux", "/home/o"), "adb");
});

test("fresh gate requests can tap back to back without a cooldown", async () => {
  const stub = path.join(dir, "repeat-adb.sh");
  const calls = path.join(dir, "repeat-adb-calls.txt");
  const xml = panel(id, GATE_NAME, 561);
  fs.writeFileSync(stub, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$*" in
  *get-state) printf 'device\\n' ;;
  *uiautomator*) printf '%s\\n' '${xml}' ;;
esac
`, { mode: 0o755 });
  const previousAdb = process.env.HQ_ADB;
  const previousDevice = process.env.HQ_GATE_DEVICE;
  process.env.HQ_ADB = stub;
  process.env.HQ_GATE_DEVICE = "emulator-test";
  try {
    const now = Date.now();
    assert.equal((await gateOpen(now)).pressed, true);
    assert.equal((await gateOpen(now)).pressed, true);
    const taps = fs.readFileSync(calls, "utf8").split("\n").filter((line) => line.includes(" input tap "));
    assert.deepEqual(taps, ["-s emulator-test shell input tap 805 793", "-s emulator-test shell input tap 805 793"]);
  } finally {
    if (previousAdb === undefined) delete process.env.HQ_ADB;
    else process.env.HQ_ADB = previousAdb;
    if (previousDevice === undefined) delete process.env.HQ_GATE_DEVICE;
    else process.env.HQ_GATE_DEVICE = previousDevice;
  }
});

// ---- healing an offline emulator, against an in-process fake: no real adb, no real emulator ----

const PKG = "com.chamberlain.myq.community";
const offlineXml =
  `<node resource-id="${id}title" text="Bluetooth Access Still Available" bounds="[0,0][100,100]" />` +
  `<node resource-id="${id}body" text="Your device is not connected to the internet. Bluetooth enabled entrances are still available for access." bounds="[0,100][100,200]" />`;

/**
 * A fake emulator. stale: MyQ keeps its offline screen until restarted, as it did on 2026-11-06. linked false: the
 * radios are on but connected to nothing, as on 2026-11-20; cycleFixes, restartFixes: what brings the link back.
 */
function fakeEmulator(o: Partial<{ wifi: boolean; data: boolean; upstream: boolean; stale: boolean; present: boolean; linked: boolean; cycleFixes: boolean; restartFixes: boolean }> = {}) {
  const s = { wifi: false, data: false, upstream: true, stale: false, present: true, inFront: true, myqOnline: false, linked: true, cycleFixes: true, restartFixes: true, wifiCycled: false, ...o };
  const calls: string[] = [];
  const logs: string[] = [];
  const notes: { title: string; body: string; level: string }[] = [];
  let t = 1_000_000;
  const netUp = () => (s.wifi || s.data) && s.linked && s.upstream;
  gateTesting.use({
    now: () => t,
    wait: async (ms) => { t += ms; },
    log: (l) => { logs.push(l); },
    notify: (title, body, level) => { notes.push({ title, body, level }); },
    powershell: async (cmd) => {
      calls.push(`ps ${cmd}`);
      if (cmd.startsWith("Start-ScheduledTask")) {
        s.present = true;
        s.inFront = false;
        s.myqOnline = false;
        if (s.restartFixes) s.linked = true;
      }
      return "";
    },
    adb: async (args) => {
      const line = args.join(" ");
      calls.push(line);
      if (line === "emu kill") { s.present = false; return ""; }
      if (line === "get-state") {
        if (!s.present) throw new Error("adb exited (1)");
        return "device\n";
      }
      if (!s.present) throw new Error("adb exited (1)");
      if (line === "shell getprop sys.boot_completed") return "1\n";
      if (line.includes("topResumedActivity")) return s.inFront ? `topResumedActivity=ActivityRecord{1 u0 ${PKG}/.Main t1}\n` : "topResumedActivity=launcher\n";
      if (line === `shell ${NET_CHECK}`) return `${+s.wifi}\n${+s.data}\n${netUp() ? "ping-ok" : "ping-fail"}\n${(s.wifi || s.data) && s.linked ? "route-ok" : "route-none"}\n`;
      if (line === "shell svc wifi disable") { s.wifi = false; s.wifiCycled = true; }
      if (line === "shell svc data disable") s.data = false;
      if (line === "shell svc wifi enable") {
        s.wifi = true;
        if (s.wifiCycled && s.cycleFixes) s.linked = true;
      }
      if (line === "shell svc data enable") s.data = true;
      if (line === `shell am force-stop ${PKG}`) s.inFront = false;
      if (line.startsWith(`shell monkey -p ${PKG}`)) {
        s.inFront = true;
        s.myqOnline = netUp();
      }
      if (args[0] === "exec-out") return (s.stale ? s.myqOnline : netUp()) ? panel(id, GATE_NAME, 561) : offlineXml;
      return "";
    },
  });
  return { s, calls, logs, notes, now: () => t, advance: (ms: number) => { t += ms; }, count: (line: string) => calls.filter((c) => c === line).length };
}
/** Healing attempts started by a read or a request, not the one inside a full restart. */
const healsIn = (logs: string[]) => logs.filter((l) => l.startsWith("healing: starting")).length;
const killsIn = (calls: string[]) => calls.filter((c) => c === "emu kill").length;
const anyInput = (calls: string[]) => calls.filter((c) => /\binput\b|\btap\b|\bswipe\b|keyevent/.test(c));
/** Anything that could press: a full restart's wake key isn't one. */
const presses = (calls: string[]) => calls.filter((c) => /\btap\b|\bswipe\b/.test(c));

beforeEach(() => gateTesting.reset());
afterEach(() => gateTesting.reset());

test("MyQ's offline words and both radios off count as offline; a failed ping alone doesn't", () => {
  assert.deepEqual(parseNet("0\n0\nping-fail\n"), { wifi: false, data: false, ping: false, route: null });
  assert.deepEqual(parseNet("1\nnull\nping-ok\nroute-ok\n"), { wifi: true, data: null, ping: true, route: true });
  assert.deepEqual(parseNet("1\n1\nping-fail\nroute-none\n"), { wifi: true, data: true, ping: false, route: false });
  assert.match(offlineReason(offlineXml, null)!, /isn't connected/);
  assert.match(offlineReason("", parseNet("0\n0\nping-fail"))!, /both off/);
  assert.equal(offlineReason("", parseNet("1\n0\nping-fail")), null);
  assert.equal(offlineReason(panel(id, GATE_NAME, 561), parseNet("1\n1\nping-ok")), null);
});

test("an emulator started with Wi-Fi and data off is noticed and healed, with no input sent", async () => {
  const emu = fakeEmulator({ wifi: false, data: false });
  await gateTesting.readAhead();
  assert.equal(emu.count("shell svc wifi enable"), 1);
  assert.equal(emu.count("shell svc data enable"), 1);
  assert.ok(!emu.calls.some((c) => /disable/.test(c)));
  assert.deepEqual(anyInput(emu.calls), []);
  assert.deepEqual(emu.notes, []);
  // the read ahead now has the gate: a request presses it, once
  const r = await gateOpen();
  assert.equal(r.pressed, true);
  assert.deepEqual(anyInput(emu.calls), ["shell input tap 805 793"]);
});

test("network back but MyQ stuck on its offline screen: MyQ is restarted, and nothing more", async () => {
  const emu = fakeEmulator({ wifi: true, data: true, stale: true });
  await gateTesting.readAhead();
  assert.equal(emu.count("shell svc wifi enable"), 0);
  assert.equal(emu.count(`shell am force-stop ${PKG}`), 1);
  assert.equal(emu.calls.filter((c) => c.startsWith(`shell monkey -p ${PKG}`)).length, 1);
  assert.deepEqual(anyInput(emu.calls), []);
  assert.equal((await gateOpen()).pressed, true);
});

test("healing is rate-limited: one attempt every few minutes, however often the screen is read", async () => {
  const emu = fakeEmulator({ upstream: false }); // the PC itself has no internet: healing can't fix it
  await gateTesting.readAhead();
  await settle();
  assert.equal(healsIn(emu.logs), 1);
  for (let i = 0; i < 4; i++) {
    emu.advance(30_000);
    await gateTesting.readAhead();
    await settle();
  }
  assert.equal(healsIn(emu.logs), 1);
  emu.advance(3 * 60_000);
  await gateTesting.readAhead();
  assert.equal(healsIn(emu.logs), 2);
  await settle();
  assert.deepEqual(presses(emu.calls), []);
});

test("still offline after 5 minutes: one notification, not one a cycle, and one when it's back", async () => {
  const emu = fakeEmulator({ upstream: false, stale: true });
  for (let i = 0; i < 30; i++) { // well over 10 minutes of 30-second reads, with the full restarts healing escalates to
    await gateTesting.readAhead();
    await settle();
    emu.advance(30_000);
  }
  assert.equal(emu.notes.length, 1);
  assert.equal(emu.notes[0].level, "warn");
  assert.match(emu.notes[0].body, /over 5 minutes/);
  emu.s.upstream = true;
  for (let i = 0; i < 8; i++) {
    await gateTesting.readAhead();
    await settle();
    emu.advance(30_000);
  }
  assert.equal(emu.notes.length, 2);
  assert.equal(emu.notes[1].level, "info");
  assert.match(emu.notes[1].title, /back online/);
  assert.deepEqual(presses(emu.calls), []);
});

test("at startup, and when the emulator comes back, the network is checked even with the gate on screen", async () => {
  const emu = fakeEmulator({ wifi: true, data: true });
  await gateTesting.readAhead();
  assert.equal(emu.count(`shell ${NET_CHECK}`), 1);
  await gateTesting.readAhead();
  assert.equal(emu.count(`shell ${NET_CHECK}`), 1); // a healthy read stays light
  emu.s.present = false;
  await gateTesting.readAhead();
  emu.s.present = true;
  await gateTesting.readAhead();
  assert.equal(emu.count(`shell ${NET_CHECK}`), 2);
});

test("a request that finds MyQ offline heals it and presses once, if the gate comes back in time", async () => {
  const emu = fakeEmulator({ wifi: false, data: false });
  const r = await gateOpen();
  assert.equal(r.pressed, true);
  assert.equal(emu.count("shell svc wifi enable"), 1);
  assert.equal(emu.calls.filter((c) => c.includes(" tap ")).length, 1);
});

test("a request that can't heal MyQ in time says it's offline and presses nothing", async () => {
  const emu = fakeEmulator({ upstream: false });
  const r = await gateOpen();
  assert.equal(r.pressed, false);
  assert.equal(r.note, OFFLINE_NOTE);
  // straight after, healing is rate-limited: still offline, with no second attempt and still no press
  const again = await gateOpen();
  assert.equal(again.pressed, false);
  assert.match(again.note, /offline/);
  await settle();
  assert.equal(healsIn(emu.logs), 1);
  assert.deepEqual(presses(emu.calls), []);
});

test("healing's code sends no input: radios on, cycled off and on, MyQ restarted, nothing else", () => {
  const code = fs.readFileSync(new URL("../src/gate.ts", import.meta.url), "utf8");
  const healing = code.slice(code.indexOf("async function heal("), code.indexOf("async function readAhead("));
  assert.ok(healing.length > 500);
  assert.doesNotMatch(healing, /"input"|"tap"|"swipe"|keyevent/);
  // the only things turned off are the two radios, in the one cycle
  assert.deepEqual(healing.match(/"[a-z]+", "disable"/g), ['"wifi", "disable"', '"data", "disable"']);
});

test("radios on but connected to nothing: a cycle first, then a full restart, with nothing pressed", async () => {
  const emu = fakeEmulator({ wifi: true, data: true, linked: false, cycleFixes: false });
  await gateTesting.readAhead();
  assert.ok(gateTesting.restarting(), "escalated to a full restart");
  await settle();
  const cycle = emu.calls.indexOf("shell svc wifi disable");
  const kill = emu.calls.indexOf("emu kill");
  assert.ok(cycle >= 0 && kill > cycle, "the cycle comes before the restart");
  const reenabled = emu.calls.indexOf("shell svc wifi enable", cycle);
  assert.ok(reenabled > cycle && reenabled < kill);
  assert.ok(emu.calls.includes("ps Start-ScheduledTask -TaskName 'MyQ Emulator'"));
  assert.equal(killsIn(emu.calls), 1);
  assert.deepEqual(presses(emu.calls), []);
  assert.deepEqual(emu.notes, []); // fixed well inside 5 minutes: no news
  assert.equal((await gateOpen()).pressed, true);
  assert.equal(presses(emu.calls).length, 1);
});

test("a cycle that brings the network back doesn't restart the emulator", async () => {
  const emu = fakeEmulator({ wifi: true, data: true, linked: false });
  await gateTesting.readAhead();
  assert.equal(gateTesting.restarting(), null);
  assert.equal(emu.count("shell svc wifi disable"), 1);
  assert.equal(emu.count("shell svc data disable"), 1);
  assert.equal(killsIn(emu.calls), 0);
  assert.ok(!emu.calls.some((c) => c.startsWith("ps ")));
  assert.deepEqual(anyInput(emu.calls), []);
  assert.equal((await gateOpen()).pressed, true);
});

test("an outage restarts can't fix: at most three restarts an hour and one warning, then one notice when back", async () => {
  const emu = fakeEmulator({ wifi: true, data: true, linked: false, cycleFixes: false, restartFixes: false });
  const start = emu.now();
  while (emu.now() < start + 50 * 60_000) { // 30-second reads, and the restarts' own time, for 50 minutes
    await gateTesting.readAhead();
    await settle();
    emu.advance(30_000);
  }
  assert.equal(killsIn(emu.calls), 3);
  assert.ok(emu.logs.some((l) => /restart limit reached/.test(l)));
  assert.equal(emu.notes.length, 1);
  assert.equal(emu.notes[0].level, "warn");
  assert.match(emu.notes[0].title, /offline/);
  assert.deepEqual(presses(emu.calls), []);
  emu.s.cycleFixes = true; // whatever held the link down is gone: the next cycle works
  for (let i = 0; i < 8; i++) { await gateTesting.readAhead(); await settle(); emu.advance(30_000); }
  assert.equal(killsIn(emu.calls), 3);
  assert.equal(emu.notes.length, 2);
  assert.equal(emu.notes[1].level, "info");
  assert.deepEqual(presses(emu.calls), []);
});

test("a request during an outage presses nothing, replies without the restart, and the escalation still runs after it", async () => {
  const emu = fakeEmulator({ wifi: true, data: true, linked: false, cycleFixes: false });
  const r = await gateOpen();
  assert.equal(r.pressed, false);
  assert.equal(r.note, OFFLINE_NOTE);
  assert.equal(emu.count("shell svc wifi disable"), 1); // the cycle ran
  assert.ok(gateTesting.restarting(), "the full restart is under way once the request is over");
  const mid = await gateOpen(); // asked again mid-restart: still nothing pressed
  assert.equal(mid.pressed, false);
  assert.match(mid.note, /offline.*restarting/);
  await settle();
  assert.equal(killsIn(emu.calls), 1);
  assert.deepEqual(presses(emu.calls), []);
  assert.equal((await gateOpen()).pressed, true);
  assert.equal(presses(emu.calls).length, 1);
});

// ---- recovering a frozen emulator, against in-process fakes: no real adb, PowerShell, Windows or emulator ----

const anrXml = `<node text="System UI isn't responding" bounds="[0,0][100,100]" /><node text="Close app" bounds="[0,100][100,200]" /><node text="Wait" bounds="[0,200][100,300]" />`;
type Screen = "gate" | "anr" | "null" | "empty" | "booting";

/** A fake emulator that can freeze, and a fake PowerShell that restarts it. seq holds the calls of both, in order. */
function freezingEmulator(o: Partial<{ screen: Screen; load: number; bootPolls: number; bootsTo: Screen }> = {}) {
  const s = { screen: "gate" as Screen, load: 1.2, bootPolls: 3, bootsTo: "gate" as Screen, up: true, polls: 0, ...o };
  const seq: string[] = [];
  const notes: { title: string; body: string; level: string }[] = [];
  const logs: string[] = [];
  let t = new Date(2026, 10, 10, 13, 0).getTime();
  gateTesting.use({
    now: () => t,
    wait: async (ms) => { t += ms; },
    log: (l) => { logs.push(l); },
    notify: (title, body, level) => { notes.push({ title, body, level }); },
    powershell: async (cmd) => {
      seq.push(`ps ${cmd}`);
      if (cmd.startsWith("Start-ScheduledTask")) { s.polls = 0; s.up = true; s.screen = "booting"; }
      return "";
    },
    adb: async (args) => {
      const line = args.join(" ");
      seq.push(line);
      if (line === "emu kill") { s.up = false; return ""; }
      if (!s.up) throw new Error("adb exited (1)");
      if (line === "get-state") {
        if (s.screen === "booting" && ++s.polls < s.bootPolls) throw new Error("adb exited (1)");
        return "device\n";
      }
      if (line === "shell getprop sys.boot_completed") {
        if (s.screen !== "booting") return "1\n";
        if (s.polls < s.bootPolls) return "\n";
        s.screen = s.bootsTo;
        return "1\n";
      }
      if (line === `shell ${LOAD_CHECK}`) return `${s.load} ${s.load} ${s.load} 3/900 1234\n6\n`;
      if (line.includes("topResumedActivity")) return `topResumedActivity=ActivityRecord{1 u0 ${PKG}/.Main t1}\n`;
      if (line === `shell ${NET_CHECK}`) return "1\n1\nping-ok\n";
      if (args[0] === "exec-out") {
        if (s.screen === "gate") return panel(id, GATE_NAME, 561);
        if (s.screen === "anr") return anrXml;
        if (s.screen === "null") return "ERROR: null root node returned by UiTestAutomationBridge.\n";
        return "";
      }
      return "";
    },
  });
  return { s, seq, notes, logs, advance: (ms: number) => { t += ms; }, setTime: (at: number) => { t = at; } };
}
const restartsIn = (seq: string[]) => seq.filter((c) => c === "emu kill").length;
const settle = async () => { await gateTesting.restarting(); };
const otherInput = (seq: string[]) => seq.filter((c) => /\binput\b|\btap\b|\bswipe\b|keyevent/.test(c) && c !== "shell input keyevent KEYCODE_WAKEUP");
/** A wait that holds a request mid-read until released. */
function holdingWait(advance: (ms: number) => void) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  return { wait: (ms: number) => { advance(ms); return held; }, release: () => release() };
}
const tick = () => new Promise((r) => setImmediate(r));

test("freeze signs: any ANR dialog, a missing root node, an empty dump; and a very high load", () => {
  assert.match(frozenReason(anrXml)!, /not-responding/);
  assert.match(frozenReason('<node text="MyQ isn&apos;t responding" />')!, /not-responding/);
  assert.match(frozenReason("ERROR: null root node returned by UiTestAutomationBridge.")!, /no root node/);
  assert.match(frozenReason("")!, /empty/);
  assert.equal(frozenReason(panel(id, GATE_NAME, 561)), null);
  assert.equal(frozenReason(offlineXml), null);
  assert.deepEqual(parseLoad("47.10 30.2 12.0 9/1200 5555\n4\n"), { load: 47.1, cpus: 4 });
  assert.equal(parseLoad(""), null);
});

test("a freeze counts only after three bad reads in a row; one slow read doesn't", async () => {
  const emu = freezingEmulator({ screen: "anr" });
  await gateTesting.readAhead();
  await gateTesting.readAhead();
  emu.s.screen = "gate"; // the third read is fine: the count starts again
  await gateTesting.readAhead();
  emu.s.screen = "empty";
  await gateTesting.readAhead();
  await gateTesting.readAhead();
  assert.equal(gateTesting.restarting(), null);
  assert.equal(restartsIn(emu.seq), 0);
  await gateTesting.readAhead();
  assert.ok(gateTesting.restarting());
  await settle();
  assert.equal(restartsIn(emu.seq), 1);
});

test("a load that stays very high counts as a freeze, even with the gate on screen", async () => {
  const emu = freezingEmulator({ load: 30 }); // 6 CPUs: 18 and over counts
  for (let i = 0; i < 2; i++) await gateTesting.readAhead();
  assert.equal(gateTesting.restarting(), null);
  await gateTesting.readAhead();
  await settle();
  assert.equal(restartsIn(emu.seq), 1);
  // the busy cold boot that follows isn't held against it
  for (let i = 0; i < 4; i++) { emu.advance(30_000); await gateTesting.readAhead(); }
  assert.equal(restartsIn(emu.seq), 1);
});

test("the full restart runs in order, re-applies the animation scales, and brings the gate back with nothing pressed", async () => {
  const emu = freezingEmulator({ screen: "null" });
  for (let i = 0; i < 3; i++) await gateTesting.readAhead();
  await settle();
  const from = emu.seq.indexOf("emu kill");
  const at = (match: (c: string) => boolean) => emu.seq.findIndex((c, i) => i >= from && match(c));
  const steps = [
    from,
    at((c) => c === "ps Get-Process -Name emulator,qemu-system-x86_64-headless -ErrorAction SilentlyContinue | Stop-Process -Force"),
    at((c) => c === "ps Start-ScheduledTask -TaskName 'MyQ Emulator'"),
    at((c) => c === "shell getprop sys.boot_completed"),
    at((c) => c === "shell settings put global window_animation_scale 0"),
    at((c) => c === "shell settings put global transition_animation_scale 0"),
    at((c) => c === "shell settings put global animator_duration_scale 0"),
    at((c) => c === "shell input keyevent KEYCODE_WAKEUP"),
    at((c) => c.startsWith(`shell monkey -p ${PKG}`)),
    at((c) => c.startsWith("exec-out")),
  ];
  assert.ok(steps.every((i) => i >= 0), JSON.stringify(steps));
  assert.deepEqual([...steps].sort((a, b) => a - b), steps);
  assert.deepEqual(otherInput(emu.seq), []); // recovery's only input is the wake key
  assert.ok(emu.logs.some((l) => /restart: done/.test(l)));
  assert.deepEqual(emu.notes, []); // a restart that works is no news
  // the restart left a fresh reading: a request presses at once
  assert.equal((await gateOpen()).pressed, true);
});

test("a cold boot that never finishes is given up on after three minutes, with one warning", async () => {
  const emu = freezingEmulator({ screen: "anr", bootPolls: 1e9 });
  for (let i = 0; i < 3; i++) await gateTesting.readAhead();
  const started = Date.now();
  await settle();
  assert.ok(Date.now() - started < 5000);
  assert.ok(emu.logs.some((l) => /didn't finish booting within 3 minutes/.test(l)));
  assert.equal(emu.notes.length, 1);
  assert.equal(emu.notes[0].level, "warn");
});

test("the task's name comes from the environment", async () => {
  const emu = freezingEmulator({ screen: "anr" });
  process.env.HQ_GATE_EMULATOR_TASK = "Other Emu's Task";
  try {
    for (let i = 0; i < 3; i++) await gateTesting.readAhead();
    await settle();
  } finally {
    delete process.env.HQ_GATE_EMULATOR_TASK;
  }
  assert.ok(emu.seq.includes("ps Start-ScheduledTask -TaskName 'Other Emu''s Task'"));
  assert.equal(DEFAULT_POWERSHELL, "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");
  assert.equal(DEFAULT_EMULATOR_TASK, "MyQ Emulator");
});

test("full restarts: never two at once, at most three an hour, one warning, and one notice when the gate is back", async () => {
  const emu = freezingEmulator({ screen: "anr", bootsTo: "anr" });
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 3; i++) await gateTesting.readAhead();
    assert.ok(gateTesting.restarting());
    await gateTesting.readAhead(); // a read while one runs starts nothing
    await settle();
    emu.advance(6 * 60_000);
  }
  assert.equal(restartsIn(emu.seq), 3);
  assert.equal(emu.notes.length, 1); // the first failed recovery warns; later failures don't repeat it
  assert.equal(emu.notes[0].level, "warn");
  for (let i = 0; i < 12; i++) { await gateTesting.readAhead(); emu.advance(30_000); }
  assert.equal(restartsIn(emu.seq), 3); // the limit holds
  assert.equal(emu.notes.length, 1);
  emu.s.screen = "gate";
  for (let i = 0; i < 3; i++) await gateTesting.readAhead();
  assert.equal(emu.notes.length, 2);
  assert.equal(emu.notes[1].level, "info");
  assert.match(emu.notes[1].title, /back/);
  // an hour on, restarts are allowed again
  emu.s.screen = "anr";
  emu.s.bootsTo = "gate";
  emu.advance(60 * 60_000);
  for (let i = 0; i < 3; i++) await gateTesting.readAhead();
  await settle();
  assert.equal(restartsIn(emu.seq), 4);
  assert.equal(emu.notes.length, 2);
  assert.deepEqual(otherInput(emu.seq), []);
});

test("the hourly limit reached after restarts that each worked also warns, once", async () => {
  const emu = freezingEmulator();
  for (let round = 0; round < 5; round++) {
    emu.s.screen = "anr";
    for (let i = 0; i < 3; i++) await gateTesting.readAhead();
    await settle();
    emu.advance(6 * 60_000); // past the boot grace
  }
  assert.equal(restartsIn(emu.seq), 3);
  assert.equal(emu.notes.length, 1);
  assert.match(emu.notes[0].title, /frozen/);
  assert.match(emu.notes[0].body, /3 full restarts/);
});

test("a request during a freeze presses nothing, doesn't wait for the restart, and starts it", async () => {
  const emu = freezingEmulator({ screen: "anr" });
  await gateTesting.readAhead(); // one bad read ahead
  const r = await gateOpen();
  assert.equal(r.pressed, false);
  assert.equal(r.note, FROZE_NOTE);
  assert.ok(gateTesting.restarting(), "the restart is under way, not awaited");
  // asked again mid-restart: the same answer, no press and no second restart
  const again = await gateOpen();
  assert.equal(again.pressed, false);
  assert.equal(again.note, FROZE_NOTE);
  await settle();
  assert.equal(restartsIn(emu.seq), 1);
  assert.ok(!emu.seq.some((c) => / tap /.test(c)));
  // once it's back, one request is one press
  assert.equal((await gateOpen()).pressed, true);
  assert.equal(emu.seq.filter((c) => / tap /.test(c)).length, 1);
});

test("a single bad read in a request presses nothing and restarts nothing", async () => {
  const emu = freezingEmulator({ screen: "null" });
  const r = await gateOpen();
  assert.equal(r.pressed, false);
  assert.match(r.note, /isn't responding/);
  assert.equal(gateTesting.restarting(), null);
  assert.equal(restartsIn(emu.seq), 0);
});

test("a freeze seen by the read ahead doesn't restart under a request in progress", async () => {
  const emu = freezingEmulator({ screen: "anr" });
  for (let i = 0; i < 2; i++) await gateTesting.readAhead();
  const hold = holdingWait(emu.advance);
  gateTesting.use({ wait: hold.wait });
  const request = gateOpen();
  await tick();
  gateTesting.use({ wait: async (ms) => { emu.advance(ms); } });
  await gateTesting.readAhead(); // the third bad read, while the request is under way
  assert.equal(gateTesting.restarting(), null);
  hold.release();
  assert.equal((await request).pressed, false);
  await settle();
  assert.ok(!emu.seq.some((c) => / tap /.test(c)));
});

test("the daily restart runs once at 4:00 local time, and not during a gate request", async () => {
  const emu = freezingEmulator();
  emu.setTime(new Date(2026, 10, 11, 3, 59).getTime());
  gateTesting.dailyRestart();
  assert.equal(gateTesting.restarting(), null);
  emu.setTime(new Date(2026, 10, 11, 4, 0).getTime());
  const hold = holdingWait(emu.advance);
  gateTesting.use({ wait: hold.wait });
  const request = gateOpen();
  await tick();
  gateTesting.dailyRestart(); // a request is in progress: skipped for now
  assert.equal(gateTesting.restarting(), null);
  hold.release();
  gateTesting.use({ wait: async (ms) => { emu.advance(ms); } });
  await request;
  assert.equal(restartsIn(emu.seq), 0);
  emu.setTime(new Date(2026, 10, 11, 4, 1).getTime());
  gateTesting.dailyRestart();
  assert.ok(gateTesting.restarting());
  // a request during the daily restart presses nothing
  const r = await gateOpen();
  assert.equal(r.pressed, false);
  assert.match(r.note, /restarting/);
  await settle();
  emu.setTime(new Date(2026, 10, 11, 4, 30).getTime());
  gateTesting.dailyRestart();
  assert.equal(gateTesting.restarting(), null);
  assert.equal(restartsIn(emu.seq), 1);
  assert.ok(emu.seq.includes("shell settings put global animator_duration_scale 0"));
  assert.deepEqual(otherInput(emu.seq.filter((c) => !/ tap /.test(c))), []);
  // the next day, again
  emu.setTime(new Date(2026, 10, 12, 4, 0).getTime());
  gateTesting.dailyRestart();
  await settle();
  assert.equal(restartsIn(emu.seq), 2);
});

test("recovery's code sends no input but the wake key, and answers no dialog", () => {
  const code = fs.readFileSync(new URL("../src/gate.ts", import.meta.url), "utf8");
  const recovery = code.slice(code.indexOf("const FREEZE_READS"), code.indexOf("export const gateTesting"));
  assert.ok(recovery.length > 2000);
  assert.doesNotMatch(recovery, /"tap"|"swipe"|"text"|KEYCODE_(?!WAKEUP)|"Close app"|"Wait"/);
  assert.equal(recovery.match(/keyevent/g)?.length, 1);
});
