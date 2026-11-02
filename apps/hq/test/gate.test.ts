import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { asksForLogin, cleanAdbOutput, defaultAdb, findGate, GATE_NAME, gateOpen, isOpenGate, runAdb } from "../src/gate.ts";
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
