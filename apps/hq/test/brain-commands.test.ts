import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseBrainCommand, commandBrain } from "../src/brain-commands.ts";
import { listBrainModels } from "../src/brain-models.ts";

test("direct command parsing recognises complete commands and preserves model IDs", () => {
  assert.equal(parseBrainCommand("Please use /model later"), undefined);
  assert.equal(parseBrainCommand("/models-other"), undefined);
  assert.deepEqual(parseBrainCommand(" /HARNESS codex gpt-6.1-sol "), { name: "/harness", args: ["codex", "gpt-6.1-sol"] });
  assert.deepEqual(parseBrainCommand("/harnesses codex"), { name: "/models", args: ["codex"] });
  assert.deepEqual(parseBrainCommand("/harnesses codex default"), { name: "/harness", args: ["codex", "default"] });
  assert.deepEqual(parseBrainCommand("/harnesses codex gpt-6.1-sol"), { name: "/harness", args: ["codex", "gpt-6.1-sol"] });
  assert.equal(commandBrain("claude"), "claude-code");
  assert.throws(() => commandBrain("unknown"), /Unknown harness/);
});

test("chat commands bypass turns, retain channel scope, recover from errors and order following messages", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-brain-command-"));
  const oldEnv = { ...process.env };
  const bin = path.join(dir, "claude");
  const requests = path.join(dir, "requests");
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const msg=JSON.parse(line);
 fs.appendFileSync(${JSON.stringify(requests)}, line+'\\n');
 if(msg.type!=='control_request') throw new Error('a model turn was started');
 console.log(JSON.stringify({type:'control_response',response:{request_id:msg.request_id,subtype:'success',response:{models:[{value:'opus',resolvedModel:'claude-test-id',displayName:'Test model'}]}}}));
});\n`, { mode: 0o755 });
  Object.assign(process.env, { GARTH_CLAUDE_BIN: bin, GARTH_BRAIN: "claude-code", GARTH_LOCAL: "0", HQ_SECRETS_DIR: path.join(dir, "secrets") });
  const { World } = await import("../src/world.ts");
  const { Garth } = await import("../src/garth.ts");
  const world = new World(path.join(dir, "data"));
  const garth = new Garth(world, {} as never, {} as never, { repoRoot: dir, hqApi: "http://127.0.0.1:1", hqToken: "test", supervised: false });
  const channel = world.createChannel("commands");
  const other = world.createChannel("other");
  const internals = garth as any;
  const entered: string[] = [];
  internals.steer = () => false;
  internals.enqueue = () => { entered.push(world.brainOf(channel).model ?? "default"); };
  const drain = async () => {
    await internals.commandInputs.get(channel.id);
    await internals.queues.get(channel.id);
  };
  try {
    await garth.ready;
    const before = world.brainOf(other);
    garth.handleUser(channel.id, "/harness claude claude-test-id");
    garth.handleUser(channel.id, "ordinary message");
    await drain();
    assert.deepEqual(entered, ["claude-test-id"]);
    assert.deepEqual(world.brainOf(channel), { kind: "claude-code", model: "claude-test-id" });
    assert.deepEqual(world.brainOf(other), before);
    garth.handleUser(channel.id, "/harness nonexistent bad");
    garth.handleUser(channel.id, "/model default");
    garth.handleUser(channel.id, "/harnesses");
    await drain();
    assert.deepEqual(world.brainOf(channel), { kind: "claude-code" });
    assert.ok(channel.transcript.some((m) => m.text.includes("Unknown harness")));
    assert.ok(channel.transcript.some((m) => m.text.includes("Available harnesses")));
    garth.handleUser(channel.id, "/models claude");
    await drain();
    const table = channel.surfaces?.find((s) => s.id === "harness-models")?.blocks.find((b) => b.type === "table");
    assert.equal(table?.type, "table");
    if (table?.type === "table") assert.deepEqual(table.rows[0], ["Test model", "claude-test-id", "/harness claude-code claude-test-id"]);
    garth.handleUser(channel.id, "/harnesses claude");
    await drain();
    assert.ok(channel.transcript.at(-1)?.text.includes("/harness claude-code claude-test-id"));
    assert.deepEqual(world.brainOf(channel), { kind: "claude-code" }, "listing models leaves the selection intact");
    garth.handleUser(channel.id, "/harnesses claude claude-test-id");
    await drain();
    assert.deepEqual(world.brainOf(channel), { kind: "claude-code", model: "claude-test-id" });
    garth.handleUser(channel.id, "/harnesses claude default");
    await drain();
    assert.deepEqual(world.brainOf(channel), { kind: "claude-code" });
    assert.equal(entered.length, 1, "commands must never reach a turn");
    assert.equal(JSON.parse(fs.readFileSync(requests, "utf8").trim().split("\n")[0]).request.subtype, "initialize");
    assert.deepEqual(await listBrainModels("claude-code", dir), [{ id: "claude-test-id", name: "Test model" }]);
    let release!: () => void;
    internals.queues.set(channel.id, new Promise<void>((resolve) => { release = resolve; }));
    await garth.setBrain(channel.id, "claude-code", "next-model");
    await garth.setBrain(channel.id, "claude-code", "next-model");
    assert.ok(internals.brainSwitches.has(channel.id), "a switch stays pending while the current turn runs");
    release();
    await internals.queues.get(channel.id);
    assert.equal(internals.brainSwitches.has(channel.id), false, "repeating a selection must still clear the switch");
  } finally {
    garth.forget(channel.id);
    world.flush();
    process.env = oldEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
