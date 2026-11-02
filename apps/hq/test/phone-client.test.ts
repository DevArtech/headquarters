// scripts/phone-outpost.mjs on its own: the real client, stub termux-* commands, and a socket in this test standing in
// for HQ, so it can be sent what HQ never would. Plus phone.ts directly, for what takes real time to expire.
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { Sandbox, tempDir, waitFor, type Proc } from "./helpers.ts";

const sb = new Sandbox();
const TOKEN = "stub-phone-token";
const OK_NUMBER = "+15550100123";
let server: WebSocketServer;
let client: Proc;
let socket: WebSocket;
let offered: string | undefined;
const frames: Array<Record<string, any>> = [];

before(async () => {
  sb.installTermuxStubs([{ name: "Stub Contact", number: "+15550100999" }]);
  server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  server.on("connection", (ws, req) => {
    socket = ws;
    offered = req.headers["sec-websocket-protocol"];
    ws.on("message", (raw) => {
      const f = JSON.parse(raw.toString());
      frames.push(f);
      if (f.type === "heartbeat") ws.send(JSON.stringify({ type: "beat" }));
    });
  });
  client = sb.startPhoneClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/phone`, TOKEN, { HQ_PHONE_OP_TIMEOUT_MS: "2000" });
  await waitFor("the client's hello", () => frames.some((f) => f.type === "hello"), { logs: client.logs });
});
after(async () => {
  server.close();
  await sb.dispose();
});

let n = 0;
async function ask(op: unknown, args?: unknown) {
  const id = `t${n++}`;
  socket.send(JSON.stringify({ type: "req", id, op, args }));
  const res = await waitFor(`the answer to ${String(op)}`, () => frames.find((f) => f.type === "res" && f.id === id), { logs: client.logs });
  return res as { ok: boolean; data?: any; code?: string; error?: string };
}
const sent = () => sb.termuxCalls().filter((c) => c.cmd === "termux-sms-send" || c.cmd === "termux-telephony-call");

test("it starts with a wake lock, says hello and beats; the token is a subprotocol, not in the URL", async () => {
  await waitFor("the wake lock", () => sb.termuxCalls().some((c) => c.cmd === "termux-wake-lock"));
  assert.ok(frames.some((f) => f.type === "heartbeat"));
  assert.equal(frames.find((f) => f.type === "hello")?.name, "Test Pixel");
  assert.equal(offered, `hq-phone, token.${TOKEN}`);
});

test("the allow-list refuses unknown ops and runs nothing", async () => {
  const before = sb.termuxCalls().length;
  for (const op of ["exec", "shell", "fs.read", "fs.write", "agent.run", "files.manifest", "constructor", "__proto__", "toString", "hasOwnProperty", "sms.send ", "SMS.SEND", "", 42, null, ["sms.send"]]) {
    const r = await ask(op, { cmd: "touch /tmp/hq-phone-must-not-exist", path: "/etc/passwd", number: OK_NUMBER, text: "x" });
    assert.equal(r.ok, false, String(op));
    assert.equal(r.code, "refused", String(op));
  }
  assert.equal(sb.termuxCalls().length, before);
});

test("bad numbers and bad arguments are refused before anything runs", async () => {
  const before = sb.termuxCalls().length;
  const numbers: unknown[] = ["", "5550100123", "15550100123", "+0123456789", "+1", "+123456", "+1234567890123456", "+1555 010 0123", "+1555-010-0123", `${OK_NUMBER};rm -rf ~`, `${OK_NUMBER}\n`, `$(id)`, "-n", "911", "*67+15550100123", null, 15550100123, [OK_NUMBER]];
  for (const number of numbers) {
    assert.equal((await ask("sms.send", { number, text: "hello" })).code, "refused", `sms ${String(number)}`);
    assert.equal((await ask("call.place", { number })).code, "refused", `call ${String(number)}`);
  }
  for (const args of [undefined, null, [], { number: OK_NUMBER }, { number: OK_NUMBER, text: "" }, { number: OK_NUMBER, text: "   " }, { number: OK_NUMBER, text: 5 }, { number: OK_NUMBER, text: "a\0b" }, { number: OK_NUMBER, text: "x".repeat(1601) }, { number: OK_NUMBER, text: "ok", cmd: "id" }]) {
    assert.equal((await ask("sms.send", args)).code, "refused", JSON.stringify(args));
  }
  assert.equal((await ask("call.place", { number: OK_NUMBER, extra: 1 })).code, "refused");
  assert.equal(sb.termuxCalls().length, before);
});

test("shell metacharacters reach termux-sms-send as one literal argument", async () => {
  const marker = path.join(sb.root, "must-not-exist");
  for (const text of [`hi; touch ${marker}`, `$(touch ${marker})`, `\`touch ${marker}\``, `a && touch ${marker} | cat > ${marker} "q" 'z' * ?`, "line one\nline two", "-rf looks like an option"]) {
    const r = await ask("sms.send", { number: OK_NUMBER, text });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(sent().at(-1), { cmd: "termux-sms-send", argv: ["-n", OK_NUMBER, "--", text], stdin: "" });
  }
  assert.ok(!fs.existsSync(marker));
});

test("a backslash, or a lone -n, goes by stdin, where termux-sms-send's dash echo can't rewrite it", async () => {
  for (const text of [String.raw`C:\new\table \c gone`, "-n"]) {
    assert.equal((await ask("sms.send", { number: OK_NUMBER, text })).ok, true);
    assert.deepEqual(sent().at(-1), { cmd: "termux-sms-send", argv: ["-n", OK_NUMBER], stdin: text });
  }
});

test("calls, contacts and status do what they say", async () => {
  assert.deepEqual((await ask("call.place", { number: OK_NUMBER })).data, { askedAndroid: true });
  assert.deepEqual(sent().at(-1), { cmd: "termux-telephony-call", argv: [OK_NUMBER], stdin: "" });
  assert.deepEqual((await ask("contacts.list")).data, { contacts: [{ name: "Stub Contact", number: "+15550100999" }] });
  const st = (await ask("status")).data;
  assert.equal(st.termuxApi, "ok");
  assert.deepEqual(st.battery, { percentage: 77, status: "CHARGING", plugged: "PLUGGED_USB" });
  assert.equal(st.commands["termux-sms-send"], true);
});

test("errors are clear: a hang times out, a permission is named, a missing command says what to install", async () => {
  sb.setTermuxMode({ "termux-sms-send": "hang" });
  const hung = await ask("sms.send", { number: OK_NUMBER, text: "hang secret" });
  assert.equal(hung.code, "timeout");
  assert.match(hung.error!, /didn't answer within 2 s.*Termux:API/);

  sb.setTermuxMode({ "termux-sms-send": "permission" });
  const denied = await ask("sms.send", { number: OK_NUMBER, text: "denied secret" });
  assert.equal(denied.code, "permission");
  assert.match(denied.error!, /SEND_SMS.*Termux:API/);

  sb.setTermuxMode({ "termux-sms-send": "fail" });
  const failed = await ask("sms.send", { number: OK_NUMBER, text: "failed secret" });
  assert.equal(failed.code, "failed");
  assert.ok(!failed.error!.includes(OK_NUMBER) && !failed.error!.includes("failed secret"), failed.error);

  fs.rmSync(path.join(sb.phoneBin, "termux-telephony-call"));
  const missing = await ask("call.place", { number: OK_NUMBER });
  assert.equal(missing.code, "missing");
  assert.match(missing.error!, /pkg install termux-api/);
  const st = (await ask("status")).data;
  assert.equal(st.commands["termux-telephony-call"], false);
  sb.setTermuxMode({});
});

test("its log never holds message text, full numbers or contacts", () => {
  const logs = client.logs();
  assert.ok(logs.includes("sms.send"), "it does log what it did");
  for (const secret of [OK_NUMBER, "15550100", "hang secret", "denied secret", "failed secret", "line one", "Stub Contact", TOKEN]) assert.ok(!logs.includes(secret), secret);
});

test("a second client on the same phone stands down", async () => {
  const second = sb.startPhoneClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/phone`, TOKEN);
  await second.exited;
  assert.equal(second.child.exitCode, 0);
  assert.match(second.logs(), /already running/);
});

test("it dials again after losing HQ", async () => {
  const first = socket;
  first.terminate();
  await waitFor("a new connection", () => socket !== first && socket.readyState === socket.OPEN, { timeout: 10_000, logs: client.logs });
  assert.equal((await ask("status")).ok, true);
});

// ── phone.ts directly: nothing here reaches a socket or a device ──

test("a pairing code works once and expires; drafts expire and stay in their channel", async () => {
  const dir = tempDir();
  process.env.HQ_SECRETS_DIR = path.join(dir, "secrets");
  const { World } = await import("../src/world.ts");
  const phone = await import("../src/phone.ts");
  const world = new World(path.join(dir, "data"));
  phone.startPhone(world, { port: 49999, hostname: "127.0.0.1" });
  try {
    const channel = world.channel(undefined).id;
    const codeOnScreen = () => {
      const html = JSON.stringify(world.channel(channel).surfaces);
      return /install\?code=([A-Z0-9]+)/.exec(html)?.[1];
    };

    const made = phone.pair(channel);
    assert.ok(!JSON.stringify(made).includes(codeOnScreen()!), "the tool result must not hold the code");
    assert.equal(phone.redeemCode("WRONGCODE", "test"), null);
    assert.equal(phone.redeemCode(codeOnScreen(), "test", Date.now() + 10 * 60_000 + 1), null, "expired");
    assert.equal(codeOnScreen(), undefined, "an expired code's panel comes down");
    assert.equal(phone.phonePaired(), false);

    phone.pair(channel);
    const code = codeOnScreen()!;
    assert.equal(phone.redeemCode(code, "test", Date.now() + 10 * 60_000 - 1000)?.startsWith("#!/bin/sh"), true, "just inside 10 minutes");
    assert.equal(phone.redeemCode(code, "test"), null, "one use");
    assert.equal(codeOnScreen(), undefined);
    assert.equal(phone.phonePaired(), true);
    assert.throws(() => phone.pair(channel), /already paired/);

    // the stored credential is a hash, in a 600 file
    const file = path.join(process.env.HQ_SECRETS_DIR, "phone.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).sort(), ["pairedAt", "tokenHash"]);

    const d = await phone.smsDraft(channel, "+15550100123", "expiring");
    await assert.rejects(phone.smsSend("another", d.draftId), /another channel/);
    await assert.rejects(phone.callPlace(channel, d.draftId), /No such call draft/);
    await assert.rejects(phone.smsSend(channel, d.draftId), /isn't connected/); // never tried: still good
    await assert.rejects(phone.smsSend(channel, d.draftId, Date.now() + 10 * 60_000 + 1), /expired/);
    await assert.rejects(phone.smsSend(channel, d.draftId), /No such message draft/);
  } finally {
    phone.unpair();
    world.flush();
    delete process.env.HQ_SECRETS_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
