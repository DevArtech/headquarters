// Subscription usage, on fixtures only: the parsers, the probes against a made-up home, HQ's store, and a real HQ taking reports over its socket.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import zlib from "node:zlib";
import { USAGE_STALE_MS, type UsageAccount, type UsageReading } from "@hq/protocol";
import { obstacleOf } from "../../web/src/graph/clearance.ts";
import { USAGE_LANES, USAGE_TICKS, arcAt, litTicks, UsageWipe, brainUsageArcs, usageArcs, usageSignature } from "../../web/src/graph/usage-arcs.ts";
import {
  accountHash, claudePlan, isAntigravityServer, latestCodexReading, parseAntigravityStatus, parseClaudeRateLimit, parseClaudeReset, parseClaudeUsageText, parseCodexAuth, parseCodexLine, parseCursorState, parseLanguageServerArgs, parseUsageCommand,
} from "../../outpost/src/usage/parse.ts";
import { CURSOR_DASHBOARD, probeClaude, probeCodex, probeCursor, versionAtLeast, type ProbeDeps } from "../../outpost/src/usage/probes.ts";
import { noteClaudeRateLimit, onClaudeReading, survey } from "../../outpost/src/usage/index.ts";
import { UsageStore } from "../src/usage.ts";
import { World } from "../src/world.ts";
import { Sandbox, tempDir as newTempDir, waitFor } from "./helpers.ts";

const made: string[] = [];
const tempDir = () => {
  const d = newTempDir();
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 10, 2, 20, 0);
const H = 3_600_000;
const hash = (c: string) => c.repeat(64);

// what no output may ever hold
const TOKEN = "SECRET-ACCESS-TOKEN-do-not-leak-1234567890";
const REFRESH = "SECRET-REFRESH-TOKEN-do-not-leak-0987654321";
const CSRF = "SECRET-CSRF-do-not-leak-abcdef";
const EMAIL = "operator-secret@example.com";
const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const SECRETS = [TOKEN, REFRESH, CSRF, EMAIL, ACCOUNT];
const assertClean = (what: string, data: unknown) => {
  const text = typeof data === "string" ? data : JSON.stringify(data);
  for (const s of SECRETS) assert.ok(!text.includes(s), `${what} holds a secret`);
};

const JUNK: unknown[] = [null, undefined, 0, "x", [], {}, { rate_limit_info: "no" }, { rate_limit_info: { unifiedWindows: { five_hour: "no" } } }, { userStatus: 7 }, { tokens: [] }];

test("Claude: a rate_limit_event's windows; every field optional; nonsense isn't a figure", () => {
  const w = parseClaudeRateLimit({
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.38, resetsAt: 1793654400, status: "allowed" }, seven_day: { utilization: 0.71 } } },
  });
  assert.deepEqual(w, [
    { id: "five_hour", label: "5h", usedPercent: 38, resetsAt: 1793654400000 },
    { id: "seven_day", label: "7d", usedPercent: 71 },
  ]);
  for (const j of JUNK) assert.equal(parseClaudeRateLimit(j), null);
  assert.equal(parseClaudeRateLimit({ rate_limit_info: { unifiedWindows: { five_hour: { utilization: 38 } } } }), null, "a percentage where a fraction belongs");
  assert.equal(parseClaudeRateLimit({ rate_limit_info: { unifiedWindows: { five_hour: { resetsAt: 1793654400 } } } }), null, "no figure is no reading, not zero");
});

test("Claude: the text of /usage, its model window and its reset times", () => {
  const text = "You are using your subscription\n\nCurrent session: 42% used · resets Nov 2, 1:20pm (America/Los_Angeles)\nCurrent week (all models): 71% used · resets Nov 3, 11am (America/Los_Angeles)\nCurrent week (Fable): 3% used · resets Nov 3, 10:59am (America/Los_Angeles)\n\nLast 24h · 154 requests";
  const w = parseClaudeUsageText(text, NOW)!;
  assert.deepEqual(w.map((x) => [x.id, x.label, x.usedPercent]), [["five_hour", "5h", 42], ["seven_day", "7d", 71], ["seven_day_fable", "7d Fable", 3]]);
  assert.equal(w[0].resetsAt, Date.UTC(2026, 10, 2, 21, 20), "1:20pm in Los Angeles, which is on PST by then");
  for (const j of [null, 7, "", "nothing here", "Current session: lots used"]) assert.equal(parseClaudeUsageText(j, NOW), null);
  assert.equal(parseClaudeReset("Jan 3, 9am (UTC)", NOW), Date.UTC(2027, 0, 3, 9), "no year in the text: a date well behind us is next year's");
  assert.equal(parseClaudeReset("whenever", NOW), undefined);
  assert.equal(parseClaudeReset("Nov 3, 11am (Not/AZone)", NOW), undefined);
});

test("Claude: /usage counts as free only if every sign says so", () => {
  const result = (over: object) => JSON.stringify({ type: "result", result: "text", num_turns: 0, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, ...over });
  assert.deepEqual(parseUsageCommand(`{"type":"system"}\n${result({})}\n`), { text: "text", free: true });
  for (const costly of [{ num_turns: 1 }, { total_cost_usd: 0.001 }, { usage: { input_tokens: 5 } }, { modelUsage: { haiku: {} } }, { num_turns: undefined }]) assert.equal(parseUsageCommand(result(costly))!.free, false, JSON.stringify(costly));
  assert.equal(parseUsageCommand("not json\n"), null);
  assert.ok(versionAtLeast("2.1.316 (Claude Code)", [2, 1, 316]));
  assert.ok(versionAtLeast("2.2.0", [2, 1, 316]));
  assert.ok(!versionAtLeast("2.1.99", [2, 1, 316]));
  assert.ok(!versionAtLeast("garbage", [2, 1, 316]));
  assert.equal(claudePlan("max", "default_claude_max_5x"), "max 5x");
  assert.equal(claudePlan(undefined, "default_claude_max_5x"), "max 5x", "a Mac has only the tier");
  assert.equal(claudePlan(undefined, undefined), undefined);
});

test("Codex: rate limits from a session line; other shapes and limit ids aren't readings", () => {
  const line = JSON.stringify({ timestamp: "2026-10-31T23:10:52.426Z", type: "event_msg", payload: { type: "token_count", rate_limits: { limit_id: "codex", plan_type: "plus", primary: { used_percent: 2, window_minutes: 300, resets_at: 1793499508 }, secondary: { used_percent: 0, window_minutes: 10080, resets_at: 1793910804 }, credits: { has_credits: true, unlimited: false, balance: "12.5" } } } });
  assert.deepEqual(parseCodexLine(line), {
    windows: [{ id: "m300", label: "5h", usedPercent: 2, resetsAt: 1793499508000 }, { id: "m10080", label: "7d", usedPercent: 0, resetsAt: 1793910804000 }],
    readAt: Date.parse("2026-10-31T23:10:52.426Z"),
    plan: "plus",
    credits: 12.5,
  });
  assert.equal(latestCodexReading(`garbage{"rate_limits"\n${line}\n{"rate_limits":null}\n`)?.plan, "plus", "the last usable line");
  for (const l of ["", "{}", '{"rate_limits":null}', '{"rate_limits":{}}', '{"rate_limits":{"limit_id":"other","primary":{"used_percent":1}}}', '{"rate_limits":{"primary":{"used_percent":"lots"}}}']) assert.equal(parseCodexLine(l), null, l);
  assert.deepEqual(parseCodexAuth({ OPENAI_API_KEY: TOKEN, tokens: { id_token: TOKEN, access_token: TOKEN, refresh_token: REFRESH, account_id: ACCOUNT } }), { account: ACCOUNT }, "only the account id comes out");
  for (const j of JUNK) assert.deepEqual(parseCodexAuth(j), {});
});

test("Cursor: signed in takes a stored token and an email; nothing else counts", () => {
  assert.deepEqual(parseCursorState({ hasToken: true, email: EMAIL, membership: "pro_plus", status: "active" }), { identity: EMAIL, plan: "pro_plus" });
  assert.equal(parseCursorState({ hasToken: true, email: EMAIL, membership: "pro", status: "canceled" })!.plan, "pro (canceled)");
  assert.equal(parseCursorState({ hasToken: false, email: "", membership: "free" }), null, "what a signed-out app really has");
  assert.equal(parseCursorState({ hasToken: true, email: "" }), null);
  assert.equal(parseCursorState({ hasToken: false, email: EMAIL }), null);
  for (const j of JUNK) assert.equal(parseCursorState(j), null);
});

test("Antigravity: pools of models, quota with no fraction is none left, no quota is unknown", () => {
  const reset = "2026-11-03T00:00:00Z";
  const r = parseAntigravityStatus({
    userStatus: {
      email: EMAIL,
      planStatus: { planInfo: { planName: "Pro" } },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: "Gemini Pro", quotaInfo: { remainingFraction: 0.25, resetTime: reset } },
          { label: "Gemini Flash", quotaInfo: { remainingFraction: 0.25, resetTime: reset } },
          { label: "Claude", quotaInfo: { resetTime: reset } },
          { label: "No quota here" },
          { label: "Broken", quotaInfo: {} },
        ],
      },
    },
  })!;
  assert.equal(r.identity, EMAIL, "for hashing on the device");
  assert.equal(r.plan, "Pro");
  assert.deepEqual(r.windows.map((w) => [w.label, w.usedPercent]), [["Claude", 100], ["Gemini Pro +1", 75]]);
  assert.deepEqual(parseAntigravityStatus({ userStatus: { email: EMAIL } })!.windows, [], "no figures: empty, and never a zero");
  for (const j of [null, 7, "x", [], {}, { userStatus: 7 }]) assert.equal(parseAntigravityStatus(j), null);
});

test("Antigravity: its server is told apart by the program, and the extension's token isn't its own", () => {
  const line = `4242 /Applications/Antigravity.app/bin/language_server_macos_arm --enable_lsp --extension_server_csrf_token WRONG --csrf_token ${CSRF} --extension_server_port 111 --https_server_port 5151 --lsp_port 5152 --app_data_dir antigravity`;
  assert.ok(isAntigravityServer(line));
  assert.deepEqual(parseLanguageServerArgs(line), { csrf: CSRF, ports: [5151, 5152] });
  assert.ok(!isAntigravityServer("4243 /usr/bin/language_server_macos_arm --app_data_dir windsurf"), "another app's");
  assert.ok(!isAntigravityServer('4244 node -e "scan for language_server --app_data_dir antigravity"'), "only mentioning it, as a script of ours once did");
  assert.deepEqual(parseLanguageServerArgs("no flags"), { ports: [] });
});

// ───────── the probes, against a made-up home ─────────

function fixtureHome(): string {
  const home = tempDir();
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT, emailAddress: EMAIL, organizationRateLimitTier: "default_claude_max_5x" } }));
  fs.mkdirSync(path.join(home, ".codex/sessions/2026/11/02"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex/auth.json"), JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: TOKEN, access_token: TOKEN, refresh_token: REFRESH, account_id: ACCOUNT } }));
  return home;
}
const deps = (home: string, over: Partial<ProbeDeps> = {}): ProbeDeps => ({ home, now: () => NOW, windowsHomes: [], platform: "linux", processes: false, claudeCli: false, localPost: async () => null, ...over });
const codexLine = (used: number, at: string) => JSON.stringify({ timestamp: at, payload: { type: "token_count", note: TOKEN, rate_limits: { limit_id: "codex", plan_type: "plus", primary: { used_percent: used, window_minutes: 300, resets_at: NOW / 1000 + 3600 } } } });

function cursorDb(home: string, values: Record<string, string>): void {
  const dir = path.join(home, ".config/Cursor/User/globalStorage");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "state.vscdb"));
  db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  const put = db.prepare("INSERT INTO ItemTable VALUES (?, ?)");
  for (const [k, v] of Object.entries(values)) put.run(k, v);
  db.close();
}

test("Claude's probe: identity and plan from the files, and tokens beside them go nowhere", async () => {
  const home = fixtureHome();
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: REFRESH, subscriptionType: "max", rateLimitTier: "default_claude_max_20x" } }));
  const [r] = await probeClaude(deps(home));
  assert.equal(r.account, accountHash("claude", ACCOUNT));
  assert.equal(r.plan, "max 20x");
  assert.deepEqual(r.windows, []);
  assert.ok(r.reason);
  assertClean("Claude's reading", r);
  assert.deepEqual(await probeClaude(deps(tempDir())), [], "not signed in");
});

test("Claude's probe: with no credentials file, as on a Mac, the profile gives the plan", async () => {
  assert.equal((await probeClaude(deps(fixtureHome())))[0].plan, "max 5x");
});

test("Codex's probe: the newest file's latest reading, compressed or not", { skip: !(zlib as unknown as { zstdCompressSync?: unknown }).zstdCompressSync }, async () => {
  const home = fixtureHome();
  const day = path.join(home, ".codex/sessions/2026/11/02");
  const compress = (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync;
  fs.writeFileSync(path.join(day, "old.jsonl"), codexLine(5, "2026-11-02T10:00:00Z") + "\n");
  fs.utimesSync(path.join(day, "old.jsonl"), new Date(NOW - 5 * H), new Date(NOW - 5 * H));
  fs.writeFileSync(path.join(day, "new.jsonl.zst"), compress(Buffer.from(`${codexLine(10, "2026-11-02T18:00:00Z")}\n${codexLine(20, "2026-11-02T19:00:00Z")}\n`)));
  const [r] = await probeCodex(deps(home));
  assert.equal(r.windows[0].usedPercent, 20);
  assert.equal(r.readAt, Date.parse("2026-11-02T19:00:00Z"));
  assert.equal(r.plan, "plus");
  assertClean("Codex's reading", r);
});

test("Codex's probe: signed in with no readings says so; broken files and API keys don't throw", async () => {
  const home = fixtureHome();
  fs.writeFileSync(path.join(home, ".codex/sessions/2026/11/02/x.jsonl.zst"), "this is not zstd");
  fs.writeFileSync(path.join(home, ".codex/sessions/2026/11/02/y.jsonl"), "not json\n");
  const [r] = await probeCodex(deps(home));
  assert.deepEqual(r.windows, []);
  assert.match(r.reason!, /no session file/);
  const key = tempDir();
  fs.mkdirSync(path.join(key, ".codex"));
  fs.writeFileSync(path.join(key, ".codex/auth.json"), JSON.stringify({ OPENAI_API_KEY: TOKEN }));
  assert.deepEqual(await probeCodex(deps(key)), []);
  const broken = tempDir();
  fs.mkdirSync(path.join(broken, ".codex"));
  fs.writeFileSync(path.join(broken, ".codex/auth.json"), "{ not json");
  assert.deepEqual(await probeCodex(deps(broken)), []);
});

test("Cursor's probe: reads the fixture database, sends nothing, and the token's value never comes back", async () => {
  const home = fixtureHome();
  cursorDb(home, { "cursorAuth/accessToken": TOKEN, "cursorAuth/refreshToken": REFRESH, "cursorAuth/cachedEmail": EMAIL, "cursorAuth/stripeMembershipType": "pro_plus", "cursorAuth/stripeSubscriptionStatus": "active" });
  const [r] = await probeCursor(deps(home));
  assert.equal(r.account, accountHash("cursor", EMAIL));
  assert.equal(r.plan, "pro_plus");
  assert.deepEqual(r.windows, [], "figures unavailable, never zero");
  assert.equal(r.link, CURSOR_DASHBOARD);
  assert.ok(r.reason);
  assertClean("Cursor's reading", r);
});

test("Cursor's probe: a signed-out app, ~/.cursor alone, or a broken database isn't an account", async () => {
  const signedOut = tempDir();
  cursorDb(signedOut, { "cursorAuth/cachedEmail": "", "cursorAuth/stripeMembershipType": "free" });
  assert.deepEqual(await probeCursor(deps(signedOut)), []);
  const dotCursor = tempDir();
  fs.mkdirSync(path.join(dotCursor, ".cursor"));
  assert.deepEqual(await probeCursor(deps(dotCursor)), []);
  const broken = tempDir();
  fs.mkdirSync(path.join(broken, ".config/Cursor/User/globalStorage"), { recursive: true });
  fs.writeFileSync(path.join(broken, ".config/Cursor/User/globalStorage/state.vscdb"), "not a database, " + TOKEN);
  await assert.rejects(probeCursor(deps(broken)), (e: Error) => {
    assertClean("the error", e.message);
    return /couldn't read Cursor's database/.test(e.message);
  });
});

test("a survey never rejects, and a failing probe is a short reason with nothing from the failure", async () => {
  const failing = deps(tempDir());
  Object.defineProperty(failing, "home", { get() { throw new Error(`boom ${TOKEN}`); } });
  const report = await survey(failing);
  assert.deepEqual(report.readings, []);
  assert.ok(report.problems!.length > 0);
  assertClean("the report", report);
  for (const p of report.problems as Array<{ reason: string }>) assert.equal(p.reason, "probe failed");
});

test("a whole survey of a home full of secrets carries none of them", async () => {
  const home = fixtureHome();
  fs.writeFileSync(path.join(home, ".codex/sessions/2026/11/02/a.jsonl"), codexLine(30, "2026-11-02T19:00:00Z") + "\n");
  cursorDb(home, { "cursorAuth/accessToken": TOKEN, "cursorAuth/cachedEmail": EMAIL, "cursorAuth/stripeMembershipType": "pro" });
  const report = await survey(deps(home));
  assert.deepEqual((report.readings as UsageReading[]).map((r) => r.service).sort(), ["claude", "codex", "cursor"]);
  assertClean("the report", report);
});

test("a run's rate_limit_event becomes a reading for this login, bad ones are ignored, and it never throws into the run", async () => {
  const home = process.env.HOME;
  process.env.HOME = fixtureHome();
  const got: UsageReading[] = [];
  const off = onClaudeReading((r) => got.push(r));
  try {
    for (const j of JUNK) noteClaudeRateLimit(j);
    assert.deepEqual(got, []);
    const event = { type: "rate_limit_event", token: TOKEN, rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: NOW / 1000 + 3600 } } } };
    noteClaudeRateLimit(event);
    noteClaudeRateLimit(event); // the same figures again, as each turn of a run says
    await waitFor("the reading", () => got.length > 0);
    assert.equal(got.length, 1);
    assert.equal(got[0].account, accountHash("claude", ACCOUNT));
    assert.equal(got[0].windows[0].usedPercent, 50);
    assertClean("the reading", got);
  } finally {
    off();
    process.env.HOME = home;
  }
});

// ───────── HQ's store ─────────

const reading = (over: Partial<UsageReading> & { account?: string } = {}) => ({ service: "claude", account: hash("a"), source: "claude usage", readAt: NOW, windows: [{ id: "five_hour", label: "5h", usedPercent: 40, resetsAt: NOW + H }], ...over });
const FLEET = [{ id: "one", name: "One", status: "online" as const }, { id: "two", name: "Two", status: "offline" as const }];

test("an account on two outposts is one entry, listing both", () => {
  const s = new UsageStore();
  assert.ok(s.ingest("one", { readings: [reading()] }, NOW));
  s.ingest("two", { readings: [reading({ readAt: NOW + 1000 })] }, NOW);
  s.ingest("two", { readings: [reading({ account: hash("b") })] }, NOW);
  const v = s.view(FLEET, NOW);
  assert.equal(v.length, 2);
  assert.deepEqual(v.find((a) => a.key.endsWith(hash("a")))!.outposts, [{ id: "one", name: "One", online: true }, { id: "two", name: "Two", online: false }]);
});

test("newer wins, whichever order they arrive in, window by window", () => {
  const s = new UsageStore();
  const w = (id: string, usedPercent: number) => ({ id, label: id, usedPercent });
  s.ingest("one", { readings: [reading({ readAt: NOW, windows: [w("five_hour", 50), w("seven_day_fable", 3)] })] }, NOW);
  s.ingest("two", { readings: [reading({ readAt: NOW - H, windows: [w("five_hour", 10), w("seven_day", 70)] })] }, NOW);
  s.ingest("two", { readings: [reading({ readAt: NOW + 1000, windows: [w("seven_day", 72)] })] }, NOW + 2000);
  const [a] = s.view(FLEET, NOW + 2000);
  const by = Object.fromEntries(a.windows.map((x) => [x.id, x.usedPercent]));
  assert.deepEqual(by, { five_hour: 50, seven_day_fable: 3, seven_day: 72 }, "the older 5h didn't replace the newer; a run's reading didn't wipe the per-model one");
  assert.equal(a.readAt, NOW + 1000);
});

test("a clock far ahead can't hold back real readings for long", () => {
  const s = new UsageStore();
  s.ingest("one", { readings: [reading({ readAt: NOW + 1000 * H })] }, NOW);
  const later = NOW + H;
  s.ingest("two", { readings: [reading({ readAt: later, windows: [{ id: "five_hour", label: "5h", usedPercent: 99 }] })] }, later);
  assert.equal(s.view(FLEET, later)[0].windows[0].usedPercent, 99);
});

test("a window whose reset has passed has no current figure, however it was stored", () => {
  const s = new UsageStore();
  s.ingest("one", { readings: [reading({ windows: [{ id: "five_hour", label: "5h", usedPercent: 40, resetsAt: NOW + H }, { id: "seven_day", label: "7d", usedPercent: 70, resetsAt: NOW + 100 * H }] })] }, NOW);
  assert.equal(s.view(FLEET, NOW)[0].stale, false);
  const [a] = s.view(FLEET, NOW + 2 * H);
  assert.equal(a.stale, true, "old readings are marked");
  const [gone, still] = a.windows;
  assert.equal(gone.usedPercent, undefined);
  assert.equal(gone.expired, true);
  assert.equal(still.usedPercent, 70);
});

test("unknown is never zero: no figures, a missing figure and a stand-in for an unknown account", () => {
  const s = new UsageStore();
  s.ingest("one", { readings: [reading({ service: "cursor", windows: [], reason: "no route", link: "https://cursor.com/dashboard" } as never), reading({ service: "codex", windows: [{ id: "x", label: "x" }] } as never)] }, NOW);
  s.ingest("one", { readings: [], problems: [{ service: "antigravity", reason: "Antigravity isn't running here" }] }, NOW);
  const v = s.view(FLEET, NOW);
  assert.deepEqual(v.map((a) => a.service), ["codex", "cursor", "antigravity"]);
  assert.equal(v[0].windows[0].usedPercent, undefined);
  assert.deepEqual(v[1].windows, []);
  assert.equal(v[1].readAt, undefined);
  assert.equal(v[1].link, "https://cursor.com/dashboard");
  assert.deepEqual(v[2].reasons, ["One: Antigravity isn't running here"]);
});

test("a known account keeps its last figures, with its age, while its app is closed", () => {
  const s = new UsageStore();
  s.ingest("one", { readings: [reading({ service: "antigravity" } as never)], scanned: ["antigravity"] }, NOW);
  s.ingest("one", { readings: [], problems: [{ service: "antigravity", reason: "not running" }] }, NOW + 2 * 60_000);
  const [a] = s.view(FLEET, NOW + 2 * 60_000);
  assert.equal(a.windows[0].usedPercent, 40);
  assert.equal(a.readAt, NOW);
  assert.deepEqual(a.reasons, ["One: not running"]);
  s.ingest("one", { readings: [reading({ service: "antigravity", readAt: NOW + H } as never)], scanned: ["antigravity"] }, NOW + H);
  assert.deepEqual(s.view(FLEET, NOW + H)[0].reasons, [], "the problem is over");
});

test("an account an outpost no longer lists has signed out there", () => {
  const s = new UsageStore();
  s.ingest("one", { readings: [reading()], scanned: ["claude"] }, NOW);
  s.ingest("two", { readings: [reading()], scanned: ["claude"] }, NOW);
  s.ingest("two", { readings: [], scanned: ["claude"] }, NOW);
  assert.deepEqual(s.view(FLEET, NOW)[0].outposts.map((o) => o.id), ["one"]);
  s.ingest("one", { readings: [], scanned: ["claude"] }, NOW);
  assert.deepEqual(s.view(FLEET, NOW), [], "signed out everywhere");
});

test("malformed reports cost only themselves, and report nothing", () => {
  const s = new UsageStore();
  const warn = console.warn;
  console.warn = () => {};
  try {
    const junk = [...JUNK, { service: "nope", account: hash("a"), source: "x", readAt: NOW, windows: [] }, reading({ account: "not-a-hash" }), reading({ windows: [{ id: "x", label: "x", usedPercent: 900 }] }), reading({ plan: "bad<plan>" }), reading({ windows: "many" as never })];
    assert.equal(s.ingest("one", { readings: junk, scanned: [7, "nope"], problems: [null, { service: "nope", reason: "x" }, { service: "claude" }] }, NOW), false);
    assert.equal(s.ingest("one", { readings: [...junk, reading()] }, NOW), true, "the good one among them still counts");
  } finally {
    console.warn = warn;
  }
  assert.equal(s.view(FLEET, NOW).length, 1);
  s.load("garbage");
  s.load({ accounts: [null, { key: "x" }], problems: [7] });
  assert.equal(s.view(FLEET, NOW).length, 1);
});

test("secrets in a reading stop at the door: unknown fields go, and reasons are scrubbed", () => {
  const s = new UsageStore();
  s.ingest("one", {
    readings: [{ ...reading({ reason: `failed for ${EMAIL} with Bearer ${TOKEN} csrf_token=${CSRF}` }), accessToken: TOKEN, email: EMAIL, raw: { token: TOKEN }, windows: [{ id: "five_hour", label: "5h", usedPercent: 40, token: TOKEN }] }],
    problems: [{ service: "cursor", reason: `token: ${TOKEN} for ${EMAIL}`, extra: REFRESH }],
  }, NOW);
  assertClean("what's stored", s.toJSON());
  assertClean("what's shown", s.view(FLEET, NOW));
  // a credential as a label or plan isn't scrubbed but refused, by its shape
  assert.equal(new UsageStore().ingest("one", { readings: [reading({ plan: EMAIL })] }, NOW), false);
});

test("hq.json: survives a restart, an older file has none, and no secret is written or shown", () => {
  const dir = tempDir();
  const w = new World(dir);
  assert.deepEqual(w.snapshot().usage, [], "an older hq.json just has nothing yet");
  w.usage.ingest("one", { readings: [{ ...reading({ reason: `Bearer ${TOKEN}` }), token: TOKEN }] });
  w.saveNow();
  assertClean("hq.json", fs.readFileSync(path.join(dir, "hq.json"), "utf8"));
  assertClean("the snapshot", w.snapshot());
  const again = new World(dir);
  const [a] = again.usage.view([], NOW);
  assert.equal(a.windows[0].usedPercent, 40);
  assert.equal(a.key, `claude:${hash("a")}`);
});

// ───────── the orb's usage gauge ─────────

const account = (over: Partial<UsageAccount>): UsageAccount => ({ key: "k", service: "claude", readAt: NOW, stale: false, windows: [], outposts: [], reasons: [], ...over });

test("the gauge: an arc per window with a real figure, none for anything unknown, and old readings marked", () => {
  const arcs = usageArcs([
    account({ key: "c", windows: [{ id: "five_hour", label: "5h", usedPercent: 40 }, { id: "unknown", label: "?" }, { id: "gone", label: "7d", usedPercent: 70, resetsAt: NOW - 1 }, { id: "flagged", label: "x", expired: true }, { id: "none", label: "0", usedPercent: 0 }] }),
    account({ key: "x", service: "codex", readAt: NOW - USAGE_STALE_MS - 1, windows: [{ id: "m300", label: "5h", usedPercent: 91 }] }),
    account({ key: "cursor", service: "cursor", windows: [] }),
    account({ key: "ag", service: "antigravity", readAt: undefined, windows: [] }),
  ], NOW);
  assert.deepEqual(arcs.map((a) => [a.windowId, a.used, a.stale]), [["five_hour", 40, false], ["none", 0, false], ["m300", 91, true]], "a real 0% is a figure; unknown and reset ones aren't");
  assert.ok(arcs[2].lane - arcs[1].lane > arcs[1].lane - arcs[0].lane, "a little more space between services");
  assert.deepEqual(usageArcs([], NOW), []);
});

test("the gauge: stays in its band however many windows, and lights ticks in proportion", () => {
  const windows = Array.from({ length: 30 }, (_, i) => ({ id: `w${i}`, label: "w", usedPercent: 50 }));
  assert.equal(usageArcs([account({ windows })], NOW).length, USAGE_LANES);
  assert.equal(litTicks(0), 0);
  assert.equal(litTicks(0.1), 1, "any use at all shows");
  assert.equal(litTicks(50), USAGE_TICKS / 2);
  assert.equal(litTicks(100), USAGE_TICKS);
});

test("the gauge: redrawn only when what it shows changes", () => {
  const at = (usedPercent: number, readAt = NOW) => usageSignature(usageArcs([account({ readAt, windows: [{ id: "a", label: "a", usedPercent }] })], NOW));
  assert.equal(at(50), at(50, NOW - 60_000), "a newer reading of the same figure");
  assert.notEqual(at(50), at(60));
  assert.notEqual(at(50), at(50, NOW - USAGE_STALE_MS - 1), "going stale dims it");
});

test("the gauge: a pointer finds the nearest arc within its slop, and misses otherwise", () => {
  const arcs = usageArcs([account({ key: "a", windows: [{ id: "w1", label: "1", usedPercent: 1 }, { id: "w2", label: "2", usedPercent: 2 }] }), account({ key: "b", service: "codex", windows: [{ id: "w3", label: "3", usedPercent: 3 }] })], NOW);
  assert.equal(arcAt(arcs, 0.1, 0.5)?.windowId, "w1");
  assert.equal(arcAt(arcs, 0.9, 0.5)?.windowId, "w2");
  assert.equal(arcAt(arcs, 2.6, 0.5)?.windowId, "w3");
  assert.equal(arcAt(arcs, -3, 0.5), null, "further in is the orb, whose click focuses the command line");
  assert.equal(arcAt(arcs, 9, 0.5), null);
  assert.equal(arcAt([], 0, 5), null);
});

test("the graph keeps the orb's own clearance: usage takes no extra room", () => {
  const hub = obstacleOf({ id: "hq", type: "hq", position: { x: 0, y: 0 }, data: {} } as never)!;
  assert.ok(Math.max(...hub.pts!.map((p) => p.x)) <= 190 && Math.max(...hub.pts!.map((p) => p.y)) <= 260, "the orb, and its label below");
});

// ───────── a real HQ ─────────

const sb = new Sandbox();
after(() => sb.dispose());

function dial(id: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(sb.url(`/ws/outpost?token=${sb.token}`).replace(/^http/, "ws"));
    ws.onerror = reject;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "hello", outpost: { id, name: id, platform: "linux x64", hostname: id, home: "/tmp", harnesses: [], embedded: false } }));
      resolve(ws);
    };
  });
}

test("over the socket: an older outpost works without the message, a new one reports, usage_status reads, and bad frames hurt nothing", async () => {
  const hq = await sb.startHq();
  const older = await dial("op_older");
  const newer = await dial("op_newer");
  await waitFor("both online", async () => (await sb.state()).outposts.filter((o: { id: string; status: string }) => o.id.startsWith("op_") && o.status === "online").length === 2);

  const tool = async () => ((await (await sb.api("/api/garth/tools/usage_status", { json: {} })).json()) as { result: { accounts: unknown } }).result.accounts;
  assert.equal(await tool(), "no readings yet");

  const now = Date.now();
  newer.send(JSON.stringify({ type: "usage", readings: [null, { ...reading({ readAt: now, windows: [{ id: "five_hour", label: "5h", usedPercent: 40, resetsAt: now + H }] }), accessToken: TOKEN }], scanned: ["claude", 7], problems: [{ service: "cursor", reason: `no ${TOKEN}` }, "junk"] }));
  newer.send("{ not json");
  newer.send(JSON.stringify({ type: "usage", readings: "not a list" }));
  const accounts = await waitFor("the reading", async () => {
    const a = await tool();
    return Array.isArray(a) && a.length === 2 ? (a as Array<Record<string, unknown>>) : null;
  });
  assert.equal(accounts[0].service, "Claude Code");
  assert.deepEqual(accounts[0].outposts, ["op_newer"]);
  assert.equal((accounts[0].windows as Array<{ usedPercent: number; leftPercent: number }>)[0].leftPercent, 60);
  assert.equal(accounts[1].usage, "unavailable");
  assertClean("usage_status", accounts);
  assertClean("/api/state", await sb.state());
  assert.ok(((await (await sb.api("/api/garth/tools/fleet_status", { json: {} })).json()) as { result: { usage: string[] } }).result.usage[0].includes("5h 40% used"));

  assert.equal(older.readyState, WebSocket.OPEN, "nothing was asked of the older outpost");
  older.close();
  newer.close();

  await sb.stop(hq);
  await sb.startHq();
  const kept = (await sb.state()).usage as Array<{ key: string }>;
  assert.ok(kept.some((a) => a.key === `claude:${hash("a")}`), "it survives a restart");
});

test("hub usage follows the selected harness without falling back to another subscription", () => {
  const accounts = [
    account({ key: "claude", windows: [{ id: "five_hour", label: "5h", usedPercent: 96 }] }),
    account({ key: "codex", service: "codex", windows: [{ id: "five_hour", label: "5h", usedPercent: 12 }] }),
  ];
  assert.deepEqual(brainUsageArcs(accounts, NOW, "claude-code").map((a) => a.used), [96]);
  assert.deepEqual(brainUsageArcs(accounts, NOW, "codex").map((a) => a.used), [12]);
  for (const brain of ["antigravity", "api", undefined] as const)
    assert.deepEqual(brainUsageArcs(accounts, NOW, brain), []);
  assert.deepEqual(brainUsageArcs(accounts.slice(0, 1), NOW, "codex"), []);
});

test("harness wipe erases clockwise then reveals counterclockwise at the same seam", () => {
  const wipe = new UsageWipe();
  const old = usageArcs([account({ windows: [{ id: "old", label: "5h", usedPercent: 96 }] })], NOW);
  const next = old.map((a) => ({ ...a, accountKey: "codex", service: "codex" as const }));
  const leg = UsageWipe.LEG_MS;
  assert.equal(wipe.frame("claude-code", old, 0).moving, false);
  assert.equal(wipe.frame("codex", next, 100).first, 0);
  const out = wipe.frame("codex", next, 100 + leg / 2);
  assert.equal(out.arcs, old);
  assert.equal(out.first, USAGE_TICKS / 2);
  const seam = wipe.frame("codex", next, 100 + leg);
  assert.equal(seam.arcs, next);
  assert.equal(seam.first, USAGE_TICKS);
  assert.equal(wipe.frame("codex", next, 100 + leg * 1.5).first, USAGE_TICKS / 2);
  const done = wipe.frame("codex", next, 100 + leg * 2);
  assert.equal(done.first, 0);
  assert.equal(done.moving, false);
  assert.equal(wipe.frame("claude-code", old, 2000, true).moving, false);
});

test("a rapid harness switch waits for the current wipe before starting the next", () => {
  const wipe = new UsageWipe();
  wipe.frame("claude-code", [], 0);
  wipe.frame("codex", [], 1);
  assert.equal(wipe.frame("cursor", [], 200).moving, true);
  assert.equal(wipe.frame("cursor", [], 1101).first, 0);
  assert.equal(wipe.frame("cursor", [], 2201).moving, false);
});

test("Cursor has a dashed unknown ring until real usage arrives", () => {
  const arcs = brainUsageArcs([], NOW, "cursor");
  assert.equal(arcs.length, 1);
  assert.equal(arcs[0].service, "cursor");
  assert.equal(arcs[0].used, undefined);
  const known = brainUsageArcs([account({ key: "cursor-account", service: "cursor", windows: [{ id: "cycle", label: "Cycle", usedPercent: 0 }] })], NOW, "cursor");
  assert.equal(known[0].used, 0);
  assert.notEqual(usageSignature(arcs), usageSignature(known));
  const unknown = brainUsageArcs([account({ key: "cursor-account", service: "cursor", windows: [] })], NOW, "cursor");
  assert.equal(unknown[0].accountKey, "cursor-account");
  assert.equal(unknown[0].used, undefined);
});
