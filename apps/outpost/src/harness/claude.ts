import type { HarnessAdapter, RunHandle } from "./types.js";
import { lineProcess, version, which } from "./proc.js";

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
    return launch(["-p", opts.instruction], opts.cwd, opts.allowedTools, emit);
  },
  send(sessionId, text, opts, emit) {
    return launch(["-p", "--resume", sessionId, text], opts.cwd, opts.allowedTools, emit);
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

function permissionArgs(taskTools: string[] | undefined): string[] {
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

function launch(args: string[], cwd: string | undefined, taskTools: string[] | undefined, emit: Parameters<HarnessAdapter["run"]>[1]): RunHandle {
  // permission flags go last: --allowedTools is variadic and would otherwise swallow the prompt
  const full = [...args, "--output-format", "stream-json", "--verbose", ...permissionArgs(taskTools)];
  let sessionId: string | undefined;
  let gotResult = false;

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
      if (j.type === "system" && j.subtype === "init") {
        sessionId = j.session_id as string;
        emit({ type: "status", payload: "running" });
        emit({ type: "session", payload: { sessionId, model: j.model, tools: (j.tools as string[] | undefined)?.length } });
      } else if (j.type === "assistant") {
        const msg = j.message as { content?: Array<Record<string, unknown>> };
        for (const b of msg.content ?? []) {
          if (b.type === "text") emit({ type: "text", payload: b.text });
          else if (b.type === "tool_use") emit({ type: "tool_use", payload: { name: b.name, input: b.input } });
        }
      } else if (j.type === "user") {
        const msg = j.message as { content?: Array<Record<string, unknown>> };
        for (const b of msg.content ?? []) if (b.type === "tool_result") emit({ type: "tool_result", payload: summarize(b.content) });
      } else if (j.type === "result") {
        gotResult = true;
        // what the permission rules refused (nothing can approve a prompt under -p), so HQ and G.A.R.T.H. can see it
        const blocked = blockedLine(j.permission_denials);
        if (blocked) emit({ type: "blocked", payload: blocked });
        const withBlocked = (text: string) => (blocked ? (text ? `${text}\n\n${blocked}` : blocked) : text);
        if (j.is_error || j.subtype !== "success") emit({ type: "error", payload: withBlocked(String(j.result ?? j.subtype)) });
        else emit({ type: "result", payload: withBlocked(String(j.result ?? "")) });
      }
    },
    (code, stderr) => {
      if (!gotResult) emit({ type: "error", payload: code === 0 ? "claude exited without a result" : `claude exited ${code}: ${stderr.slice(-800)}` });
    },
  );
  return { get sessionId() { return sessionId; }, ...handle };
}

function summarize(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 500);
  if (Array.isArray(content)) return content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("").slice(0, 500);
  return "";
}
