// Burning a reset spends real credit and can't be undone, so these talk ONLY to a fake server on loopback, with fake
// credentials in temp folders. The first tests prove that api.anthropic.com can't be reached from here.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { UsageAccount } from "@hq/protocol";
import { claudeResetsBase, consumeClaudeReset, freshClaudeResets, surveyClaudeResets, USER_AGENT } from "../../outpost/src/usage/claude-resets.ts";
import { burnReset, resetsReading, survey } from "../../outpost/src/usage/index.ts";
import { accountHash, parseClaudeBurnResult, parseClaudeResetCredits } from "../../outpost/src/usage/parse.ts";
import { probeClaude, type ProbeDeps } from "../../outpost/src/usage/probes.ts";
import { resetPanel } from "../../web/src/graph/reset-burn.ts";
import { UsageStore } from "../src/usage.ts";
import { ResetBurner, type BurnReply } from "../src/usage-resets.ts";
import { tempDir as newTempDir, waitFor } from "./helpers.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const made: string[] = [];
const servers: http.Server[] = [];
const tempDir = () => {
  const d = newTempDir();
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const ORG = "org/with space-aaaa";
const TOKEN = "FAKE-ACCESS-TOKEN-do-not-leak-1234567890";
const REFRESH = "FAKE-REFRESH-TOKEN-never-read-0987654321";
const EMAIL = "someone@example.com";
const GRANT = "grant_secret_one";
const GRANT2 = "grant_secret_two";
const HASH = accountHash("claude", ACCOUNT);
const KEY = `claude:${HASH}`;
const NOW = 1_800_000_000_000;
const uuid = () => crypto.randomUUID();
const SECRETS = [TOKEN, REFRESH, EMAIL, ORG, encodeURIComponent(ORG), GRANT, GRANT2, ACCOUNT];
const assertClean = (what: unknown) => {
  const text = JSON.stringify(what);
  for (const s of SECRETS) assert.ok(!text.includes(s), "something secret got out");
};

function homeWith({ profile = true, credentials = true }: { profile?: boolean; credentials?: boolean } = {}): string {
  const home = tempDir();
  if (profile) fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT, organizationUuid: ORG, emailAddress: EMAIL } }));
  if (credentials) {
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: REFRESH, expiresAt: 1, subscriptionType: "max", rateLimitTier: "default_claude_max_5x" } }));
  }
  return home;
}

const grant = (over: object = {}) => ({ id: GRANT, resets_left: 2, usable_now: true, ...over });
const usageBody = (next = GRANT, grants: unknown[] = [grant()]) => ({ five_hour: { utilization: 10 }, cedar_ember: { eligible: true, grants, next_grant_id: next } });

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status?: number; json?: unknown; text?: string } | "hang" | "drop";

/** A stand-in for the route, on loopback, writing down everything asked of it. */
async function fakeRoute(onPost: Reply | ((seen: Seen) => Reply) = { json: { result: "reset" } }, onGet: Reply | (() => Reply) = { json: usageBody() }) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const s = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      seen.push(s);
      const answer = req.method === "POST" ? (typeof onPost === "function" ? onPost(s) : onPost) : typeof onGet === "function" ? onGet() : onGet;
      if (answer === "hang") return;
      if (answer === "drop") return void req.socket.destroy();
      res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
      res.end(answer.text ?? JSON.stringify(answer.json));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    gets: () => seen.filter((s) => s.method === "GET"),
    posts: () => seen.filter((s) => s.method === "POST"),
  };
}

const deps = (home: string, base?: string, over: Partial<ProbeDeps> = {}): ProbeDeps => ({ home, now: () => NOW, windowsHomes: [], platform: "linux", processes: false, claudeCli: false, localPost: async () => null, ...(base ? { claudeResetsBase: base } : {}), ...over });
const burn = (home: string, base: string, over: object = {}) => consumeClaudeReset({ home, baseUrl: base, platform: "linux", account: HASH, idempotencyKey: uuid(), ...over });

// ───────── the real host is out of reach ─────────

test("guard: under test only a fake on loopback can be a base, and with none nothing is sent, whatever is on disk", async (t) => {
  assert.equal(claudeResetsBase(), null);
  for (const bad of ["https://api.anthropic.com", "http://api.anthropic.com", "https://127.0.0.1:1", "http://localhost:1", "http://example.com", "nonsense", ""]) assert.equal(claudeResetsBase(bad), null, bad);
  assert.equal(claudeResetsBase("http://127.0.0.1:1234/x"), "http://127.0.0.1:1234");

  const fetched = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("a test tried to reach the network");
  });
  const home = homeWith();
  const home0 = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.deepEqual(await surveyClaudeResets({ home, platform: "linux" }), {});
    assert.deepEqual(await surveyClaudeResets({ home, platform: "linux", baseUrl: "https://api.anthropic.com" }), {});
    assert.equal(await freshClaudeResets({ home, platform: "linux" }), undefined);
    assert.equal((await consumeClaudeReset({ home, platform: "linux", account: HASH, idempotencyKey: uuid() })).outcome, "failed");
    assert.equal((await consumeClaudeReset({ home, platform: "linux", baseUrl: "https://api.anthropic.com", account: HASH, idempotencyKey: uuid() })).outcome, "failed");
    assert.equal((await burnReset("claude", HASH, uuid())).outcome, "failed");
    assert.deepEqual(await resetsReading("claude", HASH), {});
    await survey();
    assert.equal(fetched.mock.callCount(), 0, "nothing went out");
  } finally {
    process.env.HOME = home0;
  }
});

test("guard: only one source file holds the route or reads the token, and HQ and the page hold neither", () => {
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const holding = (root: string, what: string) => walk(path.join(repo, root)).filter((f) => /\.tsx?$/.test(f) && fs.readFileSync(f, "utf8").includes(what)).map((f) => path.relative(repo, f));
  assert.deepEqual(holding("apps/outpost/src", "reset_rate_limits"), ["apps/outpost/src/usage/claude-resets.ts"]);
  assert.deepEqual(holding("apps/outpost/src/usage", "?.accessToken"), ["apps/outpost/src/usage/claude-resets.ts"]);
  for (const root of ["apps/hq/src", "apps/web/src", "packages/protocol/src"]) {
    for (const what of ["reset_rate_limits", "cedar_ember", "claudeAiOauth"]) assert.deepEqual(holding(root, what), [], `${what} in ${root}`);
  }
  const source = fs.readFileSync(path.join(repo, "apps/outpost/src/usage/claude-resets.ts"), "utf8");
  assert.ok(!/console\.|writeFile\([^)]*credentials/.test(source), "it logs nothing and never writes the credentials");
  assert.ok(!/refreshToken/.test(source), "only the access token is read");
  assert.ok(!/claude-cli/.test(source) && !/claude-cli/.test(USER_AGENT), "no borrowed label");
});

// ───────── parsing ─────────

test("parse: a live grant isn't paused, is usable now and hasn't expired; the count sums the live ones", () => {
  const read = (g: unknown[], next: unknown = GRANT) => parseClaudeResetCredits({ cedar_ember: { eligible: true, grants: g, next_grant_id: next } }, NOW);
  assert.deepEqual(read([grant({ ends_at: NOW + 1000 })]), { resets: { available: 2, nextExpiresAt: NOW + 1000 }, grantId: GRANT });
  assert.deepEqual(read([grant(), { id: GRANT2, resets_left: 3, usable_now: true }]), { resets: { available: 5 }, grantId: GRANT });
  assert.equal(read([grant(), { id: GRANT2, resets_left: 3, usable_now: true, paused: true }])?.resets.available, 2, "a paused one doesn't count");
  assert.equal(read([grant({ ends_at: new Date(NOW + 60_000).toISOString() })])?.resets.nextExpiresAt, NOW + 60_000, "an ISO date");
  assert.equal(read([grant({ ends_at: Math.round(NOW / 1000) + 60 })])?.resets.nextExpiresAt, NOW + 60_000, "seconds");
  for (const dead of [grant({ paused: true }), grant({ usable_now: false }), { id: GRANT, resets_left: 2 }, grant({ ends_at: NOW - 1 }), grant({ ends_at: "soon" }), grant({ resets_left: "2" }), grant({ resets_left: 1.5 }), grant({ resets_left: -1 }), grant({ id: "NOT VALID" }), grant({ id: "x".repeat(41) }), null, 7]) {
    assert.deepEqual(read([dead]), { resets: { available: 0 } }, JSON.stringify(dead));
  }
});

test("parse: no next grant among the live ones is zero, and a next grant with none left can't be burned", () => {
  const read = (g: unknown[], next?: unknown) => parseClaudeResetCredits({ cedar_ember: { eligible: true, grants: g, ...(next !== undefined ? { next_grant_id: next } : {}) } }, NOW);
  assert.deepEqual(read([grant()]), { resets: { available: 0 } }, "next_grant_id missing");
  assert.deepEqual(read([grant()], "someone_else"), { resets: { available: 0 } });
  assert.deepEqual(read([grant()], 5), { resets: { available: 0 } });
  assert.deepEqual(read([grant({ paused: true }), { id: GRANT2, resets_left: 3, usable_now: true }], GRANT), { resets: { available: 0 } }, "the next one is paused");
  const empty = read([grant({ resets_left: 0 }), { id: GRANT2, resets_left: 3, usable_now: true }], GRANT);
  assert.equal(empty?.resets.available, 3);
  assert.equal(empty?.grantId, undefined);
});

test("parse: ineligible is a plain zero; missing or malformed is unknown, never zero; it never throws", () => {
  assert.deepEqual(parseClaudeResetCredits({ cedar_ember: { eligible: false, grants: [grant()], next_grant_id: GRANT } }, NOW), { resets: { available: 0 } });
  for (const bad of [undefined, null, 3, "x", [], {}, { cedar_ember: null }, { cedar_ember: "yes" }, { cedar_ember: [] }, { cedar_ember: {} }, { cedar_ember: { eligible: "yes", grants: [] } }, { cedar_ember: { eligible: true } }, { cedar_ember: { eligible: true, grants: "many" } }, { cedar_ember: { grants: [grant()], next_grant_id: GRANT } }]) {
    assert.equal(parseClaudeResetCredits(bad, NOW), undefined, JSON.stringify(bad));
  }
  assert.equal(parseClaudeResetCredits({ cedar_ember: { eligible: true, grants: [grant({ resets_left: 5000 })], next_grant_id: GRANT } }, NOW), undefined, "past what the protocol allows");
});

test("parse: a burn's result is one recognised value, or no answer", () => {
  assert.equal(parseClaudeBurnResult({ result: "reset" }), "reset");
  assert.equal(parseClaudeBurnResult({ status: "cooldown" }), "cooldown");
  assert.equal(parseClaudeBurnResult({ status: "ok", result: "not_limited" }), "not_limited");
  assert.equal(parseClaudeBurnResult("already_used"), "already_used");
  for (const no of [null, 1, {}, [], "constructor", "ok", { result: "great" }, { result: 1 }, { result: "constructor" }, { result: "reset", status: "cooldown" }, { error: { type: "reset" } }]) assert.equal(parseClaudeBurnResult(no), null, JSON.stringify(no));
});

// ───────── reading ─────────

test("probe: asks the route as specified, reports the count, and nothing secret or the credentials file changes", async () => {
  const fake = await fakeRoute();
  const home = homeWith();
  const before = fs.readFileSync(path.join(home, ".claude/.credentials.json"), "utf8");
  const [r] = await probeClaude(deps(home, fake.base));
  assert.equal(r.account, HASH);
  assert.deepEqual(r.resets, { available: 2 });
  const [get] = fake.gets();
  assert.equal(get.url, "/api/oauth/usage?cedar_ember=1&skip_spend=1");
  assert.equal(get.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(get.headers["anthropic-beta"], "oauth-2025-04-20");
  assert.equal(get.headers["user-agent"], USER_AGENT);
  assert.equal(fake.seen.length, 1);
  assertClean(r);
  assert.equal(fs.readFileSync(path.join(home, ".claude/.credentials.json"), "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.join(home, ".claude")), [".credentials.json"]);
});

test("probe: ineligible or missing shows no resets at all", async () => {
  const ineligible = await fakeRoute(undefined, { json: { cedar_ember: { eligible: false } } });
  const [r] = await probeClaude(deps(homeWith(), ineligible.base));
  assert.deepEqual(r.resets, { available: 0 }, "a plain zero, which clears an older count");
  const store = new UsageStore();
  store.ingest("op_a", { readings: [r] }, NOW);
  assert.equal(resetPanel(store.view([{ id: "op_a", name: "PC", status: "online" }], NOW)[0])?.quantity, undefined);
  assert.equal(resetPanel(store.view([{ id: "op_a", name: "PC", status: "online" }], NOW)[0])?.canBurn, false);
  const missing = await fakeRoute(undefined, { json: { five_hour: {} } });
  const [m] = await probeClaude(deps(homeWith(), missing.base));
  assert.equal(m.resets, undefined);
});

for (const [name, answer, match] of [
  ["expired or refused (401)", { status: 401, json: { error: TOKEN } }, /sign-in was refused/],
  ["refused (403)", { status: 403, json: {} }, /sign-in was refused/],
  ["rate limited (429)", { status: 429, json: {} }, /rate limited/],
  ["a server error", { status: 500, text: `<html>${TOKEN}</html>` }, /couldn't ask/],
  ["not JSON", { text: `oops ${TOKEN}` }, /couldn't ask/],
  ["a dropped connection", "drop", /couldn't ask/],
] as const) {
  test(`a failed read, ${name}: one request, a short reason, figures untouched, and no secret anywhere`, async (t) => {
    const lines: string[] = [];
    for (const m of ["log", "warn", "error", "info"] as const) t.mock.method(console, m, (...a: unknown[]) => void lines.push(a.join(" ")));
    const fake = await fakeRoute(undefined, answer as Reply);
    const home = homeWith();
    const [r] = await probeClaude(deps(home, fake.base));
    t.mock.restoreAll();
    assert.equal(fake.seen.length, 1, "no retries");
    assert.equal(r.resets, undefined);
    assert.match(r.reason ?? "", match);
    assert.ok((r.reason ?? "").length <= 160);
    assert.ok(!/token/i.test(r.reason ?? ""), "the scrubber would mangle that word");
    assertClean(r);
    assert.deepEqual(lines, [], "nothing logged");

    const store = new UsageStore();
    const windows = [{ id: "five_hour", label: "5h", usedPercent: 40, resetsAt: NOW + 3_600_000 }];
    store.ingest("op_a", { readings: [{ service: "claude", account: HASH, source: "claude run", readAt: NOW, windows }] }, NOW);
    store.ingest("op_a", { readings: [r] }, NOW + 1000);
    const [seen] = store.view([{ id: "op_a", name: "PC", status: "online" }], NOW + 1000);
    assert.equal(seen.windows[0].usedPercent, 40, "Claude's arc keeps its figure");
    assert.equal(seen.source, "claude run");
    assert.equal(seen.stale, false);
  });
}

test("pacing: a survey asks at most about every 10 minutes, a failure waits like anything else, and a 429 holds even the read after a burn", async () => {
  let clock = NOW;
  const now = () => clock;
  const failing = await fakeRoute(undefined, { status: 500, json: {} });
  const home = homeWith();
  await probeClaude(deps(home, failing.base, { now }));
  await probeClaude(deps(home, failing.base, { now }));
  clock += 5 * 60_000;
  await probeClaude(deps(home, failing.base, { now }));
  assert.equal(failing.seen.length, 1);
  clock += 5 * 60_000;
  await probeClaude(deps(home, failing.base, { now }));
  assert.equal(failing.seen.length, 2, "ten minutes on, it asks again");

  const limited = await fakeRoute(undefined, { status: 429, json: {} });
  const home2 = homeWith();
  await probeClaude(deps(home2, limited.base, { now }));
  assert.equal(await freshClaudeResets({ home: home2, baseUrl: limited.base, platform: "linux", now }), undefined);
  assert.equal(limited.seen.length, 1, "held back");

  const quiet = await fakeRoute();
  const home3 = homeWith();
  assert.deepEqual((await probeClaude(deps(home3, quiet.base, { now })))[0].resets, { available: 2 });
  const skipped = (await probeClaude(deps(home3, quiet.base, { now })))[0];
  assert.equal(skipped.resets, undefined, "too soon: no count and no complaint, and HQ keeps what it has");
  assert.equal(skipped.reason?.includes("reset count"), false);
});

test("macOS: no resets and a short reason, with nothing read or sent; a burn refuses", async () => {
  const fake = await fakeRoute();
  const home = homeWith();
  const [r] = await probeClaude(deps(home, fake.base, { platform: "darwin" }));
  assert.equal(r.resets, undefined);
  assert.match(r.reason ?? "", /Mac/);
  assert.ok((r.reason ?? "").length <= 160);
  assert.equal(await freshClaudeResets({ home, baseUrl: fake.base, platform: "darwin" }), undefined);
  const b = await consumeClaudeReset({ home: homeWith(), baseUrl: fake.base, platform: "darwin", account: HASH, idempotencyKey: uuid() });
  assert.equal(b.outcome, "failed");
  assert.equal(fake.seen.length, 0);
});

// ───────── burning, on the fake ─────────

test("burn: reads first, then one POST as specified", async () => {
  const fake = await fakeRoute();
  const idempotencyKey = uuid();
  assert.deepEqual(await burn(homeWith(), fake.base, { idempotencyKey }), { outcome: "reset" });
  assert.deepEqual(fake.seen.map((s) => s.method), ["GET", "POST"]);
  const [post] = fake.posts();
  assert.equal(post.url, `/api/organizations/${encodeURIComponent(ORG)}/reset_rate_limits`);
  assert.equal(post.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(post.headers["anthropic-beta"], "oauth-2025-04-20");
  assert.equal(post.headers["user-agent"], USER_AGENT);
  assert.deepEqual(JSON.parse(post.body), { program: "cedar_ember", grant_id: GRANT, request_id: idempotencyKey });
});

for (const [result, outcome] of [["reset", "reset"], ["not_limited", "nothingToReset"], ["already_used", "alreadyRedeemed"], ["ineligible", "noCredit"]] as const) {
  test(`burn: "${result}" is ${outcome}`, async () => {
    const fake = await fakeRoute({ json: { result } });
    assert.equal((await burn(homeWith(), fake.base)).outcome, outcome);
    assert.equal(fake.posts().length, 1);
  });
}

test("burn: cooldown and refusals are failed and say so plainly; nothing was spent", async () => {
  const run = async (answer: Reply) => burn(homeWith(), (await fakeRoute(answer)).base);
  const cooldown = await run({ json: { result: "cooldown" } });
  assert.equal(cooldown.outcome, "failed");
  assert.match(cooldown.reason ?? "", /Nothing was spent; try again later/);
  for (const status of [401, 403]) {
    const r = await run({ status, json: { error: TOKEN } });
    assert.equal(r.outcome, "failed");
    assert.match(r.reason ?? "", /sign-in was refused/);
    assertClean(r);
  }
  const limited = await run({ status: 429, json: {} });
  assert.equal(limited.outcome, "failed");
  assert.match(limited.reason ?? "", /Nothing was spent; try again later/);
});

test("burn: anything else once it is sent is unknown, the grant saved on this device", async () => {
  const cases: Reply[] = [{ json: { result: "unavailable" } }, { json: { result: "somethingNew" } }, { json: {} }, { status: 500, json: { result: "nope" } }, { status: 404, text: "<html>" }, { text: "not json" }, "drop", "hang"];
  for (const answer of cases) {
    const fake = await fakeRoute(answer);
    const home = homeWith();
    const idempotencyKey = uuid();
    const r = await burn(home, fake.base, { idempotencyKey, burnMs: 200 });
    assert.equal(r.outcome, "unknown", JSON.stringify(answer));
    assert.equal(fake.posts().length, 1);
    assertClean(r);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".hq-claude-reset-attempts.json"), "utf8"))[idempotencyKey].grantId, GRANT);
  }
});

test("burn: nothing goes out for the wrong account, no organisation, no token, or no reset; the read's failure is a plain failed", async () => {
  const fake = await fakeRoute();
  assert.equal((await burn(homeWith(), fake.base, { account: "a".repeat(64) })).outcome, "failed");
  assert.equal((await burn(homeWith({ profile: false }), fake.base)).outcome, "failed");
  assert.equal((await burn(homeWith({ credentials: false }), fake.base)).outcome, "failed");
  const noOrg = homeWith();
  fs.writeFileSync(path.join(noOrg, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT } }));
  assert.equal((await burn(noOrg, fake.base)).outcome, "failed");
  assert.equal((await burn(homeWith(), fake.base, { idempotencyKey: "has spaces" })).outcome, "failed");
  assert.equal(fake.seen.length, 0, "not even a read");

  const reads: Array<[Reply, string]> = [
    [{ json: { cedar_ember: { eligible: false } } }, "noCredit"],
    [{ json: usageBody(GRANT, [grant({ paused: true })]) }, "noCredit"],
    [{ json: usageBody(GRANT, [grant({ ends_at: 5 })]) }, "noCredit"],
    [{ json: usageBody(GRANT, [grant({ resets_left: 0 }), { id: GRANT2, resets_left: 1, usable_now: true }]) }, "failed"],
    [{ json: {} }, "failed"],
    [{ status: 401, json: {} }, "failed"],
    [{ status: 429, json: {} }, "failed"],
    [{ status: 500, json: {} }, "failed"],
    ["drop", "failed"],
  ];
  for (const [read, outcome] of reads) {
    const f = await fakeRoute(undefined, read);
    const home = homeWith();
    assert.equal((await burn(home, f.base)).outcome, outcome, JSON.stringify(read));
    assert.equal(f.posts().length, 0, "no burn");
    assert.ok(!fs.existsSync(path.join(home, ".hq-claude-reset-attempts.json")), "no attempt saved");
  }
});

test("burn: the grant is on disk before the POST, private, and holds nothing but key and grant", async () => {
  const home = homeWith();
  const idempotencyKey = uuid();
  let onDisk: Record<string, { grantId: string }> | undefined;
  let mode = 0;
  const fake = await fakeRoute(() => {
    const file = path.join(home, ".hq-claude-reset-attempts.json");
    onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    mode = fs.statSync(file).mode & 0o777;
    return { json: { result: "reset" } };
  });
  await burn(home, fake.base, { idempotencyKey });
  assert.equal(onDisk?.[idempotencyKey].grantId, GRANT);
  assert.equal(mode, 0o600);
  assert.ok(!fs.readFileSync(path.join(home, ".hq-claude-reset-attempts.json"), "utf8").includes(TOKEN));

  // can't be saved: can't be retried safely, so it isn't sent
  const stuck = homeWith();
  fs.mkdirSync(path.join(stuck, ".hq-claude-reset-attempts.json"));
  const f = await fakeRoute();
  const r = await burn(stuck, f.base);
  assert.equal(r.outcome, "failed");
  assert.equal(f.posts().length, 0);
});

test("burn: a retry after unknown repeats the key and the grant, even though a read would now offer the next grant", async () => {
  let spent = false;
  const answers: Reply[] = ["drop", { json: { result: "unavailable" } }, { json: { result: "already_used" } }];
  const fake = await fakeRoute(() => {
    spent = true;
    return answers.shift()!;
  }, () => ({ json: spent ? usageBody(GRANT2, [{ id: GRANT2, resets_left: 1, usable_now: true }]) : usageBody() }));
  const home = homeWith();
  const idempotencyKey = uuid();
  assert.equal((await burn(home, fake.base, { idempotencyKey })).outcome, "unknown");
  assert.equal((await burn(home, fake.base, { idempotencyKey })).outcome, "unknown");
  assert.equal((await burn(home, fake.base, { idempotencyKey })).outcome, "alreadyRedeemed");
  const bodies = fake.posts().map((p) => JSON.parse(p.body) as { grant_id: string; request_id: string });
  assert.deepEqual(bodies.map((b) => b.grant_id), [GRANT, GRANT, GRANT]);
  assert.deepEqual(bodies.map((b) => b.request_id), [idempotencyKey, idempotencyKey, idempotencyKey]);
  assert.equal(fake.gets().length, 1, "only the first try needed a read");
});

test("burn: a failed first try leaves no grant behind; a failed retry keeps it", async () => {
  const home = homeWith();
  const idempotencyKey = uuid();
  const file = path.join(home, ".hq-claude-reset-attempts.json");
  const cool = await fakeRoute({ json: { result: "cooldown" } });
  await burn(home, cool.base, { idempotencyKey });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {});

  const other = uuid();
  const dropped = await fakeRoute("drop");
  await burn(home, dropped.base, { idempotencyKey: other });
  const refused = await fakeRoute({ status: 401, json: {} });
  assert.equal((await burn(home, refused.base, { idempotencyKey: other })).outcome, "failed");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[other].grantId, GRANT);
});

test("burn: concurrent asks with a key send one POST, a repeat after an answer sends none", async () => {
  const fake = await fakeRoute();
  const home = homeWith();
  const idempotencyKey = uuid();
  const all = await Promise.all([1, 2, 3].map(() => burn(home, fake.base, { idempotencyKey })));
  assert.deepEqual(all.map((r) => r.outcome), ["reset", "reset", "reset"]);
  assert.equal((await burn(home, fake.base, { idempotencyKey })).outcome, "reset");
  assert.equal(fake.posts().length, 1);
});

test("the token appears in no result or log across a whole run of answers", async (t) => {
  const lines: string[] = [];
  for (const m of ["log", "warn", "error", "info"] as const) t.mock.method(console, m, (...a: unknown[]) => void lines.push(a.join(" ")));
  const results: unknown[] = [];
  for (const answer of [{ status: 401, text: TOKEN }, { status: 500, text: TOKEN }, { text: TOKEN }, { json: { result: TOKEN } }, "drop"] as Reply[]) {
    const fake = await fakeRoute(answer, typeof answer === "object" && answer.status === 401 ? answer : undefined);
    results.push(await burn(homeWith(), fake.base), await probeClaude(deps(homeWith(), fake.base)));
  }
  t.mock.restoreAll();
  assertClean(results);
  assert.deepEqual(lines, []);
});

// ───────── HQ: one attempt, one key ─────────

type Args = { idempotencyKey?: string; service?: string };
function burner(handler: (op: string, args: Args, outpost: string) => Promise<unknown>, online = ["op_a", "op_b"]) {
  const usage = new UsageStore();
  const calls: Array<{ outpost: string; op: string; args: Args }> = [];
  const fleet = {
    online: () => online,
    request: ((outpost: string, op: string, args: Args) => {
      calls.push({ outpost, op, args });
      return handler(op, args, outpost);
    }) as never,
  };
  return { usage, online, calls, consumes: () => calls.filter((c) => c.op === "usage.resets.consume"), burner: new ResetBurner({ usage, changed() {}, flush() {} }, fleet) };
}
const report = (account = HASH, service = "claude") => ({ readings: [{ service, account, source: "claude usage", readAt: Date.now(), windows: [], resets: { available: 2 } }] });
const body = (r: BurnReply) => r.body as { outcome?: string; reason?: string; error?: string };
const fleetView = (usage: UsageStore) => usage.view([{ id: "op_a", name: "PC", status: "online" }, { id: "op_b", name: "Spark", status: "online" }]);

test("HQ: two devices on one account show it once, and the burn goes to one with the service and key", async () => {
  const b = burner(async (op) => (op === "usage.resets.consume" ? { outcome: "reset" } : {}));
  b.usage.ingest("op_a", report());
  b.usage.ingest("op_b", report());
  assert.equal(fleetView(b.usage).length, 1);
  assert.equal(fleetView(b.usage)[0].resets?.outposts.length, 2);
  const idempotencyKey = uuid();
  assert.equal(body(await b.burner.burn({ account: KEY, idempotencyKey })).outcome, "reset");
  assert.equal(b.consumes().length, 1);
  assert.deepEqual(b.consumes()[0].args, { service: "claude", account: HASH, idempotencyKey });
});

test("HQ: a Claude retry stays on the device that ran it, under the same key, and waits for it if offline", async () => {
  let answer: unknown = { outcome: "unknown", reason: "no answer" };
  const b = burner(async (op) => (op === "usage.resets.consume" ? answer : {}));
  b.usage.ingest("op_a", report());
  b.usage.ingest("op_b", report());
  const key = uuid();
  await b.burner.burn({ account: KEY, outpost: "op_b", idempotencyKey: key });
  assert.equal(fleetView(b.usage)[0].resets?.unresolved, true);

  b.online.splice(0, 2, "op_a");
  const refused = await b.burner.burn({ account: KEY, outpost: "op_a", idempotencyKey: uuid() });
  assert.equal(refused.status, 409);
  assert.match(body(refused).error ?? "", /ran this attempt is offline/);
  assert.equal(b.consumes().length, 1, "not sent to the other device, which doesn't know the grant");

  b.online.push("op_b");
  answer = { outcome: "alreadyRedeemed" };
  const page = await b.burner.burn({ account: KEY, outpost: "op_a", idempotencyKey: uuid() });
  assert.equal(body(page).outcome, "alreadyRedeemed");
  assert.deepEqual(b.consumes().map((c) => [c.outpost, c.args.idempotencyKey]), [["op_b", key], ["op_b", key]]);
});

test("HQ: a retry that fails leaves the attempt unsettled, so no new key can spend a second credit", async () => {
  for (const service of ["claude", "codex"]) {
    const hash = accountHash(service as "claude", ACCOUNT);
    const account = `${service}:${hash}`;
    const answers = [{ outcome: "unknown" }, { outcome: "failed", reason: "Claude is cooling down between resets. Nothing was spent; try again later." }, { outcome: "reset" }];
    const b = burner(async (op) => (op === "usage.resets.consume" ? answers.shift() : {}));
    b.usage.ingest("op_a", report(hash, service));
    const key = uuid();
    await b.burner.burn({ account, idempotencyKey: key });
    const retried = await b.burner.burn({ account, idempotencyKey: key });
    assert.equal(body(retried).outcome, "unknown");
    assert.match(body(retried).reason ?? "", /still unsettled/);
    const seen = b.usage.view([{ id: "op_a", name: "PC", status: "online" }])[0].resets!;
    assert.equal(seen.unresolved, true);
    assert.equal(resetPanel({ resets: seen })?.canBurn, false);
    await b.burner.burn({ account, idempotencyKey: uuid() });
    assert.deepEqual(b.consumes().map((c) => c.args.idempotencyKey), [key, key, key], "any later request is still that attempt");
  }
});

test("HQ: a first try that failed from a cooldown shows plainly, and isn't left unsettled", async () => {
  const reason = "Claude is cooling down between resets. Nothing was spent; try again later.";
  const b = burner(async (op) => (op === "usage.resets.consume" ? { outcome: "failed", reason } : {}));
  b.usage.ingest("op_a", report());
  const r = await b.burner.burn({ account: KEY, idempotencyKey: uuid() });
  assert.equal(body(r).reason, reason);
  await waitFor("the read after", async () => b.calls.some((c) => c.op === "usage.resets.read"));
  const seen = fleetView(b.usage)[0].resets!;
  assert.equal(seen.unresolved, undefined);
  assert.equal(seen.last?.reason, reason, "the scrubber leaves it whole");
  assert.equal(seen.available, 2, "nothing was spent");

  const web = createRequire(path.join(repo, "apps/web/package.json"));
  const React = web("react");
  (globalThis as { React?: unknown }).React = React;
  const { renderToStaticMarkup } = web("react-dom/server");
  const { ResetBurn } = await import("../../web/src/graph/ResetBurn.tsx");
  const a: UsageAccount = { key: KEY, service: "claude", plan: "max 5x", stale: false, windows: [], outposts: [], reasons: [], resets: seen };
  const html = renderToStaticMarkup(React.createElement(ResetBurn, { account: a, pinned: true, now: Date.now() })) as string;
  assert.match(html, /no credit was used/);
  assert.match(html, /Nothing was spent; try again later/);
  assert.match(html, /2 resets available/);
  assert.match(html, /Burn a reset/);
  assert.ok(!/Codex/.test(fs.readFileSync(path.join(repo, "apps/web/src/graph/ResetBurn.tsx"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")), "the page doesn't call this Codex");
});

test("HQ: an older reading with no resets, as a Mac sends, is never asked to burn", async () => {
  const b = burner(async () => ({ outcome: "reset" }));
  b.usage.ingest("op_mac", { readings: [{ service: "claude", account: HASH, source: "claude usage", readAt: Date.now(), windows: [], reason: "reset count isn't read on a Mac, as its sign-in is in the Keychain" }] });
  assert.equal((await b.burner.burn({ account: KEY, outpost: "op_mac", idempotencyKey: uuid() })).status, 409);
  assert.equal(b.calls.length, 0);
});
