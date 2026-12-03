import type { HarnessAdapter, RunHandle } from "./types.js";
import { lineProcess, version, which } from "./proc.js";

/**
 * Codex CLI adapter (best effort — verify against your installed `codex exec --json` event shape).
 * Follow-ups use `codex exec resume <sessionId>`.
 */
export const codex: HarnessAdapter = {
  id: "codex",
  async detect() {
    const bin = await which("codex");
    return { id: "codex", available: !!bin, version: bin ? await version("codex") : undefined, cloud: false };
  },
  run(opts, emit) {
    return launch(["exec", "--json", opts.instruction], opts.cwd, emit, opts.readOnly);
  },
  send(sessionId, text, opts, emit) {
    return launch(["exec", "resume", "--json", sessionId, text], opts.cwd, emit, opts.readOnly);
  },
  // TODO(M3): Codex cloud tasks — enumerate/dispatch via the Codex cloud API when available.
};

/**
 * The outpost's CODEX_ARGS, minus anything that would loosen the sandbox, plus --sandbox read-only, for a read-only run (a
 * reviewer). Codex then can read files and run commands, but write nothing.
 */
export function codexArgs(env: string | undefined, readOnly?: boolean): string[] {
  const extra = (env ?? "").split(/\s+/).filter(Boolean);
  if (!readOnly) return extra;
  const out: string[] = [];
  for (let i = 0; i < extra.length; i++) {
    const a = extra[i];
    if (a === "--sandbox" || a === "-s") { i++; continue; }
    if (a.startsWith("--sandbox=") || a === "--full-auto" || a === "--dangerously-bypass-approvals-and-sandbox" || a === "--yolo") continue;
    if ((a === "-c" || a === "--config") && /^sandbox/.test(extra[i + 1] ?? "")) { i++; continue; }
    out.push(a);
  }
  return [...out, "--sandbox", "read-only"];
}

function launch(args: string[], cwd: string | undefined, emit: Parameters<HarnessAdapter["run"]>[1], readOnly?: boolean): RunHandle {
  const extra = codexArgs(process.env.CODEX_ARGS, readOnly);
  let sessionId: string | undefined;
  let last = "";
  let finished = false;
  const { handle } = lineProcess(
    "codex",
    [...args, ...extra],
    { cwd },
    (line) => {
      let j: Record<string, any>;
      try {
        j = JSON.parse(line);
      } catch {
        return;
      }
      if (j.type === "thread.started") (sessionId = j.thread_id), emit({ type: "status", payload: "running" });
      else if (j.type === "item.completed" && j.item?.type === "agent_message") (last = j.item.text ?? ""), emit({ type: "text", payload: last });
      else if (j.type === "item.completed" && j.item?.type === "command_execution") emit({ type: "tool_use", payload: { name: "command", input: j.item.command } });
      else if (j.type === "turn.completed") (finished = true), emit({ type: "result", payload: last });
      else if (j.type === "turn.failed" || j.type === "error") (finished = true), emit({ type: "error", payload: j.error?.message ?? j.message ?? "codex failed" });
    },
    (code, stderr) => {
      if (!finished) emit(code === 0 ? { type: "result", payload: last } : { type: "error", payload: `codex exited ${code}: ${stderr.slice(-800)}` });
    },
  );
  return { get sessionId() { return sessionId; }, ...handle };
}
