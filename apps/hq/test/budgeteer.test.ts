// Budgeteer (budgeteer.ts): a fake Budgeteer API on loopback and a temp credential store. Nothing here reaches the real Budgeteer,
// ~/.hq-secrets, the real store.json or the real credential key. Every token is fake.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { BUDGETEER_REFUSAL, Budgeteer, NO_READ, NO_WRITE, UNTRUSTED, nodeTransport, redact, type BudgeteerDeps } from "../src/budgeteer.ts";
import { runSetup, saveBudgeteerToken, type SetupDeps, type Slot } from "../src/budgeteer-save-token.ts";
import { BUDGETEER_HOSTS, Credentials, credentialSummaries, openLoginFor } from "../src/credentials.ts";
import { INTEGRATION_TOOLS, TOOLS, createToolRunner, turnCause } from "../src/garth-tools.ts";
import { toolsFor } from "../src/garth.ts";
import type { World } from "../src/world.ts";
import { tempDir } from "./helpers.ts";

const READ = `bgt_${"Rr".repeat(21)}0`; // fake
const WRITE = `bgt_${"Ww".repeat(21)}1`; // fake
const OTHER = `bgt_${"Oo".repeat(21)}2`; // fake
assert.equal(READ.length, 47);
assert.equal(WRITE.length, 47);

let dir = "";
const startEnv = { HOME: process.env.HOME, HQ_SECRETS_DIR: process.env.HQ_SECRETS_DIR, HQ_CREDENTIAL_KEY_FILE: process.env.HQ_CREDENTIAL_KEY_FILE, HQ_BUDGETEER_URL: process.env.HQ_BUDGETEER_URL };
before(() => {
  dir = tempDir();
  process.env.HOME = path.join(dir, "home");
  process.env.HQ_SECRETS_DIR = path.join(dir, "secrets");
  process.env.HQ_CREDENTIAL_KEY_FILE = path.join(dir, "key-dir", "logins.key");
  delete process.env.HQ_BUDGETEER_URL;
  assert.ok(!process.env.HQ_SECRETS_DIR.includes(".hq-secrets"));
});
after(() => {
  for (const [k, v] of Object.entries(startEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── the fake Budgeteer ──

interface Seen {
  method: string;
  url: string;
  auth?: string;
  type?: string;
  body: string;
}

/** A Budgeteer that knows READ (read scope) and WRITE (write scope); `override` answers instead, for odd cases. */
async function fakeBudgeteer(override?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, type: req.headers["content-type"], body: Buffer.concat(chunks).toString("utf8") });
      if (override?.(req, res)) return;
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(v));
      };
      const fail = (status: number, code: string, message: string) => json(status, { ok: false, error: { code, message } });
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
      const scope = token === READ ? "read" : token === WRITE ? "write" : undefined;
      if (!scope) return fail(401, "unauthorized", "No valid token.");
      const u = new URL(req.url ?? "/", "http://x");
      if (req.method === "GET" && u.pathname === "/api/v1/summary") return json(200, { ok: true, data: { month: "2026-12", safeToSpend: { amountCents: 84210 }, note: `leaked ${OTHER} and Bearer ${OTHER}` } });
      if (req.method === "GET" && u.pathname === "/api/v1/categories") return json(200, { ok: true, data: { categories: [{ id: 7, name: "Dining out", kind: "variable" }] } });
      if (req.method === "GET" && u.pathname === "/api/v1/transactions") return json(200, { ok: true, data: { total: 1, transactions: [{ id: 42, payee: "Zephyr Tea House", amountCents: -925 }], query: Object.fromEntries(u.searchParams) } });
      if (req.method === "POST") {
        if (scope !== "write") return fail(403, "forbidden", "This token can only read.");
        if (req.headers["content-type"] !== "application/json") return fail(415, "unsupported_media_type", "json only");
        if (u.pathname === "/api/v1/bills/0/paid") return fail(400, "bad_request", "bill must be a positive id.");
        if (u.pathname === "/api/v1/transactions/42/category") return json(200, { ok: true, data: { transactionId: 42, categoryId: 7, alsoFiled: 1, resolvedReview: true } });
        if (u.pathname === "/api/v1/bills/3/paid") return json(200, { ok: true, data: { billId: 3, month: "2026-12", status: "paid" } });
        if (u.pathname === "/api/v1/review/9/resolve") return fail(409, "conflict", "That item was already decided.");
        if (u.pathname === "/api/v1/sync") return json(200, { ok: true, data: { started: "2026-12-01", sources: { simplefin: "started" } } });
      }
      return fail(404, "not_found", "Not found.");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return { seen, port, url: `http://127.0.0.1:${port}`, stop: () => new Promise<void>((r) => server.close(() => r())) };
}

function client(url: string, o: Partial<BudgeteerDeps> = {}) {
  const logs: string[] = [];
  const b = new Budgeteer({ request: nodeTransport, url: () => url, allowedHosts: ["127.0.0.1"], readToken: () => READ, writeToken: () => WRITE, log: (l) => logs.push(l), timeoutMs: 2_000, ...o });
  return { b, logs };
}

const noToken = (v: unknown) => {
  const s = JSON.stringify(v);
  for (const t of [READ, WRITE, OTHER]) assert.ok(!s.includes(t), "no token in it");
  assert.ok(!/bgt_[A-Za-z0-9_-]{8,}/.test(s), "nothing shaped like a token");
};

// ── the client ──

test("a read action sends the read token in the Authorization header only, and nothing token-shaped comes back", async () => {
  const f = await fakeBudgeteer();
  try {
    const { b, logs } = client(f.url);
    const r = await b.run({ action: "summary" });
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0]!.method, "GET");
    assert.equal(f.seen[0]!.url, "/api/v1/summary");
    assert.equal(f.seen[0]!.auth, `Bearer ${READ}`);
    assert.equal(r.untrusted, UNTRUSTED);
    assert.equal((r.data as { safeToSpend: { amountCents: number } }).safeToSpend.amountCents, 84210);
    noToken(r);
    assert.match(JSON.stringify(r), /bgt_\[redacted\]/);
    noToken(logs);
    assert.ok(!logs.join("\n").includes("84210"), "no figures in the log");

    await b.run({ action: "transactions", month: "2026-12", category: "none", search: "tea", limit: 20 });
    const t = f.seen[1]!;
    assert.equal(t.auth, `Bearer ${READ}`);
    assert.equal(t.url, "/api/v1/transactions?month=2026-12&category=none&search=tea&limit=20");
    for (const s of f.seen) assert.ok(!s.url.includes("bgt_"), "never a token in a URL");
  } finally {
    await f.stop();
  }
});

test("a write action sends the write token, a JSON body, and lists what changed", async () => {
  const f = await fakeBudgeteer();
  try {
    const { b } = client(f.url);
    const r = await b.run({ action: "categorize", id: 42, categoryId: 7 });
    const s = f.seen.at(-1)!;
    assert.equal(s.method, "POST");
    assert.equal(s.url, "/api/v1/transactions/42/category");
    assert.equal(s.auth, `Bearer ${WRITE}`);
    assert.equal(s.type, "application/json");
    assert.deepEqual(JSON.parse(s.body), { categoryId: 7 });
    assert.match((r.changed as string[])[0]!, /transaction 42 filed under category 7, and 1 more/);

    const paid = await b.run({ action: "bill_paid", id: 3 });
    assert.deepEqual(JSON.parse(f.seen.at(-1)!.body), {});
    assert.match((paid.changed as string[])[0]!, /bill 3 marked paid for 2026-12/);

    await assert.rejects(b.run({ action: "resolve_review", id: 9, reviewAction: "merge" }), /409.*already decided/);
    await assert.rejects(b.run({ action: "resolve_review", id: 9, reviewAction: "file" }), /categoryId/);
    await assert.rejects(b.run({ action: "resolve_review", id: 9, reviewAction: "delete-everything" }), /reviewAction is one of/);
    const before = f.seen.length;
    await assert.rejects(b.run({ action: "categorize", id: "42; drop", categoryId: 7 }), /whole number/);
    await assert.rejects(b.run({ action: "transactions", search: "bgt_sneakysneakysneaky" }), /token/);
    await assert.rejects(b.run({ action: "delete" }), /action is one of/);
    assert.equal(f.seen.length, before, "bad input sends nothing");
  } finally {
    await f.stop();
  }
});

test("no write token: a write is refused, nothing is sent, and reads still work", async () => {
  const f = await fakeBudgeteer();
  try {
    const { b } = client(f.url, { writeToken: () => undefined });
    for (const action of ["categorize", "bill_paid", "bill_unpaid", "resolve_review", "sync"]) {
      await assert.rejects(b.run({ action, id: 1, categoryId: 7, reviewAction: "merge" }), (e: Error) => e.message === NO_WRITE, action);
    }
    assert.equal(f.seen.length, 0);
    assert.ok(await b.run({ action: "categories" }));
    const none = client(f.url, { readToken: () => undefined });
    await assert.rejects(none.b.run({ action: "summary" }), (e: Error) => e.message === NO_READ);
  } finally {
    await f.stop();
  }
});

test("a redirect is refused, never followed, and the token reaches no other host", async () => {
  const evil = await fakeBudgeteer(() => false);
  const f = await fakeBudgeteer((req, res) => {
    res.writeHead(302, { location: `http://localhost:${evil.port}/api/v1/summary` });
    res.end();
    return true;
  });
  try {
    const { b } = client(f.url);
    await assert.rejects(b.run({ action: "summary" }), (e: Error) => /redirect \(302\) to another host \(localhost\)/.test(e.message) && !e.message.includes("bgt_"));
    await assert.rejects(b.run({ action: "sync" }), /redirect/);
    assert.equal(evil.seen.length, 0, "the other host heard nothing");
  } finally {
    await f.stop();
    await evil.stop();
  }
});

test("the host is pinned: HQ_BUDGETEER_URL must name a Budgeteer tailnet host", async () => {
  let sent = 0;
  const b = new Budgeteer({ request: async () => (sent++, { status: 200, headers: {}, body: Buffer.from('{"ok":true,"data":{}}') }), url: () => "http://evil.example.com", allowedHosts: BUDGETEER_HOSTS, readToken: () => READ, writeToken: () => WRITE, log: () => {} });
  await assert.rejects(b.run({ action: "summary" }), /HQ_BUDGETEER_URL must be/);
  for (const u of ["http://user:pw@budgeteer", "http://budgeteer/x", "ftp://budgeteer", "http://budgeteer/?token=1"]) {
    b.deps.url = () => u;
    await assert.rejects(b.run({ action: "summary" }), /HQ_BUDGETEER_URL/, u);
  }
  assert.equal(sent, 0);
  b.deps.url = () => "http://budgeteer";
  assert.ok(await b.run({ action: "summary" }));
  b.deps.url = () => "http://budgeteer.tailnet-example.ts.net";
  assert.ok(await b.run({ action: "summary" }));
});

test("errors are one line with no token; a slow or huge answer is cut off", async () => {
  const slow = await fakeBudgeteer((req, res) => {
    if (req.url === "/api/v1/accounts") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(`{"ok":true,"data":{"x":"${"a".repeat(5000)}`);
      setTimeout(() => res.end('"}}'), 200);
      return true;
    }
    if (req.url === "/api/v1/sources") return true; // never answers
    if (req.url === "/api/v1/alerts") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "bad_request", message: `token ${READ} in the query` } }));
      return true;
    }
    return false;
  });
  try {
    const { b } = client(slow.url, { timeoutMs: 300, maxBytes: 1000 });
    await assert.rejects(b.run({ action: "accounts" }), /too big/);
    await assert.rejects(b.run({ action: "sources" }), /timed out/);
    await assert.rejects(b.run({ action: "alerts" }), (e: Error) => /400/.test(e.message) && !e.message.includes(READ) && !/bgt_[A-Za-z0-9]{8}/.test(e.message));
    const bad = client(slow.url, { readToken: () => OTHER });
    await assert.rejects(bad.b.run({ action: "summary" }), /refused HQ's read token/);
  } finally {
    await slow.stop();
  }
});

test("redact masks tokens anywhere, keys included", () => {
  const out = redact({ a: [`x ${READ} y`], [`k${WRITE}`]: "authorization: Bearer abcdefghijklmnop" }, [READ]);
  noToken(out);
  assert.match(JSON.stringify(out), /Bearer \[redacted\]/);
});

// ── the stored tokens ──

test("the tokens are sealed logins (budgeteer, budgeteer-write): format and hosts checked, sealed at rest", () => {
  const creds = new Credentials({ censor: async () => assert.fail("no censor should be asked") });
  assert.throws(() => creds.addLogin({ name: "B", sites: ["evil.example.com"], payHosts: [], username: "garth", password: READ, use: "budgeteer" }), /can name only/);
  assert.throws(() => creds.addLogin({ name: "B", sites: BUDGETEER_HOSTS, payHosts: [], username: "garth", password: "hunter2", use: "budgeteer" }), /Budgeteer API token/);
  saveBudgeteerToken("read", READ);
  saveBudgeteerToken("write", WRITE);
  assert.equal(openLoginFor("budgeteer")?.password, READ);
  assert.equal(openLoginFor("budgeteer-write")?.password, WRITE);
  const listed = credentialSummaries();
  assert.deepEqual(listed.filter((c) => c.use?.startsWith("budgeteer")).map((c) => c.use).sort(), ["budgeteer", "budgeteer-write"]);
  noToken(listed);
  assert.deepEqual(creds.pilotList().filter((c) => c.name.startsWith("Budgeteer")), [], "the pilot never sees them");
  const store = fs.readFileSync(path.join(process.env.HQ_SECRETS_DIR!, "credentials", "store.json"), "utf8");
  noToken(store);
  for (const n of ["Budgeteer read", "Budgeteer write"]) creds.remove(n);
});

// ── the setup ──

function setupRig(answers: Partial<Record<Slot, string>>, scopes: Record<string, "read" | "write">) {
  const held: Partial<Record<Slot, string>> = {};
  const shown: string[] = [];
  const warned: string[] = [];
  const asked: Slot[] = [];
  const d: SetupDeps = {
    ask: async (s) => (asked.push(s), answers[s] ?? ""),
    current: (s) => held[s],
    checkStore: () => {},
    save: (s, t) => void (held[s] = t),
    probe: async (t) => (scopes[t] ? { reads: true, writes: scopes[t] === "write" } : { reads: false, writes: false, said: "Budgeteer refused HQ's read token" }),
    show: (l) => shown.push(l),
    warn: (l) => warned.push(l),
  };
  return { d, held, shown, warned, asked };
}

test("setup: each slot takes only a token of its own scope, and nothing printed holds one", async () => {
  const ok = setupRig({ read: READ, write: WRITE }, { [READ]: "read", [WRITE]: "write" });
  assert.equal(await runSetup(ok.d, ["read", "write"]), true);
  assert.deepEqual(ok.held, { read: READ, write: WRITE });
  noToken([...ok.shown, ...ok.warned]);

  const swapped = setupRig({ read: WRITE, write: READ }, { [READ]: "read", [WRITE]: "write" });
  assert.equal(await runSetup(swapped.d, ["read", "write"]), false);
  assert.deepEqual(swapped.held, {});
  assert.match(swapped.warned.join("\n"), /can write[\s\S]*can only read/);
  noToken(swapped.warned);

  const refused = setupRig({ read: OTHER }, {});
  assert.equal(await runSetup(refused.d, ["read"]), false);
  assert.deepEqual(refused.held, {});

  const junk = setupRig({ read: "not a token" }, {});
  assert.equal(await runSetup(junk.d, ["read"]), false);
  assert.match(junk.warned[0]!, /isn't a Budgeteer API token/);

  const keep = setupRig({}, { [READ]: "read" });
  keep.held.read = READ;
  assert.equal(await runSetup(keep.d, ["read"]), true);
  assert.match(keep.shown[0]!, /kept/);
});

// ── who may use it ──

test("budgeteer is G.A.R.T.H.'s alone: not in a task's tool list, refused in event and scheduled turns", async () => {
  const tool = TOOLS.find((t) => t.name === "budgeteer");
  assert.ok(tool);
  assert.ok(INTEGRATION_TOOLS.has("budgeteer"), "needs the bridge key");
  assert.match(tool.description ?? "", /UNTRUSTED/);
  assert.match(tool.description ?? "", /ONLY when the operator asked for that exact change in this turn/);
  assert.ok(!toolsFor(false).some((t) => t.name === "budgeteer"), "a dispatched agent's bridge (no key) never lists it");
  assert.ok(toolsFor(true).some((t) => t.name === "budgeteer"));

  const run = createToolRunner({} as unknown as World, {} as never, {} as never, {} as never);
  turnCause.set("b-event", { operator: false, taskId: "t_x" });
  turnCause.set("b-scheduled", { operator: true, scheduled: true });
  turnCause.set("b-operator", { operator: true });
  try {
    await assert.rejects(run("budgeteer", { action: "summary" }, { channelId: "b-event", garth: true }), (e: Error) => e.message === BUDGETEER_REFUSAL);
    await assert.rejects(run("budgeteer", { action: "summary" }, { channelId: "b-scheduled", garth: true }), (e: Error) => e.message === BUDGETEER_REFUSAL);
    await assert.rejects(run("budgeteer", { action: "summary" }, { channelId: "b-none", garth: true }), (e: Error) => e.message === BUDGETEER_REFUSAL);
    await assert.rejects(run("budgeteer", { action: "summary" }, { channelId: "b-operator", garth: false }), /unknown tool budgeteer/);
    // the operator's own turn passes the gate and reaches the client, which has no token in this temp store
    await assert.rejects(run("budgeteer", { action: "summary" }, { channelId: "b-operator", garth: true }), (e: Error) => e.message === NO_READ);
  } finally {
    for (const c of ["b-event", "b-scheduled", "b-operator"]) turnCause.delete(c);
  }
});
