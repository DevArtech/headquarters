// bclShare (docs/brains.md): every brain gets the channel's shared context and bcl abilities. The context pack, the fold
// store's channel view, Codex's launch on HQ's own provider, the API brain's bcl_recall, the setting, and a channel moved
// Claude Code -> Codex -> Claude Code against stand-ins for both binaries. Synthetic data only; nothing real is started.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { GarthMessage } from "@hq/protocol";
import { bclAnthropicOptions, configureBcl, HQ_CODEX_PROVIDER, type BclLink } from "../src/bcl.ts";
import { FoldCache, contextPack, packBudget, packStats, readChannelFolds } from "../src/brain-pack.ts";
import { codexArgs, codexLaunch, codexRecallServer } from "../src/garth-codex.ts";
import { bclRecall } from "../src/garth.ts";
import { updateSettings } from "../src/settings.ts";
import type { World } from "../src/world.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-brain-share-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const msg = (i: number, role: GarthMessage["role"], text: string, ts = 1_000 + i): GarthMessage => ({ id: `m${i}`, ts, role, text });

/** A fold store with bcl's own schema (tools/bcl/src/store.rs), filled with synthetic rows. */
function foldStore(file: string, rows: Array<{ session: string; no: number; call: string; stub: string; created?: number }>) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE folds (session TEXT NOT NULL, fold_no INTEGER NOT NULL, conv TEXT NOT NULL, call_id TEXT NOT NULL, hash BLOB NOT NULL, turn INTEGER NOT NULL, stub TEXT NOT NULL, original TEXT, bytes INTEGER NOT NULL, created INTEGER NOT NULL, used INTEGER, PRIMARY KEY (session, fold_no))",
  );
  const ins = db.prepare("INSERT INTO folds VALUES (?, ?, ?, ?, ?, 0, ?, 'original', 8, ?, 0)");
  for (const r of rows) ins.run(r.session, r.no, `${r.session}/abc`, r.call, Buffer.from([r.no]), r.stub, r.created ?? 5_000);
  db.close();
}

const fold = (no: number, summary: string) =>
  `[bcl fold F${no}: turns 2-9 of this conversation (about 60K tokens), folded by bcl on 2026-12-01; summary by the local model]\n${summary}\n[To read the original turns, call bcl_recall with id "F${no}" (add a query to get only the passages that match).]`;

test("the fold store's channel view: only this channel's folds, oldest first, index folds and elided tool output left out", () => {
  const db = path.join(dir, "view.db");
  foldStore(db, [
    { session: "general", no: 3, call: "bcl-fold:2-9", stub: fold(3, "older work") },
    { session: "general", no: 1, call: "toolu_1", stub: "[bcl: elided 9000 bytes · recall id F1/t4]" },
    { session: "general", no: 9, call: "bcl-fold:10-20", stub: fold(9, "newer work") },
    { session: "general", no: 12, call: "bcl-fold:1-20", stub: "[bcl fold F12: turns 1-20 of this conversation (about 1K tokens), folded by bcl on x; an index of 2 earlier folds]\n..." },
    { session: "car", no: 4, call: "bcl-fold:2-9", stub: fold(4, "the car's") },
  ]);
  const got = readChannelFolds(db, "general");
  assert.deepEqual(got.map((f) => f.no), [3, 9]);
  assert.ok(got[0].text.includes("older work"));
  assert.deepEqual(readChannelFolds(db, "nobody"), []);
  const missing = path.join(dir, "none.db");
  assert.deepEqual(readChannelFolds(missing, "general"), []);
  assert.equal(fs.existsSync(missing), false, "never creates a store");
  assert.deepEqual(readChannelFolds(path.join(dir, "view.db-not-sqlite"), "general"), []);
});

test("the context pack: folds, then the recent turns word for word, newest kept first within the budget", () => {
  const transcript = [msg(1, "user", "first question"), msg(2, "garth", "first answer"), msg(3, "system", "Memory compaction done."), msg(4, "user", "second question"), msg(5, "garth", "second answer")];
  assert.equal(contextPack({ from: "claude-code", to: "codex", transcript: [], folds: [], budgetTokens: 10_000, recall: true }), "", "nothing to give");
  const p = contextPack({ from: "claude-code", to: "codex", transcript, folds: [{ no: 3, created: 5_000, text: fold(3, "SUMMARY-A") }], budgetTokens: 10_000, recall: true, stamp: (ts) => `t${ts}` });
  assert.match(p, /^\[context\] The operator moved this channel from the Claude Code harness to you on Codex/);
  assert.ok(p.indexOf("SUMMARY-A") < p.indexOf("first question"), "older history first");
  assert.ok(p.includes("[t1001] operator: first question") && p.includes("[t1005] you: second answer"));
  assert.ok(!p.includes("Memory compaction"), "HQ's own lines stay out");
  assert.ok(p.includes('call bcl_recall with id "F3"') && p.includes("call bcl_recall with its id"));
  assert.ok(p.trimEnd().endsWith("[end context]"));
  // no bcl_recall: no line telling it to call one
  const noRecall = contextPack({ from: "claude-code", to: "cursor", transcript, folds: [{ no: 3, created: 5_000, text: fold(3, "SUMMARY-A") }], budgetTokens: 10_000, recall: false });
  assert.ok(noRecall.includes("SUMMARY-A") && !noRecall.includes("bcl_recall"));
});

test("the context pack keeps within its budget: the newest turns and folds stay, the rest are named", () => {
  const transcript = Array.from({ length: 400 }, (_, i) => msg(i, i % 2 ? "garth" : "user", `message number ${i} ${"x".repeat(200)}`));
  const folds = Array.from({ length: 40 }, (_, i) => ({ no: i + 1, created: 5_000, text: fold(i + 1, `summary ${i + 1} ${"y".repeat(400)}`) }));
  const p = contextPack({ from: "codex", to: "claude-code", transcript, folds, budgetTokens: 6_000, recall: true });
  assert.ok(p.length <= 6_000 * 3.5, `${p.length} characters`);
  assert.ok(p.includes("message number 399") && !p.includes("message number 0 "), "newest kept");
  assert.ok(p.includes("summary 40 ") && !p.includes("summary 1 "), "newest folds kept");
  assert.match(p, /older folds not shown: F1 to F\d+; bcl_recall reads them/);
  assert.match(p, /earlier messages not shown; search_channels and read_channel find them/);
  // one huge message can't take everything
  const huge = contextPack({ from: "codex", to: "claude-code", transcript: [msg(1, "user", "z".repeat(100_000)), msg(2, "garth", "after")], folds: [], budgetTokens: 50_000, recall: false });
  assert.ok(huge.length < 12_000 && huge.includes("after"));
});

test("the operator's messages sent after the switch was asked for stay out: they reach the new brain as turns", () => {
  const transcript = [msg(1, "user", "before the switch", 100), msg(2, "garth", "the old brain's last words", 250), msg(3, "user", "after the switch", 300)];
  const p = contextPack({ from: "claude-code", to: "codex", transcript, folds: [], budgetTokens: 10_000, recall: false, until: 200 });
  assert.ok(p.includes("before the switch") && p.includes("the old brain's last words") && !p.includes("after the switch"));
});

test("a brain coming back to its own session gets only what came after it left", () => {
  const transcript = [msg(1, "user", "before", 100), msg(2, "garth", "old answer", 200), msg(3, "user", "while away", 400), msg(4, "garth", "codex answer", 500)];
  const folds = [{ no: 1, created: 150, text: fold(1, "OLD-FOLD") }, { no: 2, created: 450, text: fold(2, "NEW-FOLD") }];
  const p = contextPack({ from: "codex", to: "claude-code", transcript, folds, budgetTokens: 10_000, recall: true, since: 300 });
  assert.match(p, /moved this channel back to you on Claude Code, from the Codex harness/);
  assert.ok(p.includes("while away") && p.includes("codex answer") && p.includes("NEW-FOLD"));
  assert.ok(!p.includes("before") && !p.includes("old answer") && !p.includes("OLD-FOLD"));
});

test("pack budgets: 12K by default so the first request stays small, at most 200K, less for the API brain and the local model", () => {
  assert.equal(packBudget("claude-code", {}), 12_000);
  assert.equal(packBudget("codex", {}), 12_000);
  assert.equal(packBudget("claude-code", { GARTH_BRAIN_PACK_TOKENS: "900000" }), 200_000);
  assert.equal(packBudget("claude-code", { GARTH_BRAIN_PACK_TOKENS: "50000" }), 50_000);
  assert.equal(packBudget("api", {}), 8_000);
  assert.equal(packBudget("local", { GARTH_BRAIN_PACK_TOKENS: "50000" }), 6_000);
  assert.equal(packBudget("codex", { GARTH_BRAIN_PACK_TOKENS: "nonsense" }), 12_000);
});

test("the fold cache: never read until refreshed in the background, kept on disk, and the store read again only when it changed", async () => {
  const root = fs.mkdtempSync(path.join(dir, "cache-"));
  const db = path.join(root, "folds.db");
  foldStore(db, [{ session: "general", no: 3, call: "bcl-fold:2-9", stub: fold(3, "CACHED") }]);
  const cacheDir = path.join(root, "brain-pack");
  const before = packStats.storeReads;
  const a = new FoldCache(() => db, () => cacheDir);
  assert.equal(a.get("general"), undefined, "not ready: nothing is read on a caller's path");
  assert.equal(packStats.storeReads, before);
  a.refresh("general");
  a.refresh("general"); // coalesced
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(packStats.storeReads, before + 1);
  assert.ok(a.get("general")![0].text.includes("CACHED"));
  a.refresh("general");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(packStats.storeReads, before + 1, "the store hasn't changed: not read again");
  assert.equal(fs.statSync(path.join(cacheDir, "general.json")).mode & 0o777, 0o600);
  // after a restart: the file, not the store
  const b = new FoldCache(() => db, () => cacheDir);
  assert.ok(b.get("general")![0].text.includes("CACHED"));
  assert.equal(packStats.storeReads, before + 1);
  assert.deepEqual(new FoldCache(() => "", () => undefined).get("x"), [], "no bcl here: ready, and empty");
});

// ---- Codex: HQ's own provider ----

const BASE = "http://127.0.0.1:8790";
const link = (base: string | undefined, elide = true): BclLink => ({
  ready: async () => {},
  base: () => base,
  elide: (s) => (elide && base ? { key: `key-for-${s}`, mcpUrl: `${base}/__bcl/mcp` } : undefined),
});
const codexHome = (mode?: string, config?: string) => {
  const h = fs.mkdtempSync(path.join(dir, "codex-home-"));
  if (mode) fs.writeFileSync(path.join(h, "auth.json"), JSON.stringify({ auth_mode: mode, tokens: { access_token: "secret" } }));
  if (config) fs.writeFileSync(path.join(h, "config.toml"), config);
  return h;
};

test("Codex with bclShare off, or a thread on the built-in provider: the arguments it always had", () => {
  const home = codexHome("chatgpt");
  const opts = { bcl: () => link(BASE), channelId: "general" };
  const off = codexLaunch({ ...opts, share: () => false }, undefined, home, { PATH: "/bin" });
  assert.deepEqual(off.args, codexArgs(opts, home));
  assert.equal(off.provider, "openai");
  assert.deepEqual(off.env, { PATH: "/bin", HQ_CHANNEL: "general" }, "no key; the channel's name for its shell, as Claude Code has it");
  assert.equal(off.recall, undefined);
  // share on, but the thread to resume was made on the built-in provider: still the built-in, and bcl_recall too
  const old = codexLaunch({ ...opts, share: () => true }, "openai", home, { PATH: "/bin" });
  assert.deepEqual(old.args, codexArgs(opts, home));
  assert.equal(old.provider, "openai");
  assert.equal(old.env.BCL_RECALL_TOKEN, "key-for-general");
  assert.equal(old.recall?.mcpUrl, `${BASE}/__bcl/mcp`);
});

test("Codex with bclShare on: a new thread on HQ's provider, through bcl over HTTPS with the key in its environment only", () => {
  const home = codexHome("chatgpt");
  const l = codexLaunch({ bcl: () => link(BASE), channelId: "general", share: () => true }, undefined, home, { PATH: "/bin" });
  assert.equal(l.provider, HQ_CODEX_PROVIDER);
  const args = l.args.join(" ");
  assert.ok(args.includes(`model_provider="${HQ_CODEX_PROVIDER}"`));
  assert.ok(args.includes(`base_url="${BASE}/chatgpt@general"`));
  assert.ok(args.includes("supports_websockets=false") && args.includes("requires_openai_auth=true") && args.includes('wire_api="responses"'));
  assert.ok(args.includes('env_http_headers={"x-bcl-key"="BCL_RECALL_TOKEN"}'));
  assert.ok(!args.includes("key-for-general"), "the key is never an argument");
  assert.equal(l.env.BCL_RECALL_TOKEN, "key-for-general");
  assert.deepEqual(codexRecallServer(l.recall!, "general"), { url: `${BASE}/__bcl/mcp`, bearer_token_env_var: "BCL_RECALL_TOKEN", http_headers: { "x-bcl-session": "general" }, default_tools_approval_mode: "approve", tool_timeout_sec: 120 });
  // API-key sign-in: the openai route
  assert.ok(codexLaunch({ bcl: () => link(BASE), channelId: "c", share: () => true }, undefined, codexHome("apikey"), {}).args.join(" ").includes(`base_url="${BASE}/openai@c"`));
});

test("Codex on HQ's provider with bcl down, elision off or bclShare off later: still HQ's provider, so its thread resumes", () => {
  const home = codexHome("chatgpt");
  const down = codexLaunch({ bcl: () => link(undefined), channelId: "general", share: () => true }, undefined, home, {});
  assert.equal(down.provider, HQ_CODEX_PROVIDER);
  assert.ok(down.args.join(" ").includes('base_url="https://chatgpt.com/backend-api/codex"') && down.args.join(" ").includes("supports_websockets=true"));
  assert.equal(down.env.BCL_RECALL_TOKEN, undefined);
  const noElide = codexLaunch({ bcl: () => link(BASE, false), channelId: "general", share: () => true }, undefined, home, {});
  assert.ok(!noElide.args.join(" ").includes("env_http_headers") && noElide.recall === undefined);
  const later = codexLaunch({ bcl: () => link(BASE), channelId: "general", share: () => false }, HQ_CODEX_PROVIDER, home, {});
  assert.equal(later.provider, HQ_CODEX_PROVIDER, "a thread stays on its provider");
  assert.ok(later.recall, "its requests carry the key, so bcl_recall comes with it");
  assert.equal(codexLaunch({ share: () => true, channelId: "g" }, undefined, home, {}).provider, HQ_CODEX_PROVIDER, "bcl setting off: direct, on HQ's provider");
});

test("Codex not signed in the way we know, or with a provider of its own: the built-in, as before", () => {
  for (const home of [codexHome(), codexHome("chatgpt", 'model_provider = "ollama"\n'), codexHome("weird")]) {
    const l = codexLaunch({ bcl: () => link(BASE), channelId: "general", share: () => true }, undefined, home, {});
    assert.equal(l.provider, "openai");
    assert.ok(!l.args.join(" ").includes(HQ_CODEX_PROVIDER));
  }
});

// ---- the API brain ----

test("the API brain: the channel's key on its requests, and bcl_recall run against bcl's MCP endpoint", async () => {
  assert.deepEqual(bclAnthropicOptions(BASE, "general", {}, "k1"), { baseURL: `${BASE}/anthropic`, defaultHeaders: { "x-bcl-session": "general", "x-bcl-key": "k1" } });
  assert.deepEqual(bclAnthropicOptions(BASE, "general", {}), { baseURL: `${BASE}/anthropic`, defaultHeaders: { "x-bcl-session": "general" } });
  const seen: { url: string; init: RequestInit }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "[bcl_recall F3/t9]\nline" }, { type: "image", data: "aGk=", mimeType: "image/png" }], isError: false } }));
  }) as unknown as typeof fetch;
  const r = await bclRecall({ key: "k1", mcpUrl: `${BASE}/__bcl/mcp` }, "general", { id: "F3/t9", query: "x" }, fake);
  assert.equal(r.isError, false);
  assert.deepEqual(r.content, [{ type: "text", text: "[bcl_recall F3/t9]\nline" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } }]);
  const h = seen[0].init.headers as Record<string, string>;
  assert.equal(seen[0].url, `${BASE}/__bcl/mcp`);
  assert.equal(h.authorization, "Bearer k1");
  assert.equal(h["x-bcl-session"], "general");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)).params, { name: "bcl_recall", arguments: { id: "F3/t9", query: "x" } });
  const refused = await bclRecall({ key: "k", mcpUrl: "x" }, "g", { id: "F1" }, (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { message: "bcl: this session's key is needed" } }), { status: 403 })) as unknown as typeof fetch);
  assert.deepEqual(refused, { content: "error: bcl: this session's key is needed", isError: true });
  const down = await bclRecall({ key: "k", mcpUrl: "x" }, "g", { id: "F1" }, (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch);
  assert.equal(down.isError, true);
});

test("the bclShare setting: on by default, off stored as false, true or null back to the default, anything else refused", async () => {
  const world = { settings: { startupChannel: "last", voiceOn: true }, brains: ["claude-code"], channels: new Map(), changed() {}, brainOf: () => ({ kind: "claude-code" }) } as unknown as World;
  assert.equal(world.settings.bclShare, undefined);
  await updateSettings(world, { bclShare: false });
  assert.equal(world.settings.bclShare, false);
  await updateSettings(world, { bclShare: true });
  assert.equal("bclShare" in world.settings, false, "on is the default, so nothing is stored");
  await updateSettings(world, { bclShare: false });
  await updateSettings(world, { bclShare: null });
  assert.equal("bclShare" in world.settings, false);
  await assert.rejects(updateSettings(world, { bclShare: "yes" as never }), /bclShare must be true or false/);
});

// ---- a channel moved between brains, against stand-ins for both binaries ----

const STANDIN_CLAUDE = (log: string) => `#!${process.execPath}
// Claude Code's stream-json, as G.A.R.T.H. uses it: records its arguments and each message it is given
const fs = require("node:fs");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), ts: Date.now() }) + "\\n");
let n = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.type === "control_request") return out({ type: "control_response", response: { subtype: "success", request_id: m.request_id } });
  const text = typeof m.message.content === "string" ? m.message.content : m.message.content.map((b) => b.text).join("");
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ text }) + "\\n");
  out({ type: "system", subtype: "init", session_id: "claude-session-1" });
  out({ type: "assistant", message: { content: [{ type: "text", text: "claude says " + (++n) }] } });
  out({ type: "result", subtype: "success" });
});
`;

const STANDIN_CODEX = (log: string) => `#!${process.execPath}
// codex app-server's JSON-RPC, as G.A.R.T.H. uses it: records its arguments, environment keys and requests
const fs = require("node:fs");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rec = (o) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(o) + "\\n");
rec({ ts: Date.now(), argv: process.argv.slice(2), recallToken: process.env.BCL_RECALL_TOKEN ?? null, channel: process.env.HQ_CHANNEL ?? null });
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method && m.method !== "initialized") rec({ method: m.method, params: m.params });
  if (m.method === "initialize") return out({ id: m.id, result: {} });
  if (m.method === "config/read") return out({ id: m.id, result: { config: { mcp_servers: {} } } });
  if (m.method === "thread/start") return out({ id: m.id, result: { thread: { id: "codex-thread-new" } } });
  if (m.method === "thread/resume") return out({ id: m.id, result: { thread: { id: m.params.threadId } } });
  if (m.method === "turn/start") {
    out({ id: m.id, result: { turn: { id: "turn-1" } } });
    const threadId = m.params.threadId;
    out({ method: "item/completed", params: { threadId, item: { type: "agentMessage", text: "codex says hi" } } });
    return out({ method: "turn/completed", params: { threadId, turn: { status: "completed" } } });
  }
});
`;

test("a channel moved Claude Code -> Codex -> Claude Code keeps one history: the pack in, a fresh Codex thread on HQ's provider, only the gap on the way back", async () => {
  const root = fs.mkdtempSync(path.join(dir, "garth-"));
  const claudeLog = path.join(root, "claude.jsonl");
  const codexLog = path.join(root, "codex.jsonl");
  const claudeBin = path.join(root, "claude");
  const codexBin = path.join(root, "codex");
  fs.writeFileSync(claudeBin, STANDIN_CLAUDE(claudeLog), { mode: 0o755 });
  fs.writeFileSync(codexBin, STANDIN_CODEX(codexLog), { mode: 0o755 });
  const home = codexHome("chatgpt");
  const oldEnv = { ...process.env };
  Object.assign(process.env, { GARTH_CLAUDE_BIN: claudeBin, GARTH_CODEX_BIN: codexBin, GARTH_BRAIN: "claude-code", GARTH_LOCAL: "0", HQ_SECRETS_DIR: path.join(root, "secrets"), CODEX_HOME: home });
  delete process.env.GARTH_CODEX_ARGS;
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "bcl"), { recursive: true });
  configureBcl(root, dataDir, false); // the fold store's place; bcl itself stays off
  const { World } = await import("../src/world.ts");
  const { Garth } = await import("../src/garth.ts");
  const world = new World(dataDir);
  const garth = new Garth(world, {} as never, {} as never, { repoRoot: root, hqApi: "http://127.0.0.1:1", hqToken: "test", supervised: false });
  const ch = world.createChannel("share test");
  const lines = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const replies = () => ch.transcript.filter((m) => m.role === "garth").length;
  const until = async (n: number) => {
    for (let i = 0; i < 200 && replies() < n; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(replies(), n, `reply ${n}`);
  };
  try {
    await garth.ready;
    garth.handleUser(ch.id, "hello one");
    await until(1);
    foldStore(path.join(dataDir, "bcl", "folds.db"), [{ session: ch.id, no: 7, call: "bcl-fold:2-9", stub: fold(7, "SUMMARY-OF-OLD-WORK"), created: Date.now() }]);
    garth.folds.refresh(ch.id); // as after the turn in which bcl made the fold
    await new Promise((r) => setTimeout(r, 30));
    ch.codexThread = "codex-thread-legacy"; // made before bclShare, on Codex's built-in provider

    await garth.setBrain(ch.id, "codex");
    garth.handleUser(ch.id, "hello two");
    await until(2);
    const codex = lines(codexLog);
    const turn = codex.find((l) => l.method === "turn/start");
    const said = turn.params.input[0].text as string;
    assert.match(said, /moved this channel from the Claude Code harness to you on Codex/);
    for (const s of ["SUMMARY-OF-OLD-WORK", "operator: hello one", "you: claude says 1"]) assert.ok(said.includes(s), s);
    assert.ok(said.indexOf("[end context]") < said.indexOf("hello two") && /\[Local time: /.test(said), "the operator's words, stamped, after the pack");
    assert.ok(!said.includes("bcl_recall"), "no bcl_recall while bcl is off");
    assert.ok(codex.some((l) => l.method === "thread/start") && !codex.some((l) => l.method === "thread/resume"), "a fresh thread, not the legacy one");
    assert.ok(codex[0].argv.join(" ").includes(`model_provider="${HQ_CODEX_PROVIDER}"`), "on HQ's provider");
    assert.equal(codex[0].channel, ch.id, "its shell knows the channel");
    assert.equal(ch.codexThread, "codex-thread-new");
    assert.equal(ch.codexProvider, HQ_CODEX_PROVIDER);

    await garth.setBrain(ch.id, "claude-code");
    garth.handleUser(ch.id, "hello three");
    await until(3);
    const claude = lines(claudeLog);
    const back = claude.at(-1).text as string;
    assert.ok(claude.filter((l) => l.argv).at(-1).argv.includes("--resume"), "its own session resumes");
    assert.match(back, /moved this channel back to you on Claude Code, from the Codex harness/);
    assert.ok(back.includes("operator: hello two") && back.includes("you: codex says hi"), back);
    assert.ok(!back.includes("hello one"), "what it already has isn't repeated");

    // bclShare off: the old recap, and Codex resumes its thread on the provider it was made on
    world.settings.bclShare = false;
    await garth.setBrain(ch.id, "codex");
    garth.handleUser(ch.id, "hello four");
    await until(4);
    const again = lines(codexLog);
    const last = again.filter((l) => l.method === "turn/start").at(-1).params.input[0].text as string;
    assert.match(last, /^\[context\] The operator just moved this channel from the Claude Code harness to you on Codex/);
    assert.ok(!last.includes("SUMMARY-OF-OLD-WORK"));
    assert.equal(again.filter((l) => l.method === "thread/resume").at(-1)?.params.threadId, "codex-thread-new");
    assert.ok(again.filter((l) => l.argv).at(-1).argv.join(" ").includes(`model_provider="${HQ_CODEX_PROVIDER}"`), "its thread stays on HQ's provider");
  } finally {
    garth.forget(ch.id);
    world.flush();
    process.env = oldEnv;
  }
});

/** A Garth with stand-ins for both binaries, in a temp data dir, with one throwaway channel. */
async function standinGarth(name: string) {
  const root = fs.mkdtempSync(path.join(dir, `${name}-`));
  const claudeLog = path.join(root, "claude.jsonl");
  const codexLog = path.join(root, "codex.jsonl");
  fs.writeFileSync(path.join(root, "claude"), STANDIN_CLAUDE(claudeLog), { mode: 0o755 });
  fs.writeFileSync(path.join(root, "codex"), STANDIN_CODEX(codexLog), { mode: 0o755 });
  const oldEnv = { ...process.env };
  Object.assign(process.env, { GARTH_CLAUDE_BIN: path.join(root, "claude"), GARTH_CODEX_BIN: path.join(root, "codex"), GARTH_BRAIN: "claude-code", GARTH_LOCAL: "0", HQ_SECRETS_DIR: path.join(root, "secrets"), CODEX_HOME: codexHome("chatgpt") });
  delete process.env.GARTH_CODEX_ARGS;
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "bcl"), { recursive: true });
  configureBcl(root, dataDir, false);
  const { World } = await import("../src/world.ts");
  const { Garth } = await import("../src/garth.ts");
  const world = new World(dataDir);
  const garth = new Garth(world, {} as never, {} as never, { repoRoot: root, hqApi: "http://127.0.0.1:1", hqToken: "test", supervised: false });
  const ch = world.createChannel(name);
  const lines = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const replies = () => ch.transcript.filter((m) => m.role === "garth" && !m.id.startsWith("s")).length; // synthetic history aside
  const ask = async (text: string) => {
    const n = replies();
    garth.handleUser(ch.id, text);
    for (let i = 0; i < 400 && replies() <= n; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(replies() > n, `a reply to "${text}": ${JSON.stringify(ch.transcript.slice(-3).map((m) => [m.role, m.text.slice(0, 120)]))}`);
  };
  await garth.ready;
  const done = () => {
    garth.forget(ch.id);
    world.flush();
    process.env = oldEnv;
  };
  return { garth, world, ch, dataDir, claudeLog, codexLog, lines, ask, done };
}

test("a pack that isn't ready never holds up the swap: the short recap now, the pack with the next turn", async () => {
  const g = await standinGarth("late");
  const refresh = g.garth.folds.refresh.bind(g.garth.folds);
  try {
    g.garth.folds.refresh = () => {}; // as if the background read hadn't run yet
    await g.ask("hello one");
    foldStore(path.join(g.dataDir, "bcl", "folds.db"), [{ session: g.ch.id, no: 2, call: "bcl-fold:2-9", stub: fold(2, "LATE-SUMMARY"), created: Date.now() }]);
    await g.garth.setBrain(g.ch.id, "codex");
    await g.ask("hello two");
    const first = g.lines(g.codexLog).filter((l) => l.method === "turn/start").at(-1).params.input[0].text as string;
    assert.match(first, /^\[context\] The operator just moved this channel from the Claude Code harness to you on Codex/, "today's recap");
    assert.ok(!first.includes("LATE-SUMMARY"));
    g.garth.folds.refresh = refresh;
    refresh(g.ch.id);
    await new Promise((r) => setTimeout(r, 30));
    await g.ask("hello three");
    const second = g.lines(g.codexLog).filter((l) => l.method === "turn/start").at(-1).params.input[0].text as string;
    assert.match(second, /was not ready when it moved to you/);
    assert.ok(second.includes("LATE-SUMMARY") && second.includes("operator: hello one"));
    assert.ok(!second.includes("hello two") || second.indexOf("hello two") > second.indexOf("[end context]"), "what came after the move isn't repeated");
    assert.ok(second.trimEnd().endsWith("hello three") || /hello three[\s\S]*\[Local time:/.test(second));
    await g.ask("hello four");
    const third = g.lines(g.codexLog).filter((l) => l.method === "turn/start").at(-1).params.input[0].text as string;
    assert.ok(!third.includes("[context]"), "given once");
  } finally {
    g.done();
  }
});

test("latency guard: with bclShare the swap reads no store, starts no extra process and adds under 50 ms (p50 of 5 each way)", async () => {
  const g = await standinGarth("latency");
  try {
    // a long channel (synthetic) and a slow store: if the swap read it, the swap would take 100 ms longer
    for (let i = 0; i < 2000; i++) g.ch.transcript.push({ id: `s${i}`, ts: Date.now() - 3_600_000 + i * 100, role: i % 2 ? "garth" : "user", text: `synthetic ${i} ${"words ".repeat(40)}` });
    foldStore(path.join(g.dataDir, "bcl", "folds.db"), Array.from({ length: 30 }, (_, i) => ({ session: g.ch.id, no: i + 1, call: `bcl-fold:${i}`, stub: fold(i + 1, `summary ${i} ${"z".repeat(3000)}`), created: Date.now() })));
    const reads: number[] = [];
    g.garth.folds.reader = (db, id) => {
      reads.push(Date.now());
      const end = Date.now() + 100;
      while (Date.now() < end); // a blocking read, as a slow store would be
      return readChannelFolds(db, id);
    };
    await g.ask("warm up");
    await new Promise((r) => setTimeout(r, 150)); // the background refresh after that turn
    const launches = () => g.lines(g.claudeLog).filter((l) => l.argv).length + g.lines(g.codexLog).filter((l) => l.argv).length;
    const spawnAfter = (t: number) => Math.min(...[...g.lines(g.claudeLog), ...g.lines(g.codexLog)].filter((l) => l.argv && l.ts >= t).map((l) => l.ts));
    const times: Record<"on" | "off", number[]> = { on: [], off: [] };
    let swaps = 0;
    const before = launches();
    for (let r = 0; r < 5; r++) {
      for (const mode of ["off", "on"] as const) {
        if (mode === "off") g.world.settings.bclShare = false;
        else delete g.world.settings.bclShare;
        for (const to of ["codex", "claude-code"] as const) {
          await new Promise((res) => setTimeout(res, 150)); // let the last turn's refresh finish first
          const t0 = Date.now();
          await g.garth.setBrain(g.ch.id, to);
          await g.ask(`ping ${r} ${mode} ${to}`);
          swaps++;
          const spawned = spawnAfter(t0);
          times[mode].push(spawned - t0);
          if (mode === "on") assert.ok(!reads.some((x) => x >= t0 && x <= spawned), "bcl's store was read on the swap path");
        }
      }
    }
    assert.equal(launches() - before, swaps, "one brain process per swap and nothing else: no model call, no summariser");
    const p50 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const added = p50(times.on) - p50(times.off);
    console.log(`swap to spawn, p50: off ${p50(times.off)} ms, on ${p50(times.on)} ms (added ${added} ms)`);
    assert.ok(added < 50, `bclShare added ${added} ms to the swap`);
    const last = g.lines(g.codexLog).filter((l) => l.method === "turn/start").at(-1).params.input[0].text as string;
    assert.match(last, /\[context\] The operator moved this channel/, "and the pack did reach the new brain");
    assert.ok(last.length < 12_000 * 3.5 + 2_000, `the first request stays small (${last.length} characters)`);
  } finally {
    g.done();
  }
});
