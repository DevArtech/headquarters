import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { cleanEnv } from "@hq/outpost";
import type { BclSummariser, BclSummariserTargets } from "./bcl.js";

/**
 * The summary service for bcl's phase 3 folds: a loopback HTTP server speaking the OpenAI-style
 * POST /v1/chat/completions that bcl already uses, answered by one call of the cheap "efficient" model of the brain
 * family the conversation belongs to (SUMMARY_BACKENDS, the one table).
 *
 * bcl sees only the routes anthropic, openai and chatgpt, so there are two families: `anthropic` (Claude Code, the API
 * brain), written by Claude Haiku through `claude -p`, and `openai` (Codex), written through `codex exec`. bcl picks the
 * target by the format a conversation arrived in; each family has its own URL path here. Cursor and Antigravity
 * brains never go through bcl, so nothing of theirs is ever summarised here.
 *
 * Never the local model or the Spark. Every call is on HQ's own long-lived login, with the child's customizations off
 * so the summary prompt is the only context, no session file written, in the temp directory, and an environment with
 * no bcl variables and no base URL: the child must not go through bcl itself, or its summary request would be folded
 * in turn.
 *
 * Any failure (usage limit, timeout, bad exit, empty answer, too big a prompt) is an HTTP 5xx or 413 with a short
 * message; bcl then marks that summary failed and retries later. There is no other model to fall back to.
 */

export type SummaryFamily = "anthropic" | "openai";

interface Backend {
  /** the brain kind it writes for */
  kind: string;
  /** the model when its env var is unset; "" = this family has no summariser until the env var names one */
  defaultModel: string;
  /** the environment variable that overrides the model */
  envVar: string;
  ask(system: string, prompt: string, model: string, o: SummaryOpts): Promise<string>;
}

/**
 * The table: which model writes fold summaries for which family. Override with the env var, documented in .env.example.
 * Codex's has no default: "Luna" could not be checked against this machine's Codex model list, so openai conversations
 * are not summarised (nothing new is folded for them) until GARTH_BCL_SUMMARY_MODEL_CODEX names a model.
 */
export const SUMMARY_BACKENDS: Record<SummaryFamily, Backend> = {
  anthropic: { kind: "claude-code", defaultModel: "claude-haiku-5-5", envVar: "GARTH_BCL_SUMMARY_MODEL", ask: askClaude },
  openai: { kind: "codex", defaultModel: "", envVar: "GARTH_BCL_SUMMARY_MODEL_CODEX", ask: askCodex },
};

export const DEFAULT_SUMMARY_MODEL = SUMMARY_BACKENDS.anthropic.defaultModel;

const MODEL_ID = /^[A-Za-z0-9._:/\[\]-]{1,100}$/;
/** The model for a family: its env var if it is a sane id, else the table's default ("" = none). */
export function summaryModelFor(family: SummaryFamily, env: NodeJS.ProcessEnv = process.env): string {
  const b = SUMMARY_BACKENDS[family];
  const m = env[b.envVar]?.trim();
  return m && MODEL_ID.test(m) ? m : b.defaultModel;
}
/** The Claude (Haiku) model: GARTH_BCL_SUMMARY_MODEL, else Haiku. */
export function summaryModel(env: NodeJS.ProcessEnv = process.env): string {
  return summaryModelFor("anthropic", env);
}

const TIMEOUT_MS = 60_000;
/** A fold chunk is about 60K tokens (~250 KB of text); this is well over that and well under the models' windows. */
export const MAX_PROMPT_CHARS = 600_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_OUT_BYTES = 256 * 1024;

type SpawnFn = (bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;

export interface SummaryOpts {
  /** the claude binary (default "claude") */
  bin?: string;
  /** the codex binary (default "codex") */
  codexBin?: string;
  timeoutMs?: number;
  spawn?: SpawnFn;
  /** the environment the child starts from (default: cleanEnv() of HQ's) */
  env?: () => NodeJS.ProcessEnv;
  cwd?: string;
  log?: (line: string) => void;
  /** override the Claude model (tests) */
  model?: string;
  /** override a family's model (tests); else summaryModelFor */
  models?: Partial<Record<SummaryFamily, string>>;
  /** Where to leave the targets for scripts/bcl-summary-check.mjs (mode 0600, removed on close). Not written if unset. */
  infoFile?: string;
}

/** The child's environment: HQ's clean one, minus everything that would route it through bcl or load bcl's recall. */
export function summaryChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const k of Object.keys(env)) {
    if (k.startsWith("BCL_") || k === "ANTHROPIC_BASE_URL" || k === "ANTHROPIC_CUSTOM_HEADERS" || k === "OPENAI_BASE_URL") delete env[k];
  }
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  return env;
}

class SummaryError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Runs a CLI once: `stdin` in, stdout out, a hard timeout, short errors named for `who`. */
function runCli(who: string, bin: string, args: string[], stdin: string, o: SummaryOpts): Promise<string> {
  const run = o.spawn ?? ((b, a, opts) => spawn(b, a, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] }));
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = run(bin, args, { cwd: o.cwd ?? process.env.TMPDIR ?? "/tmp", env: summaryChildEnv((o.env ?? (() => cleanEnv()))()) });
    } catch (e) {
      return reject(new SummaryError(502, `could not start ${who}: ${(e as Error).message}`.slice(0, 200)));
    }
    let out = "";
    let err = "";
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      f();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new SummaryError(504, `${who} timed out`)));
      child.kill("SIGKILL");
    }, o.timeoutMs ?? TIMEOUT_MS);
    child.stdout?.on("data", (d: Buffer) => {
      if (out.length < MAX_OUT_BYTES) out += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (err.length < 4000) err += d.toString("utf8");
    });
    child.on("error", (e) => finish(() => reject(new SummaryError(502, `could not run ${who}: ${e.message}`.slice(0, 200)))));
    child.on("close", (code) => {
      finish(() => {
        const text = out.trim();
        if (code !== 0) {
          const why = /usage limit|quota|rate.?limit|too many requests/i.test(err + out) ? "usage limit" : `exit ${code}`;
          return reject(new SummaryError(502, `${who} failed (${why})`));
        }
        if (!text) return reject(new SummaryError(502, `${who} answered nothing`));
        resolve(text);
      });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}

/** One Claude call (Haiku by default): the system prompt through the flag, the user prompt on stdin. */
export function askClaude(system: string, prompt: string, model: string, o: SummaryOpts = {}): Promise<string> {
  const args = [
    "-p",
    "--model", model,
    "--safe-mode",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools", "",
    "--no-session-persistence",
    "--system-prompt", system,
    "--output-format", "text",
  ];
  return runCli("claude", o.bin ?? "claude", args, prompt, o);
}
/** Kept for callers of the first build: one Claude call with the default model. */
export function askHaiku(system: string, prompt: string, o: SummaryOpts = {}): Promise<string> {
  return askClaude(system, prompt, o.model ?? summaryModel(), o);
}

/**
 * One Codex call: `codex exec` read-only and ephemeral (no session saved), the instructions and the text together on
 * stdin (it has no system-prompt flag), the final message from stdout. Run on HQ's own Codex login.
 */
export function askCodex(system: string, prompt: string, model: string, o: SummaryOpts = {}): Promise<string> {
  const args = ["exec", "--model", model, "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-"];
  const text = `${system}\n\n--- text to summarise follows; do not run commands, answer with the notes only ---\n\n${prompt}`;
  return runCli("codex", o.codexBin ?? "codex", args, text, o);
}

export interface SummaryService {
  /** what bcl is handed for the Claude family: the loopback URL, the model and the random key */
  target: BclSummariser;
  /** what bcl is handed by route: a target for each family that has a backend */
  targets: BclSummariserTargets;
  close(): void;
}

function bearerOk(header: string | undefined, key: string): boolean {
  const given = Buffer.from((header ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(key);
  return given.length === want.length && timingSafeEqual(given, want);
}

function reply(res: http.ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

/** Starts the service on 127.0.0.1, an ephemeral port, with a fresh random key (never logged). */
export function startSummaryService(o: SummaryOpts = {}): Promise<SummaryService> {
  const key = randomBytes(24).toString("hex");
  const families = (Object.keys(SUMMARY_BACKENDS) as SummaryFamily[]).filter((f) => modelOf(f));
  function modelOf(f: SummaryFamily): string {
    return (f === "anthropic" && o.model) || o.models?.[f] || summaryModelFor(f);
  }
  const log = o.log ?? (() => {});
  let busy: Promise<unknown> = Promise.resolve(); // one call at a time, in order
  const server = http.createServer((req, res) => {
    // /v1/chat/completions is the Claude family's; /<family>/v1/chat/completions the others'
    const m = /^(?:\/(anthropic|openai))?\/v1\/chat\/completions$/.exec(req.url?.split("?")[0] ?? "");
    if (req.method !== "POST" || !m) return reply(res, 404, { error: "POST /v1/chat/completions only" });
    if (!bearerOk(req.headers.authorization, key)) return reply(res, 401, { error: "bad key" });
    const family = (m[1] ?? "anthropic") as SummaryFamily;
    if (!families.includes(family)) return reply(res, 503, { error: `no summary model set for ${family}` });
    const model = modelOf(family);
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) tooBig = true;
      else chunks.push(c);
    });
    req.on("end", () => {
      if (tooBig) return reply(res, 413, { error: "request too large" });
      let system = "";
      let user = "";
      try {
        const j = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: { role?: string; content?: unknown }[] };
        for (const msg of j.messages ?? []) {
          if (typeof msg.content !== "string") continue;
          if (msg.role === "system") system += (system ? "\n\n" : "") + msg.content;
          else if (msg.role === "user") user += (user ? "\n\n" : "") + msg.content;
        }
      } catch {
        return reply(res, 400, { error: "not JSON" });
      }
      if (!user) return reply(res, 400, { error: "no user message" });
      if (user.length + system.length > MAX_PROMPT_CHARS) return reply(res, 413, { error: "prompt too large" });
      const job = busy.then(() => SUMMARY_BACKENDS[family].ask(system || "Summarise tersely.", user, model, o));
      busy = job.catch(() => {});
      job.then(
        (content) => reply(res, 200, { object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }),
        (e: unknown) => {
          const status = e instanceof SummaryError ? e.status : 500;
          const msg = e instanceof Error ? e.message : "failed";
          log(`summary failed (${family}): ${msg}`);
          reply(res, status, { error: msg });
        },
      );
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.unref();
      const base = `http://127.0.0.1:${port}`;
      const targets: BclSummariserTargets = {};
      for (const f of families) targets[f] = { url: `${base}${f === "anthropic" ? "" : `/${f}`}/v1/chat/completions`, model: modelOf(f), key };
      const target: BclSummariser = targets.anthropic ?? { url: `${base}/v1/chat/completions`, model: modelOf("anthropic"), key };
      const info = o.infoFile;
      if (info) {
        try {
          fs.mkdirSync(path.dirname(info), { recursive: true });
          fs.writeFileSync(info, JSON.stringify({ ...target, targets }), { mode: 0o600 });
          fs.chmodSync(info, 0o600);
        } catch (e) {
          log(`could not write ${info}: ${(e as Error).message}`);
        }
      }
      log(`summaries by family: ${families.map((f) => `${f}=${modelOf(f)}`).join(", ") || "none"}${families.includes("openai") ? "" : " (openai: no model set, GARTH_BCL_SUMMARY_MODEL_CODEX)"}`);
      resolve({
        target,
        targets,
        close: () => {
          server.close();
          if (info) fs.rmSync(info, { force: true });
        },
      });
    });
  });
}
