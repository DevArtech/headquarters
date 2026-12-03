// Boots a real HQ: who gets in, over HTTP and at the outposts' websocket. Also checks the test sandbox itself holds.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { notOwnPage, ownOrigin } from "../src/auth.ts";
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

// M1 (docs/research/security-review-auth.md): what the login cookie authenticates must come from HQ's own page
describe("a cookie request from another page is refused", () => {
  let cookie = "";
  const own = () => `http://127.0.0.1:${new URL(sb.url("/")).port}`;
  const foreign = "http://127.0.0.1:5173";
  // header values the refusals below are sent; none may show up in HQ's logs
  const markers = ["m1marker-path", "m1marker-blob", "m1marker-site", "m1marker-ws"];
  // a harmless POST: with no browser subscribed it answers 400, so 400 means "let through" and 403 "refused"
  const post = (headers: Record<string, string>) =>
    sb.anon("/api/push/test", { method: "POST", body: "{}", headers: { "content-type": "text/plain", ...headers } });
  const refused = async (headers: Record<string, string>, reason: string) => {
    const r = await post({ cookie, ...headers });
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.equal(((await r.json()) as { error: string }).error, `forbidden: not from HQ's page (${reason})`);
  };
  /** The upgrade's refusal: status and body. */
  const upgradeRefusal = (url: string, headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const sock = new WebSocket(url, { headers });
      sock.once("open", () => (sock.close(), reject(new Error("opened"))));
      sock.once("unexpected-response", (_req, res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => (body += d));
        res.on("end", () => (sock.terminate(), resolve({ status: res.statusCode ?? 0, body })));
      });
      sock.once("error", (e) => (/socket hang up|ECONNRESET/.test(e.message) ? undefined : reject(e)));
    });

  before(async () => {
    cookie = ((await sb.anon(`/login?token=${sb.token}`)).headers.get("set-cookie") ?? "").split(";")[0];
    assert.match(cookie, /^hq_auth=/);
  });

  test("cookie + HQ's own origin passes", async () => {
    assert.equal((await post({ cookie, origin: own(), "sec-fetch-site": "same-origin" })).status, 400);
    assert.equal((await post({ cookie, origin: own() })).status, 400);
    assert.equal((await post({ cookie, origin: own().toUpperCase().replace("HTTP", "Http") })).status, 400); // scheme and host case-insensitive
    assert.equal((await post({ cookie, "sec-fetch-site": "same-origin" })).status, 400);
  });

  test("cookie + another port's Origin is refused for a POST", async () => {
    await refused({ origin: foreign }, "origin-mismatch");
    // the right Sec-Fetch-Site doesn't excuse a foreign Origin
    await refused({ origin: foreign, "sec-fetch-site": "same-origin" }, "origin-mismatch");
  });

  test("an Origin that isn't exactly HQ's own is refused: a path, blob:, null, a trailing slash", async () => {
    await refused({ origin: `${own()}/${markers[0]}` }, "origin-mismatch");
    await refused({ origin: `blob:${own()}/${markers[1]}` }, "origin-mismatch");
    await refused({ origin: "null" }, "origin-mismatch");
    await refused({ origin: `${own()}/` }, "origin-mismatch");
    await refused({ origin: `${own()}:80` }, "origin-mismatch");
  });

  test("cookie + Sec-Fetch-Site cross-site or same-site is refused", async () => {
    await refused({ "sec-fetch-site": "cross-site" }, "fetch-site-cross-site");
    await refused({ "sec-fetch-site": "same-site" }, "fetch-site-same-site");
    await refused({ origin: own(), "sec-fetch-site": "same-site" }, "fetch-site-same-site");
    await refused({ "sec-fetch-site": markers[2] }, "fetch-site-invalid");
  });

  test("cookie with neither Origin nor Sec-Fetch-Site passes", async () => {
    assert.equal((await post({ cookie })).status, 400);
  });

  test("a bearer token with a foreign Origin passes", async () => {
    const r = await sb.api("/api/push/test", { json: {}, headers: { origin: foreign, "sec-fetch-site": "cross-site" } });
    assert.equal(r.status, 400);
  });

  test("GET is unaffected", async () => {
    assert.equal((await sb.anon("/api/state", { headers: { cookie, origin: foreign, "sec-fetch-site": "cross-site" } })).status, 200);
    assert.equal((await sb.anon("/api/state", { headers: { origin: foreign } })).status, 401);
  });

  test("/ws/ui: the cookie from HQ's page opens it, from another port it's refused with the reason", async () => {
    assert.equal(await upgrade(ws("/ws/ui"), { cookie, origin: own() }), "open");
    assert.equal(await upgrade(ws("/ws/ui"), { cookie }), "open");
    const r = await upgradeRefusal(ws("/ws/ui"), { cookie, origin: foreign });
    assert.equal(r.status, 403);
    assert.equal((JSON.parse(r.body) as { error: string }).error, "forbidden: not from HQ's page (origin-mismatch)");
    const path = await upgradeRefusal(ws("/ws/ui"), { cookie, origin: `${own()}/${markers[3]}` });
    assert.equal(path.status, 403);
    assert.match(path.body, /origin-mismatch/);
    const site = await upgradeRefusal(ws("/ws/ui"), { cookie, origin: own(), "sec-fetch-site": "same-site" });
    assert.equal(site.status, 403);
    assert.match(site.body, /fetch-site-same-site/);
    const cross = await upgradeRefusal(ws("/ws/ui"), { cookie, "sec-fetch-site": "cross-site" });
    assert.equal(cross.status, 403);
    assert.match(cross.body, /fetch-site-cross-site/);
    // Sec-Fetch-Site none is accepted on the upgrade, as on /api/*
    assert.equal(await upgrade(ws("/ws/ui"), { cookie, "sec-fetch-site": "none" }), "open");
    assert.equal(await upgrade(ws("/ws/ui"), { cookie, origin: own(), "sec-fetch-site": "none" }), "open");
    // not signed in stays 401, and ?token= isn't the cookie, so its Origin isn't judged
    assert.equal(await upgrade(ws("/ws/ui"), { origin: own() }), 401);
    assert.equal(await upgrade(ws(`/ws/ui?token=${sb.token}`), { origin: foreign }), "open");
  });

  test("the refusals are logged with a fixed reason and no header values", async () => {
    await waitFor("the /ws/ui refusal in HQ's log", () => /refused a cookie \/ws\/ui upgrade: origin-mismatch/.test(hq.logs()));
    const lines = hq.logs().split("\n").filter((l) => l.includes("[auth] refused a cookie"));
    assert.ok(lines.some((l) => /POST \/api\/push\/test: origin-mismatch$/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /: fetch-site-invalid$/.test(l)), lines.join("\n"));
    for (const l of lines) assert.match(l, /: (origin-mismatch|fetch-site-[a-z-]+)$/);
    const all = hq.logs();
    for (const m of [...markers, "blob:", foreign, cookie.split("=")[1], sb.token]) assert.ok(!all.includes(m), `HQ's log contains ${m.slice(0, 12)}`);
  });
});

describe("notOwnPage", () => {
  const h = (headers: Record<string, string>) => (n: string) => headers[n];
  test("behind tailscale serve: the browser's https origin matches through X-Forwarded-Proto", () => {
    const tail = { host: "pc.example.ts.net", "x-forwarded-proto": "https" };
    assert.equal(notOwnPage(h({ ...tail, origin: "https://pc.example.ts.net" }), "http:", true), undefined);
    assert.equal(notOwnPage(h({ ...tail, origin: "HTTPS://PC.example.ts.net" }), "http:", true), undefined);
    assert.equal(notOwnPage(h({ ...tail, origin: "http://pc.example.ts.net" }), "http:", true), "origin-mismatch");
    assert.equal(notOwnPage(h({ ...tail, origin: "https://pc.example.ts.net:8443" }), "http:", true), "origin-mismatch");
  });
  test("the LAN address, malformed Origins, and none only where allowed", () => {
    const lan = { host: "192.168.1.20:4800" };
    assert.equal(notOwnPage(h({ ...lan, origin: "http://192.168.1.20:4800" }), "http:", true), undefined);
    for (const origin of ["http://192.168.1.20:8888", "http://192.168.1.20:4800/path", "blob:http://192.168.1.20:4800/x", "null", "http://192.168.1.20:4800/", " http://192.168.1.20:4800", "http://user@192.168.1.20:4800"])
      assert.equal(notOwnPage(h({ ...lan, origin }), "http:", true), "origin-mismatch", origin);
    assert.equal(notOwnPage(h({ host: "127.0.0.1:4800", "sec-fetch-site": "none" }), "http:", true), undefined);
    assert.equal(notOwnPage(h({ host: "127.0.0.1:4800", "sec-fetch-site": "none" }), "http:", false), "fetch-site-none"); // both callers (requireApi, uiUpgrade) pass true
    assert.equal(notOwnPage(h({ origin: "http://127.0.0.1:4800" }), "http:", true), "origin-mismatch"); // no Host to compare with
    assert.equal(notOwnPage(h({ host: "evil/x", origin: "http://evil" }), "http:", true), "origin-mismatch"); // not a plain host
    assert.equal(ownOrigin(h({ host: "Example.COM:80" }), "http:"), "http://example.com");
    assert.equal(ownOrigin(h({ host: "[::1]:4800" }), "http:"), "http://[::1]:4800");
  });
});
