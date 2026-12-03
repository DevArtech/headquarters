import type { PilotLogEvent, PilotLogTokens } from "@hq/protocol";

/**
 * Turns what `claude -p --output-format stream-json --verbose` prints into the short events a "pilotlog" canvas window shows. Used by
 * ~/cua-win/pilot.mjs, which runs under plain node, so this file has no imports but types and no syntax that needs compiling.
 *
 * Everything goes through a list of what's wanted. A field nobody listed never reaches the log, so images, signatures, session ids and
 * any argument a tool wasn't given by its schema are left behind without having to be named.
 */

/**
 * The marker line a pilot writes when it hands a human check over (docs/pilot-human-check.md). The rules it's given, and the gate that
 * holds it to them, are in pilot-gate.ts; this file can't import it, so the line is read here and the gate file is opened by HQ.
 */
const HUMAN_CHECK_LINE = /^[ \t*_>`-]*HUMAN CHECK (NEEDED|CLEARED|TIMED OUT)\b[ \t]*:?[ \t]*([^\n]*)$/m;

/** A marker in what the pilot said, if there is one: the state, and the address and description the line gave. */
export function humanCheckMarker(raw: unknown): { state: "needed" | "cleared" | "timeout"; url?: string; text: string } | undefined {
  if (typeof raw !== "string") return undefined;
  const m = HUMAN_CHECK_LINE.exec(raw);
  if (!m) return undefined;
  const state = m[1] === "NEEDED" ? "needed" : m[1] === "CLEARED" ? "cleared" : "timeout";
  const rest = m[2].replace(/[*_`]+$/g, "").trim();
  const bar = rest.indexOf("|");
  const first = (bar >= 0 ? rest.slice(0, bar) : rest).trim();
  const words = (bar >= 0 ? rest.slice(bar + 1) : "").trim();
  const url = humanCheckUrl(first.split(/\s+/)[0]);
  const text = oneLine(url ? words || first.split(/\s+/).slice(1).join(" ") : rest, MAX.check);
  return { state, ...(url ? { url } : {}), text: text || (state === "needed" ? "A human check" : "") };
}

/** Only a plain http(s) address, with no login in it, survives. */
export function humanCheckUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw || raw.length > 2000) return undefined;
  try {
    const u = new URL(raw.replace(/^<|>$/g, ""));
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return undefined;
    const href = pilotText(u.href, MAX.check + 100);
    return href.endsWith("…") ? `${u.origin}${u.pathname}`.slice(0, MAX.check + 100) : href;
  } catch {
    return undefined;
  }
}

/** Past this a log takes nothing but its last event. */
export const PILOT_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const PILOT_GOAL_MAX_CHARS = 64_000;

const MAX = { goal: 2000, said: 4000, thinking: 4000, typed: 200, key: 60, name: 80, result: 300, report: 8000, note: 300, check: 200 };
const SESSION = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;

/** The log's file name for a session, or undefined for one it can't be. Hyper-V's names ignore case, so x and X are one file. */
export function pilotLogName(session: unknown): string | undefined {
  if (typeof session !== "string" || !SESSION.test(session) || /^(master$|hq-)/i.test(session)) return undefined;
  return session.toLowerCase();
}

const mixed = (s: string) => /\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s);

/**
 * Text fit for the log: no control or text-direction characters, nothing shaped like a token or a card number, and capped. The cap comes
 * last, so it can't cut a token into a piece these don't recognise.
 */
export function pilotText(raw: unknown, cap: number): string {
  if (typeof raw !== "string") return "";
  const clean = raw
    .replace(/[\x00-\x08\x0b-\x1f\x7f‎‏‪-‮⁦-⁩]/g, "")
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[a-z]-[\w-]{10,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*)/g, "[hidden]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [hidden]")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[hidden]")
    .replace(/[A-Za-z0-9+/_=-]{40,}/g, (s) => (mixed(s) ? "[hidden]" : s))
    .replace(/\b\d(?:[ -]?\d){12,18}\b/g, "[hidden number]")
    .trim();
  return clean.length > cap ? `${clean.slice(0, cap).trimEnd()}…` : clean;
}

const oneLine = (raw: unknown, cap: number) => pilotText(typeof raw === "string" ? raw.replace(/\s*[\r\n]+\s*/g, " ") : raw, cap);
const coord = (v: unknown) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? String(n) : "?";
};

/** What a tool call did, in words, from only the arguments its schema has. */
export function pilotAction(tool: string, input: unknown): { text: string; sensitive?: boolean } {
  const a = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  switch (tool) {
    case "screenshot": return { text: "Took a screenshot" };
    case "click": {
      const how = a.double === true ? "Double-clicked" : a.button === "right" ? "Right-clicked" : a.button === "middle" ? "Middle-clicked" : "Clicked";
      return { text: `${how} at ${coord(a.x)}, ${coord(a.y)}` };
    }
    case "drag": return { text: `Dragged from ${coord(a.x1)}, ${coord(a.y1)} to ${coord(a.x2)}, ${coord(a.y2)}` };
    case "scroll": {
      const delta = Number(a.delta);
      return { text: delta < 0 ? "Scrolled down" : delta > 0 ? "Scrolled up" : "Scrolled" };
    }
    case "type": {
      if (a.sensitive === true || a.secret === true) return { text: "Typed something marked sensitive", sensitive: true };
      return { text: `Typed "${oneLine(a.text, MAX.typed)}"` };
    }
    case "key": return { text: `Pressed ${oneLine(a.keys, MAX.key)}` };
    case "wait": {
      const seconds = Number(a.seconds);
      return { text: `Waited ${Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 10) / 10 : 1} s` };
    }
    case "list_credentials": return { text: "Looked up the stored credentials" };
    // the human-check gate's own tool (pilot-gate.ts): what the page's challenge is came off the screen, so it's one short line
    case "human_check": return { text: a.action === "needed" ? `Handed a human check to the operator: ${oneLine(a.what, MAX.check) || "a bot check"}` : a.action === "cleared" ? "Saw the human check gone" : "Waited for the human check" };
    // The name and nothing else. It's "Filling" and not "Filled" as nothing has happened yet: a card may wait two minutes, or be refused
    case "fill_credential": return { text: `Filling "${oneLine(a.name, MAX.name)}"` };
    default: return { text: `Used ${oneLine(tool, MAX.name)}` };
  }
}

const shortTool = (name: unknown) => (typeof name === "string" ? name.replace(/^mcp__[^_]+(?:_[^_]+)*__/, "") : "unknown");

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
}

const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);

export interface PilotFinish { code?: number | null; signal?: string | null; stopped?: boolean }

export class PilotEvents {
  /** The last event, once there is one. */
  ended?: Extract<PilotLogEvent, { kind: "end" }>;
  /** Tool calls not answered yet, for what their answer means. */
  private uses = new Map<string, { tool: string; sensitive: boolean }>();
  private kinds = new Map<string, string>();
  private startedAt: number;
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.startedAt = now();
  }

  /** What Headquarters says it holds, names and kinds. A card is the only thing that waits for a tap. */
  noteCredentials(list: unknown) {
    if (!Array.isArray(list)) return;
    for (const c of list) if (typeof c?.name === "string" && typeof c?.kind === "string") this.kinds.set(c.name, c.kind);
  }

  start(goal: string): PilotLogEvent {
    this.startedAt = this.now();
    return { at: this.startedAt, kind: "start", goal: pilotText(goal, MAX.goal) };
  }

  /** One line of the stream, already parsed. Anything not listed here makes no event. */
  feed(line: unknown): PilotLogEvent[] {
    const j = line as { type?: unknown; message?: { content?: unknown } } | null;
    if (!j || typeof j !== "object") return [];
    const blocks = Array.isArray(j.message?.content) ? (j.message.content as Array<Record<string, unknown>>) : [];
    const at = this.now();
    const out: PilotLogEvent[] = [];
    if (j.type === "assistant") {
      for (const b of blocks) {
        if (b?.type === "text") {
          const text = pilotText(b.text, MAX.said);
          if (text) out.push({ at, kind: "said", text });
          // a handover: Headquarters acts on this event (pilot-human-check.ts), and the window shows it
          const check = humanCheckMarker(b.text);
          if (check) out.push({ at, kind: "humancheck", ...check });
        } else if (b?.type === "thinking") {
          // only what the stream really gave: often nothing, with a signature in its place
          const text = pilotText(b.thinking, MAX.thinking);
          if (text) out.push({ at, kind: "thinking", text });
        } else if (b?.type === "tool_use") {
          const tool = shortTool(b.name);
          const action = pilotAction(tool, b.input);
          if (typeof b.id === "string") this.uses.set(b.id, { tool, sensitive: !!action.sensitive });
          out.push({ at, kind: "action", tool, text: action.text });
          const name = (b.input as { name?: unknown } | null)?.name;
          if (tool === "fill_credential" && typeof name === "string" && this.kinds.get(name) === "card") {
            out.push({ at, kind: "result", tool, tone: "waiting", text: `Waiting for your approval of "${oneLine(name, MAX.name)}"` });
          }
        }
      }
    } else if (j.type === "user") {
      for (const b of blocks) {
        if (b?.type !== "tool_result") continue;
        const use = typeof b.tool_use_id === "string" ? this.uses.get(b.tool_use_id) : undefined;
        if (typeof b.tool_use_id === "string") this.uses.delete(b.tool_use_id);
        const tool = use?.tool ?? "unknown";
        const said = resultText(b.content);
        if (b.is_error === true) {
          // a failure can quote what it was given, so one that was marked sensitive says nothing more
          const text = use?.sensitive ? "That failed." : oneLine(said.replace(/<\/?tool_use_error>/g, ""), MAX.result);
          out.push({ at, kind: "result", tool, tone: "refused", text: text || "That failed, with no reason given." });
        } else if (tool === "fill_credential") {
          const text = oneLine(said.replace(/^ok:\s*filled/i, "Filled"), MAX.result);
          out.push({ at, kind: "result", tool, tone: "ok", text: text || "Filled." });
        } else if (tool === "list_credentials") {
          try {
            this.noteCredentials(JSON.parse(said));
          } catch { /* the pilot still has its answer; the log only loses its notice about a card */ }
        }
      }
    } else if (j.type === "result" && !this.ended) {
      const r = j as { is_error?: unknown; subtype?: unknown; result?: unknown; num_turns?: unknown; duration_ms?: unknown; usage?: Record<string, unknown> };
      const ok = r.is_error !== true && r.subtype === "success";
      const report = pilotText(r.result, MAX.report);
      const u = r.usage ?? {};
      const tokens: PilotLogTokens = { input: count(u.input_tokens), output: count(u.output_tokens), cacheRead: count(u.cache_read_input_tokens), cacheWrite: count(u.cache_creation_input_tokens) };
      this.ended = {
        at, kind: "end", outcome: ok ? "success" : "error",
        report: report || (ok ? "" : oneLine(r.subtype, MAX.note)),
        turns: count(r.num_turns), ms: count(r.duration_ms) || at - this.startedAt, tokens,
      };
      out.push(this.ended);
    }
    return out;
  }

  /** The process has gone. Its last event, if the stream never gave one. */
  finish({ code, signal, stopped }: PilotFinish = {}): PilotLogEvent | undefined {
    if (this.ended) return undefined;
    const at = this.now();
    const report = stopped ? "The pilot was stopped before it finished." : signal ? `The pilot was ended by ${oneLine(signal, MAX.note)} before it finished.` : `The pilot exited with code ${code ?? "unknown"} without a report.`;
    this.ended = { at, kind: "end", outcome: stopped ? "stopped" : "error", report, ms: at - this.startedAt };
    return this.ended;
  }

  note(text: string): PilotLogEvent {
    return { at: this.now(), kind: "note", text: pilotText(text, MAX.note) };
  }
}

/** A line from the file as something fit to send a page: only known kinds and fields, and all of it through the same filter again. */
export function cleanPilotEvent(raw: unknown): PilotLogEvent | undefined {
  const e = raw as Record<string, unknown> | null;
  if (!e || typeof e !== "object" || typeof e.at !== "number" || !Number.isFinite(e.at)) return undefined;
  const at = e.at;
  switch (e.kind) {
    case "start": return { at, kind: "start", goal: pilotText(e.goal, MAX.goal) };
    case "said": return { at, kind: "said", text: pilotText(e.text, MAX.said) };
    case "thinking": return { at, kind: "thinking", text: pilotText(e.text, MAX.thinking) };
    case "action": return { at, kind: "action", tool: oneLine(e.tool, MAX.name), text: oneLine(e.text, MAX.typed + 40) };
    case "result":
      if (e.tone !== "ok" && e.tone !== "refused" && e.tone !== "waiting") return undefined;
      return { at, kind: "result", tool: oneLine(e.tool, MAX.name), tone: e.tone, text: oneLine(e.text, MAX.result + 40) };
    case "note": return { at, kind: "note", text: pilotText(e.text, MAX.note) };
    case "humancheck": {
      if (e.state !== "needed" && e.state !== "cleared" && e.state !== "timeout") return undefined;
      const url = humanCheckUrl(e.url);
      return { at, kind: "humancheck", state: e.state, ...(url ? { url } : {}), text: oneLine(e.text, MAX.check) };
    }
    case "end": {
      if (e.outcome !== "success" && e.outcome !== "error" && e.outcome !== "stopped") return undefined;
      const t = e.tokens as Record<string, unknown> | undefined;
      return {
        at, kind: "end", outcome: e.outcome, report: pilotText(e.report, MAX.report),
        ...(typeof e.turns === "number" ? { turns: count(e.turns) } : {}),
        ...(typeof e.ms === "number" ? { ms: count(e.ms) } : {}),
        ...(t && typeof t === "object" ? { tokens: { input: count(t.input), output: count(t.output), cacheRead: count(t.cacheRead), cacheWrite: count(t.cacheWrite) } } : {}),
      };
    }
    default: return undefined;
  }
}
