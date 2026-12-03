/**
 * How a consultation really runs (consult.ts): one short child process per harness, in an empty scratch directory, with an
 * environment stripped to what the CLI needs to find its own login. Nothing of HQ's goes in: no HQ_TOKEN, no .env values, no
 * MCP bridge, no fleet tools. Each harness is held read-only the way it allows:
 *  - codex:       `codex exec --sandbox read-only` (reads, no writes)
 *  - cursor:      a local Cursor agent with its sandbox on (bin/consult-cursor.mjs)
 *  - antigravity: an ACP session with no MCP servers; the agent's permission requests are granted only for reading,
 *                 searching and fetching, and refused for anything that edits or executes
 * What read-only does NOT stop: the agent can read files its user can read (see docs/consult.md, "What it can't promise").
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { antigravityAgent, antigravitySignedIn } from "./garth-acp.js";
import { cursorSignedIn } from "./garth-cursor.js";
import type { ConsultHarness, Harnesses, RunJob } from "./consult.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const CURSOR_WORKER = path.resolve(here, "../bin/consult-cursor.mjs");
const KEEP_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "TZ", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "CODEX_HOME", "CURSOR_API_KEY"];

/** The environment a consultant gets: a short allow-list, never HQ's own. */
export function consultEnv(extra: NodeJS.ProcessEnv = {}, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of KEEP_ENV) if (from[k] !== undefined) env[k] = from[k];
  return { ...env, ...extra };
}

function onPath(bin: string): boolean {
  return (process.env.PATH ?? "").split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, bin)));
}

/** Run a child to its end: stdout lines go to onLine; resolves with the exit code and the tail of stderr. */
function child(bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string; signal: AbortSignal; keepStdin?: boolean; onStart?: (c: ReturnType<typeof spawn>) => void }, onLine: (l: string, c: ReturnType<typeof spawn>) => void) {
  return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const c = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    opts.onStart?.(c);
    let stderr = "";
    const kill = () => {
      try {
        if (c.pid) process.kill(-c.pid, "SIGKILL");
      } catch { /* gone */ }
    };
    opts.signal.addEventListener("abort", kill, { once: true });
    c.stderr!.on("data", (d) => (stderr = (stderr + d.toString()).slice(-2000)));
    c.stdin!.on("error", () => {});
    readline.createInterface({ input: c.stdout! }).on("line", (l) => onLine(l, c));
    c.on("error", (e) => reject(new Error(`could not start ${bin}: ${e.message}`)));
    c.on("close", (code) => {
      opts.signal.removeEventListener("abort", kill);
      kill(); // anything it left behind
      resolve({ code, stderr });
    });
    if (opts.stdin !== undefined) c.stdin!.end(opts.stdin);
    else if (!opts.keepStdin) c.stdin!.end();
  });
}

export async function runCodex(job: RunJob): Promise<string> {
  const args = ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "-C", job.cwd, ...(job.model ? ["-m", job.model] : []), job.prompt];
  let last = "";
  let failure = "";
  const { code, stderr } = await child("codex", args, { cwd: job.cwd, env: consultEnv(), signal: job.signal }, (line) => {
    let j: Record<string, any>;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    if (j.type === "item.completed" && j.item?.type === "agent_message") last = j.item.text ?? "";
    else if (j.type === "turn.failed" || j.type === "error") failure = j.error?.message ?? j.message ?? "codex failed";
  });
  if (failure && !last) throw new Error(failure);
  if (!last && code !== 0) throw new Error(`codex exited ${code}: ${stderr.slice(-300)}`);
  return last;
}

export async function runCursor(job: RunJob): Promise<string> {
  let out: { ok?: boolean; text?: string; error?: string } | undefined;
  const { code, stderr } = await child(process.execPath, [CURSOR_WORKER], { cwd: job.cwd, env: consultEnv(), signal: job.signal, stdin: JSON.stringify({ model: job.model ?? "default", cwd: job.cwd, text: job.prompt }) }, (line) => {
    try {
      const j = JSON.parse(line);
      if (j && typeof j === "object" && "ok" in j) out = j;
    } catch { /* not the result line */ }
  });
  if (!out) throw new Error(`the Cursor worker exited (${code})${stderr ? `: ${stderr.trim().split("\n").slice(-2).join(" ")}` : ""}`);
  if (!out.ok) throw new Error(out.error ?? "Cursor failed");
  return out.text ?? "";
}

/** Tool kinds (ACP) an antigravity consultant may use: looking, never changing. */
export const ACP_ALLOWED_KINDS = new Set(["read", "search", "fetch", "think"]);

export async function runAntigravity(job: RunJob, agent = antigravityAgent()): Promise<string> {
  if (!agent) throw new Error("Antigravity is not installed here");
  const tmp = agent.tmpRoot ? fs.mkdtempSync(path.join(agent.tmpRoot, "run-")) : undefined;
  let said = "";
  let sessionId = "";
  let rpc = 0;
  const pending = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  let proc: ReturnType<typeof spawn> | undefined;
  const send = (msg: Record<string, unknown>) => proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    const id = ++rpc;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  const exit = child(agent.command, agent.args, { cwd: job.cwd, env: consultEnv({ ...agent.env, ...(tmp ? { TMPDIR: tmp } : {}) }), signal: job.signal, keepStdin: true, onStart: (c) => (proc = c) }, (line) => {
    let j: Record<string, any>;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    if (j.id !== undefined && j.method) {
      // the agent asks the client something: permission for a tool. Look-only tools are granted, the rest refused
      if (j.method === "session/request_permission") {
        const options: Array<Record<string, any>> = j.params?.options ?? [];
        const kind = String(j.params?.toolCall?.kind ?? "");
        const pick = ACP_ALLOWED_KINDS.has(kind) ? options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always") : options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
        send({ id: j.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
      } else send({ id: j.id, error: { code: -32601, message: "not handled" } });
    } else if (j.id !== undefined) {
      const p = pending.get(j.id);
      pending.delete(j.id);
      if (j.error) p?.reject(new Error(j.error.data?.message ?? j.error.message ?? "Antigravity request failed"));
      else p?.resolve(j.result);
    } else if (j.method === "session/update" && j.params?.sessionId === sessionId) {
      const u = j.params.update ?? {};
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") said += u.content.text ?? "";
    }
  });
  void exit.then(({ code, stderr }) => { for (const p of pending.values()) p.reject(new Error(`Antigravity exited (${code})${stderr ? `: ${stderr.trim().split("\n").slice(-2).join(" ")}` : ""}`)); pending.clear(); }, (e: Error) => { for (const p of pending.values()) p.reject(e); pending.clear(); });
  try {
    await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const s = await request("session/new", { cwd: job.cwd, mcpServers: [] });
    sessionId = s.sessionId;
    if (job.model) await request("session/set_model", { sessionId, modelId: job.model });
    const res = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: job.prompt }] });
    if (res?.stopReason === "refusal") throw new Error("declined that request");
    return said;
  } finally {
    try {
      if (proc?.pid) process.kill(-proc.pid, "SIGKILL");
    } catch { /* gone */ }
    await exit.catch(() => {});
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The real harnesses on this machine. */
export const realHarnesses: Harnesses = {
  unavailable(h: ConsultHarness) {
    switch (h) {
      case "codex":
        return onPath("codex") ? (fs.existsSync(path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "auth.json")) ? undefined : "Codex is not signed in") : "the codex command is not installed";
      case "cursor":
        return cursorSignedIn() ? (fs.existsSync(CURSOR_WORKER) ? undefined : "the Cursor consult worker is missing") : "Cursor is not signed in";
      case "antigravity": {
        const a = antigravityAgent();
        return !a ? "Antigravity is not installed" : antigravitySignedIn(a) ? undefined : "Antigravity is not signed in";
      }
    }
  },
  run(job) {
    return job.harness === "codex" ? runCodex(job) : job.harness === "cursor" ? runCursor(job) : runAntigravity(job);
  },
};
