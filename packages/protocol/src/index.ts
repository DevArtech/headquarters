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
  model: z.string().optional(), // the model its agent runs on (claude only, e.g. "claude-fable-5-2"); the harness's default without it
  advisor: z.string().optional(), // a stronger model its agent can consult (claude only: `claude --advisor`)
  expert: z.string().optional(), // the Expert it runs with (docs/experts-plan.md): its soul, memory map and tools go with the instruction
  isolate: z.boolean().optional(), // false: run in place, without a worktree of its own (unset: isolated when its cwd is in a git repo; docs/isolation.md)
  review: z.boolean().optional(), // true: always review before merging back; false: never; unset: only a major change
  readOnly: z.boolean().optional(), // its agent may read and run tests, never edit (a reviewer)
  reviewOf: z.string().optional(), // a reviewer: the task whose work it reviews
  worktree: z.object({ branch: z.string(), path: z.string(), base: z.string() }).optional(), // where its isolated run is (or was)
  landing: z.object({ stage: z.enum(["checking", "reviewing", "merging"]), reviewTaskId: z.string().optional() }).optional(), // its work is being checked, reviewed or merged back
  status: TaskStatus,
  createdBy: z.enum(["user", "garth"]),
  createdAt: z.number(),
  updatedAt: z.number(),
  agentId: z.string().optional(),
  sessionId: z.string().optional(), // its agent's latest harness session, so a follow-up can resume it after the outpost has dropped that agent
  channelId: z.string().optional(), // G.A.R.T.H. channel that dispatched it; results are reported there
  topic: z.string().optional(), // the cloud of related work it belongs to (named by G.A.R.T.H., else inferred)
  parentIds: z.array(z.string()).optional(), // earlier tasks it came from or builds on (follow-ups, retries, fixes); any number, in any cloud
  fromOperator: z.boolean().optional(), // the operator asked for it, so it hangs off G.A.R.T.H. too (unset: parentless, or following up a task that didn't fail)
  result: z.string().optional(),
  error: z.string().optional(),
  // failed because a subscription's usage limit was hit, not because the work went wrong: Headquarters wakes G.A.R.T.H.
  // to resume it once the limit resets (apps/hq/src/usage-wakes.ts). estimated: the reset time couldn't be read
  usageLimit: z.object({ service: z.enum(["claude", "codex"]), resetsAt: z.number(), estimated: z.boolean().optional(), window: z.string().optional() }).optional(),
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
  runId: z.string().optional(), // the pilot run a notice tells the end of (pilot-human-check.ts), so it can be found again after a crash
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
export const GarthBrainKind = z.enum(["claude-code", "codex", "cursor", "antigravity", "api", "local"]);
export type GarthBrainKind = z.infer<typeof GarthBrainKind>;
export const BRAIN_NAME: Record<GarthBrainKind, string> = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", antigravity: "Antigravity", api: "Claude API", local: "Local" };

export const BRAIN_COMMANDS = [
  { name: "/harnesses", parameters: ["harness", "model-id"], signature: "[harness] [model-id]", description: "List harnesses or models, or select a harness and model" },
  { name: "/harness", parameters: ["harness", "model-id"], signature: "[harness] [model-id]", description: "Show or change the current harness" },
  { name: "/brain", parameters: ["harness", "model-id"], signature: "[harness] [model-id]", description: "Alias for /harness" },
  { name: "/models", parameters: ["harness"], signature: "[harness]", description: "List model IDs for a harness" },
  { name: "/model", parameters: ["model-id"], signature: "[model-id]", description: "Show or change the current model" },
] as const;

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
  bcl?: boolean; // billion-context-lite (tools/bcl): G.A.R.T.H.'s Claude Code, Codex and API brains reach their APIs through it, from each process's next start (unset = off)
  bclElide?: boolean; // bcl phase 2: stale tool output elided from G.A.R.T.H.'s Claude Code requests, read back with bcl_recall; needs bcl on; from each process's next start (unset = off)
  bclFold?: boolean; // bcl phase 3: old exchanges folded into summaries (the local model's while it is up, else extractive) and old tool-result images elided, read back with bcl_recall; needs bclElide on; at once for requests already elided (unset = off)
  bclShare?: boolean; // all brains share a channel's context (docs/brains.md): a switched-to brain gets the channel's context pack (bcl's fold summaries and the recent turns), and Codex and the API brain get the channel's bcl key and bcl_recall as Claude Code has them; false = the old recap only (unset = on)
  carAutoplay?: CarAutoplayMode; // when the phone connects to Android Auto, resume the Jellyfin playlist from the last song he played (else Car Songs shuffled) if nothing is playing; or shuffle, inorder, off (unset = resume)
  // G.A.R.T.H. calling the operator (apps/hq/src/twilio.ts). Only an operator's own turn can change these, never POST /api/settings
  callOnFailure?: boolean; // an [event] turn about a failed task may call (unset = no)
  callMinIntervalMinutes?: number; // at least this long between calls (unset = 5)
  callsPerDay?: number; // at most this many calls in any 24 hours (unset = 6)
}

/** What the phone's Jellyfin does when it connects to the car: nothing, resume from the last song he played, Car Songs shuffled, or in its order. */
export const CarAutoplayMode = z.enum(["off", "resume", "shuffle", "inorder"]);
export type CarAutoplayMode = z.infer<typeof CarAutoplayMode>;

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
  // a message, shown verbatim: a draft awaiting the operator's yes, one that came in, or one sent
  z.object({
    type: z.literal("message"),
    direction: z.enum(["draft", "incoming", "sent"]),
    who: short, // the recipient of a draft or a sent one, the sender of an incoming one
    via: z.string().max(40).optional(), // Signal, SMS, …
    at: z.string().max(60).optional(), // when, as words
    text: z.string().max(20000),
  }),
  // "test-card" or one of the operator's attachments, by id (show_ui resolves a URL or path to it); nothing else can be read
  z.object({ type: z.literal("image"), source: z.string().max(240), alt: z.string().max(300).optional() }),
  // a product card: its picture (by the image block's rules) on the left, what it is on the right, to read both at once
  z.object({
    type: z.literal("product"),
    source: z.string().max(240),
    alt: z.string().max(300).optional(),
    title: z.string().min(1).max(200),
    subtitle: short.optional(),
    price: z.union([z.string().max(60), z.number()]).optional(),
    details: z.array(z.object({ key: z.string().max(60), value: z.union([z.string().max(300), z.number()]) })).max(12).optional(),
    note: z.string().max(500).optional(),
  }),
  // karaoke mode (apps/hq/src/karaoke.ts): the song playing on Spotify, its lines by start time (ms), each line's
  // word starts in w (one per whitespace-separated word; ESTIMATED unless the lyrics had word stamps), when the line's
  // singing ends in e (no word is current after it), and where playback stood at atEpochMs by HQ's clock.
  // The car and the web animate from the anchor themselves; HQ sends a new one on a track change, play/pause, seek or drift.
  z.object({
    type: z.literal("lyrics"),
    title: z.string().max(200),
    artist: z.string().max(200).optional(),
    lines: z.array(z.object({ t: z.number().min(0), text: z.string().max(400), w: z.array(z.number().min(0)).max(80).optional(), e: z.number().min(0).optional() })).max(600),
    anchor: z.object({ progressMs: z.number().min(0), atEpochMs: z.number(), playing: z.boolean() }),
    durationMs: z.number().min(0).optional(),
    synced: z.boolean(),
    // shown when there's nothing to sing along to: "No synced lyrics", "Instrumental", "Nothing playing"
    note: z.string().max(200).optional(),
    // the calmer view the operator can ask for: the current line only, no word highlight
    linesOnly: z.boolean().optional(),
  }),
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

// ───────────────────── subscription usage ─────────────────────

/**
 * How much of each subscription is used. Probes run on the outposts (apps/outpost/src/usage) and send only what is
 * here: figures, reset times, plan, source, reading time and a SHA-256 of the account's identity. Tokens, CSRF tokens,
 * emails and raw responses never leave the device.
 */
export const UsageService = z.enum(["claude", "codex", "cursor", "antigravity"]);
export type UsageService = z.infer<typeof UsageService>;
export const USAGE_SERVICE_NAME: Record<UsageService, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", antigravity: "Antigravity" };
/** Older than this, a reading is shown as stale. */
export const USAGE_STALE_MS = 30 * 60_000;

const usageName = z.string().regex(/^[\w .+()/-]{1,48}$/);
export const UsageWindow = z.object({
  id: usageName, // "five_hour", "seven_day", "cycle"…
  label: usageName, // "5h", "7d"…
  usedPercent: z.number().min(0).max(100).optional(), // unset: unknown, never zero
  resetsAt: z.number().optional(), // ms
  readAt: z.number().optional(), // set by HQ on a window carried over from an earlier reading
});
export type UsageWindow = z.infer<typeof UsageWindow>;

/**
 * Credits that reset a service's rate limits, on a service that has them (Codex and Claude today). Absent: none reported, or this
 * outpost is too old to say, and nothing is shown. An older HQ drops the field unread. Credit ids stay on the device.
 */
export const UsageResets = z.object({
  available: z.number().int().min(0).max(1000),
  title: usageName.optional(), // what one resets, in the service's words
  nextExpiresAt: z.number().optional(), // ms
});
export type UsageResets = z.infer<typeof UsageResets>;

/**
 * How burning a reset ended. failed: it didn't happen, and its reason says why, such as a cooldown or a rate limit to wait
 * out (kept out of this list so an HQ or page older than the outpost still understands). unknown: it may have, so only the
 * same key may be tried again.
 */
export const ResetOutcome = z.enum(["reset", "nothingToReset", "noCredit", "alreadyRedeemed", "failed", "unknown"]);
export type ResetOutcome = z.infer<typeof ResetOutcome>;

export const UsageReading = z.object({
  service: UsageService,
  account: z.string().regex(/^[a-f0-9]{64}$/), // SHA-256 of the account's identity
  plan: usageName.optional(),
  source: usageName,
  readAt: z.number(),
  windows: z.array(UsageWindow).max(12), // none: signed in, figures unavailable (see reason)
  credits: z.number().optional(),
  resets: UsageResets.optional(),
  reason: z.string().max(160).optional(),
  link: z.string().regex(/^https:\/\/[\w./?=&-]{1,180}$/).optional(), // where the operator can see the figures instead
});
export type UsageReading = z.infer<typeof UsageReading>;

/** One account as HQ shows it, on the graph and in usage_status. */
export interface UsageAccount {
  key: string;
  service: UsageService;
  plan?: string;
  source?: string;
  readAt?: number; // unset: no reading at all
  stale: boolean;
  /** Expired: its reset time has passed since it was read, so it says nothing about now (usedPercent is removed). */
  windows: Array<UsageWindow & { expired?: boolean }>;
  credits?: number;
  outposts: Array<{ id: string; name: string; online: boolean }>;
  /** Why figures are missing or may be old, per what the outposts last said. */
  reasons: string[];
  link?: string;
  /** Absent: no reset credits to speak of here. */
  resets?: UsageResetsView;
}

export interface UsageResetsView {
  available?: number; // unset: unknown, never zero
  title?: string;
  nextExpiresAt?: number;
  /** The outposts whose recent reading reported resets for this account: only these can burn one. */
  outposts: Array<{ id: string; name: string; online: boolean }>;
  burning?: boolean;
  /** The latest attempt was left unknown: only that attempt, with its key, can run again. */
  unresolved?: boolean;
  last?: { outcome: ResetOutcome; at: number; reason?: string };
}

/** Whether a window still says something about now: its reset, if known, hasn't passed. */
export const usageWindowCurrent = (w: Pick<UsageWindow, "resetsAt">, now: number) => w.resetsAt === undefined || w.resetsAt > now;

/** Last line of defence for free text from a probe: nothing shaped like an email, a bearer value or a long token survives. */
export function scrubUsageText(text: string, max = 160): string {
  return text
    .replace(/[^\s@"']+@[^\s@"']+/g, "[email]")
    .replace(/\b(bearer|token|csrf\w*|authorization|cookie)\b\s*[:=]?\s*\S+/gi, "$1 [hidden]")
    .replace(/\b[\w-]+\.[\w-]+\.[\w-]{8,}\b/g, "[hidden]") // a JWT
    .replace(/\b[\w+/=-]{24,}\b/g, "[hidden]")
    .slice(0, max);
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
  usage?: UsageAccount[];
  canvas?: CanvasPointer; // only a pointer: a canvas can hold megabytes, and every page gets every snapshot
  experts?: ExpertView[]; // a few dozen bytes each; refreshed only when the Experts store changes
}

/**
 * An Expert, as the graph shows it: only counts and a name. The soul's "when to use me" lines and the rest are fetched
 * when a card opens (GET /api/experts). state: "ready" once its search index is built, else "building".
 */
export interface ExpertView {
  id: string;
  name: string;
  notes: number;
  sources: number;
  state: "building" | "ready";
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
      model: z.string().optional(), // the model to run on (claude only; older outposts ignore it and use their default)
      advisor: z.string().optional(), // the advisor model for that run (claude only; older outposts ignore it)
      isolate: z.boolean().optional(), // run in a worktree of its own when the cwd is in a git repo (claude and codex; older outposts ignore it)
      readOnly: z.boolean().optional(), // read and test only, no edits (claude: tool limits; codex: --sandbox read-only)
    }),
  },
  // allowedTools: the task's extra rules again, for a follow-up on an outpost that no longer remembers them
  // the rest: what an outpost needs to resume a session it no longer has an agent for (older outposts ignore them and refuse).
  // Answers { ok, queued? }: queued means a process of this session is still alive, and the message follows when it closes.
  "agent.send": {
    args: z.object({
      agentId: z.string(),
      text: z.string(),
      allowedTools: z.array(z.string()).optional(),
      model: z.string().optional(), // the task's model again, so a follow-up stays on it
      advisor: z.string().optional(), // the task's advisor again, likewise
      sessionId: z.string().optional(),
      taskId: z.string().optional(),
      harness: Harness.optional(),
      lane: Lane.optional(),
      cwd: z.string().optional(),
      isolate: z.boolean().optional(), // the task runs in its worktree: the follow-up goes there too (made again if it was merged)
      readOnly: z.boolean().optional(),
    }),
  },
  "agent.cancel": { args: z.object({ agentId: z.string() }) },
  // a task's worktree (apps/outpost/src/worktree.ts): record its work and say what changed; apply it to the main tree; take it away.
  // An outpost without them answers "unsupported op", and HQ then leaves the work where it is.
  "worktree.status": { args: z.object({ taskId: z.string() }) }, // → { branch, path, base, head, files: [{ path, added, removed }], lines }
  "worktree.merge": { args: z.object({ taskId: z.string() }) }, // → { ok: true, branch, files } | { ok: false, branch, path, conflicts, reason }
  "worktree.remove": { args: z.object({ taskId: z.string(), dropBranch: z.boolean().optional() }) },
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
  // reset credits (apps/hq/src/usage-resets.ts is the only caller). HQ asks only an outpost whose reading reported them:
  // an older one can't parse these and would never answer
  "usage.resets.read": { args: z.object({ service: UsageService, account: z.string().regex(/^[a-f0-9]{64}$/) }) }, // → { reading? }
  "usage.resets.consume": { args: z.object({ service: UsageService, account: z.string().regex(/^[a-f0-9]{64}$/), idempotencyKey: z.string().uuid() }) }, // → { outcome, reason? }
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

/**
 * An outpost's usage report. The items are checked one by one on arrival (apps/hq/src/usage.ts), so one bad reading
 * doesn't lose the rest. scanned: services it could check, so an account it doesn't list has signed out here. Outposts
 * from before this message simply never send it, and HQ only ever receives it: there is no request to fail on them.
 */
export const UsageReport = z.object({
  type: z.literal("usage"),
  readings: z.array(z.unknown()).max(50),
  scanned: z.array(z.unknown()).max(10).optional(),
  problems: z.array(z.unknown()).max(10).optional(), // { service, reason }: a service it could not check
});
export type UsageReport = z.infer<typeof UsageReport>;

export const OutpostToHq = z.discriminatedUnion("type", [Hello, Heartbeat, Response, AgentsSync, AgentEvent, UsageReport]);
export type OutpostToHq = z.infer<typeof OutpostToHq>;
export const HqToOutpost = z.discriminatedUnion("type", [Request]);
export type HqToOutpost = z.infer<typeof HqToOutpost>;

// ───────────────────── the canvas (G.A.R.T.H.'s full-screen windows) ─────────────────────

/** The policy every canvas HTML frame starts with: inline script and style, data: and blob: media, no network at all. */
export const CANVAS_FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'";
/** What an embed window's frame may do. allow-same-origin is safe only because HQ refuses to be framed and refuses its own hosts as embeds. */
export const CANVAS_EMBED_SANDBOX = "allow-scripts allow-same-origin allow-presentation";
export const CANVAS_EMBED_ALLOW = "autoplay; encrypted-media; picture-in-picture; fullscreen";
/**
 * HQ's own pages an embed window may show by path, on HQ's origin with the login cookie: the live printer panel, whole or
 * in its pieces (printer-page.ts in apps/hq). HQ lets
 * exactly these be framed, and only by its own page (api.ts); every other embed must be a public https site.
 */
export const SAME_ORIGIN_EMBEDS = ["/printer", "/printer/camera", "/printer/job", "/printer/controls"] as const;
/** The path, if this embed URL is one of HQ's own panels ("/printer"), else undefined. */
export function sameOriginEmbedPath(url: string): string | undefined {
  return (SAME_ORIGIN_EMBEDS as readonly string[]).includes(url) ? url : undefined;
}
/** What an own-panel frame may do: it is HQ's own code, but it still mustn't navigate the app or open pop-ups. */
export const CANVAS_OWN_EMBED_SANDBOX = "allow-scripts allow-same-origin";
/** Tells an embedded site HQ's origin and nothing more. YouTube refuses to play with no referrer at all (its Error 153). */
export const CANVAS_EMBED_REFERRER = "strict-origin-when-cross-origin";

/**
 * The whole document of an HTML window. The CSP comes first, before anything of G.A.R.T.H.'s is parsed. The first
 * script beats {ready: nonce} to the parent and removes itself, so the nonce lives only in its closure: a page this
 * frame navigates to can't beat, and is removed for going silent.
 */
export function canvasFrameDoc(html: string, nonce: string): string {
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CANVAS_FRAME_CSP}"><meta charset="utf-8">` +
    `<script>(()=>{const n=${JSON.stringify(nonce)},p=parent,m=window.postMessage,s=setInterval,b=()=>m.call(p,{ready:n},"*");b();s(b,2000);document.currentScript.remove()})()</script>` +
    `<style>:root{color-scheme:dark}html,body{margin:0;background:transparent;color:#dbe7f6;font:13px/1.5 system-ui,sans-serif}*{box-sizing:border-box}</style>` +
    `</head><body>${html}</body></html>`;
}

/** The canvas pointer is all that goes in a snapshot: the content is fetched from /api/canvas. */
export interface CanvasPointer { id: string; rev: number }

/** What a window's geometry may be, in canvas pixels. Everything from a tool or a page is clamped to these. */
export const CANVAS_BOUNDS = { x: [-100_000, 100_000], y: [-100_000, 100_000], width: [160, 4000], height: [120, 4000], z: [0, 1_000_000] } as const;
export type CanvasGeometryKey = keyof typeof CANVAS_BOUNDS;
export const CANVAS_DEFAULT_SIZE = { width: 560, height: 380 };
/** How wide a row of windows gets before default placement starts another: two at the default size. */
export const CANVAS_ROW_WIDTH = 1136;
const CANVAS_GAP = 16;

export const canvasClamp = (key: CanvasGeometryKey, v: number) => Math.round(Math.min(CANVAS_BOUNDS[key][1], Math.max(CANVAS_BOUNDS[key][0], v)));

export interface CanvasRect { x: number; y: number; width: number; height: number }
/** A window's place, without its content. pinned: the operator moved or resized it, so tools leave it. auto: HQ chose the place, so a phone may flow it to fit. */
export interface CanvasGeometry extends CanvasRect { id: string; z: number; pinned?: boolean; auto?: boolean }

/**
 * The first place a window this size overlaps nothing: along rows no wider than rowWidth, top first, then left. A place
 * below everything is always free, so this always finds one.
 */
export function canvasFreeSpot(taken: readonly CanvasRect[], width: number, height: number, rowWidth: number = CANVAS_ROW_WIDTH): { x: number; y: number } {
  const clear = (x: number, y: number) => taken.every((r) => x + width + CANVAS_GAP <= r.x || r.x + r.width + CANVAS_GAP <= x || y + height + CANVAS_GAP <= r.y || r.y + r.height + CANVAS_GAP <= y);
  const spots = [{ x: 0, y: 0 }, ...taken.flatMap((r) => [{ x: r.x + r.width + CANVAS_GAP, y: r.y }, { x: 0, y: r.y + r.height + CANVAS_GAP }])];
  spots.sort((a, b) => a.y - b.y || a.x - b.x);
  return spots.find((s) => s.x >= 0 && s.y >= 0 && (s.x === 0 || s.x + width <= rowWidth) && clear(s.x, s.y)) ?? { x: 0, y: Math.max(0, ...taken.map((r) => r.y + r.height + CANVAS_GAP)) };
}

const noise = (seed: string) => {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * A place for a window nobody placed, for a screen of this size with its top-left at 0,0. Anywhere on the screen it fits whole
 * first, at random but leaning towards what spreads the windows from corner to corner and away from each other. Once the screen
 * is full, off it, clustered around the rest. The same seed gives the same place.
 */
export function canvasScatterSpot(taken: readonly CanvasRect[], width: number, height: number, screen: { width: number; height: number; avoid?: CanvasRect }, seed: string, gap = 40): { x: number; y: number } {
  if (!taken.length) return { x: 0, y: 0 };
  const random = noise(seed);
  const clear = (x: number, y: number) => [...taken, ...(screen.avoid ? [screen.avoid] : [])].every((r) => x + width + gap <= r.x || r.x + r.width + gap <= x || y + height + gap <= r.y || r.y + r.height + gap <= y);
  const roomX = screen.width - width, roomY = screen.height - height;
  const x0 = Math.min(...taken.map((r) => r.x)), y0 = Math.min(...taken.map((r) => r.y));
  const x1 = Math.max(...taken.map((r) => r.x + r.width)), y1 = Math.max(...taken.map((r) => r.y + r.height));
  if (roomX >= 0 && roomY >= 0) {
    const onScreen: Array<{ x: number; y: number }> = [{ x: roomX, y: roomY }, { x: roomX, y: 0 }, { x: 0, y: roomY }];
    for (let i = 0; i < 80; i++) onScreen.push({ x: random() * roomX, y: random() * roomY });
    // random tries can miss the one gap that's left, so a screen isn't called full until a sweep agrees
    for (let x = 0; x <= roomX; x += 24) for (let y = 0; y <= roomY; y += 24) onScreen.push({ x, y });
    const area = Math.max(1, screen.width * screen.height), diagonal = Math.hypot(screen.width, screen.height) || 1;
    const score = ({ x, y }: { x: number; y: number }) => {
      const spread = (Math.max(x1, x + width) - Math.min(x0, x)) * (Math.max(y1, y + height) - Math.min(y0, y));
      const nearest = Math.min(...taken.map((r) => Math.hypot(Math.max(r.x - (x + width), x - (r.x + r.width), 0), Math.max(r.y - (y + height), y - (r.y + r.height), 0))));
      return (spread / area) * 1.5 + (nearest / diagonal) * 1.2 + random() * 0.35;
    };
    let best: { x: number; y: number } | undefined, top = -Infinity;
    for (const spot of onScreen) {
      if (!clear(spot.x, spot.y)) continue;
      const s = score(spot);
      if (s > top) (top = s), (best = spot);
    }
    if (best) return { x: Math.round(best.x), y: Math.round(best.y) };
  }
  // off the screen: never partly on it, where it would be cut off
  const offScreen = (x: number, y: number) => x >= screen.width + gap / 2 || x + width <= -gap / 2 || y >= screen.height + gap / 2 || y + height <= -gap / 2;
  const middleX = (x0 + x1) / 2, middleY = (y0 + y1) / 2;
  let best: { x: number; y: number } | undefined, top = Infinity;
  const consider = (x: number, y: number) => {
    if (!offScreen(x, y) || !clear(x, y)) return;
    const s = Math.hypot(x + width / 2 - middleX, y + height / 2 - middleY) * (1 + random() * 0.25);
    if (s < top) (top = s), (best = { x, y });
  };
  for (const r of taken) {
    for (let i = 0; i < 6; i++) {
      const alongX = r.x - width + random() * (r.width + width), alongY = r.y - height + random() * (r.height + height);
      consider(r.x + r.width + gap, alongY);
      consider(r.x - width - gap, alongY);
      consider(alongX, r.y + r.height + gap);
      consider(alongX, r.y - height - gap);
    }
  }
  for (let i = 0; i < 12; i++) {
    const alongX = random() * Math.max(1, x1 - x0) + x0, alongY = random() * Math.max(1, y1 - y0) + y0;
    consider(Math.max(x1, screen.width) + gap, alongY);
    consider(Math.min(x0, 0) - width - gap, alongY);
    consider(alongX, Math.max(y1, screen.height) + gap);
    consider(alongX, Math.min(y0, 0) - height - gap);
  }
  const spot = best ?? { x: Math.max(0, x0), y: Math.max(y1, screen.height) + gap };
  return { x: Math.round(spot.x), y: Math.round(spot.y) };
}

/** A pilot's log is narrow and tall, to stand beside the session's screen. */
export const CANVAS_PILOTLOG_SIZE = { width: 420, height: 690 };
/** The size a window of this type starts at when nobody gives one. */
export const canvasDefaultSize = (type: unknown) => (type === "pilotlog" ? CANVAS_PILOTLOG_SIZE : CANVAS_DEFAULT_SIZE);
/** Shorter than this, a log beside its screen isn't worth it, and it goes elsewhere at its full height. */
const CANVAS_BESIDE_MIN_HEIGHT = 360;

/**
 * A place directly to the right of another window that fits whole on this screen, or undefined. Level with it if that's free, or else just
 * below whatever must be kept clear in that corner. Rather than give up the pair, it may be shorter than it asked to be.
 */
export function canvasBesideSpot(left: CanvasRect, width: number, height: number, taken: readonly CanvasRect[], screen: { width: number; height: number; avoid?: CanvasRect }): { x: number; y: number; height: number } | undefined {
  const x = left.x + left.width + CANVAS_GAP;
  if (x + width > screen.width) return undefined;
  const others = [...taken, ...(screen.avoid ? [screen.avoid] : [])];
  const levels = [left.y, ...(screen.avoid ? [screen.avoid.y + screen.avoid.height + CANVAS_GAP] : [])];
  for (const y of levels) {
    if (y < 0) continue;
    const fitted = Math.min(height, screen.height - y);
    if (fitted < Math.min(height, CANVAS_BESIDE_MIN_HEIGHT)) continue;
    if (others.every((r) => x + width + CANVAS_GAP <= r.x || r.x + r.width + CANVAS_GAP <= x || y + fitted + CANVAS_GAP <= r.y || r.y + r.height + CANVAS_GAP <= y)) return { x, y, height: fitted };
  }
  return undefined;
}

export interface PilotLogTokens { input: number; output: number; cacheRead: number; cacheWrite: number }
/** One line of a pilot's log (apps/hq/src/pilot-events.ts). All of its text is untrusted: a page shows it as text and nothing else. */
export type PilotLogEvent = { at: number } & (
  | { kind: "start"; goal: string }
  | { kind: "said"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "action"; tool: string; text: string }
  | { kind: "result"; tool: string; tone: "ok" | "refused" | "waiting"; text: string }
  | { kind: "note"; text: string }
  | { kind: "end"; outcome: "success" | "error" | "stopped"; report: string; turns?: number; ms?: number; tokens?: PilotLogTokens }
  // the pilot met a human-verification challenge and handed it over (docs/pilot-human-check.md). url is only ever http(s)
  | { kind: "humancheck"; state: "needed" | "cleared" | "timeout"; url?: string; text: string }
);

/**
 * A session's human-check handoff as a page sees it (apps/hq/src/pilot-human-check.ts). control: the operator's clicks are forwarded
 * now, which is only ever while a check is open for this session. until is when the check, and control with it, times out.
 */
export interface PilotHandoffView {
  state: "needed" | "none";
  url?: string;
  text?: string;
  since?: number;
  until?: number;
  control: boolean;
  /** While control is on: how long a press may be held before HQ lets go of it. */
  maxHoldMs?: number;
  /** A button the page is holding down on the VM now. */
  holding?: "left" | "right";
  /** How the last check ended, for a moment after: cleared, timeout, ended or released. */
  last?: { how: "cleared" | "timeout" | "ended" | "released"; at: number };
}

/** rev changes only when what a frame shows changes, as the page remounts a window on it: a move must never reload a frame. */
interface CanvasWindowBase extends CanvasGeometry { rev: number; title?: string }
export type CanvasWindow =
  | (CanvasWindowBase & { type: "image"; ref: string; alt?: string })
  | (CanvasWindowBase & { type: "html"; html: string; tapToRun?: boolean })
  | (CanvasWindowBase & { type: "embed"; url: string; host: string })
  | (CanvasWindowBase & { type: "mermaid"; code: string })
  // session is the short name x of the VM HQ-Session-x. View-only: it streams from /api/canvas/desktop/:session
  | (CanvasWindowBase & { type: "desktop"; session: string })
  // what the pilot on that session is thinking, saying and doing, read from /api/canvas/desktop/:session/log
  | (CanvasWindowBase & { type: "pilotlog"; session: string });
/** restored: brought back by Undo, so its HTML windows wait for a tap. */
/**
 * coworking: the "Coworking Canvas" (canvas_open coworking: true; the only other kind is a normal canvas). The page that is visible
 * and focused starts its own camera by itself behind the windows, with the hand skeleton and pinch control. It is only a flag:
 * HQ gets no frame unless G.A.R.T.H. calls canvas_look, which takes one snapshot on request (docs/canvas.md).
 */
export interface CanvasManifest { id: string; rev: number; title?: string; windows: CanvasWindow[]; restored?: boolean; coworking?: boolean }

/** One window as the snapshot shows it, in the snapshot's own pixels (origin top-left). contents: "picture" if its content is drawn, "placeholder" if only its frame and title are (frames can't be read from outside). */
export interface CanvasLookWindow { id: string; title?: string; type: string; x: number; y: number; width: number; height: number; z: number; contents: "picture" | "placeholder" }
/** One hand the snapshot caught: which side, the index fingertip in snapshot pixels, the window it is over as a hint (an id, or null for the background) and the pinch. */
export interface CanvasLookHand { side: "left" | "right" | "unknown"; indexTip: { x: number; y: number }; over: string | null; pinch: "open" | "pinched";
  /** The hand is open and flat, palm to the camera (the geometry test only: the on-screen finger hints also wait for a short hold). */
  flat: boolean }
/** What goes with a canvas_look picture: when, how big, mirrored, and where everything is in it. */
export interface CanvasLookMeta { canvasId: string; takenAt: number; width: number; height: number; mirrored: boolean; windows: CanvasLookWindow[]; hands: CanvasLookHand[];
  /** Pen mode (the operator draws in red over the canvas with his hand): whether it is on, and whether there is ink, which the picture shows above the windows. */
  pen: { on: boolean; ink: boolean } }

// ───────────────────── HQ → UI ─────────────────────

export type HqToUi =
  | { type: "snapshot"; state: Snapshot }
  | { type: "garth.delta"; channelId: string; text: string }
  | { type: "garth.activity"; channelId: string; text: string }
  | { type: "garth.steered"; channelId: string } // the operator's message went into the turn under way, so what comes next answers it
  // G.A.R.T.H. is reading from this task or outpost: a pulse runs down the lanes to it
  | { type: "garth.reach"; targetId: string }
  | { type: "task.event"; taskId: string; event: TaskEvent }
  // an outpost's heartbeat, without a snapshot: keeps the orb's heartbeat flash and load live between snapshots
  | { type: "outpost.beat"; outpostId: string; lastSeen: number; load?: number }
  // the canvas changed: pages fetch /api/canvas for what's in it. id null: it was cleared
  | { type: "canvas"; id: string | null; rev: number; cleared?: boolean }
  // windows moved. prev is the rev this applies on top of: a page that isn't there has missed something and fetches instead.
  // from: the page that did it, which already shows it
  | { type: "canvas.geometry"; id: string; rev: number; prev: number; from?: string; windows: CanvasGeometry[] }
  // G.A.R.T.H. asks the visible, focused coworking page for ONE snapshot of the canvas (canvas_look, apps/hq/src/canvas-look.ts). Only on a
  // tool request, in a turn the operator started; the page answers with POST /api/canvas/look and shows what it sent
  | { type: "canvas.look"; requestId: string; canvasId: string; note?: string };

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

// ───────────────────── a task's run memory (the 3D graph's specks) ─────────────────────

/** What a task's run did, grouped: one speck each in the 3D graph. Built by HQ from the task's saved events (run-memory.ts). */
export const RUN_KINDS = ["read", "changed", "command", "web", "subtask", "result", "error"] as const;
export type RunKind = (typeof RUN_KINDS)[number];
/** One line behind a speck: a file, a command's first line, a URL... `ts`: the event it came from; `task`: a sub-task it started. */
export interface RunItem { label: string; ts?: number; task?: string }
export interface RunGroup { kind: RunKind; count: number; items: RunItem[] }
/** Only the counts: what the layout needs, for every task at once. */
export type RunSummary = Array<{ kind: RunKind; count: number }>;
/** A few words for a speck, as its hover shows them. */
export function runWords(kind: RunKind, count: number): string {
  const n = (one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  switch (kind) {
    case "read": return n("file read", "files read");
    case "changed": return n("file changed", "files changed");
    case "command": return n("command run", "commands run");
    case "web": return n("page fetched", "pages fetched");
    case "subtask": return n("sub-task", "sub-tasks");
    case "result": return "its result";
    case "error": return n("error", "errors");
  }
}
