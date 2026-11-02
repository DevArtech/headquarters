// Boots a real HQ: who gets in, over HTTP and at the outposts' websocket. Also checks the test sandbox itself holds.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import { Sandbox, waitFor, type Proc } from "./helpers.ts";

const sb = new Sandbox();
let hq: Proc;

before(async () => {
  hq = await sb.startHq();
});
after(() => sb.dispose());

/** Try the upgrade; resolves "open", or the status HQ refused it with. */
function upgrade(url: string, headers: Record<string, string> = {}) {
  return new Promise<number | "open">((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => (ws.close(), resolve("open")));
    ws.once("unexpected-response", (_req, res) => (res.destroy(), ws.terminate(), resolve(res.statusCode ?? 0)));
    ws.once("error", (e) => (/socket hang up|ECONNRESET/.test(e.message) ? undefined : reject(e)));
  });
}

const ws = (p: string) => sb.url(p).replace("http://", "ws://");

test("sandbox: HQ runs on temp paths, with a stub brain and nothing from .env", async () => {
  // what HQ writes at boot lands in the sandbox
  assert.ok(fs.existsSync(path.join(sb.secretsDir, "garth-bridge.key")));
  await waitFor("hq.json in the temp data dir", () => fs.existsSync(path.join(sb.dataDir, "hq.json")));
  // the only variables HQ has are the ones the sandbox gave it: nothing was loaded from the repo's .env
  assert.deepEqual(await sb.unexpectedEnv(hq), []);
  // G.A.R.T.H. warmed up on the stub, the only claude it can see
  const state = await sb.state();
  assert.equal(state.garth.brains[0], "claude-code");
  await waitFor("the stub brain to start", () => sb.brainStarts() > 0);
  // no browser is subscribed to this HQ, so nothing it does can reach a phone
  const push = await sb.api("/api/push/test", { json: {} });
  assert.equal(push.status, 400);
  assert.match(((await push.json()) as { error: string }).error, /no browser is subscribed/);
});

for (const [method, route] of [
  ["GET", "/api/state"],
  ["GET", "/api/auth"],
  ["GET", "/api/settings"],
  ["GET", "/api/garth/tools"],
  ["GET", "/api/push/key"],
] as const) {
  test(`${method} ${route}: 401 without the token, 200 with it`, async () => {
    assert.equal((await sb.anon(route, { method })).status, 401);
    assert.equal((await sb.anon(route, { method, headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await sb.api(route, { method })).status, 200);
  });
}

test("POST routes that act refuse without the token and do nothing", async () => {
  const body = JSON.stringify({ text: "must not arrive", title: "must not exist", instruction: "true", outpostId: "x", harness: "shell" });
  const headers = { "content-type": "application/json" };
  for (const route of ["/api/garth", "/api/tasks", "/api/garth/tools/fleet_status"]) {
    assert.equal((await sb.anon(route, { method: "POST", body, headers })).status, 401, route);
  }
  const state = await sb.state();
  assert.equal(state.tasks.length, 0);
  assert.ok(!sb.turns().includes("must not arrive"));
});

test("/login swaps the token for a cookie that opens the API", async () => {
  const r = await sb.anon(`/login?token=${sb.token}`);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/");
  const cookie = r.headers.get("set-cookie") ?? "";
  assert.match(cookie, /^hq_auth=/);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  const value = cookie.split(";")[0];
  assert.ok(!value.includes(sb.token), "the cookie must not carry the token itself");
  assert.equal((await sb.anon("/api/state", { headers: { cookie: value } })).status, 200);
  assert.equal((await sb.anon("/api/state", { headers: { cookie: "hq_auth=forged" } })).status, 401);

  // the form works too
  const form = await sb.anon("/login", { method: "POST", body: new URLSearchParams({ token: sb.token }) });
  assert.equal(form.status, 303);
  assert.equal(form.headers.get("set-cookie")?.split(";")[0], value);
});

test("/login with a wrong token sets no cookie", async () => {
  const r = await sb.anon("/login?token=wrong");
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("set-cookie"), null);
});

test("/ws/ui needs the token or the cookie", async () => {
  assert.equal(await upgrade(ws("/ws/ui")), 401);
  assert.equal(await upgrade(ws("/ws/ui?token=wrong")), 401);
  assert.equal(await upgrade(ws(`/ws/ui?token=${sb.token}`)), "open");
});

test("/ws/outpost refuses a wrong token and records who was refused", async () => {
  const claim = { "x-outpost-name": "test-impostor", "x-outpost-id": "op_impostor" };
  assert.equal(await upgrade(ws("/ws/outpost?token=wrong"), claim), 401);
  assert.equal(await upgrade(ws("/ws/outpost"), claim), 401);

  // fleet_status names it, with both attempts counted
  const fleet = (await (await sb.api("/api/garth/tools/fleet_status", { json: {} })).json()) as { result: { rejectedClients?: Array<Record<string, unknown>> } };
  const rejected = fleet.result.rejectedClients?.find((r) => r.id === "op_impostor");
  assert.ok(rejected, "fleet_status should list the refused client");
  assert.equal(rejected.name, "test-impostor");
  assert.equal(rejected.count, 2);

  // the operator is told, once, and G.A.R.T.H. too
  const notes = (await sb.state()).notifications.filter((n: { title: string }) => n.title.includes("test-impostor"));
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, "warn");
  await waitFor("G.A.R.T.H. to hear of the refusal", () => sb.turns().some((t) => t.startsWith("[event]") && t.includes("test-impostor")));

  // and the right token gets in (a bare upgrade: this socket never says hello)
  assert.equal(await upgrade(ws(`/ws/outpost?token=${sb.token}`)), "open");
});

test("an outpost with the right token, in a bearer header, gets in", async () => {
  assert.equal(await upgrade(ws("/ws/outpost"), { authorization: `Bearer ${sb.token}` }), "open");
});
