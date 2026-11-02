import { z } from "zod";

// ───────────────────────── Domain model ─────────────────────────

export const Harness = z.enum(["claude", "codex", "shell"]);
export type Harness = z.infer<typeof Harness>;

export const Lane = z.enum(["local", "cloud"]);
export type Lane = z.infer<typeof Lane>;

// reconnecting: HQ restarted while the task ran on a remote outpost; waiting for that outpost to report back
export const TaskStatus = z.enum(["queued", "running", "needs_input", "reconnecting", "done", "failed", "cancelled"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const AgentStatus = z.enum(["starting", "running", "waiting", "done", "failed"]);
export type AgentStatus = z.infer<typeof AgentStatus>;

export const HarnessInfo = z.object({
  id: Harness,
  available: z.boolean(),
  version: z.string().optional(),
  cloud: z.boolean().default(false), // adapter can list/track cloud sessions
});
export type HarnessInfo = z.infer<typeof HarnessInfo>;

export const Outpost = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  hostname: z.string(),
  home: z.string(),
  harnesses: z.array(HarnessInfo),
  status: z.enum(["online", "offline"]),
  lastSeen: z.number(),
  embedded: z.boolean().default(false),
  load: z.number().optional(),
  root: z.string().optional(), // absolute path of the outpost's Headquarters checkout (unset: outpost predates update_outpost)
  codeHash: z.string().optional(), // hash of the outpost's code files (see apps/outpost/src/code.ts), compared with HQ's own
  // set by HQ, never by the outpost: HQ refused its websocket because its HQ_TOKEN doesn't match (cleared when it connects again)
  authRejected: z.boolean().optional(),
  authRejectedAt: z.number().optional(), // last refusal
  usingPreviousToken: z.boolean().optional(), // connected with HQ_TOKEN_PREVIOUS: still to be moved to the current token
});
export type Outpost = z.infer<typeof Outpost>;

export const Agent = z.object({
  id: z.string(),
  outpostId: z.string(),
  taskId: z.string().optional(),
  harness: Harness,
  lane: Lane,
  status: AgentStatus,
  sessionId: z.string().optional(), // harness-native session id (resume / cloud handle)
  title: z.string().optional(),
  startedAt: z.number(),
  updatedAt: z.number(),
});
export type Agent = z.infer<typeof Agent>;

export const TaskEvent = z.object({
  ts: z.number(),
  type: z.string(), // text | tool_use | tool_result | status | error | result | finishing (payload { kind, text }: a result held until the harness process closes)
  payload: z.unknown(),
});
export type TaskEvent = z.infer<typeof TaskEvent>;

export const Task = z.object({
  id: z.string(),
  title: z.string(),
  instruction: z.string(),
  outpostId: z.string(),
  harness: Harness,
  lane: Lane,
  cwd: z.string().optional(),
  allowedTools: z.array(z.string()).optional(), // extra tools / permission rules for its agent, e.g. "Bash(pnpm install:*)" (reused by restarts and follow-ups)
  status: TaskStatus,
  createdBy: z.enum(["user", "garth"]),
  createdAt: z.number(),
  updatedAt: z.number(),
  agentId: z.string().optional(),
  channelId: z.string().optional(), // G.A.R.T.H. channel that dispatched it; results are reported there
  topic: z.string().optional(), // the cloud of related work it belongs to (named by G.A.R.T.H., else inferred)
  parentIds: z.array(z.string()).optional(), // earlier tasks it came from or builds on (follow-ups, retries, fixes); any number, in any cloud
  fromOperator: z.boolean().optional(), // the operator asked for it, so it hangs off G.A.R.T.H. too (unset: parentless, or following up a task that didn't fail)
  result: z.string().optional(),
  error: z.string().optional(),
  reconnectingSince: z.number().optional(), // while reconnecting: when HQ came back up and lost sight of it
  events: z.array(TaskEvent), // in UI snapshots only the most recent few; the full list is GET /api/tasks/:id/events
  eventCount: z.number().optional(), // UI snapshots: how many events the task has in all (unset in saved state)
});
export type Task = z.infer<typeof Task>;

export const Notification = z.object({
  id: z.string(),
  ts: z.number(),
  level: z.enum(["info", "success", "warn", "error"]),
  title: z.string(),
  body: z.string().optional(),
  taskId: z.string().optional(),
  channelId: z.string().optional(), // channel a decision's answer is routed back to
  decision: z
    .object({ question: z.string(), options: z.array(z.string()), answer: z.string().optional() })
    .optional(),
  read: z.boolean().default(false),
});
export type Notification = z.infer<typeof Notification>;

export const GarthMessage = z.object({
  id: z.string(),
  ts: z.number(),
  role: z.enum(["user", "garth", "system"]),
  text: z.string(),
});
export type GarthMessage = z.infer<typeof GarthMessage>;

export const GarthState = z.enum(["idle", "thinking", "speaking", "alert"]);
export type GarthState = z.infer<typeof GarthState>;

/** The agent harness G.A.R.T.H. thinks with. Chosen per channel, switchable live. */
export const GarthBrainKind = z.enum(["claude-code", "codex", "cursor", "antigravity", "api"]);
export type GarthBrainKind = z.infer<typeof GarthBrainKind>;
export const BRAIN_NAME: Record<GarthBrainKind, string> = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", antigravity: "Antigravity", api: "Claude API" };

/**
 * Operator settings: the defaults applied to new channels and when the UI is loaded.
 * Changed from the settings panel or by asking G.A.R.T.H.
 */
export interface Settings {
  brain?: GarthBrainKind; // brain for new channels (unset = the preferred installed one)
  model?: string; // model for that brain (unset = its default)
  startupChannel: string; // channel opened on page load: "last" | "general" | "new" | a channel id
  voice?: string; // Kokoro voice id (unset = GARTH_VOICE)
  voiceSpeed?: number; // 0.5–2 (unset = GARTH_VOICE_SPEED)
  voiceOn: boolean; // whether speech starts on when the page loads
  pushEnabled?: boolean; // phone (Web Push) notifications at all (unset = on)
  pushLevels?: PushLevel[]; // which notifications reach the phone (unset = DEFAULT_PUSH_LEVELS)
  quietHours?: { start: string; end: string }; // local "HH:MM"; inside them only errors and decisions push
  // G.A.R.T.H. calling the operator (apps/hq/src/twilio.ts). Only an operator's own turn can change these, never POST /api/settings
  callOnFailure?: boolean; // an [event] turn about a failed task may call (unset = no)
  callMinIntervalMinutes?: number; // at least this long between calls (unset = 5)
  callsPerDay?: number; // at most this many calls in any 24 hours (unset = 6)
}

/** What a phone notification can be: a notification level, a decision request or a scheduled reminder. */
export const PushLevel = z.enum(["error", "warn", "decision", "reminder", "success", "info"]);
export type PushLevel = z.infer<typeof PushLevel>;
export const DEFAULT_PUSH_LEVELS: PushLevel[] = ["error", "warn", "decision", "reminder"];

// ───────────────────── generative UI ─────────────────────

/**
 * Panels G.A.R.T.H. puts on the operator's screen (show_ui), built from a fixed catalog of blocks that the
 * UI renders in its own style: the declarative kind of generative UI (as in A2UI). `html` is the open-ended
 * escape hatch for what the catalog can't draw; it runs in a sandboxed iframe with no network.
 */
const Tone = z.enum(["neutral", "info", "good", "warn", "bad"]);
const short = z.string().max(200);
const Cell = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]);
export const UiBlock = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), text: short }),
  z.object({ type: z.literal("text"), text: z.string().max(8000) }),
  z.object({ type: z.literal("callout"), tone: Tone.default("info"), title: short.optional(), text: z.string().max(4000) }),
  z.object({ type: z.literal("stats"), items: z.array(z.object({ label: short, value: z.union([short, z.number()]), hint: short.optional(), tone: Tone.optional() })).min(1).max(8) }),
  z.object({ type: z.literal("kv"), items: z.array(z.object({ key: short, value: z.union([z.string().max(2000), z.number()]) })).min(1).max(40) }),
  z.object({ type: z.literal("list"), items: z.array(z.string().max(2000)).min(1).max(60), ordered: z.boolean().optional() }),
  z.object({
    type: z.literal("steps"),
    items: z.array(z.object({ title: short, detail: z.string().max(1000).optional(), status: z.enum(["done", "active", "pending", "failed"]).optional() })).min(1).max(30),
  }),
  z.object({ type: z.literal("table"), columns: z.array(short).min(1).max(12), rows: z.array(z.array(Cell).max(12)).max(200) }),
  z.object({
    type: z.literal("chart"),
    kind: z.enum(["bar", "line"]),
    title: short.optional(),
    labels: z.array(z.string().max(60)).min(1).max(60),
    series: z.array(z.object({ name: z.string().max(60), values: z.array(z.number().nullable()) })).min(1).max(4),
    unit: z.string().max(12).optional(),
  }),
  z.object({ type: z.literal("progress"), label: short, value: z.number(), max: z.number().positive().default(100), tone: Tone.optional() }),
  z.object({ type: z.literal("code"), code: z.string().max(20000), language: z.string().max(20).optional() }),
  z.object({ type: z.literal("task"), taskId: z.string() }),
  z.object({ type: z.literal("actions"), items: z.array(z.object({ label: z.string().max(40), say: z.string().max(1000) })).min(1).max(5) }),
  z.object({ type: z.literal("html"), html: z.string().max(60000), height: z.number().min(40).max(800).optional() }),
]);
export type UiBlock = z.infer<typeof UiBlock>;

export const Surface = z.object({
  id: z.string(),
  title: z.string().max(80),
  blocks: z.array(UiBlock).min(1).max(40),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Surface = z.infer<typeof Surface>;

/** A G.A.R.T.H. channel: its own conversation (and harness session). */
export interface ChannelView {
  id: string;
  name: string;
  state: GarthState;
  brain: GarthBrainKind;
  model?: string; // unset = the harness default
  updatedAt: number;
  transcript: GarthMessage[]; // most recent messages
  surfaces: Surface[]; // panels G.A.R.T.H. has on screen in this channel, newest first
}

/**
 * Something G.A.R.T.H. asked to be woken for (apps/hq/src/schedules.ts). Exactly one timing is set:
 * `at` (one-off), `everyMinutes` (interval) or `dailyAt` ("HH:MM", HQ machine's local time).
 */
export interface Schedule {
  id: string;
  channelId: string;
  note: string; // what to do when it fires, as an instruction to G.A.R.T.H.'s future self
  createdAt: number;
  at?: number;
  everyMinutes?: number;
  dailyAt?: string;
  weekdaysOnly?: boolean; // dailyAt only
  taskId?: string;
  lastFiredAt?: number;
  nextAt: number;
  noCall?: boolean; // not set by the operator's own turn (a task's event, say), so its firing can't call the operator
}

/** Full world snapshot pushed to the UI on every change. */
export interface Snapshot {
  hq: { id: string; name: string; startedAt: number };
  outposts: Outpost[];
  agents: Agent[];
  tasks: Task[]; // each with only its last few events, and eventCount
  notifications: Notification[];
  garth: { state: GarthState; channels: ChannelView[]; brains: GarthBrainKind[]; speaker?: string }; // speaker: the page that reads replies aloud
  settings: Settings; // channels: most recently active first; brains: available here
  schedules?: Schedule[]; // soonest first
}

// ───────────────────── Outpost ⇄ HQ wire protocol ─────────────────────

export const Ops = {
  "fs.list": { args: z.object({ path: z.string() }) },
  "fs.read": { args: z.object({ path: z.string(), maxBytes: z.number().optional() }) },
  "fs.write": { args: z.object({ path: z.string(), content: z.string() }) },
  exec: { args: z.object({ cmd: z.string(), cwd: z.string().optional(), timeoutMs: z.number().optional() }) },
  "agent.run": {
    args: z.object({
      taskId: z.string(),
      harness: Harness,
      lane: Lane,
      instruction: z.string(),
      cwd: z.string().optional(),
      allowedTools: z.array(z.string()).optional(), // extra tools / permission rules on top of the harness defaults (claude only; older outposts ignore it)
    }),
  },
  // allowedTools: the task's extra rules again, for a follow-up on an outpost that no longer remembers them
  "agent.send": { args: z.object({ agentId: z.string(), text: z.string(), allowedTools: z.array(z.string()).optional() }) },
  "agent.cancel": { args: z.object({ agentId: z.string() }) },
  "cloud.list": { args: z.object({ harness: Harness }) },
  // update_outpost (apps/hq/src/deploy.ts). Paths are relative to the outpost's own checkout root and limited to its code files.
  "files.manifest": { args: z.object({}) }, // → { [relativePath]: sha1 }
  "files.write": {
    args: z.object({
      deployId: z.string(), // a new id starts a new backup set (the previous deploy's .bak files are dropped)
      files: z.array(z.object({ path: z.string(), content: z.string(), sha1: z.string() })), // content: base64
      remove: z.array(z.string()).optional(), // only under apps/outpost/src and packages/protocol/src
    }),
  },
  "files.rollback": { args: z.object({ scope: z.enum(["deps", "source", "all"]), dryRun: z.boolean().optional() }) },
} as const;
export type Op = keyof typeof Ops;
export type OpArgs<K extends Op> = z.infer<(typeof Ops)[K]["args"]>;

export const Request = z.object({
  type: z.literal("req"),
  id: z.string(),
  op: z.enum(Object.keys(Ops) as [Op, ...Op[]]),
  args: z.unknown(),
});
export type Request = z.infer<typeof Request>;

export const Response = z.object({
  type: z.literal("res"),
  id: z.string(),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.string().optional(),
});
export type Response = z.infer<typeof Response>;

export const Hello = z.object({
  type: z.literal("hello"),
  outpost: Outpost.omit({ status: true, lastSeen: true }),
});
export const Heartbeat = z.object({ type: z.literal("heartbeat"), load: z.number().optional() });
export const AgentsSync = z.object({ type: z.literal("agents"), agents: z.array(Agent) });
export const AgentEvent = z.object({
  type: z.literal("event"),
  taskId: z.string(),
  agentId: z.string(),
  event: TaskEvent,
});

export const OutpostToHq = z.discriminatedUnion("type", [Hello, Heartbeat, Response, AgentsSync, AgentEvent]);
export type OutpostToHq = z.infer<typeof OutpostToHq>;
export const HqToOutpost = z.discriminatedUnion("type", [Request]);
export type HqToOutpost = z.infer<typeof HqToOutpost>;

// ───────────────────── HQ → UI ─────────────────────

export type HqToUi =
  | { type: "snapshot"; state: Snapshot }
  | { type: "garth.delta"; channelId: string; text: string }
  | { type: "garth.activity"; channelId: string; text: string }
  // G.A.R.T.H. is reading from this task or outpost: a pulse runs down the lanes to it
  | { type: "garth.reach"; targetId: string }
  | { type: "task.event"; taskId: string; event: TaskEvent }
  // an outpost's heartbeat, without a snapshot: keeps the orb's heartbeat flash and load live between snapshots
  | { type: "outpost.beat"; outpostId: string; lastSeen: number; load?: number };

// ───────────────────── helpers ─────────────────────

/**
 * For speech only: "G.A.R.T.H." and dotted variants ("G. A. R. T. H.", "g.a.r.t.h") become "GARTH", which
 * the voice says as a word instead of spelling out letters. A full stop that ended the sentence is kept;
 * one that was only part of the abbreviation ("G.A.R.T.H. is ready", "G.A.R.T.H.'s") is dropped.
 */
export function speakName(text: string): string {
  return text
    .replace(/\bG\s*\.\s*A\s*\.\s*R\s*\.\s*T\s*\.\s*H\b/gi, "GARTH")
    .replace(/GARTH\.(?=\s+[a-z]|['’,;:)])/g, "GARTH");
}

// ───────────────────── task lineage ─────────────────────

const failedOrCancelled = (t: Pick<Task, "status">) => t.status === "failed" || t.status === "cancelled";

/**
 * Whether a task hangs off G.A.R.T.H. itself: it has no parents, or the operator asked for it (a follow-up
 * on earlier results). A task that only exists because its parents failed hangs off them alone.
 */
export function fromGarth(t: Pick<Task, "fromOperator">, parents: Array<Pick<Task, "status">>): boolean {
  return !parents.length || (t.fromOperator ?? !parents.every(failedOrCancelled));
}

/** A task's parents. Tasks saved before parentIds existed (until HQ files them again) name one as parentId. */
export const parentIdsOf = (t: Task): string[] => t.parentIds ?? ((t as { parentId?: string }).parentId ? [(t as { parentId?: string }).parentId!] : []);

/** How a task relates to its parent, for the graph and the inspector. */
export const lineageKind = (parent: Pick<Task, "status">): "retry" | "lineage" => (failedOrCancelled(parent) ? "retry" : "lineage");

// ───────────────────── task topics ─────────────────────

const STOP = new Set(
  ("the and for with from that this into onto over under about after before then than when what which while where who whom why how " +
    "are was were been being have has had having does did doing done will would could should shall may might must can cannot " +
    "you your yours our ours they them their there here its it's not but all any each every some such only own same other more most " +
    "very just also too out off once again further use using make made write find run see get got new now today date "
  ).split(" "),
);
const stem = (w: string) => (w.length > 5 ? w.replace(/(ing|ed|es|s)$/, "") : w.length > 3 ? w.replace(/s$/, "") : w);
const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)).map(stem);

/** A task's weighted terms: its title counts three times over, the start of its instruction once per mention (capped). */
export function taskTerms(t: { title: string; instruction: string }): Map<string, number> {
  const m = new Map<string, number>();
  for (const w of words(t.title)) m.set(w, (m.get(w) ?? 0) + 3);
  for (const w of words(t.instruction.slice(0, 1500))) m.set(w, Math.min(3, (m.get(w) ?? 0) + 1));
  return m;
}

/** Cosine similarity of two term bags, 0–1. */
export function termSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0, na = 0, nb = 0;
  for (const [w, x] of a) (na += x * x), (dot += x * (b.get(w) ?? 0));
  for (const x of b.values()) nb += x * x;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const GENERIC_DIRS = new Set(["documents", "desktop", "downloads", "home", "users", "src", "tmp", "projects", "code", "dev", "repos", "work", "~"]);

/**
 * The cloud a task belongs to when nobody named one: the topic of the most similar earlier task, else the
 * project folder it runs in, else the first words of its title.
 */
export function inferTopic(t: { title: string; instruction: string; cwd?: string }, earlier: Array<Pick<Task, "title" | "instruction" | "topic">>): string {
  const terms = taskTerms(t);
  let best = { topic: "", score: 0 };
  for (const e of earlier) {
    if (!e.topic) continue;
    const score = termSimilarity(terms, taskTerms(e));
    if (score > best.score) best = { topic: e.topic, score };
  }
  if (best.score >= 0.25) return best.topic;
  const parts = (t.cwd ?? "").split(/[\\/]+/).filter(Boolean);
  const dir = parts.at(-1);
  if (dir && parts.length > 3 && !GENERIC_DIRS.has(dir.toLowerCase())) return dir;
  const head = t.title.split(/\s+/).filter((w) => !STOP.has(w.toLowerCase())).slice(0, 3).join(" ");
  return head || "Unsorted";
}

export const newId = (prefix = "") =>
  prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
