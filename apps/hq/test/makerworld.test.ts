// MakerWorld sign-in and downloads (makerworld.ts), with a mocked fetch and fake tokens only. Nothing here reaches Bambu.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import { Credentials, credentialSummaries, readSession } from "../src/credentials.ts";
import { MakerWorld, NEEDS_CODE, NO_LOGIN, errorLine, looksLikeCloudflare, makerworldRoutes, parseRef, shred, zipNames, type HttpRequest, type HttpResponse, type MwDeps, type MwSession } from "../src/makerworld.ts";
import { TOOLS, INTEGRATION_TOOLS } from "../src/garth-tools.ts";
import { tempDir } from "./helpers.ts";

const ACCESS = `fake-access-${crypto.randomBytes(8).toString("hex")}`;
const REFRESH = `fake-refresh-${crypto.randomBytes(8).toString("hex")}`;
const PASSWORD = `fake-pass-${crypto.randomBytes(8).toString("hex")}`;
const ACCOUNT = "someone@example.com";

/** A tiny zip holding 3D/3dmodel.model, built by hand: local header, central directory, end record. */
function tinyZip(name = "3D/3dmodel.model", body = Buffer.from("<model/>")) {
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(n.length, 26);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(n.length, 28);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(body.length, 24);
  const cdStart = local.length + n.length + body.length;
  const cd = Buffer.concat([central, n]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(cdStart, 16);
  return Buffer.concat([local, n, body, cd, end]);
}

const ok = (body: unknown, setCookies: string[] = []): HttpResponse => ({ status: 200, contentType: "application/json", text: JSON.stringify(body), setCookies });
const status = (code: number, body: unknown): HttpResponse => ({ status: code, contentType: "application/json", text: JSON.stringify(body), setCookies: [] });
const CLOUDFLARE: HttpResponse = { status: 403, contentType: "text/html; charset=UTF-8", text: "<!DOCTYPE html><title>Just a moment...</title>", setCookies: [] };

const DESIGN = {
  id: 2402428, slug: "simple-round-cross-stitch-box-37", title: "Simple Round Cross-Stitch Box 37", designCreator: { name: "Someone" }, license: "BY",
  instances: [{ id: 2633412, profileId: 616868228, title: "0.2mm layer, 2 walls, 15% infill", isDefault: true, weight: 30, instanceFilaments: [{ type: "PLA", color: "#ffffff", usedG: "30" }] }],
};

type Route = (req: HttpRequest) => HttpResponse | undefined;

function rig(o: { session?: MwSession; login?: boolean; routes: Route[]; fallback?: Route[]; now?: number; dir: string }) {
  let session = o.session;
  let state: Record<string, unknown> = {};
  const calls: HttpRequest[] = [];
  const fallbackCalls: HttpRequest[] = [];
  const asked: string[] = [];
  const warned: string[] = [];
  const logs: string[] = [];
  let now = o.now ?? 1_800_000_000_000;
  const answer = (routes: Route[], req: HttpRequest) => {
    for (const r of routes) {
      const a = r(req);
      if (a) return a;
    }
    return status(404, { error: "no route in the test" });
  };
  const deps: MwDeps = {
    http: async (req) => (calls.push(req), answer(o.routes, req)),
    fallbackHttp: async (req) => (fallbackCalls.push(req), answer(o.fallback ?? [], req)),
    fetchFile: async (_url, file) => {
      const z = tinyZip();
      fs.writeFileSync(file, z);
      return z.length;
    },
    now: () => now,
    loadSession: () => session,
    saveSession: (s) => (session = s),
    login: () => (o.login ? { username: ACCOUNT, password: PASSWORD } : undefined),
    hasLogin: () => !!o.login,
    loadState: () => state as never,
    saveState: (s) => (state = s as never),
    askCode: (title, body) => asked.push(`${title}: ${body}`),
    warn: (title, body) => warned.push(`${title}: ${body}`),
    log: (l) => logs.push(l),
  };
  const mw = new MakerWorld(deps);
  mw.legacyFile = () => path.join(o.dir, "legacy-makerworld.json");
  return { mw, calls, fallbackCalls, asked, warned, logs, session: () => session, tick: (ms: number) => (now += ms), now: () => now };
}

const on = (match: (req: HttpRequest, body: Record<string, unknown>) => boolean, res: HttpResponse | (() => HttpResponse)): Route => (req) =>
  match(req, req.body ? JSON.parse(req.body) : {}) ? (typeof res === "function" ? res() : res) : undefined;
const designRoute = on((r) => r.url.includes("/design-service/design/2402428"), ok(DESIGN));
const linkRoute = (token: string) => on((r) => r.url.includes("/instance/2633412/f3mf") && r.headers.authorization === `Bearer ${token}`, ok({ name: "Box.3mf", url: "https://makerworld.bblmw.com/x.3mf?exp=1" }));

let dir = "";
const startEnv = { HQ_SECRETS_DIR: process.env.HQ_SECRETS_DIR, HQ_MAKERWORLD_DIR: process.env.HQ_MAKERWORLD_DIR };
// Never the real secrets folder: a download's success removes an old token file there (2026-11-19, a test run did exactly that)
before(() => {
  dir = tempDir("mw-");
  process.env.HQ_SECRETS_DIR = path.join(dir, "secrets");
  process.env.HQ_MAKERWORLD_DIR = path.join(dir, "downloads");
});
after(() => {
  for (const [k, v] of Object.entries(startEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
const env = () => {
  process.env.HQ_MAKERWORLD_DIR = path.join(dir, "downloads");
};

// ── references and files ──

test("a URL or an id becomes a model, and #profileId-N a profile", () => {
  assert.deepEqual(parseRef("https://makerworld.com/en/models/2402428-simple-round#profileId-616868228"), { modelId: 2402428, profileId: 616868228 });
  assert.deepEqual(parseRef(2402428, 2633412), { modelId: 2402428, instanceId: 2633412 });
  assert.deepEqual(parseRef("https://makerworld.com/models/15161"), { modelId: 15161 });
  assert.throws(() => parseRef("https://evil.example/models/1"), /not a MakerWorld/);
  assert.throws(() => parseRef("2402428", "x"), /instanceId/);
});

test("a zip's names are read from its central directory; anything else isn't a zip", () => {
  assert.deepEqual(zipNames(tinyZip()), ["3D/3dmodel.model"]);
  assert.equal(zipNames(Buffer.from("<html>not a zip</html>".padEnd(40))), null);
});

test("Cloudflare's challenge is told apart from Bambu's own refusals", () => {
  assert.equal(looksLikeCloudflare(CLOUDFLARE), true);
  assert.equal(looksLikeCloudflare(status(403, { code: 1, error: "Please log in to download models." })), false);
  assert.equal(looksLikeCloudflare(status(401, { code: 401 })), false);
});

test("shred overwrites and removes a file", () => {
  const f = path.join(dir, "old.json");
  fs.writeFileSync(f, JSON.stringify({ token: ACCESS }));
  assert.equal(shred(f), true);
  assert.equal(fs.existsSync(f), false);
});

// ── the sign-in state machine ──

test("success: the password sign-in keeps the tokens and their expiry, and the download works", async () => {
  env();
  const r = rig({
    dir, login: true,
    routes: [
      on((q, b) => q.url.endsWith("/user/login") && b.account === ACCOUNT && b.password === PASSWORD, ok({ accessToken: ACCESS, refreshToken: REFRESH, expiresIn: 7776000, refreshExpiresIn: 7776000, loginType: "" })),
      designRoute, linkRoute(ACCESS),
    ],
  });
  const got = await r.mw.download({ url: "https://makerworld.com/en/models/2402428-x#profileId-616868228" });
  assert.equal(got.instanceId, 2633412);
  assert.equal(got.profileTitle, "0.2mm layer, 2 walls, 15% infill");
  assert.match(got.path, /downloads\/2402428-2633412-simple-round-cross-stitch-box-37\.3mf$/);
  assert.ok(fs.existsSync(got.path));
  assert.equal(r.session()?.source, "password");
  assert.equal(r.session()?.expiresAt, r.now() + 7776000 * 1000);
  const text = JSON.stringify(got);
  for (const secret of [ACCESS, REFRESH, PASSWORD]) assert.ok(!text.includes(secret), "no secret in the result");
  assert.ok(!r.logs.join("\n").includes(ACCESS) && !r.logs.join("\n").includes(PASSWORD), "no secret in the log");
  // the CDN link goes to fetchFile alone, and the 3MF request carries the token as a Bearer
  assert.ok(r.calls.some((c) => c.url.includes("/f3mf") && c.headers.authorization === `Bearer ${ACCESS}`));
});

test("verifyCode: Bambu emails a code, the operator is asked, and the code from the page signs in", async () => {
  const r = rig({
    dir, login: true,
    routes: [
      on((q, b) => q.url.endsWith("/user/login") && b.password === PASSWORD, ok({ loginType: "verifyCode" })),
      on((q, b) => q.url.endsWith("/sendemail/code") && b.email === ACCOUNT && b.type === "codeLogin", ok({})),
      on((q, b) => q.url.endsWith("/user/login") && b.code === "123456", ok({ accessToken: ACCESS, refreshToken: REFRESH, expiresIn: 7776000 })),
      on((q, b) => q.url.endsWith("/user/login") && b.code === "111111", status(400, { code: 2, error: "Incorrect code" })),
      designRoute, linkRoute(ACCESS),
    ],
  });
  await assert.rejects(r.mw.download({ modelId: 2402428 }), (e: Error) => errorLine(e).startsWith(NEEDS_CODE) && /Download 3MF/.test(errorLine(e)));
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0], /emailed/);
  assert.ok(!r.asked[0].includes(PASSWORD));
  assert.equal(r.mw.status().pending?.kind, "email");
  // asked again while waiting: no second email, no second push
  await assert.rejects(r.mw.download({ modelId: 2402428 }), new RegExp(NEEDS_CODE));
  assert.equal(r.calls.filter((c) => c.url.endsWith("/sendemail/code")).length, 1);
  assert.equal(r.asked.length, 1);
  assert.deepEqual(await r.mw.submitCode("111111"), { ok: false, message: "That code isn't right. Check the newest email from Bambu Lab." });
  assert.equal((await r.mw.submitCode("12 34 56")).ok, true);
  assert.equal(r.mw.status().pending, null);
  assert.equal(r.session()?.source, "code");
  assert.equal((await r.mw.download({ modelId: 2402428 })).instanceId, 2633412);
});

test("an expired email code gets a new one sent", async () => {
  let sent = 0;
  const r = rig({
    dir, login: true,
    routes: [
      on((q, b) => q.url.endsWith("/user/login") && !!b.password, ok({ loginType: "verifyCode" })),
      on((q) => q.url.endsWith("/sendemail/code"), () => (sent++, ok({}))),
      on((q, b) => q.url.endsWith("/user/login") && b.code === "222222", status(400, { code: 1, error: "expired" })),
    ],
  });
  assert.equal((await r.mw.signInNow()).ok, true);
  assert.match((await r.mw.submitCode("222222")).message, /emailed a new one/);
  assert.equal(sent, 2);
  assert.equal(r.mw.status().pending?.kind, "email");
});

test("tfa: the authenticator code goes with the CSRF cookie, and the token comes back as a cookie", async () => {
  const TFA_KEY = `fake-tfa-${crypto.randomBytes(4).toString("hex")}`;
  const r = rig({
    dir, login: true,
    routes: [
      on((q, b) => q.url.endsWith("/user/login") && !!b.password, ok({ loginType: "tfa", tfaKey: TFA_KEY })),
      on((q) => q.url === "https://bambulab.com/api/csrf", { status: 204, contentType: "", text: "", setCookies: ["bbl_csrf_token=csrf123; Path=/; Secure"] }),
      on((q, b) => q.url === "https://bambulab.com/api/sign-in/tfa" && b.tfaKey === TFA_KEY && b.tfaCode === "654321" && q.headers["x-bbl-csrf-token"] === "csrf123" && q.headers.cookie === "bbl_csrf_token=csrf123",
        ok({}, [`token=${ACCESS}; Max-Age=7776000; Path=/; HttpOnly`, `refreshToken=${REFRESH}; Path=/`])),
    ],
  });
  const started = await r.mw.signInNow();
  assert.equal(started.ok, true);
  assert.match(r.asked[0], /authenticator/);
  assert.equal(r.mw.status().pending?.kind, "tfa");
  assert.ok(!JSON.stringify(r.mw.status()).includes(TFA_KEY), "the tfaKey isn't in the status");
  assert.equal((await r.mw.submitCode("654321")).ok, true);
  assert.equal(r.session()?.accessToken, ACCESS);
  assert.equal(r.session()?.refreshToken, REFRESH);
  assert.equal(r.session()?.source, "tfa");
  assert.equal(r.session()?.expiresAt, r.now() + 7776000 * 1000);
});

test("refresh: a session near its end is renewed by its refresh token in the daily check, with no password", async () => {
  const r = rig({
    dir, login: false,
    session: { accessToken: "old-access-token", refreshToken: REFRESH, expiresAt: 1_800_000_000_000 + 2 * 86400_000, source: "password", obtainedAt: 1 },
    routes: [
      on((q) => q.url.includes("/my/preference"), ok({ uid: 1 })),
      on((q, b) => q.url.endsWith("/user/refreshtoken") && b.refreshToken === REFRESH, ok({ accessToken: ACCESS, refreshToken: REFRESH, expiresIn: 7776000 })),
    ],
  });
  const c = await r.mw.check();
  assert.equal(c?.note, "session renewed");
  assert.equal(r.session()?.accessToken, ACCESS);
  assert.equal(r.session()?.source, "refresh");
  assert.equal(r.warned.length, 0);
});

test("expired: a refused session renews through the password once, mid-download, and the old token isn't used again", async () => {
  env();
  const r = rig({
    dir, login: true,
    session: { accessToken: "dead-token-xxxxxx", source: "migrated", obtainedAt: 1 },
    routes: [
      on((q) => q.url.includes("/f3mf") && q.headers.authorization === "Bearer dead-token-xxxxxx", status(403, { code: 1, error: "Please log in to download models." })),
      on((q, b) => q.url.endsWith("/user/login") && b.password === PASSWORD, ok({ accessToken: ACCESS, expiresIn: 7776000 })),
      designRoute, linkRoute(ACCESS),
    ],
  });
  const got = await r.mw.download({ modelId: 2402428, instanceId: 2633412 });
  assert.equal(got.bytes, tinyZip().length);
  assert.equal(r.session()?.accessToken, ACCESS);
});

test("expired with no login: the error says to add one, and the daily check warns once a day", async () => {
  env();
  const r = rig({
    dir, login: false,
    session: { accessToken: "dead-token-xxxxxx", source: "migrated", obtainedAt: 1 },
    routes: [
      on((q) => q.url.includes("/f3mf"), status(401, { code: 401, error: "Please log in to download models." })),
      on((q) => q.url.includes("/my/preference"), status(401, { code: 401 })),
      designRoute,
    ],
  });
  await assert.rejects(r.mw.download({ modelId: 2402428 }), (e: Error) => errorLine(e).startsWith(NO_LOGIN));
  await r.mw.check();
  await r.mw.check();
  assert.equal(r.warned.length, 1, "once a day");
  assert.match(r.warned[0], /Settings → Credentials/);
  r.tick(25 * 3600_000);
  await r.mw.check();
  assert.equal(r.warned.length, 2, "again the next day");
});

test("no session and no login: a clear one-liner, with the browser fallback", async () => {
  const r = rig({ dir, login: false, routes: [designRoute] });
  await assert.rejects(r.mw.download({ modelId: 2402428 }), (e: Error) => {
    const line = errorLine(e);
    return line.startsWith("no MakerWorld login saved: add it in Settings → Credentials") && line.includes("/mnt/c/Users/operator/Downloads") && !line.includes("\n");
  });
});

test("Cloudflare block: a challenge page is retried through the fallback, and a block there too is a clear refusal", async () => {
  env();
  const through = rig({
    dir, session: { accessToken: ACCESS, source: "migrated", obtainedAt: 1 },
    routes: [designRoute, on((q) => q.url.includes("/f3mf"), CLOUDFLARE)],
    fallback: [linkRoute(ACCESS)],
  });
  assert.equal((await through.mw.download({ modelId: 2402428 })).instanceId, 2633412);
  assert.equal(through.fallbackCalls.length, 1);
  assert.ok(through.logs.some((l) => /Cloudflare blocked GET api\.bambulab\.com\/v1\/design-service\/instance\/2633412\/f3mf/.test(l)));
  assert.ok(!through.logs.join("\n").includes(ACCESS));

  const blocked = rig({
    dir, session: { accessToken: ACCESS, source: "migrated", obtainedAt: 1 },
    routes: [designRoute, on((q) => q.url.includes("/f3mf"), CLOUDFLARE)],
    fallback: [on(() => true, CLOUDFLARE)],
  });
  await assert.rejects(blocked.mw.download({ modelId: 2402428 }), (e: Error) => /^MakerWorld refused: .*Cloudflare/.test(errorLine(e)));
  // a blocked check can't tell, and warns nobody
  assert.equal((await blocked.mw.check())?.ok, null);
  assert.equal(blocked.warned.length, 0);
});

test("a wrong password is refused with Bambu's words and not retried on its own for hours", async () => {
  const r = rig({ dir, login: true, routes: [on((q) => q.url.endsWith("/user/login"), status(400, { code: 1, error: "Incorrect account or password." }))] });
  await assert.rejects(r.mw.token(), /MakerWorld refused: sign-in answered HTTP 400 \(Incorrect account or password\.\)/);
  await assert.rejects(r.mw.token(), /turned the saved password down recently/);
  assert.equal(r.calls.filter((c) => c.url.endsWith("/user/login")).length, 1);
  // the operator's own "Sign in now" still tries
  assert.equal((await r.mw.signInNow()).ok, false);
  assert.equal(r.calls.filter((c) => c.url.endsWith("/user/login")).length, 2);
});

test("a refusal that isn't a sign-in problem says what MakerWorld said", async () => {
  env();
  const r = rig({ dir, session: { accessToken: ACCESS, source: "password", obtainedAt: 1 }, routes: [designRoute, on((q) => q.url.includes("/f3mf"), status(403, { code: 7, error: "This model is exclusive." }))] });
  await assert.rejects(r.mw.download({ modelId: 2402428 }), (e: Error) => errorLine(e).startsWith("MakerWorld refused: the download answered HTTP 403 (This model is exclusive.)"));
});

test("an unknown profile names the ones there are", async () => {
  const r = rig({ dir, session: { accessToken: ACCESS, source: "password", obtainedAt: 1 }, routes: [designRoute] });
  await assert.rejects(r.mw.download({ modelId: 2402428, instanceId: 99 }), /no print profile 99 .* 2633412 \(profile 616868228\)/);
});

test("the old token file is shredded after a download only if it holds the token this store imported", async () => {
  const legacy = path.join(dir, "legacy-makerworld.json");
  fs.writeFileSync(legacy, JSON.stringify({ token: ACCESS }), { mode: 0o600 });
  const r = rig({ dir, routes: [designRoute, linkRoute(ACCESS)] });
  assert.equal(r.mw.migrate(), true);
  // another token put back by hand: left alone
  fs.writeFileSync(legacy, JSON.stringify({ token: `other-${ACCESS}` }), { mode: 0o600 });
  await r.mw.download({ modelId: 2402428 });
  assert.equal(fs.existsSync(legacy), true);
  fs.writeFileSync(legacy, JSON.stringify({ token: ACCESS }), { mode: 0o600 });
  await r.mw.download({ modelId: 2402428 });
  assert.equal(fs.existsSync(legacy), false, "the imported one goes after a download");
  // a store that never imported anything shreds nothing
  fs.writeFileSync(legacy, JSON.stringify({ token: ACCESS }), { mode: 0o600 });
  const fresh = rig({ dir, session: { accessToken: ACCESS, source: "password", obtainedAt: 1 }, routes: [designRoute, linkRoute(ACCESS)] });
  await fresh.mw.download({ modelId: 2402428 });
  assert.equal(fs.existsSync(legacy), true);
  fs.rmSync(legacy);
});

test("migration: the old token file becomes the sealed session once, and isn't read again", () => {
  const r = rig({ dir, routes: [] });
  const f = path.join(dir, "makerworld.json");
  fs.writeFileSync(f, JSON.stringify({ token: ACCESS }), { mode: 0o600 });
  assert.equal(r.mw.migrate(f), true);
  assert.equal(r.session()?.accessToken, ACCESS);
  assert.equal(r.session()?.source, "migrated");
  assert.equal(r.mw.migrate(f), false, "a session already there wins");
});

// ── the store and the routes ──

function inTempStore(fn: () => Promise<void> | void) {
  return async () => {
    const realEnv = { HOME: process.env.HOME, HQ_SECRETS_DIR: process.env.HQ_SECRETS_DIR, HQ_CREDENTIAL_KEY_FILE: process.env.HQ_CREDENTIAL_KEY_FILE };
    const home = tempDir("mw-store-");
    process.env.HOME = home;
    process.env.HQ_SECRETS_DIR = path.join(home, "secrets");
    process.env.HQ_CREDENTIAL_KEY_FILE = path.join(home, "key-dir", "logins.key");
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(realEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  };
}

test("a MakerWorld login: only Bambu's hosts, hidden from the pilot, refused to it by name, and opened for HQ alone", inTempStore(async () => {
  const creds = new Credentials({ censor: async () => assert.fail("no censor should be asked") });
  assert.throws(() => creds.addLogin({ name: "Bambu", sites: ["shop.example.com"], username: ACCOUNT, password: PASSWORD, use: "makerworld" }), /can name only/);
  assert.throws(() => creds.addLogin({ name: "Bambu", sites: ["makerworld.com"], username: ACCOUNT, password: PASSWORD, use: "other" }), /isn't something/);
  const info = creds.addLogin({ name: "Bambu", sites: ["bambulab.com", "makerworld.com"], username: ACCOUNT, password: PASSWORD, use: "makerworld" });
  assert.equal(info.use, "makerworld");
  creds.addLogin({ name: "Shop", sites: ["shop.example.com"], username: "u1", password: "p1-long-enough" });
  assert.deepEqual(creds.pilotList(), [{ name: "Shop", kind: "login" }]);
  const refused = await creds.pilotFill("s1", "Bambu", undefined);
  assert.equal(refused.ok, false);
  assert.match((refused as { reason: string }).reason, /Headquarters' own use/);
  const { openLoginFor, writeSession } = await import("../src/credentials.ts");
  assert.deepEqual(openLoginFor("makerworld"), { name: "Bambu", username: ACCOUNT, password: PASSWORD });
  // the session: sealed in the same file, listed nowhere
  writeSession("makerworld", { accessToken: ACCESS, source: "password", obtainedAt: 1 });
  assert.equal(readSession<MwSession>("makerworld")?.accessToken, ACCESS);
  const file = fs.readFileSync(path.join(process.env.HQ_SECRETS_DIR!, "credentials", "store.json"), "utf8");
  for (const secret of [ACCESS, PASSWORD, ACCOUNT]) assert.ok(!file.includes(secret), "sealed at rest");
  assert.deepEqual(credentialSummaries().map((c) => c.name).sort(), ["Bambu", "Shop"]);
  assert.deepEqual(creds.pilotList().map((c) => c.name), ["Shop"]);
  // its use is in the seal: taken off by hand, the login no longer opens
  const store = JSON.parse(file) as { credentials: Array<{ name: string; use?: string }> };
  delete store.credentials.find((c) => c.name === "Bambu")!.use;
  fs.writeFileSync(path.join(process.env.HQ_SECRETS_DIR!, "credentials", "store.json"), JSON.stringify(store));
  const moved = await creds.pilotFill("s1", "Bambu", undefined).catch(() => ({ ok: false }));
  assert.equal(moved.ok, false);
  assert.equal(openLoginFor("makerworld"), undefined);
}));

test("the routes: the code only from the signed-in page, and the download's answer holds no token", async () => {
  env();
  const r = rig({
    dir, login: true,
    routes: [
      on((q, b) => q.url.endsWith("/user/login") && !!b.password, ok({ loginType: "verifyCode" })),
      on((q) => q.url.endsWith("/sendemail/code"), ok({})),
      on((q, b) => q.url.endsWith("/user/login") && b.code === "123456", ok({ accessToken: ACCESS, expiresIn: 7776000 })),
      designRoute, linkRoute(ACCESS),
    ],
  });
  const app = new Hono();
  makerworldRoutes(app, r.mw, (c) => c.req.header("x-test-page") === "1");
  const post = (p: string, body: unknown, page = true) => app.request(p, { method: "POST", headers: { "content-type": "application/json", ...(page ? { "x-test-page": "1" } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post("/api/makerworld/signin", { code: "123456" }, false)).status, 403);
  assert.equal((await app.request("/api/makerworld/signin")).status, 403);
  const first = await post("/api/makerworld/download", { url: "https://makerworld.com/en/models/2402428" }, false);
  assert.equal(first.status, 502);
  assert.match(((await first.json()) as { error: string }).error, /^needs sign-in code: the operator was asked/);
  const answered = await post("/api/makerworld/signin", { code: "123456" });
  assert.equal(answered.status, 200);
  const done = await post("/api/makerworld/download", { url: "https://makerworld.com/en/models/2402428", instanceId: 2633412 }, false);
  const text = await done.text();
  assert.equal(done.status, 200);
  assert.ok(!text.includes(ACCESS));
  assert.equal((JSON.parse(text) as { result: { instanceId: number } }).result.instanceId, 2633412);
});

test("the tool is G.A.R.T.H.'s alone, and says how to answer a code without passing it on", () => {
  const tool = TOOLS.find((t) => t.name === "makerworld_download");
  assert.ok(tool);
  assert.ok(INTEGRATION_TOOLS.has("makerworld_download"));
  assert.match(tool.description ?? "", /never ask the operator/);
});
