import type { HarnessAdapter, RunHandle } from "./types.js";
import { lineProcess, version, which } from "./proc.js";
import { noteClaudeRateLimit } from "../usage/index.js";

/**
 * Claude Code adapter. Runs `claude -p` in stream-json mode and maps its NDJSON to task events.
 * Follow-ups resume the same session with `--resume`.
 * Extra flags via CLAUDE_ARGS (e.g. "--permission-mode bypassPermissions" on a trusted box); they replace
 * the defaults below. Quote a rule that contains spaces: CLAUDE_ARGS='--allowedTools "Bash(pnpm -r test:*)"'.
 */
export const claude: HarnessAdapter = {
  id: "claude",
  async detect() {
    const bin = await which("claude");
    return { id: "claude", available: !!bin, version: bin ? await version("claude") : undefined, cloud: false };
  },
  run(opts, emit) {
    return launch([...modelArgs(opts.model, opts.advisor), "-p", opts.instruction], opts.cwd, opts.allowedTools, emit, opts.readOnly);
  },
  send(sessionId, text, opts, emit) {
    return launch([...modelArgs(opts.model, opts.advisor), "-p", "--resume", sessionId, text], opts.cwd, opts.allowedTools, emit, opts.readOnly);
  },
  // TODO(M3): Claude Code web/cloud sessions. No stable CLI surface to enumerate them yet;
  // when there is, implement listCloud()/runCloud() here and set `cloud: true` in detect().
};

/**
 * Tools a task may use without approval (nothing can approve a prompt under -p): web research, plus
 * read-only checks so an agent can typecheck, test and diff its own work. Each rule is its own argv
 * element, so rules with spaces survive intact.
 */
export const DEFAULT_ALLOWED_TOOLS = [
  "WebSearch",
  "WebFetch",
  "Bash(curl:*)",
  "Bash(pnpm typecheck:*)",
  "Bash(pnpm -r typecheck:*)",
  "Bash(pnpm test:*)",
  "Bash(pnpm -r test:*)",
  "Bash(tsc:*)",
  "Bash(npx tsc:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
];

/**
 * A reviewer's permissions: reading, searching, typecheck, tests and read-only git, and nothing that edits. The default
 * permission mode (not acceptEdits) with no way to approve a prompt under -p means anything else is refused, and the
 * edit tools are named as disallowed on top.
 */
export const READ_ONLY_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash(pnpm typecheck:*)",
  "Bash(pnpm -r typecheck:*)",
  "Bash(pnpm test:*)",
  "Bash(pnpm -r test:*)",
  "Bash(node --import tsx --test:*)",
  "Bash(tsc:*)",
  "Bash(npx tsc:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
];
export function readOnlyArgs(): string[] {
  return ["--permission-mode", "default", "--allowedTools", ...READ_ONLY_TOOLS, "--disallowedTools", "Edit", "Write", "MultiEdit", "NotebookEdit"];
}

/** `--model X` for a task that names one; an id that isn't a plain model name is dropped, never passed to the CLI. */
export function modelArgs(model?: string, advisor?: string): string[] {
  const ok = (m?: string) => !!m && /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/.test(m);
  return [...(ok(model) ? ["--model", model!] : []), ...(ok(advisor) ? ["--advisor", advisor!] : [])];
}

/** Split a CLAUDE_ARGS string like a shell would for words and quotes: `--allowedTools "Bash(git diff:*)"` → 2 args. */
function shellWords(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"']+)/g;
  let cur: string | undefined;
  let last = -1;
  for (let m: RegExpExecArray | null; (m = re.exec(s)); ) {
    const word = m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] ?? m[3] ?? "";
    // adjacent pieces with no whitespace between them form one word (e.g. Bash("git diff:*"))
    if (cur !== undefined && m.index === last) cur += word;
    else {
      if (cur !== undefined) out.push(cur);
      cur = word;
    }
    last = re.lastIndex;
  }
  if (cur !== undefined) out.push(cur);
  return out;
}

export function permissionArgs(taskTools: string[] | undefined, readOnly?: boolean): string[] {
  // a reviewer is read-only whatever CLAUDE_ARGS (maybe bypassPermissions) or the task's extra tools say
  if (readOnly) return readOnlyArgs();
  const extra = (taskTools ?? []).map((t) => t.trim()).filter(Boolean);
  const env = process.env.CLAUDE_ARGS;
  if (env !== undefined) return [...shellWords(env), ...(extra.length ? ["--allowedTools", ...extra] : [])];
  return ["--permission-mode", "acceptEdits", "--allowedTools", ...new Set([...DEFAULT_ALLOWED_TOOLS, ...extra])];
}

/** "Blocked: Bash pnpm install, Write /etc/hosts" from a result message's permission_denials, or undefined. */
function blockedLine(denials: unknown): string | undefined {
  if (!Array.isArray(denials) || !denials.length) return undefined;
  const seen = new Set<string>();
  for (const d of denials) {
    if (!d || typeof d !== "object") continue;
    const { tool_name, tool_input } = d as { tool_name?: unknown; tool_input?: unknown };
    const tool = typeof tool_name === "string" && tool_name ? tool_name : "tool";
    const input = (tool_input && typeof tool_input === "object" ? tool_input : {}) as Record<string, unknown>;
    const what = [input.command, input.file_path, input.path, input.url, input.pattern].find((v) => typeof v === "string" && v) as string | undefined;
    seen.add(what ? `${tool} ${what.replace(/\s+/g, " ").trim().slice(0, 120)}` : tool);
  }
  if (!seen.size) return undefined;
  const all = [...seen];
  const MAX = 10;
  return `Blocked: ${all.slice(0, MAX).join(", ")}${all.length > MAX ? `, and ${all.length - MAX} more` : ""}`;
}

/**
 * How long a held result waits through silence: no line from the process and no background command of its own still
 * running. Any sign of work starts it again, so a task that is still working stays running (2026-11-07: a steering
 * experiment was marked done at 30 minutes after its first result while it waited on an hour of real runs).
 */
const DEFAULT_RESULT_HOLD_MS = 30 * 60_000;
/** However busy it looks, a held result finishes the task this long after it was first held. */
const DEFAULT_RESULT_MAX_HOLD_MS = 8 * 60 * 60_000;
/** An ordinary run exits right after its result: only a process still here after this is worth showing as finishing. */
const FINISHING_NOTICE_MS = 1000;

function resultHoldMs() {
  const ms = Number(process.env.CLAUDE_RESULT_HOLD_MS);
  return ms > 0 ? ms : DEFAULT_RESULT_HOLD_MS;
}

function resultMaxHoldMs() {
  const ms = Number(process.env.CLAUDE_RESULT_MAX_HOLD_MS);
  return ms > 0 ? ms : DEFAULT_RESULT_MAX_HOLD_MS;
}

const inMinutes = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minutes`);
const oneLine = (v: unknown) => String(v ?? "command").replace(/\s+/g, " ").trim().slice(0, 120);

/**
 * `claude -p` writes a result line at the end of each turn, and a turn can end while background shells or subagents are
 * still going. The process then stays alive, reports each one's end (system/task_notification, with its tool_use_id),
 * takes another turn about it (a new init, another result), and exits once they have all ended. So a result is held
 * until the process closes, and the latest one is what the task finishes with: the agent stays busy for as long as that
 * takes. It gives up only after CLAUDE_RESULT_HOLD_MS of silence (no line, and no background command of its own still
 * running), or CLAUDE_RESULT_MAX_HOLD_MS after the first result whatever it is doing. HQ gets a copy as a "finishing"
 * event, so a held result outlives this outpost.
 */
function launch(args: string[], cwd: string | undefined, taskTools: string[] | undefined, emit: Parameters<HarnessAdapter["run"]>[1], readOnly?: boolean): RunHandle {
  // permission flags go last: --allowedTools is variadic and would otherwise swallow the prompt
  const full = [...args, "--output-format", "stream-json", "--verbose", ...permissionArgs(taskTools, readOnly)];
  let sessionId: string | undefined;
  let held: { kind: "result" | "error"; text: string } | undefined;
  let settled = false; // the one result or error of this run has gone out: anything later can't be a second finish
  let announced = false;
  let capTimer: NodeJS.Timeout | undefined;
  let heldSince = 0;
  let noticeTimer: NodeJS.Timeout | undefined;
  const denials: unknown[] = [];
  let blockedSoFar: string | undefined;
  const background = new Map<string, string>(); // tool_use_id → what it runs, until its end is seen

  const announce = () => {
    announced = true;
    emit({ type: "finishing", payload: held });
  };
  const finish = (warning?: string) => {
    if (settled || !held) return;
    settled = true;
    clearTimeout(capTimer);
    clearTimeout(noticeTimer);
    const unended = background.size
      ? `Warning: no end was seen for ${background.size} background command(s), which may still be running or may have died: ${[...background.values()].join(", ")}`
      : undefined;
    emit({ type: held.kind, payload: [held.text, warning, unended].filter(Boolean).join("\n\n") });
  };
  const left = "It was left running: a follow-up waits for it to close, and a restart of this outpost stops it.";
  /** The hold's clock: silence for resultHoldMs ends it, unless a background command is still going; the maximum always does. */
  const armCap = () => {
    if (!held || settled) return;
    clearTimeout(capTimer);
    const quiet = resultHoldMs();
    const max = resultMaxHoldMs();
    const untilMax = heldSince + max - Date.now();
    capTimer = setTimeout(() => {
      if (Date.now() - heldSince >= max)
        return finish(`Warning: the claude process was still running ${inMinutes(max)} after its first result, the most a task waits for it, so its work may not be finished. ${left}`);
      if (background.size) return armCap(); // its own background command is still going: that is work, not silence
      finish(`Warning: the claude process was still running but had shown no sign of work for ${inMinutes(quiet)} after its result, so its work may not be finished. ${left}`);
    }, Math.max(0, Math.min(quiet, untilMax)));
  };
  const hold = (next: NonNullable<typeof held>) => {
    held = next;
    if (announced) announce();
    else noticeTimer ??= setTimeout(announce, FINISHING_NOTICE_MS);
    heldSince ||= Date.now();
    armCap();
  };

  const { handle } = lineProcess(
    "claude",
    full,
    { cwd },
    (line) => {
      let j: Record<string, unknown>;
      try {
        j = JSON.parse(line);
      } catch {
        return;
      }
      if (held && !settled) armCap(); // a sign of work restarts the silence clock
      if (j.type === "rate_limit_event") noteClaudeRateLimit(j); // figures for the usage display, and not a task event
      else if (j.type === "system" && j.subtype === "init") {
        if (settled) return;
        sessionId = j.session_id as string;
        emit({ type: "status", payload: "running" });
        emit({ type: "session", payload: { sessionId, model: j.model, tools: (j.tools as string[] | undefined)?.length } });
      } else if (j.type === "system" && j.subtype === "task_started") {
        // also a command that went to the background by itself, with no run_in_background in its call
        if (j.is_backgrounded === true && typeof j.tool_use_id === "string" && !background.has(j.tool_use_id)) background.set(j.tool_use_id, oneLine(j.description));
      } else if (j.type === "system" && j.subtype === "task_notification") {
        background.delete(j.tool_use_id as string);
      } else if (j.type === "assistant") {
        const msg = j.message as { content?: Array<Record<string, unknown>> };
        for (const b of msg.content ?? []) {
          if (b.type === "text") emit({ type: "text", payload: b.text });
          else if (b.type === "tool_use") {
            const input = b.input as { run_in_background?: unknown; command?: unknown; description?: unknown } | undefined;
            if (input?.run_in_background === true) background.set(b.id as string, oneLine(input.command ?? input.description ?? b.name));
            emit({ type: "tool_use", payload: { name: b.name, input: b.input } });
          }
        }
      } else if (j.type === "user") {
        const msg = j.message as { content?: Array<Record<string, unknown>> };
        for (const b of msg.content ?? []) {
          if (b.type !== "tool_result") continue;
          if (b.is_error === true) background.delete(b.tool_use_id as string); // refused or failed to start: nothing is running
          emit({ type: "tool_result", payload: summarize(b.content) });
        }
      } else if (j.type === "result") {
        if (settled) {
          emit({ type: "text", payload: `A later result, after this task had finished: ${String(j.result ?? j.subtype)}` });
          return;
        }
        // what the permission rules refused (nothing can approve a prompt under -p), so HQ and G.A.R.T.H. can see it
        if (Array.isArray(j.permission_denials)) denials.push(...j.permission_denials);
        const blocked = blockedLine(denials);
        if (blocked && blocked !== blockedSoFar) emit({ type: "blocked", payload: blocked });
        blockedSoFar = blocked;
        const withBlocked = (text: string) => (blocked ? (text ? `${text}\n\n${blocked}` : blocked) : text);
        if (j.is_error || j.subtype !== "success") hold({ kind: "error", text: withBlocked(String(j.result ?? j.subtype)) });
        else hold({ kind: "result", text: withBlocked(String(j.result ?? "")) });
      }
    },
    (code, stderr) => {
      if (settled) return;
      if (held) return finish(code !== 0 && held.kind === "result" ? `Warning: claude ${code === null ? "was killed" : `exited ${code}`} after this result, so its work may not be finished.` : undefined);
      settled = true;
      emit({ type: "error", payload: code === 0 ? "claude exited without a result" : `claude exited ${code}: ${stderr.slice(-800)}` });
    },
  );
  return {
    get sessionId() { return sessionId; },
    ...handle,
  };
}

function summarize(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 500);
  if (Array.isArray(content)) return content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("").slice(0, 500);
  return "";
}
