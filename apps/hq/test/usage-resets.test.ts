// Burning a rate-limit reset spends real credit and can't be undone, so these run ONLY a fake app-server written to the
// temp folder, fake outposts on a sandboxed HQ, and fixtures. The first tests below prove the real codex can't be reached.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { burnReset, resetsReading, survey } from "../../outpost/src/usage/index.ts";
import { consumeResetCredit, findCodex, readAppServer } from "../../outpost/src/usage/app-server.ts";
import { accountHash, parseCodexRateLimitsRead, parseResetCredits, parseResetOutcome } from "../../outpost/src/usage/parse.ts";
import { probeCodex, type ProbeDeps } from "../../outpost/src/usage/probes.ts";
import type { ResetOutcome, UsageAccount } from "@hq/protocol";
import { LOW_USAGE_PERCENT, accountName, burnWarning, newAttemptKey, outcomeText, resetPanel, windowFigures } from "../../web/src/graph/reset-burn.ts";
import { UsageStore } from "../src/usage.ts";
import { ResetBurner, type BurnReply } from "../src/usage-resets.ts";
import { Sandbox, tempDir as newTempDir, waitFor } from "./helpers.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const made: string[] = [];
const tempDir = () => {
  const d = newTempDir();
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-2222-3333-4444-555555555555";
const HASH = accountHash("codex", ACCOUNT);
const KEY = `codex:${HASH}`;
const TOKEN = "SECRET-ACCESS-TOKEN-do-not-leak-1234567890";
const CREDIT_ID = "RateLimitResetCredit_secret_id";
const uuid = () => crypto.randomUUID();
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const READ_RESULT = {
  rateLimits: { limitId: "codex", primary: { usedPercent: 63, windowDurationMins: 300, resetsAt: 1893677388 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1893910804 }, credits: { unlimited: false, balance: "245.31" }, planType: "plus" },
  rateLimitResetCredits: { availableCount: 3, credits: [{ id: CREDIT_ID, status: "available", title: "Full reset (Weekly + 5 hr)", expiresAt: 1894001560 }] },
  accountId: ACCOUNT,
};

interface FakeConfig {
  read?: unknown;
  readError?: number;
  consume?: { result?: unknown; error?: number; hang?: boolean; exit?: boolean };
  hangAtStart?: boolean;
  dieAtStart?: boolean;
  ignoreTerm?: boolean;
}

/** A program that speaks like `codex app-server`, in the temp folder, and writes down everything it is asked. */
function fakeCodex(cfg: FakeConfig) {
  const dir = tempDir();
  const log = path.join(dir, "log.jsonl");
  const bin = path.join(dir, "fake-codex");
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs"), readline = require("node:readline");
const cfg = ${JSON.stringify(cfg)};
const note = (o) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(o) + "\\n");
note({ pid: process.pid, argv: process.argv.slice(2) });
if (cfg.ignoreTerm) process.on("SIGTERM", () => {});
if (cfg.dieAtStart) process.exit(1);
setInterval(() => {}, 1000);
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  note({ method: m.method, params: m.params });
  if (m.id === undefined) return;
  // what a real server may also say: none of it is an answer
  say({ method: "some/notification", params: {} });
  process.stdout.write("not json\\n");
  if (m.method === "initialize") return cfg.hangAtStart ? undefined : say({ id: m.id, result: {} });
  if (m.method === "account/rateLimits/read") return say(cfg.readError ? { id: m.id, error: { code: cfg.readError, message: "no" } } : { id: m.id, result: cfg.read ?? null });
  if (m.method === "account/rateLimitResetCredit/consume") {
    const c = cfg.consume ?? {};
    if (c.hang) return;
    if (c.exit) process.exit(3);
    return say(c.error ? { id: m.id, error: { code: c.error, message: "no" } } : { id: m.id, result: c.result ?? null });
  }
});
`,
    { mode: 0o755 },
  );
  const entries = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { pid?: number; method?: string; params?: { idempotencyKey?: string; creditId?: unknown } }) : []);
  return {
    bin,
    entries,
    methods: () => entries().flatMap((e) => (e.method ? [e.method] : [])),
    consumes: () => entries().filter((e) => e.method === "account/rateLimitResetCredit/consume"),
    pids: () => entries().flatMap((e) => (e.pid ? [e.pid] : [])),
  };
}

function homeWith(account: string | null = ACCOUNT): string {
  const home = tempDir();
  fs.mkdirSync(path.join(home, ".codex"));
  if (account) fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: account, access_token: TOKEN } }));
  return home;
}

const deps = (home: string, codexBin?: string | null): ProbeDeps => ({ home, now: () => 1_800_000_000_000, windowsHomes: [], platform: "linux", processes: false, claudeCli: false, codexBin, localPost: async () => null });

const assertEnded = (fake: ReturnType<typeof fakeCodex>) => waitFor("the child to end", async () => fake.pids().every((p) => !alive(p)), 6_000);

// ───────── the real codex is out of reach ─────────

test("guard: under test, nothing on PATH is ever found as codex, and nothing outside the temp folder runs", async () => {
  const dir = tempDir();
  const marker = path.join(dir, "ran");
  fs.writeFileSync(path.join(dir, "codex"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  const path0 = process.env.PATH;
  const home0 = process.env.HOME;
  process.env.PATH = `${dir}:${path0}`;
  process.env.HOME = homeWith();
  try {
    assert.equal(await findCodex(), null, "findCodex finds nothing under test");
    assert.equal((await burnReset("codex", HASH, uuid())).outcome, "failed");
    assert.deepEqual(await resetsReading("codex", HASH).then((r) => r.reading?.resets), undefined);
    await survey();
    assert.equal(fs.existsSync(marker), false, "the codex on PATH never ran");
    // the second line of defence: a program outside the temp folder won't start even when passed in by mistake. /bin/true is harmless
    assert.equal(await readAppServer("/bin/true"), null);
    const refused = await consumeResetCredit({ home: homeWith(), bin: "/bin/true", account: HASH, idempotencyKey: uuid() });
    assert.equal(refused.outcome, "failed", "refused before anything could be sent");
  } finally {
    process.env.PATH = path0;
    process.env.HOME = home0;
  }
});

test("guard: only one source file can send consume, and only the route's code can ask for it", () => {
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const holding = (root: string, what: string) => walk(path.join(repo, root)).filter((f) => /\.tsx?$/.test(f) && fs.readFileSync(f, "utf8").includes(what)).map((f) => path.relative(repo, f));
  assert.deepEqual(holding("apps/outpost/src", "rateLimitResetCredit/consume"), ["apps/outpost/src/usage/app-server.ts"]);
  assert.deepEqual(holding("apps/hq/src", "usage.resets.consume"), ["apps/hq/src/usage-resets.ts"]);
  assert.deepEqual(holding("apps/hq/src", "rateLimitResetCredit"), []);
  assert.deepEqual(holding("apps/hq/src", "ResetBurner"), ["apps/hq/src/api.ts", "apps/hq/src/usage-resets.ts"]);
  assert.deepEqual(holding("apps/hq/src", "resets/burn"), ["apps/hq/src/api.ts", "apps/hq/src/usage-resets.ts"]);
  assert.deepEqual(holding("apps/web/src", "resets/burn"), ["apps/web/src/graph/ResetBurn.tsx"]);
});

// ───────── parsing ─────────

test("count: read as given; missing or malformed is unknown, never zero", () => {
  assert.deepEqual(parseResetCredits({ availableCount: 3, credits: null }), { available: 3 });
  assert.deepEqual(parseResetCredits({ availableCount: 0 }), { available: 0 });
  assert.deepEqual(parseResetCredits(READ_RESULT.rateLimitResetCredits), { available: 3, title: "Full reset (Weekly + 5 hr)", nextExpiresAt: 1894001560000 });
  assert.equal(parseResetCredits({ credits: [{ status: "available" }, { status: "used" }] })?.available, 1, "counted from the list when no count is given");
  for (const bad of [undefined, null, 3, "3", [], {}, { availableCount: "3" }, { availableCount: -1 }, { availableCount: 1.5 }, { availableCount: 1e9 }, { availableCount: null }, { credits: "many" }]) assert.equal(parseResetCredits(bad), undefined, JSON.stringify(bad));
  const titles = parseResetCredits({ availableCount: 2, credits: [{ status: "available", title: "A" }, { status: "available", title: "B" }] });
  assert.equal(titles?.title, undefined, "credits that differ have no one title");
  assert.ok(!JSON.stringify(parseResetCredits(READ_RESULT.rateLimitResetCredits)).includes(CREDIT_ID), "a credit's id stays on the device");
});

test("account/rateLimits/read: windows like a session file's, every field optional", () => {
  const r = parseCodexRateLimitsRead(READ_RESULT)!;
  assert.deepEqual(r.windows.map((w) => [w.id, w.label, w.usedPercent]), [["m300", "5h", 63], ["m10080", "7d", 10]]);
  assert.equal(r.plan, "plus");
  assert.equal(r.credits, 245.31);
  assert.equal(r.resets?.available, 3);
  for (const junk of [null, 7, "x", [], {}, { rateLimits: "no" }, { rateLimits: {}, rateLimitResetCredits: "no" }]) assert.equal(parseCodexRateLimitsRead(junk), null);
  assert.deepEqual(parseCodexRateLimitsRead({ rateLimits: { limitId: "other", primary: { usedPercent: 1 } }, rateLimitResetCredits: { availableCount: 1 } })?.windows, [], "another model's pool isn't Codex's limit");
  assert.equal(parseResetOutcome({ outcome: "reset" }), "reset");
  for (const junk of [null, {}, { outcome: "yes" }, { outcome: 1 }, "reset"]) assert.equal(parseResetOutcome(junk), null);
});

// ───────── the probe ─────────

test("probe: figures and count come from the app-server, nothing but reads are sent, and the child ends", async () => {
  const fake = fakeCodex({ read: READ_RESULT });
  const [r] = await probeCodex(deps(homeWith(), fake.bin));
  assert.equal(r.source, "codex app-server");
  assert.equal(r.resets?.available, 3);
  assert.equal(r.windows[0].usedPercent, 63);
  assert.deepEqual(fake.methods(), ["initialize", "initialized", "account/rateLimits/read"]);
  await assertEnded(fake);
  const text = JSON.stringify(r);
  for (const secret of [ACCOUNT, TOKEN, CREDIT_ID]) assert.ok(!text.includes(secret), "nothing secret leaves the probe");
});

test("probe: without the app-server's word it falls back to session files, with no count", async () => {
  for (const cfg of [{ dieAtStart: true }, { readError: -32601 }, { read: { nothing: true } }] as FakeConfig[]) {
    const fake = fakeCodex(cfg);
    const [r] = await probeCodex(deps(homeWith(), fake.bin));
    assert.equal(r.source, "codex session file");
    assert.equal(r.resets, undefined);
    await assertEnded(fake);
  }
  const [none] = await probeCodex(deps(homeWith()));
  assert.equal(none.resets, undefined, "no codex program at all");
});

test("probe: an app-server answering for another account isn't believed; a count alone still comes through", async () => {
  const other = fakeCodex({ read: { ...READ_RESULT, accountId: OTHER } });
  const [r] = await probeCodex(deps(homeWith(), other.bin));
  assert.equal(r.resets, undefined);
  assert.equal(r.source, "codex session file");
  const countOnly = fakeCodex({ read: { rateLimitResetCredits: { availableCount: 2, credits: null } } });
  const [c] = await probeCodex(deps(homeWith(), countOnly.bin));
  assert.equal(c.resets?.available, 2);
  assert.equal(c.source, "codex session file");
  const signedOut = fakeCodex({ read: READ_RESULT });
  assert.deepEqual(await probeCodex(deps(homeWith(null), signedOut.bin)), [], "signed out: not even started");
  assert.deepEqual(signedOut.entries(), []);
});

// ───────── consume, on the fake ─────────

for (const outcome of ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"] as const) {
  test(`consume: "${outcome}" comes back as it is, with the key, letting the backend choose the credit`, async () => {
    const fake = fakeCodex({ read: READ_RESULT, consume: { result: { outcome } } });
    const idempotencyKey = uuid();
    assert.deepEqual(await consumeResetCredit({ home: homeWith(), bin: fake.bin, account: HASH, idempotencyKey }), { outcome });
    assert.deepEqual(fake.consumes().map((c) => c.params), [{ idempotencyKey }]);
    await assertEnded(fake);
  });
}

test("consume: nothing is sent if the account isn't the one signed in here, by auth.json or by the app-server", async () => {
  const fake = fakeCodex({ read: READ_RESULT, consume: { result: { outcome: "reset" } } });
  const wrongAuth = await consumeResetCredit({ home: homeWith(OTHER), bin: fake.bin, account: HASH, idempotencyKey: uuid() });
  assert.equal(wrongAuth.outcome, "failed");
  assert.deepEqual(fake.entries(), [], "not even started");
  const signedOut = await consumeResetCredit({ home: homeWith(null), bin: fake.bin, account: HASH, idempotencyKey: uuid() });
  assert.equal(signedOut.outcome, "failed");

  const liar = fakeCodex({ read: { ...READ_RESULT, accountId: OTHER }, consume: { result: { outcome: "reset" } } });
  const wrongServer = await consumeResetCredit({ home: homeWith(), bin: liar.bin, account: HASH, idempotencyKey: uuid() });
  assert.equal(wrongServer.outcome, "failed");
  assert.deepEqual(liar.consumes(), []);
  await assertEnded(liar);
  assert.equal((await consumeResetCredit({ home: homeWith(), bin: null, account: HASH, idempotencyKey: uuid() })).outcome, "failed", "no codex here");
});

test("consume: failing before the request is a plain failure; once it is sent, anything but an answer is unknown", async () => {
  const run = async (cfg: FakeConfig) => {
    const fake = fakeCodex(cfg);
    const r = await consumeResetCredit({ home: homeWith(), bin: fake.bin, account: HASH, idempotencyKey: uuid(), consumeMs: 300 });
    await assertEnded(fake);
    return { outcome: r.outcome, sent: fake.consumes().length };
  };
  assert.deepEqual(await run({ dieAtStart: true }), { outcome: "failed", sent: 0 });
  assert.deepEqual(await run({ readError: -32000 }), { outcome: "failed", sent: 0 });
  assert.deepEqual(await run({ read: READ_RESULT, consume: { error: -32601 } }), { outcome: "failed", sent: 1 }, "no such method: it never ran");
  assert.deepEqual(await run({ read: READ_RESULT, consume: { error: -32000 } }), { outcome: "unknown", sent: 1 }, "any other error may have come after the work");
  assert.deepEqual(await run({ read: READ_RESULT, consume: { exit: true } }), { outcome: "unknown", sent: 1 });
  assert.deepEqual(await run({ read: READ_RESULT, consume: { result: { outcome: "somethingNew" } } }), { outcome: "unknown", sent: 1 });
  assert.deepEqual(await run({ read: READ_RESULT, consume: { result: null } }), { outcome: "unknown", sent: 1 });
});

test("consume: a timeout is unknown, the child still ends even if it ignores SIGTERM, and a retry reuses the key", async () => {
  const stuck = fakeCodex({ read: READ_RESULT, consume: { hang: true }, ignoreTerm: true });
  const idempotencyKey = uuid();
  const home = homeWith();
  const first = await consumeResetCredit({ home, bin: stuck.bin, account: HASH, idempotencyKey, consumeMs: 300 });
  assert.equal(first.outcome, "unknown");
  assert.match(first.reason ?? "", /in time/);
  await assertEnded(stuck);
  const well = fakeCodex({ read: READ_RESULT, consume: { result: { outcome: "alreadyRedeemed" } } });
  assert.equal((await consumeResetCredit({ home, bin: well.bin, account: HASH, idempotencyKey })).outcome, "alreadyRedeemed");
  assert.equal(well.consumes()[0].params?.idempotencyKey, idempotencyKey);
});

test("consume: concurrent asks with a key send one request; a repeat after an answer sends none; different keys take turns", async () => {
  const fake = fakeCodex({ read: READ_RESULT, consume: { result: { outcome: "reset" } } });
  const home = homeWith();
  const idempotencyKey = uuid();
  const all = await Promise.all([1, 2, 3].map(() => consumeResetCredit({ home, bin: fake.bin, account: HASH, idempotencyKey })));
  assert.deepEqual(all.map((r) => r.outcome), ["reset", "reset", "reset"]);
  assert.equal((await consumeResetCredit({ home, bin: fake.bin, account: HASH, idempotencyKey })).outcome, "reset");
  assert.equal(fake.consumes().length, 1);
  assert.equal(fake.pids().length, 1);
  await Promise.all([uuid(), uuid()].map((k) => consumeResetCredit({ home, bin: fake.bin, account: HASH, idempotencyKey: k })));
  assert.equal(fake.consumes().length, 3);
});

// ───────── HQ: one attempt, one key ─────────

type Handler = (op: string, args: { idempotencyKey?: string; account?: string }) => Promise<unknown>;
function burner(handler: Handler, online = ["op_a"]) {
  const usage = new UsageStore();
  const calls: Array<{ outpost: string; op: string; args: { idempotencyKey?: string; account?: string } }> = [];
  const fleet = {
    online: () => online,
    request: ((outpost: string, op: string, args: { idempotencyKey?: string; account?: string }) => {
      calls.push({ outpost, op, args });
      return handler(op, args);
    }) as never,
  };
  return { usage, calls, consumes: () => calls.filter((c) => c.op === "usage.resets.consume"), burner: new ResetBurner({ usage, changed() {}, flush() {} }, fleet) };
}
const report = (resets: unknown = { available: 3 }, extra: object = {}) => ({ readings: [{ service: "codex", account: HASH, source: "codex app-server", readAt: Date.now(), windows: [{ id: "m300", label: "5h", usedPercent: 63 }], ...(resets ? { resets } : {}), ...extra }] });
const body = (r: BurnReply) => r.body as { outcome?: ResetOutcome; reason?: string; repeated?: boolean; error?: string };
const fleetView = (usage: UsageStore, online = true) => usage.view([{ id: "op_a", name: "PC", status: online ? "online" : "offline" }]);
const answering = (outcome: ResetOutcome): Handler => async (op) => (op === "usage.resets.consume" ? { outcome } : {});

for (const outcome of ["reset", "nothingToReset", "noCredit", "alreadyRedeemed"] as const) {
  test(`HQ: "${outcome}" is reported and shown, and the count is read again`, async () => {
    const b = burner(async (op) => (op === "usage.resets.consume" ? { outcome } : { reading: report({ available: 1 }).readings[0] }));
    b.usage.ingest("op_a", report());
    const r = await b.burner.burn({ account: KEY, outpost: "op_a", idempotencyKey: uuid() });
    assert.equal(r.status, 200);
    assert.equal(body(r).outcome, outcome);
    assert.equal(fleetView(b.usage)[0].resets?.last?.outcome, outcome);
    assert.equal(fleetView(b.usage)[0].resets?.unresolved, undefined);
    await waitFor("the read", async () => b.calls.some((c) => c.op === "usage.resets.read"));
    await waitFor("the fresh count", async () => fleetView(b.usage)[0].resets?.available === 1);
  });
}

test("HQ: a repeat of an answered key gets the answer again and sends nothing; a new key is a new attempt", async () => {
  const b = burner(answering("reset"));
  b.usage.ingest("op_a", report());
  const key = uuid();
  await b.burner.burn({ account: KEY, idempotencyKey: key });
  const again = await b.burner.burn({ account: KEY, idempotencyKey: key });
  assert.equal(body(again).outcome, "reset");
  assert.equal(body(again).repeated, true);
  assert.equal(b.consumes().length, 1);
  await b.burner.burn({ account: KEY, idempotencyKey: uuid() });
  assert.equal(b.consumes().length, 2);
});

test("HQ: concurrent requests can't burn two, whichever key they bring", async () => {
  let release!: (v: unknown) => void;
  const b = burner((op) => (op === "usage.resets.consume" ? new Promise((r) => (release = r)) : Promise.resolve({})));
  b.usage.ingest("op_a", report());
  const key = uuid();
  const tries = [b.burner.burn({ account: KEY, idempotencyKey: key }), b.burner.burn({ account: KEY, idempotencyKey: key }), b.burner.burn({ account: KEY, idempotencyKey: uuid() })];
  assert.equal(fleetView(b.usage)[0].resets?.burning, true, "the page shows it running");
  release({ outcome: "reset" });
  const [one, two, other] = await Promise.all(tries);
  assert.equal(b.consumes().length, 1);
  assert.equal(body(one).outcome, "reset");
  assert.equal(body(two).outcome, "reset");
  assert.equal(other.status, 409);
  assert.match(body(other).error ?? "", /already running/);
});

test("HQ: a timeout is unknown, nothing retries by itself, and any later request reuses the same key", async () => {
  let mode: "silent" | "answered" = "silent";
  const b = burner(async (op) => {
    if (op !== "usage.resets.consume") throw new Error("still nothing");
    if (mode === "silent") throw new Error("request usage.resets.consume to op_a timed out");
    return { outcome: "alreadyRedeemed" };
  });
  b.usage.ingest("op_a", report());
  const key = uuid();
  const first = await b.burner.burn({ account: KEY, idempotencyKey: key });
  assert.equal(body(first).outcome, "unknown");
  await waitFor("the read attempt", async () => b.calls.some((c) => c.op === "usage.resets.read"));
  assert.equal(b.consumes().length, 1, "no automatic retry");
  const seen = fleetView(b.usage)[0].resets!;
  assert.equal(seen.unresolved, true);
  assert.equal(seen.available, 3, "an unknown answer doesn't change the count: it says to go and check");
  assert.equal(resetPanel({ resets: seen })?.canBurn, false, "no new burn while one is unsettled");
  assert.equal(resetPanel({ resets: seen })?.canRetry, true);

  // a page reloaded and lost its key, or a new tap: still the old attempt
  const retry1 = await b.burner.burn({ account: KEY, idempotencyKey: uuid() });
  assert.equal(body(retry1).outcome, "unknown");
  mode = "answered";
  const retry2 = await b.burner.burn({ account: KEY, idempotencyKey: key });
  assert.equal(body(retry2).outcome, "alreadyRedeemed");
  assert.deepEqual(b.consumes().map((c) => c.args.idempotencyKey), [key, key, key]);
  assert.equal(fleetView(b.usage)[0].resets?.unresolved, undefined, "settled");
  await b.burner.burn({ account: KEY, idempotencyKey: uuid() });
  assert.notEqual(b.consumes()[3].args.idempotencyKey, key, "once settled, a new confirmation is a new attempt");
});

test("HQ: nonsense from the outpost, or a failure, is reported; failed can be tried again", async () => {
  const b = burner(async (op) => (op === "usage.resets.consume" ? { outcome: "great success" } : {}));
  b.usage.ingest("op_a", report());
  assert.equal(body(await b.burner.burn({ account: KEY, idempotencyKey: uuid() })).outcome, "unknown");

  const f = burner(async (op) => (op === "usage.resets.consume" ? { outcome: "failed", reason: "no codex program on this device" } : {}));
  f.usage.ingest("op_a", report());
  const key = uuid();
  assert.equal(body(await f.burner.burn({ account: KEY, idempotencyKey: key })).reason, "no codex program on this device");
  assert.equal(fleetView(f.usage)[0].resets?.unresolved, undefined, "failed means it didn't happen, so nothing is unsettled");
  await f.burner.burn({ account: KEY, idempotencyKey: key });
  assert.equal(f.consumes().length, 2);
});

test("HQ: a restart mid-burn remembers it as unknown, and the retry keeps its key", async () => {
  const b = burner(() => new Promise(() => {}));
  b.usage.ingest("op_a", report());
  const key = uuid();
  void b.burner.burn({ account: KEY, idempotencyKey: key });
  const saved = JSON.parse(JSON.stringify(b.usage.toJSON()));
  assert.equal(saved.attempts[0].outcome, "pending");

  const after = burner(answering("reset"));
  after.usage.load(saved);
  after.usage.ingest("op_a", report());
  assert.equal(fleetView(after.usage)[0].resets?.unresolved, true);
  assert.equal(fleetView(after.usage)[0].resets?.last?.outcome, "unknown");
  await after.burner.burn({ account: KEY, idempotencyKey: uuid() });
  assert.equal(after.consumes()[0].args.idempotencyKey, key);
});

test("HQ: refuses a wrong outpost, a wrong account, a stale or zero count, an offline holder and junk, and sends nothing", async () => {
  const b = burner(answering("reset"));
  b.usage.ingest("op_a", report());
  b.usage.ingest("op_b", { readings: [{ service: "codex", account: "b".repeat(64), source: "x", readAt: Date.now(), windows: [], resets: { available: 5 } }] });
  const attempt = (o: object) => b.burner.burn({ account: KEY, idempotencyKey: uuid(), ...o });
  assert.equal((await attempt({ outpost: "op_b" })).status, 409, "signed in there, but not this account");
  assert.equal((await attempt({ account: `codex:${"c".repeat(64)}` })).status, 404);
  for (const bad of [null, {}, { account: KEY }, { account: KEY, idempotencyKey: "not-a-uuid" }, { account: "x", idempotencyKey: uuid() }, { account: KEY, idempotencyKey: uuid(), outpost: "a\nb" }]) assert.equal((await b.burner.burn(bad)).status, 400);
  assert.equal(b.calls.length, 0);

  const stored = burner(answering("reset"));
  stored.usage.ingest("op_a", report());
  const key = uuid();
  await stored.burner.burn({ account: KEY, idempotencyKey: key });
  stored.usage.ingest("op_a", { readings: [{ service: "codex", account: "d".repeat(64), source: "x", readAt: Date.now(), windows: [], resets: { available: 1 } }] });
  assert.equal((await stored.burner.burn({ account: `codex:${"d".repeat(64)}`, idempotencyKey: key })).status, 409, "a key can't move to another account");

  const zero = burner(answering("reset"));
  zero.usage.ingest("op_a", report({ available: 0 }));
  assert.equal((await zero.burner.burn({ account: KEY, idempotencyKey: uuid() })).status, 409);
  assert.equal(zero.calls.length, 0);

  const offline = burner(answering("reset"), []);
  offline.usage.ingest("op_a", report());
  assert.equal((await offline.burner.burn({ account: KEY, idempotencyKey: uuid() })).status, 409);
  assert.equal(offline.calls.length, 0);

  const stale = burner(answering("reset"));
  stale.usage.ingest("op_a", report(), Date.now() - 31 * 60_000);
  assert.equal((await stale.burner.burn({ account: KEY, idempotencyKey: uuid() })).status, 409, "an old count is unknown");
  assert.equal(stale.calls.length, 0);
});

test("HQ: an older outpost, sending no resets, shows nothing and is never asked", async () => {
  const b = burner(() => {
    throw new Error("an older outpost can't parse this request");
  });
  b.usage.ingest("op_a", report(null));
  assert.equal(fleetView(b.usage)[0].resets, undefined);
  assert.equal(resetPanel(fleetView(b.usage)[0]), null);
  const r = await b.burner.burn({ account: KEY, idempotencyKey: uuid() });
  assert.equal(r.status, 409);
  assert.equal(b.calls.length, 0);
  // a device's Windows side reads the same account with no count: that doesn't wipe the count its own side gave
  b.usage.ingest("op_a", { readings: [...report().readings, ...report(null).readings] });
  assert.equal(fleetView(b.usage)[0].resets?.available, 3);
  // and a saved hq.json from before this has no such fields at all
  const old = new UsageStore();
  old.load({ accounts: [{ key: KEY, service: "codex", account: HASH, windows: [], outposts: { op_a: Date.now() }, notes: {} }], problems: [] });
  assert.equal(fleetView(old)[0].resets, undefined);
});

test("HQ: a service with no resets shows nothing; each attempt is audited with the hash and no secrets; no key reaches the page", async (t) => {
  const store = new UsageStore();
  store.ingest("op_a", { readings: [{ service: "claude", account: "a".repeat(64), source: "x", readAt: Date.now(), windows: [] }] });
  assert.equal(fleetView(store)[0].resets, undefined);

  const lines: string[] = [];
  t.mock.method(console, "log", (...a: unknown[]) => void lines.push(a.join(" ")));
  const b = burner(answering("reset"));
  b.usage.ingest("op_a", report());
  const key = uuid();
  await b.burner.burn({ account: KEY, idempotencyKey: key });
  await b.burner.burn({ account: KEY, idempotencyKey: "bad" });
  await b.burner.burn({ account: KEY, outpost: "op_x", idempotencyKey: uuid() });
  t.mock.restoreAll();
  const log = lines.join("\n");
  assert.match(log, /outcome=reset/);
  assert.match(log, new RegExp(`account=${HASH}`));
  assert.match(log, /refused/);
  for (const secret of [key, TOKEN, ACCOUNT, CREDIT_ID]) assert.ok(!log.includes(secret), "the log holds no secrets, and only a key's prefix");
  assert.ok(!JSON.stringify(fleetView(b.usage)).includes(key), "the snapshot never carries a key");
});

// ───────── what the page shows ─────────

const account = (resets: UsageAccount["resets"], windows: UsageAccount["windows"] = [{ id: "m300", label: "5h", usedPercent: 63 }, { id: "m10080", label: "7d", usedPercent: 10 }]): UsageAccount => ({ key: KEY, service: "codex", plan: "plus", stale: false, windows, outposts: [], reasons: [], ...(resets ? { resets } : {}) });
const PC = { id: "op_a", name: "PC", online: true };

test("panel: a button only with one or more, online, and nothing running or unsettled", () => {
  assert.equal(resetPanel(account(undefined)), null, "absent: nothing at all");
  assert.equal(resetPanel(account({ available: 0, outposts: [PC] }))?.canBurn, false);
  assert.equal(resetPanel(account({ available: 0, outposts: [PC] }))?.quantity, undefined);
  assert.equal(resetPanel(account({ outposts: [PC] }))?.canBurn, false, "unknown");
  assert.equal(resetPanel(account({ outposts: [PC] }))?.quantity, undefined);
  const three = resetPanel(account({ available: 3, outposts: [PC] }))!;
  assert.equal(three.quantity, "3 resets available");
  assert.equal(three.canBurn, true);
  assert.equal(resetPanel(account({ available: 1, outposts: [PC] }))?.quantity, "1 reset available");
  const offline = resetPanel(account({ available: 3, outposts: [{ ...PC, online: false }] }))!;
  assert.equal(offline.canBurn, false);
  assert.match(offline.blocked ?? "", /offline/);
  assert.equal(resetPanel(account({ available: 3, outposts: [PC], burning: true }))?.canBurn, false);
  assert.equal(resetPanel(account({ available: 3, outposts: [PC], unresolved: true }))?.canBurn, false);
});

test("confirmation: names the account, gives the figures plainly, warns on low usage and never blocks", () => {
  assert.equal(accountName(account(undefined)), `Codex plus account ${HASH.slice(0, 8)}`);
  assert.deepEqual(windowFigures(account(undefined), 0), ["5h 63% used", "7d 10% used"]);
  assert.equal(burnWarning(account(undefined), 0), undefined, "one window is well used");
  assert.match(burnWarning(account(undefined, [{ id: "a", label: "5h", usedPercent: LOW_USAGE_PERCENT - 1 }]), 0) ?? "", /low/);
  assert.match(burnWarning(account(undefined, []), 0) ?? "", /unknown/);
  assert.match(burnWarning(account(undefined, [{ id: "a", label: "5h", usedPercent: 90, resetsAt: 5 }]), 10) ?? "", /unknown/, "a window past its reset says nothing");
  assert.deepEqual(windowFigures(account(undefined, [{ id: "a", label: "5h", usedPercent: 90, resetsAt: 5 }]), 10), ["5h unavailable"]);
  for (const o of ["reset", "nothingToReset", "noCredit", "alreadyRedeemed", "failed", "unknown"] as const) assert.ok(outcomeText(o).length > 10);
  assert.match(outcomeText("unknown"), /may have gone through.*[Cc]heck the count/);
  assert.match(outcomeText("nothingToReset"), /credit was kept/);
  const key = newAttemptKey();
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(newAttemptKey(), key);
});

test("rendered: no button at zero or unknown; one at three, and only pinned", async () => {
  const web = createRequire(path.join(repo, "apps/web/package.json"));
  const React = web("react");
  (globalThis as { React?: unknown }).React = React;
  const { renderToStaticMarkup } = web("react-dom/server");
  const { ResetBurn } = await import("../../web/src/graph/ResetBurn.tsx");
  const html = (a: UsageAccount, pinned = true) => renderToStaticMarkup(React.createElement(ResetBurn, { account: a, pinned, now: 0 })) as string;
  assert.equal(html(account(undefined)), "");
  for (const none of [{ available: 0, outposts: [PC] }, { outposts: [PC] }]) assert.ok(!html(account(none)).includes("<button"), JSON.stringify(none));
  const three = html(account({ available: 3, outposts: [PC] }));
  assert.match(three, /3 resets available/);
  assert.match(three, /Burn a reset/);
  assert.ok(!html(account({ available: 3, outposts: [PC] }), false).includes("<button"), "a hover popup, which goes away, offers no button");
  assert.match(html(account({ available: 3, outposts: [PC], burning: true })), /Burning a reset/);
  assert.ok(!html(account({ available: 3, outposts: [PC], burning: true })).includes("<button"), "disabled while one is in flight");
  const unknown = html(account({ available: 3, outposts: [PC], unresolved: true, last: { outcome: "unknown", at: 1 } }));
  assert.match(unknown, /may have gone through/);
  assert.match(unknown, /Retry with the same key/);
  assert.ok(!unknown.includes("Burn a reset"));
});

test("popup: clicks inside it are kept from the orb and the graph node behind", () => {
  const src = fs.readFileSync(path.join(repo, "apps/web/src/graph/UsageDetails.tsx"), "utf8");
  assert.match(src, /closest\?\.\("\.usage-pop"\)\) return;/, "the hub's capture handler would otherwise close it");
  assert.match(src, /role="status" onClick=\{\(e\) => e\.stopPropagation\(\)\}/);
});

// ───────── a real HQ, with fake outposts ─────────

test("real HQ: only the login cookie reaches the route; G.A.R.T.H. has no way in; the fake outpost gets one consume with the key", async () => {
  const sb = new Sandbox();
  try {
    await sb.startHq();
    const dial = (id: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(sb.url(`/ws/outpost?token=${sb.token}`).replace(/^http/, "ws"));
        ws.onerror = reject;
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "hello", outpost: { id, name: id, platform: "linux x64", hostname: id, home: "/tmp", harnesses: [], embedded: false } }));
          resolve(ws);
        };
      });
    const frames: Array<{ id: string; op: string; args: { idempotencyKey?: string } }> = [];
    const older = await dial("op_older");
    const olderFrames: unknown[] = [];
    older.onmessage = (e) => olderFrames.push(e.data);
    const newer = await dial("op_new");
    newer.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.type !== "req") return;
      frames.push(m);
      if (m.op === "usage.resets.consume") newer.send(JSON.stringify({ type: "res", id: m.id, ok: true, data: { outcome: "reset" } }));
      if (m.op === "usage.resets.read") newer.send(JSON.stringify({ type: "res", id: m.id, ok: true, data: { reading: report({ available: 2 }).readings[0] } }));
    };
    await waitFor("both online", async () => (await sb.state()).outposts.filter((o: { id: string; status: string }) => o.id.startsWith("op_") && o.status === "online").length === 2);
    const legacyHash = "e".repeat(64);
    older.send(JSON.stringify({ type: "usage", readings: [{ service: "codex", account: legacyHash, source: "codex session file", readAt: Date.now(), windows: [] }] }));
    newer.send(JSON.stringify({ type: "usage", ...report() }));
    const seen = await waitFor("readings", async () => {
      const u = (await sb.state()).usage as UsageAccount[] | undefined;
      return u?.length === 2 ? u : null;
    });
    assert.equal(seen.find((a) => a.key === KEY)?.resets?.available, 3);
    assert.equal(seen.find((a) => a.key !== KEY)?.resets, undefined);

    const usage = async () => ((await (await sb.api("/api/garth/tools/usage_status", { json: {} })).json()) as { result: { accounts: Array<{ resetsAvailable?: number }> } }).result.accounts;
    assert.deepEqual((await usage()).map((a) => a.resetsAvailable).sort(), [3, undefined], "usage_status reports the count");

    // every tool G.A.R.T.H. could be given, with the bridge's own view too
    const tools = (await (await sb.api("/api/garth/tools")).json()) as Array<{ name: string; description: string }>;
    assert.ok(tools.length > 10);
    for (const tool of tools) assert.ok(!/burn|consume/i.test(tool.name), tool.name);
    for (const name of ["burn_reset", "reset_burn", "consume_reset", "usage.resets.consume"]) {
      const r = await sb.api(`/api/garth/tools/${name}`, { json: { account: KEY, idempotencyKey: uuid() } });
      assert.equal(r.status, 400, name);
    }

    const burnBody = (extra: object = {}) => JSON.stringify({ account: KEY, outpost: "op_new", idempotencyKey: uuid(), ...extra });
    const post = (headers: Record<string, string>, b: string) => fetch(sb.url("/api/usage/resets/burn"), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: b });
    assert.equal((await post({}, burnBody())).status, 401, "signed out");
    assert.equal((await post({ authorization: `Bearer ${sb.token}` }, burnBody())).status, 403, "HQ_TOKEN alone, as the bridge and scripts hold it");
    assert.equal((await post({ authorization: "Bearer nonsense" }, burnBody())).status, 401);
    assert.equal(frames.length, 0, "none of that reached the outpost");

    const login = await fetch(sb.url("/login"), { method: "POST", body: new URLSearchParams({ token: sb.token }), redirect: "manual" });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    assert.equal((await post({ cookie }, burnBody({ outpost: "op_older" }))).status, 409, "an outpost that hasn't reported resets");
    assert.equal(olderFrames.length, 0, "the older outpost was asked nothing");
    assert.equal((await post({ cookie }, "{ not json")).status, 400);

    const idempotencyKey = uuid();
    const [a, b] = await Promise.all([post({ cookie }, burnBody({ idempotencyKey })), post({ cookie }, burnBody({ idempotencyKey }))]);
    assert.deepEqual([(await a.json()).outcome, (await b.json()).outcome], ["reset", "reset"]);
    const consumes = frames.filter((f) => f.op === "usage.resets.consume");
    assert.equal(consumes.length, 1, "a double tap burned one");
    assert.equal(consumes[0].args.idempotencyKey, idempotencyKey);
    await waitFor("the count read again", async () => ((await sb.state()).usage as UsageAccount[]).find((u) => u.key === KEY)?.resets?.available === 2);
    assert.ok(!JSON.stringify(await sb.state()).includes(idempotencyKey), "the snapshot holds no key");
    assert.equal(olderFrames.length, 0);
    older.close();
    newer.close();
  } finally {
    await sb.dispose();
  }
});
