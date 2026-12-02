import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { MAX_PROMPT_CHARS, askHaiku, startSummaryService, summaryChildEnv, summaryModel, summaryModelFor } from "../src/bcl-summary.ts";

// bcl's Haiku summary service: OpenAI-style chat completions on loopback, one fake `claude` call per request.

interface Call {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin: string;
}

/** A fake spawn: records the call, then answers as `behave` says. */
function fake(behave: (c: { emit: (out: string, code: number, err?: string) => void; hang: () => void; call: Call }) => void) {
  const calls: Call[] = [];
  const spawn = (bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => {
    const p = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    const call: Call = { bin, args, env: opts.env, cwd: opts.cwd, stdin: "" };
    calls.push(call);
    p.stdin.on("data", (d: Buffer) => (call.stdin += d.toString()));
    p.stdin.on("end", () =>
      behave({
        call,
        hang: () => {},
        emit: (out, code, err = "") => {
          p.stdout.write(out);
          p.stderr.write(err);
          setImmediate(() => p.emit("close", code));
        },
      }),
    );
    return p as unknown as ChildProcess;
  };
  return { calls, spawn };
}

const dirtyEnv = () => ({
  PATH: "/usr/bin",
  CLAUDE_CODE_OAUTH_TOKEN: "plan-token",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:8790",
  ANTHROPIC_CUSTOM_HEADERS: "x-bcl-key: abc",
  BCL_RECALL_TOKEN: "r",
  BCL_SECRET: "s",
});

async function post(svc: { target: { url: string; key: string } }, body: unknown, key: string | null = svc.target.key) {
  const r = await fetch(svc.target.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as { choices?: { message: { content: string } }[]; error?: string } };
}
const chat = (user: string) => ({ model: "x", messages: [{ role: "system", content: "SYS" }, { role: "user", content: user }] });

test("success: the answer comes back as chat completions, Haiku with everything customised off", async (t) => {
  const f = fake((c) => c.emit("  - Decisions: gate F3 opened\n", 0));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv, bin: "claude-fake" });
  t.after(() => svc.close());
  assert.match(svc.target.url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
  assert.equal(svc.target.model, "claude-haiku-5-5");
  const r = await post(svc, chat("summarise this exchange"));
  assert.equal(r.status, 200);
  assert.equal(r.json.choices?.[0].message.content, "- Decisions: gate F3 opened");
  const c = f.calls[0];
  assert.equal(c.bin, "claude-fake");
  assert.equal(c.stdin, "summarise this exchange");
  const a = c.args;
  assert.equal(a[a.indexOf("--model") + 1], "claude-haiku-5-5");
  assert.equal(a[a.indexOf("--system-prompt") + 1], "SYS");
  for (const flag of ["-p", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) assert.ok(a.includes(flag), flag);
  assert.equal(a[a.indexOf("--tools") + 1], "", "no tools");
  assert.ok(!a.includes("--resume") && !a.includes("--continue"));
});

test("the child's environment has no bcl route, but keeps the plan login", async (t) => {
  const f = fake((c) => c.emit("ok summary", 0));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => svc.close());
  await post(svc, chat("x"));
  const env = f.calls[0].env;
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, undefined);
  assert.equal(env.BCL_RECALL_TOKEN, undefined);
  assert.equal(env.BCL_SECRET, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "plan-token");
  assert.equal(summaryChildEnv(dirtyEnv()).PATH, "/usr/bin");
});

test("a bad or missing key is a 401, and claude is never run", async (t) => {
  const f = fake((c) => c.emit("x", 0));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => svc.close());
  assert.equal((await post(svc, chat("x"), "wrong")).status, 401);
  assert.equal((await post(svc, chat("x"), null)).status, 401);
  assert.equal(f.calls.length, 0);
});

test("a nonzero exit is a 502 with a short message; a usage limit is named", async (t) => {
  let n = 0;
  const f = fake((c) => (n++ ? c.emit("", 1, "Claude usage limit reached") : c.emit("", 3, "boom")));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => svc.close());
  const a = await post(svc, chat("x"));
  assert.equal(a.status, 502);
  assert.equal(a.json.error, "claude failed (exit 3)");
  const b = await post(svc, chat("x"));
  assert.equal(b.status, 502);
  assert.match(b.json.error ?? "", /usage limit/);
});

test("an empty answer is an error, never a summary", async (t) => {
  const f = fake((c) => c.emit("  \n", 0));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => svc.close());
  assert.equal((await post(svc, chat("x"))).status, 502);
});

test("a call that never ends times out with a 504 and the child is killed", async (t) => {
  let killed = false;
  const spawn = () => {
    const p = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => ((killed = true), true) });
    return p as unknown as ChildProcess;
  };
  const svc = await startSummaryService({ spawn, env: dirtyEnv, timeoutMs: 80 });
  t.after(() => svc.close());
  const r = await post(svc, chat("x"));
  assert.equal(r.status, 504);
  assert.ok(killed);
});

test("an oversized prompt is refused with a 413 before claude runs", async (t) => {
  const f = fake((c) => c.emit("x", 0));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => svc.close());
  const r = await post(svc, chat("a".repeat(MAX_PROMPT_CHARS + 1)));
  assert.equal(r.status, 413);
  assert.equal(f.calls.length, 0);
  assert.equal((await post(svc, chat("a".repeat(100_000)))).status, 200, "a real fold chunk size passes");
});

test("bad requests: not JSON, no user message, wrong path", async (t) => {
  const f = fake((c) => c.emit("x", 0));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => svc.close());
  assert.equal((await post(svc, "{nope")).status, 400);
  assert.equal((await post(svc, { messages: [{ role: "system", content: "s" }] })).status, 400);
  const r = await fetch(svc.target.url.replace("/v1/chat/completions", "/other"), { method: "POST", headers: { authorization: `Bearer ${svc.target.key}` } });
  assert.equal(r.status, 404);
});

test("one request at a time, in order", async (t) => {
  let live = 0;
  let most = 0;
  const f = fake((c) => {
    live++;
    most = Math.max(most, live);
    setTimeout(() => {
      live--;
      c.emit("fine", 0);
    }, 30);
  });
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => svc.close());
  const rs = await Promise.all([post(svc, chat("1")), post(svc, chat("2")), post(svc, chat("3"))]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
  assert.equal(most, 1);
  assert.deepEqual(f.calls.map((c) => c.stdin), ["1", "2", "3"]);
});

test("the key is random per start and never logged; the model can be overridden by GARTH_BCL_SUMMARY_MODEL", async (t) => {
  const lines: string[] = [];
  const f = fake((c) => c.emit("", 1, "x"));
  const a = await startSummaryService({ spawn: f.spawn, env: dirtyEnv, log: (l) => lines.push(l) });
  const b = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => (a.close(), b.close()));
  assert.notEqual(a.target.key, b.target.key);
  await post(a, chat("x"));
  assert.ok(lines.length && !lines.some((l) => l.includes(a.target.key)));
  assert.equal(summaryModel({ GARTH_BCL_SUMMARY_MODEL: "claude-sonnet-5-5" }), "claude-sonnet-5-5");
  assert.equal(summaryModel({ GARTH_BCL_SUMMARY_MODEL: "bad model; rm" }), "claude-haiku-5-5");
  assert.equal(summaryModel({}), "claude-haiku-5-5");
});

test("askHaiku reports a spawn that throws", async () => {
  await assert.rejects(
    askHaiku("s", "p", { spawn: () => { throw new Error("ENOENT"); }, env: dirtyEnv }),
    /could not start claude/,
  );
});

test("families: the Claude path is the default URL, openai has no model until one is set, and then its own path", async (t) => {
  const f = fake((c) => c.emit("notes", 0));
  const none = await startSummaryService({ spawn: f.spawn, env: dirtyEnv });
  t.after(() => none.close());
  assert.deepEqual(Object.keys(none.targets), ["anthropic"], "no Codex model set: only the Claude family is handed to bcl");
  const url = none.target.url.replace("/v1/chat", "/openai/v1/chat");
  const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${none.target.key}`, "content-type": "application/json" }, body: JSON.stringify(chat("x")) });
  assert.equal(r.status, 503);
  assert.equal(f.calls.length, 0);
});

test("codex family: codex exec read-only and ephemeral, the text on stdin, its own model, never bcl", async (t) => {
  const f = fake((c) => c.emit("- Decisions: x", 0));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv, models: { openai: "luna-test" }, codexBin: "codex-fake" });
  t.after(() => svc.close());
  assert.deepEqual(Object.keys(svc.targets).sort(), ["anthropic", "openai"]);
  assert.match(svc.targets.openai!.url, /\/openai\/v1\/chat\/completions$/);
  assert.equal(svc.targets.openai!.model, "luna-test");
  assert.equal(svc.targets.openai!.key, svc.targets.anthropic!.key);
  const r = await post({ target: svc.targets.openai! }, chat("the exchange"));
  assert.equal(r.status, 200);
  assert.equal(r.json.choices?.[0].message.content, "- Decisions: x");
  const c = f.calls[0];
  assert.equal(c.bin, "codex-fake");
  assert.deepEqual(c.args.slice(0, 2), ["exec", "--model"]);
  assert.equal(c.args[c.args.indexOf("--model") + 1], "luna-test");
  assert.equal(c.args[c.args.indexOf("--sandbox") + 1], "read-only");
  assert.ok(c.args.includes("--ephemeral") && c.args.includes("--skip-git-repo-check"));
  assert.match(c.stdin, /^SYS[\s\S]*the exchange$/);
  assert.equal(c.env.OPENAI_BASE_URL, undefined);
  assert.equal(c.env.BCL_SECRET, undefined);
  // and a Claude request still goes to claude, with its own model
  await post(svc, chat("again"));
  assert.equal(f.calls[1].bin, "claude");
});

test("codex family: failures are 5xx with a short message, no fallback to Claude", async (t) => {
  const f = fake((c) => c.emit("", 1, "You have hit your usage limit"));
  const svc = await startSummaryService({ spawn: f.spawn, env: dirtyEnv, models: { openai: "m" } });
  t.after(() => svc.close());
  const r = await post({ target: svc.targets.openai! }, chat("x"));
  assert.equal(r.status, 502);
  assert.equal(r.json.error, "codex failed (usage limit)");
  assert.equal(f.calls.length, 1, "no second try on another model");
  assert.equal(f.calls[0].bin, "codex");
});

test("the table: env overrides per family, a bad id falls back to the default", () => {
  assert.equal(summaryModelFor("openai", {}), "");
  assert.equal(summaryModelFor("openai", { GARTH_BCL_SUMMARY_MODEL_CODEX: "luna" }), "luna");
  assert.equal(summaryModelFor("openai", { GARTH_BCL_SUMMARY_MODEL_CODEX: "a b;c" }), "");
  assert.equal(summaryModelFor("anthropic", {}), "claude-haiku-5-5");
});
