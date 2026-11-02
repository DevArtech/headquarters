import assert from "node:assert/strict";
import { test } from "node:test";
import { asksForLogin, findGate, GATE_NAME, isOpenGate } from "../src/gate.ts";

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
