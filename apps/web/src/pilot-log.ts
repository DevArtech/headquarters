import type { PilotLogEvent, PilotLogTokens } from "@hq/protocol";

/** Turns a pilot's events into what its window shows. No DOM here, so the tests can run it. */

/** A run of steps longer than this shows only its latest, with a way to see the rest. */
export const PILOT_STEPS_SHOWN = 4;
/** The most a page keeps. HQ sends the last 500 on connecting, and this bounds a long watch. */
export const PILOT_LOG_KEEP = 2000;

export interface PilotStep { text: string; times: number }
export type PilotBlock =
  | { type: "start"; key: string; at: number; goal: string }
  | { type: "said" | "thinking" | "note"; key: string; at: number; text: string }
  // screenshots are only counted, as nearly every step has one
  | { type: "steps"; key: string; at: number; steps: PilotStep[]; screenshots: number }
  // open: nothing has answered this wait yet
  | { type: "result"; key: string; at: number; tone: "ok" | "refused" | "waiting"; text: string; open: boolean }
  | { type: "end"; key: string; at: number; outcome: "success" | "error" | "stopped"; report: string; turns?: number; ms?: number; tokens?: PilotLogTokens }
  // a human check handed to the operator, and how it went. open: nothing has said it's over yet
  | { type: "check"; key: string; at: number; state: "needed" | "cleared" | "timeout"; url?: string; text: string; open: boolean };

/** What a human-check row says. All of it is plain text: the address is never a link. */
export function pilotCheckText(b: { state: "needed" | "cleared" | "timeout"; url?: string; text: string }): string {
  if (b.state === "cleared") return "The check is gone. The pilot carries on.";
  if (b.state === "timeout") return `Nobody did the check in time${b.url ? ` at ${b.url}` : ""}, so the pilot skips that page.`;
  return `${b.text || "A human check"}${b.url ? ` at ${b.url}` : ""}. Handed to you: the pilot is only watching.`;
}

export function pilotBlocks(events: readonly PilotLogEvent[]): PilotBlock[] {
  const blocks: PilotBlock[] = [];
  events.forEach((e, i) => {
    const key = `${e.at}-${i}`;
    const last = blocks[blocks.length - 1];
    switch (e.kind) {
      case "start":
        for (const b of blocks) if (b.type === "check") b.open = false;
        blocks.push({ type: "start", key, at: e.at, goal: e.goal });
        break;
      case "said": case "thinking": case "note": blocks.push({ type: e.kind, key, at: e.at, text: e.text }); break;
      case "action": {
        const steps = last?.type === "steps" ? last : undefined;
        const group = steps ?? { type: "steps" as const, key, at: e.at, steps: [], screenshots: 0 };
        if (!steps) blocks.push(group);
        if (e.tool === "screenshot") group.screenshots++;
        else if (group.steps.at(-1)?.text === e.text) group.steps.at(-1)!.times++;
        else group.steps.push({ text: e.text, times: 1 });
        break;
      }
      case "result": {
        // what a fill finally said is the answer to its wait
        if (e.tone !== "waiting") for (const b of blocks) if (b.type === "result" && b.tone === "waiting") b.open = false;
        blocks.push({ type: "result", key, at: e.at, tone: e.tone, text: e.text, open: e.tone === "waiting" });
        break;
      }
      case "humancheck": {
        if (e.state !== "needed") for (const b of blocks) if (b.type === "check") b.open = false;
        // the pilot can say it again while it waits; one open row is enough
        if (e.state === "needed" && blocks.some((b) => b.type === "check" && b.open)) break;
        blocks.push({ type: "check", key, at: e.at, state: e.state, ...(e.url ? { url: e.url } : {}), text: e.text, open: e.state === "needed" });
        break;
      }
      case "end": {
        for (const b of blocks) if (b.type === "result" || b.type === "check") b.open = false;
        // the report usually is the pilot's last words, which needn't show twice
        if (last?.type === "said" && e.report.startsWith(last.text.replace(/…$/, ""))) blocks.pop();
        blocks.push({ type: "end", key, at: e.at, outcome: e.outcome, report: e.report, turns: e.turns, ms: e.ms, tokens: e.tokens });
        break;
      }
    }
  });
  return blocks;
}

/** Whether what's in the log is over: a report since the last start, a process gone without one, or the session gone. */
export function pilotLogOver(events: readonly PilotLogEvent[], running: boolean, gone: boolean): { over: boolean; noReport: boolean } {
  const last = events.map((e) => e.kind).lastIndexOf("start");
  const reported = events.slice(last + 1).some((e) => e.kind === "end");
  const stoppedDead = !running && !!events.length && !reported;
  return { over: gone || reported || stoppedDead, noReport: stoppedDead };
}

export const pilotTime = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

const howLong = (ms: number) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : `${Math.round(ms / 1000)} s`);
const short = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export function pilotEndFacts(b: { turns?: number; ms?: number; tokens?: PilotLogTokens }): string[] {
  const facts: string[] = [];
  if (b.turns) facts.push(`${b.turns} ${b.turns === 1 ? "turn" : "turns"}`);
  if (b.ms) facts.push(howLong(b.ms));
  if (b.tokens) facts.push(`${short(b.tokens.input + b.tokens.cacheRead + b.tokens.cacheWrite)} tokens in`, `${short(b.tokens.output)} out`);
  return facts;
}

/** The pilot writes Markdown's bold now and then, and this shows only text, so the marks would be noise. */
export const pilotProse = (text: string) => text.replace(/\*\*/g, "");
