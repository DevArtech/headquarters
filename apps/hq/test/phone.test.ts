// Boots a real HQ and runs the real phone client against it, with stub termux-* commands: no device, number or message
// is real. Turns are held open by a stub brain, so tools run in each kind of turn.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import { Sandbox, waitFor, type Proc } from "./helpers.ts";

const sb = new Sandbox();
const AVA = "+15550100111";
const BEA_MOBILE = "+15550100222";
const BEA_WORK = "+15550100333";
const SECRET_TEXT = "the-secret-text-of-this-message";
let hq: Proc;
let bridgeKey: string;
let op: string; // a channel with an operator turn held open
let other: string; // another
let evented: string; // one with an [event] turn held open
let phoneToken: string;
let installCommand: string;
let code: string;

/** A brain that goes quiet on a turn starting with HOLD, [event] or [scheduled], so the turn stays open; it answers anything else. */
function holdingBrain() {
  fs.writeFileSync(
    path.join(sb.bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(sb.turnsFile)}, JSON.stringify({ started: process.pid }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return; // an interrupt: the fake has nothing to cancel
  const text = msg.message.content;
  fs.appendFileSync(${JSON.stringify(sb.turnsFile)}, JSON.stringify({ turn: text }) + "\\n");
  if (/^(HOLD|\\[event\\]|\\[scheduled\\])/.test(text)) return;
  const say = (o) => console.log(JSON.stringify({ session_id: "stub-session", ...o }));
  say({ type: "system", subtype: "init" });
  say({ type: "result", subtype: "success", is_error: false, result: "stub reply" });
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 60000);
`,
    { mode: 0o755 },
  );
}

const saved = () => JSON.parse(fs.readFileSync(path.join(sb.dataDir, "hq.json"), "utf8"));
const ws = (p: string) => sb.url(p).replace("http://", "ws://");

async function channelHolding(text: string) {
  const { id } = (await (await sb.api("/api/channels", { json: {} })).json()) as { id: string };
  assert.ok((await sb.api("/api/garth", { json: { text, channelId: id } })).ok);
  await waitFor(`the turn "${text}"`, () => saved().inFlightTurns?.[id]?.text === text, { logs: hq.logs });
  return id;
}

/** Call a tool as G.A.R.T.H.'s bridge would. */
async function tool(name: string, input: Record<string, unknown> = {}, channel = op, key: string | null = bridgeKey) {
  const r = await sb.api(`/api/garth/tools/${name}`, { json: input, headers: { "x-hq-channel": channel, ...(key ? { "x-hq-garth-key": key } : {}) } });
  const j = (await r.json()) as { result?: any; error?: string };
  return { status: r.status, ...j };
}
const sent = () => sb.termuxCalls().filter((c) => c.cmd === "termux-sms-send" || c.cmd === "termux-telephony-call");

function upgrade(url: string, opts: { protocols?: string[]; headers?: Record<string, string> } = {}) {
  return new Promise<number | "open">((resolve, reject) => {
    const c = new WebSocket(url, opts.protocols ?? [], { headers: opts.headers });
    c.once("open", () => (c.close(), resolve("open")));
    c.once("unexpected-response", (_req, res) => (res.destroy(), c.terminate(), resolve(res.statusCode ?? 0)));
    c.once("error", (e) => (/socket hang up|ECONNRESET/.test(e.message) ? undefined : reject(e)));
  });
}

before(async () => {
  holdingBrain();
  sb.installTermuxStubs(
    [
      { name: "Ava Stub", number: AVA },
      { name: "Bea Stub", number: BEA_MOBILE },
      { name: "Bea Stub", number: BEA_WORK },
      { name: "Noa Local", number: "(555) 010-0444" },
    ],
    ["termux-sms-send"], // so the installer has to install termux-api
  );
  // a schedule already due: it fires at boot and its turn stays open in General
  fs.writeFileSync(path.join(sb.dataDir, "hq.json"), JSON.stringify({ tasks: [], notifications: [], schedules: [{ id: "sch_test", channelId: "general", note: "try the phone", createdAt: Date.now() - 1000, nextAt: Date.now() - 500 }] }));
  hq = await sb.startHq();
  bridgeKey = fs.readFileSync(path.join(sb.secretsDir, "garth-bridge.key"), "utf8");
  await waitFor("the scheduled turn", () => saved().inFlightTurns?.general?.text?.startsWith("[scheduled]"), { timeout: 45_000, logs: hq.logs });

  // an [event] turn, held open in a channel of its own: a refused outpost tells G.A.R.T.H. in the last channel used
  const { id } = (await (await sb.api("/api/channels", { json: {} })).json()) as { id: string };
  evented = id;
  assert.ok((await sb.api("/api/garth", { json: { text: "hello", channelId: id } })).ok);
  await waitFor("the first turn to end", () => sb.turns().includes("hello") && !saved().inFlightTurns?.[id]);
  assert.equal(await upgrade(ws("/ws/outpost?token=wrong"), { headers: { "x-outpost-name": "test-refused" } }), 401);
  await waitFor("the [event] turn", () => saved().inFlightTurns?.[id]?.text?.startsWith("[event]"), { logs: hq.logs });

  op = await channelHolding("HOLD operator turn");
  other = await channelHolding("HOLD another operator turn");
});
after(() => sb.dispose());

test("without the bridge key no phone tool is listed or runs, even in an operator's turn", async () => {
  const names = ((await (await sb.api("/api/garth/tools")).json()) as Array<{ name: string }>).map((t) => t.name);
  assert.deepEqual(names.filter((n) => n.startsWith("phone_")), []);
  const withKey = ((await (await sb.api("/api/garth/tools", { headers: { "x-hq-garth-key": bridgeKey } })).json()) as Array<{ name: string }>).map((t) => t.name);
  const phoneTools = ["phone_status", "phone_pair", "phone_unpair", "phone_contacts", "phone_sms_draft", "phone_sms_send", "phone_call_draft", "phone_call_place"];
  assert.deepEqual(withKey.filter((n) => n.startsWith("phone_")).sort(), [...phoneTools].sort());
  for (const name of phoneTools) {
    for (const key of [null, "wrong"]) {
      const r = await tool(name, { to: AVA, text: "x", draftId: "x" }, op, key);
      assert.equal(r.status, 400, name);
      assert.equal(r.error, `unknown tool ${name}`);
    }
  }
});

test("phone_pair puts one command on screen, and not in its result or hq.json", async () => {
  const r = await tool("phone_pair");
  assert.equal(r.status, 200, r.error);
  const panel = (await sb.state()).garth.channels.find((c: { id: string }) => c.id === op).surfaces.find((s: { id: string }) => s.id === r.result.panelId);
  const html = panel.blocks.find((b: { type: string }) => b.type === "html").html as string;
  const m = /curl -fsSL 'http:\/\/127\.0\.0\.1:\d+\/phone\/install\?code=([A-Z0-9]{10})' \| sh/.exec(html);
  assert.ok(m, html);
  installCommand = m[0];
  code = m[1];
  assert.ok(!JSON.stringify(r.result).includes(code), "the code stays out of the tool result");
  await waitFor("a save", () => saved().channels.some((c: { id: string }) => c.id === op));
  await hqSaved();
  assert.ok(!fs.readFileSync(path.join(sb.dataDir, "hq.json"), "utf8").includes(code), "and out of hq.json");
  assert.match(r.result.warning, /only listens on this machine/, "this sandbox's HQ is loopback, and it says so");
});

/** Saves are coalesced up to ~1.5 s behind. */
const hqSaved = () => new Promise((r) => setTimeout(r, 1800));

test("the install endpoint: a wrong code, a HEAD or no code spend nothing, and it needs no HQ token", async () => {
  assert.equal((await sb.anon("/phone/install")).status, 404);
  assert.equal((await sb.anon("/phone/install?code=WRONG12345")).status, 404);
  assert.equal((await sb.anon(`/phone/install?code=${code}`, { method: "HEAD" })).status, 405);
  assert.equal((await sb.anon(`/phone/install?code=${code}`, { method: "POST" })).status, 404);
  // HQ_TOKEN doesn't substitute for a code
  assert.equal((await sb.api("/phone/install")).status, 404);
});

test("the pasted command installs what's missing, stores the token 600 and starts a client that connects", async () => {
  fs.mkdirSync(path.join(sb.phoneHome, ".termux", "boot"), { recursive: true }); // Termux:Boot is present
  const run = await sb.runPhoneCommand(installCommand);
  assert.equal(run.code, 0, run.logs);
  assert.deepEqual(sb.pkgCalls(), ["pkg install -y termux-api"]);
  assert.match(run.logs, /Termux:Boot found/);
  assert.match(run.logs, /Unrestricted/);

  phoneToken = fs.readFileSync(path.join(sb.phoneDir, "token"), "utf8").trim();
  assert.ok(phoneToken.length >= 40);
  for (const f of ["token", "url", "phone-outpost.mjs"]) assert.equal(fs.statSync(path.join(sb.phoneDir, f)).mode & 0o777, 0o600, f);
  assert.equal(fs.statSync(sb.phoneDir).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(path.join(sb.phoneDir, "phone-outpost.mjs"), "utf8").trim(), fs.readFileSync(path.resolve(import.meta.dirname, "../../../scripts/phone-outpost.mjs"), "utf8").trim());
  assert.match(fs.readFileSync(path.join(sb.phoneHome, ".termux/boot/hq-phone"), "utf8"), /start\.sh/);

  await waitFor("the phone to connect", async () => (await tool("phone_status")).result?.connected === true, { logs: hq.logs });
  const st = (await tool("phone_status")).result;
  assert.equal(st.termuxApi, "ok");
  assert.equal(st.battery.percentage, 77);

  // the code is spent, its panel is down, and the operator was told
  assert.equal((await sb.anon(`/phone/install?code=${code}`)).status, 404);
  assert.ok(!JSON.stringify(await sb.state()).includes(code));
  assert.ok((await sb.state()).notifications.some((n: { title: string }) => n.title === "Phone pairing code used"));
  assert.match((await tool("phone_pair")).error!, /already paired/);
});

test("the phone token opens /ws/phone and nothing else", async () => {
  const t = phoneToken;
  // /api, as a bearer token and a cookie
  for (const route of ["/api/state", "/api/auth", "/api/garth/tools", "/api/settings"]) {
    assert.equal((await sb.anon(route, { headers: { authorization: `Bearer ${t}` } })).status, 401, route);
    assert.equal((await sb.anon(route, { headers: { cookie: `hq_auth=${t}` } })).status, 401, route);
  }
  assert.equal((await sb.anon("/api/outposts/x/exec", { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify({ cmd: "true" }) })).status, 401);
  assert.equal((await sb.anon(`/login?token=${t}`)).status, 401);
  // the fleet's sockets, every way a token can be offered
  assert.equal(await upgrade(ws(`/ws/outpost?token=${t}`)), 401);
  assert.equal(await upgrade(ws("/ws/outpost"), { headers: { authorization: `Bearer ${t}` } }), 401);
  assert.equal(await upgrade(ws("/ws/outpost"), { protocols: ["hq-phone", `token.${t}`] }), 401);
  assert.equal(await upgrade(ws(`/ws/ui?token=${t}`)), 401);
});

test("HQ_TOKEN, which every outpost holds, doesn't open /ws/phone", async () => {
  assert.equal(await upgrade(ws("/ws/phone"), { protocols: ["hq-phone", `token.${sb.token}`] }), 401);
  assert.equal(await upgrade(ws(`/ws/phone?token=${sb.token}`)), 401);
  assert.equal(await upgrade(ws("/ws/phone"), { headers: { authorization: `Bearer ${sb.token}` } }), 401);
  assert.equal(await upgrade(ws("/ws/phone")), 401);
  // and a good token only works as the subprotocol
  assert.equal(await upgrade(ws(`/ws/phone?token=${phoneToken}`)), 401);
});

test("the fleet shows a phone with no harnesses, and no fleet path reaches it", async () => {
  const before = sb.termuxCalls().length;
  const fleet = (await tool("fleet_status")).result;
  const device = fleet.outposts.find((o: { kind?: string }) => o.kind === "phone");
  assert.equal(device.id, "hq-phone");
  assert.equal(device.status, "online");
  assert.deepEqual(device.harnesses, []);
  assert.equal(device.outdated, undefined);
  assert.equal((await sb.state()).outposts.find((o: { id: string }) => o.id === "hq-phone").harnesses.length, 0);
  assert.deepEqual((await tool("integrations_status")).result.phone, { paired: true, connected: true });

  assert.match(((await (await sb.api("/api/tasks", { json: { title: "t", instruction: "id", outpostId: "hq-phone", harness: "shell" } })).json()) as { error: string }).error, /isn't an outpost/);
  assert.match((await tool("dispatch_task", { title: "t", instruction: "id", outpostId: "hq-phone", harness: "shell" })).error!, /isn't an outpost/);
  assert.match((await tool("outpost_exec", { outpostId: "hq-phone", cmd: "id" })).error!, /offline/);
  assert.match((await tool("outpost_fs", { outpostId: "hq-phone", op: "read", path: "/etc/hosts" })).error!, /offline/);
  assert.match(((await (await sb.api("/api/outposts/hq-phone/exec", { json: { cmd: "id" } })).json()) as { error: string }).error, /offline/);
  assert.equal((await sb.state()).tasks.length, 0);
  assert.equal(sb.termuxCalls().length, before, "none of that reached the phone");
});

test("phone_contacts is live and searches by name", async () => {
  const r = await tool("phone_contacts", { query: "bea" });
  assert.deepEqual(r.result.contacts.map((c: { number: string }) => c.number), [BEA_MOBILE, BEA_WORK]);
  assert.equal((await tool("phone_contacts", { limit: 1 })).result.more, 3);
  assert.equal((await tool("phone_contacts", { query: "noa" })).result.contacts[0].noCountryCode, true);
});

test("names resolve through contacts; ambiguous, unknown and country-less ones ask", async () => {
  const d = await tool("phone_sms_draft", { to: "ava", text: "hi" });
  assert.equal(d.result.to, `Ava Stub (${AVA})`);
  const bea = await tool("phone_sms_draft", { to: "Bea Stub", text: "hi" });
  assert.match(bea.error!, /matches more than one.*Bea Stub.*Bea Stub.*Ask the operator/);
  assert.match((await tool("phone_call_draft", { to: "nobody here" })).error!, /No phone contact matches/);
  assert.match((await tool("phone_call_draft", { to: "Noa Local" })).error!, /without a country code/);
  assert.match((await tool("phone_call_draft", { to: "911" })).error!, /isn't a full international number/);
  assert.match((await tool("phone_sms_draft", { to: "5550100111", text: "hi" })).error!, /isn't a full international number/);
  assert.equal((await tool("phone_sms_draft", { to: AVA, text: "x".repeat(1601) })).status, 400);
});

test("a text: the draft sends nothing, the send sends once, exactly, from its channel", async () => {
  const start = sent().length;
  const text = `${SECRET_TEXT}; rm -rf ~ $(id) \`id\` "q" 'z' | & > *`;
  const d = (await tool("phone_sms_draft", { to: "Ava Stub", text })).result;
  assert.equal(d.text, text);
  assert.equal(d.sent, false);
  assert.match(d.next, /Read the recipient and the exact text back/);
  assert.equal(sent().length, start);

  assert.match((await tool("phone_sms_send", { draftId: d.draftId }, other)).error!, /another channel/);
  assert.match((await tool("phone_call_place", { draftId: d.draftId })).error!, /No such call draft/);
  assert.equal(sent().length, start);

  const done = await tool("phone_sms_send", { draftId: d.draftId });
  assert.equal(done.result.sent, true, done.error);
  assert.deepEqual(sent().slice(start), [{ cmd: "termux-sms-send", argv: ["-n", AVA, "--", text], stdin: "" }]);

  assert.match((await tool("phone_sms_send", { draftId: d.draftId })).error!, /No such message draft/);
  assert.equal(sent().length, start + 1);
});

test("a call says only that Android was asked, once", async () => {
  const start = sent().length;
  const d = (await tool("phone_call_draft", { to: "Ava Stub" })).result;
  assert.equal(d.placed, false);
  assert.equal(sent().length, start);
  assert.match((await tool("phone_sms_send", { draftId: d.draftId })).error!, /No such message draft/);
  assert.match((await tool("phone_call_place", { draftId: d.draftId }, other)).error!, /another channel/);
  const r = (await tool("phone_call_place", { draftId: d.draftId })).result;
  assert.equal(r.status, "asked Android to place the call");
  assert.match(r.note, /isn't confirmation it connected/);
  assert.deepEqual(sent().slice(start), [{ cmd: "termux-telephony-call", argv: [AVA], stdin: "" }]);
  assert.match((await tool("phone_call_place", { draftId: d.draftId })).error!, /No such call draft/);
});

test("a missing permission is readable and the draft survives; a failure that may have sent spends it", async () => {
  sb.setTermuxMode({ "termux-sms-send": "permission" });
  const d = (await tool("phone_sms_draft", { to: AVA, text: "permission try" })).result;
  const refused = await tool("phone_sms_send", { draftId: d.draftId });
  assert.match(refused.error!, /SEND_SMS.*Android settings/);
  sb.setTermuxMode({});
  assert.equal((await tool("phone_sms_send", { draftId: d.draftId })).result.sent, true, "nothing went out, so the same draft works");

  sb.setTermuxMode({ "termux-sms-send": "fail" });
  const f = (await tool("phone_sms_draft", { to: AVA, text: "failure try" })).result;
  assert.match((await tool("phone_sms_send", { draftId: f.draftId })).error!, /may or may not have been sent.*Don't retry/);
  assert.match((await tool("phone_sms_send", { draftId: f.draftId })).error!, /No such message draft/);
  sb.setTermuxMode({});
});

test("a timeout may have sent: it says so and the draft can't be retried", { timeout: 60_000 }, async () => {
  sb.setTermuxMode({ "termux-sms-send": "hang" });
  const d = (await tool("phone_sms_draft", { to: AVA, text: "timeout try" })).result;
  const r = await tool("phone_sms_send", { draftId: d.draftId });
  assert.match(r.error!, /may or may not have been sent.*didn't answer within 30 s.*Don't retry this draft/);
  assert.match((await tool("phone_sms_send", { draftId: d.draftId })).error!, /No such message draft/);
  sb.setTermuxMode({});
});

test("[event] turns can't use any phone tool, and [scheduled] turns can't pair, draft or send", async () => {
  const start = sent().length;
  const draft = (await tool("phone_sms_draft", { to: AVA, text: "event try" })).result.draftId;
  for (const name of ["phone_status", "phone_contacts", "phone_pair", "phone_unpair", "phone_sms_draft", "phone_sms_send", "phone_call_draft", "phone_call_place"]) {
    const r = await tool(name, { to: AVA, text: "x", draftId: draft }, evented);
    assert.match(r.error ?? "", /only available in a turn the operator started/, name);
  }
  for (const name of ["phone_pair", "phone_unpair", "phone_sms_draft", "phone_sms_send", "phone_call_draft", "phone_call_place"]) {
    const r = await tool(name, { to: AVA, text: "x", draftId: draft }, "general");
    assert.match(r.error ?? "", /needs the operator present/, name);
  }
  assert.equal((await tool("phone_status", {}, "general")).result.connected, true, "a schedule may look");
  assert.equal(sent().length, start);
});

test("nothing sensitive reaches hq.json or the logs", async () => {
  await hqSaved();
  const disk = ["hq.json", "hq.json.bak"].map((f) => (fs.existsSync(path.join(sb.dataDir, f)) ? fs.readFileSync(path.join(sb.dataDir, f), "utf8") : "")).join("\n");
  const logs = hq.logs() + fs.readFileSync(path.join(sb.phoneDir, "client.log"), "utf8");
  for (const secret of [SECRET_TEXT, AVA, BEA_MOBILE, BEA_WORK, "Ava Stub", "Bea Stub", phoneToken, code]) {
    assert.ok(!disk.includes(secret), `${secret} in hq.json`);
    assert.ok(!logs.includes(secret), `${secret} in the logs`);
  }
  // the secrets dir holds a hash, never the token
  assert.ok(!fs.readFileSync(path.join(sb.secretsDir, "phone.json"), "utf8").includes(phoneToken));
});

test("phone_unpair revokes it at once: the token is refused and the phone leaves the fleet", async () => {
  assert.equal((await tool("phone_unpair")).result.unpaired, true);
  assert.equal(await upgrade(ws("/ws/phone"), { protocols: ["hq-phone", `token.${phoneToken}`] }), 401);
  assert.equal((await tool("fleet_status")).result.outposts.some((o: { id: string }) => o.id === "hq-phone"), false);
  assert.equal((await tool("phone_status")).result.paired, false);
  assert.match((await tool("phone_sms_draft", { to: "Ava Stub", text: "x" })).error!, /No phone is paired/);
  await waitFor("the client to hear", () => fs.readFileSync(path.join(sb.phoneDir, "client.log"), "utf8").includes("no longer paired"));
});

test("a trial boot has no phone at all", async () => {
  const trial = new Sandbox();
  try {
    await trial.startHq({ HQ_BOOT_CHECK: "1" });
    const u = trial.url("/ws/phone").replace("http://", "ws://");
    assert.equal(await upgrade(u, { protocols: ["hq-phone", "token.anything"] }), 403);
    assert.equal((await trial.anon("/phone/install?code=ANYTHING12")).status, 404);
  } finally {
    await trial.dispose();
  }
});
