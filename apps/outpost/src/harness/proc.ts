import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import readline from "node:readline";
import { guardEnv } from "../pnpm-guard.js";
import type { RunHandle } from "./types.js";

/**
 * Environment for spawned harnesses. When HQ itself was started from inside a Claude Code host
 * (e.g. the desktop app's terminal), dozens of CLAUDE_CODE_* session variables and a redirected
 * ANTHROPIC_BASE_URL leak in and would make the child try to talk to that host instead of using
 * its own login. Strip them.
 */
export function cleanEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const hosted = !!env.CLAUDE_CODE_ENTRYPOINT || !!env.CLAUDE_CODE_SESSION_ID;
  // CLAUDE_CODE_OAUTH_TOKEN is the operator's long-lived login (`claude setup-token`, in HQ's .env): keep it
  for (const k of Object.keys(env)) if ((k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_OAUTH_TOKEN") || k === "CLAUDECODE") delete env[k];
  if (hosted) delete env.ANTHROPIC_BASE_URL;
  return { ...env, ...extra };
}

export function which(bin: string): Promise<string | null> {
  return new Promise((resolve) => execFile("which", [bin], (err, out) => resolve(err ? null : out.trim() || null)));
}

export function version(bin: string, args = ["--version"]): Promise<string | undefined> {
  return new Promise((resolve) => execFile(bin, args, { timeout: 5000, env: cleanEnv() }, (err, out) => resolve(err ? undefined : out.trim().split("\n")[0])));
}

/** How long a cancelled agent gets to stop on SIGTERM. */
const STOP_MS = 10_000;

/**
 * A RunHandle's cancel for a child spawned with detached: true, so it leads its own group and what it started (background
 * shells, subagents) goes with it. Only ever signals while the child hasn't closed: until then its pid can't be anyone else's.
 */
export function groupStopper(child: ChildProcess): () => void {
  let closed = false;
  child.once("close", () => (closed = true));
  const signal = (sig: NodeJS.Signals) => {
    if (closed || !child.pid) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      /* the group has gone */
    }
  };
  return () => {
    signal("SIGTERM");
    setTimeout(() => signal("SIGKILL"), STOP_MS).unref();
  };
}

/** Spawn a process and hand each stdout line to `onLine`; builds a RunHandle. */
export function lineProcess(
  bin: string,
  args: string[],
  opts: { cwd?: string; stdin?: string; env?: NodeJS.ProcessEnv },
  onLine: (line: string) => void,
  onExit: (code: number | null, stderr: string) => void,
): { child: ChildProcess; handle: Omit<RunHandle, "sessionId"> } {
  // claude and codex: inside a task worktree, pnpm can't change dependencies (pnpm-guard.ts, docs/isolation.md)
  const child = spawn(bin, args, { cwd: opts.cwd, env: cleanEnv({ ...guardEnv(opts.cwd), ...opts.env }), stdio: ["pipe", "pipe", "pipe"], detached: true });
  let stderr = "";
  child.stderr?.on("data", (d) => (stderr += d.toString().slice(0, 4000)));
  const rl = readline.createInterface({ input: child.stdout! });
  rl.on("line", onLine);
  if (opts.stdin !== undefined) child.stdin?.end(opts.stdin);
  else child.stdin?.end();
  const done = new Promise<void>((resolve) => {
    child.on("close", (code) => {
      onExit(code, stderr);
      resolve();
    });
    child.on("error", (e) => {
      onExit(-1, e.message);
      resolve();
    });
  });
  return { child, handle: { pid: child.pid, cancel: groupStopper(child), done } };
}
