import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Agent, GarthBrainKind, GarthMessage, GarthState, HqToUi, Notification, Outpost, Schedule, Settings, Snapshot, Surface, Task } from "@hq/protocol";
import type { ExpertView, TaskEvent } from "@hq/protocol";
import { Outpost as OutpostSchema, newId } from "@hq/protocol";
import { CanvasStore } from "./canvas.js";
import { LookBroker } from "./canvas-look.js";
import type { CarAnnouncement } from "./car-announcements.js";
import type { PaperlessPending } from "./paperless.js";
import type { UsageWake } from "./usage-wakes.js";
import { ARCHIVE_AFTER, archiveTasks, capNotifications, dailyBackup, localDay, preMigrationBackup } from "./data-retention.js";
import { MAX_EVENTS, TAIL_EVENTS, TaskLog, fsyncDir, isTerminal, lostHeldText, rememberTerminal, terminalKey, type StoredTask } from "./task-log.js";
import { UsageStore, type UsageState } from "./usage.js";

export interface BrainChoice {
  kind: GarthBrainKind;
  model?: string;
}

/** A G.A.R.T.H. channel: its own conversation, backed by its own harness session. */
export interface Channel {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  brain?: BrainChoice; // unset = the operator's last choice, else the default
  sessionId?: string; // Claude Code
  codexThread?: string; // Codex
  codexProvider?: string; // the model provider codexThread is on (unset: Codex's built-in); Codex resumes a thread only under its own
  brainLeft?: Partial<Record<GarthBrainKind, number>>; // when the channel last moved off each brain: one coming back gets only what came after (brain-pack.ts)
  acpSession?: string; // Antigravity
  localSession?: string; // the Local brain: its own Claude Code session, so the Claude Code brain's never goes to the local server
  localModel?: string; // the Local brain model localSession was made with: a new model gets a fresh session, not the old one's claims
  cursorAgent?: string; // Cursor
  transcript: GarthMessage[];
  surfaces?: Surface[]; // panels G.A.R.T.H. has on screen here (show_ui), newest first
  state: GarthState;
}

/** A G.A.R.T.H. turn waiting behind its channel's current one ([event], [scheduled], operator messages…). */
export interface PendingTurn {
  text: string;
  cause?: { operator: boolean; taskId?: string; scheduled?: boolean; noCall?: boolean; phone?: boolean; car?: boolean; guest?: string };
  ts: number;
  notice?: boolean; // HQ's own report of a stopped or interrupted turn: if this one goes the same way, it isn't reported in turn
}

/** A browser that asked for phone notifications (push.ts). */
export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceLabel: string;
  createdAt: number;
}

/** HQ's Web Push state: its VAPID key pair (unless .env sets one) and the subscribed browsers. */
export interface PushState {
  vapid?: { publicKey: string; privateKey: string };
  subscriptions: PushSubscriptionRecord[];
}

/**
 * How world.notify() treats the phone. push: true forces a push (pushEnabled off and quiet hours still win),
 * false suppresses it; unset decides from the level and settings. reminder: it comes from a scheduled reminder.
 */
export interface NotifyOptions {
  push?: boolean;
  reminder?: boolean;
}

const MAX_TRANSCRIPT = 2000; // kept per channel (searchable); the UI receives the most recent slice
const UI_TRANSCRIPT = 150;
const MAX_SURFACES = 4; // open panels per channel; showing another closes the oldest
const UI_EVENTS = 10; // events per task in UI snapshots; the inspector fetches the rest (GET /api/tasks/:id/events)
const SAVE_DELAY = 250; // a lone change is saved this soon
const SAVE_EVERY = 1500; // and a burst of changes at most this often
const HOUSEKEEPING_EVERY = 60 * 60_000; // old tasks to the archive, read notifications capped
const ENDED_TASK = new Set<Task["status"]>(["done", "failed", "cancelled"]);
const MAX_CLIENT_MESSAGE_IDS = 200; // operator messages remembered for dedupe, newest kept
export const DEFAULT_CHANNEL = "general";
/** The car app's channel (car.ts). A fixed id, not a name, so renaming a channel can't change where its turns go or what its prompt says. */
export const CAR_CHANNEL = "car";
/**
 * The HQ machine's own outpost. Normally its own process next to HQ (`pnpm dev` / `pnpm start`), so its agents
 * outlive HQ restarts like any remote outpost's; with HQ_EMBED_OUTPOST it runs inside HQ and they die with HQ.
 */
export const LOCAL_OUTPOST = "hq-local";
/** The operator's phone on the graph and in fleet_status (phone.ts). Reserved: it is not an outpost and has no harnesses, tasks, exec or files. */
export const PHONE_DEVICE_ID = "hq-phone";
/** Panels with an id starting with this stay in memory only, never in hq.json (the phone's one-time pairing command). */
export const PRIVATE_SURFACE_PREFIX = "ui_private_";
/** Offline outposts not seen for this long are forgotten (fleet_status and the graph would otherwise fill with old machines). */
const OUTPOST_MEMORY = 30 * 24 * 60 * 60_000;

/** An outpost as hq.json remembers it: what it said in its last hello, without live state or HQ's refusal flags. */
type RememberedOutpost = Omit<Outpost, "status" | "load" | "authRejected" | "authRejectedAt" | "usingPreviousToken">;

interface Persisted {
  tasks: StoredTask[];
  notifications: Notification[];
  channels?: Array<Omit<Channel, "state">>;
  lastTurnChannel?: string;
  speaker?: string;
  lastSeen?: number;
  settings?: Settings;
  schedules?: Schedule[]; // absent in files from before schedules.ts
  pendingTurns?: Record<string, PendingTurn[]>; // G.A.R.T.H.'s queued turns per channel; absent in older files
  inFlightTurns?: Record<string, PendingTurn>; // the turn each channel was running; absent in older files and when none was
  outposts?: RememberedOutpost[]; // remote outposts HQ has seen, restored as offline; absent in older files
  push?: PushState; // Web Push keys and subscriptions (push.ts); absent in older files
  clientMessageIds?: string[]; // operator messages already accepted, oldest first; absent in older files
  usage?: UsageState; // the latest subscription usage per account (usage.ts); absent in older files
  carAnnouncements?: CarAnnouncement[]; // what car_say has queued, so a restart loses none (car-announcements.ts); absent in older files
  paperlessPending?: PaperlessPending[]; // Paperless uploads whose sharing with the operator isn't confirmed yet (paperless.ts); absent in older files
  usageWakes?: UsageWake[]; // work a usage limit dropped, and when to wake G.A.R.T.H. to resume it (usage-wakes.ts); absent in older files
  // older formats, migrated
  brainDefault?: BrainChoice;
  voice?: { voice: string; speed: number };
  // pre-channels format, migrated into the "General" channel
  transcript?: GarthMessage[];
  garthSession?: string;
}

/**
 * The whole world in one place. Everything the UI sees comes from `snapshot()`.
 * Mutate, then call `changed()`; the API layer broadcasts and persistence is debounced.
 */
export class World extends EventEmitter {
  hq = { id: "hq", name: os.hostname(), startedAt: Date.now() };
  outposts = new Map<string, Outpost>();
  /** The paired phone as the graph shows it (phone.ts). Not in `outposts`, so nothing there applies to it, and it is never saved. */
  phoneDevice?: Outpost;
  agents = new Map<string, Agent>();
  tasks = new Map<string, StoredTask>();
  notifications: Notification[] = [];
  channels = new Map<string, Channel>();
  /** G.A.R.T.H.'s reminders and recurring work (schedules.ts). */
  schedules = new Map<string, Schedule>();
  /** Channel whose turn ended most recently: where restart / typecheck reports go. */
  lastTurnChannel?: string;
  /**
   * The open page that reads G.A.R.T.H. aloud: the one the operator last spoke from. Every open page
   * would otherwise speak each reply, so the voice repeats once per tab.
   */
  speaker?: string;
  /** When the operator last had a page open (kept fresh while one is): the briefing on their next visit covers what happened since. */
  lastSeen?: number;
  /** G.A.R.T.H.'s full-screen windows, in a file of their own and never in a snapshot beyond the pointer (canvas.ts). */
  canvas: CanvasStore;
  /** canvas_look: one snapshot of the coworking canvas from the page the operator is using, on request only (canvas-look.ts). */
  look: LookBroker;
  /** Set by api.ts, for the tool that uses the operator's reset allowance. */
  resetBurner?: { burnAllowed(): Promise<{ used: boolean; reason: string; remaining: number; left?: number }>; allowance(): { remaining: number; until: number } | undefined };
  /** Pages connected right now (api.ts). Never saved. */
  pages = 0;
  /** How much is queued for pages, for the memory log (api.ts). Counts only. */
  uiStats: () => object = () => ({});
  /** Brains installed on this machine, preferred first (set by G.A.R.T.H. at boot). */
  brains: GarthBrainKind[] = [];
  /** Operator settings: defaults for new channels and page loads (see settings.ts). */
  settings: Settings = { startupChannel: "last", voiceOn: true };
  /**
   * G.A.R.T.H.'s queued turns per channel, oldest first (garth.ts owns them). Saved in hq.json so a restart
   * doesn't lose them; G.A.R.T.H. replays them at boot.
   */
  pendingTurns = new Map<string, PendingTurn[]>();
  /**
   * The turn each channel is running right now. Still here at boot means HQ died under it (a crash or a forced kill; a
   * drained restart has none): G.A.R.T.H. reports it rather than replaying it, since it may have had side effects.
   */
  inFlightTurns = new Map<string, PendingTurn>();
  carAnnouncements: CarAnnouncement[] = [];
  /** Paperless uploads still to be confirmed visible to the operator's account, so a restart resumes them (paperless.ts). */
  paperlessPending: PaperlessPending[] = [];
  /** Work a usage limit dropped, one record per reset, until G.A.R.T.H. is woken to resume it (usage-wakes.ts). Never in snapshots. */
  usageWakes: UsageWake[] = [];
  /** Web Push: the VAPID key pair HQ generated and the browsers subscribed to phone notifications (push.ts). Never in snapshots. */
  push: PushState = { subscriptions: [] };
  /** Subscription usage per account, as the outposts report it (usage.ts). */
  usage = new UsageStore();
  /** The Experts, as the graph shows them (experts/runtime.ts keeps it fresh). Never saved. */
  experts: ExpertView[] = [];
  /** Client ids of operator messages already accepted, oldest first, so a resend from a page's outbox can't start a second turn. Never in snapshots. */
  private clientMessageIds = new Set<string>();

  /** Brain for channels without their own choice: the settings default, if any. */
  get brainDefault(): BrainChoice | undefined {
    return this.settings.brain ? { kind: this.settings.brain, ...(this.settings.model ? { model: this.settings.model } : {}) } : undefined;
  }

  private file: string;
  private saveTimer: NodeJS.Timeout | null = null;
  private savedAt = 0;
  readonly dataDir: string;
  /** Each task's events on disk (task-log.ts). Memory and hq.json keep the last few. */
  private log: TaskLog;
  private backupDay?: string; // the day of the last daily backup this process knows of
  /** Tasks whose events couldn't be moved to their files at boot: they keep the whole list here and in hq.json, as before, until the next boot tries again. */
  private inHqJson = new Set<string>();
  /** Per task: results and errors found on file that hq.json never saw settle it (a crash between the two). A re-send of one still counts, but isn't written twice. */
  private unsettled = new Map<string, Set<string>>();

  /** opts.embeddedOutpost: this HQ runs hq-local in its own process, so hq-local agents from before it booted are dead. */
  constructor(dataDir: string, opts: { embeddedOutpost?: boolean } = {}) {
    super();
    this.canvas = new CanvasStore((msg) => this.toUi(msg), Date.now, path.join(dataDir, "canvas.json"));
    this.look = new LookBroker({ send: (msg) => this.toUi(msg) });
    this.file = path.join(dataDir, "hq.json");
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.log = new TaskLog(dataDir);
    const { state: p, from } = readState(this.file);
    if (p) {
      try {
        for (const t of p.tasks ?? []) {
          if (!Array.isArray(t.events)) t.events = [];
          // anything that was running when HQ died: with the outpost embedded in HQ its agent died with HQ; on any
          // other outpost (the standalone hq-local included) it may still be going, so it waits for that outpost to
          // report back (Tasks settles it)
          // a task whose work was landing (being reviewed or merged back) has no agent to wait for: Tasks carries on with it
          if ((t.status === "running" && !t.landing) || t.status === "queued" || t.status === "reconnecting") {
            if (t.outpostId === LOCAL_OUTPOST && opts.embeddedOutpost) {
              if (t.held?.kind === "result") t.status = "done", (t.result = lostHeldText(t.held));
              else t.status = "failed", (t.error = t.held ? lostHeldText(t.held) : "HQ restarted");
              if (t.held) t.heldSettled = true;
              delete t.held, delete t.reconnectingSince, (t.updatedAt = Date.now());
            } else if (t.status !== "reconnecting") t.status = "reconnecting", (t.reconnectingSince = Date.now()), (t.updatedAt = Date.now());
          }
          this.tasks.set(t.id, t);
        }
        this.notifications = p.notifications ?? [];
        for (const c of p.channels ?? []) this.channels.set(c.id, { ...c, state: "idle" });
        if (!p.channels && (p.transcript?.length || p.garthSession)) {
          const ts = p.transcript?.[0]?.ts ?? Date.now();
          this.channels.set(DEFAULT_CHANNEL, {
            id: DEFAULT_CHANNEL, name: "General", createdAt: ts, updatedAt: p.transcript?.at(-1)?.ts ?? ts,
            sessionId: p.garthSession, transcript: p.transcript ?? [], state: "idle",
          });
        }
        this.lastTurnChannel = p.lastTurnChannel;
        this.speaker = p.speaker;
        this.lastSeen = p.lastSeen;
        // remembered remote outposts start offline until they say hello again (which replaces the record). The
        // local one (hq-local, embedded or standalone) is never stored: it says hello moments after boot.
        for (const r of p.outposts ?? []) {
          const o = OutpostSchema.safeParse({ ...r, status: "offline" });
          if (!o.success || o.data.embedded || o.data.id === LOCAL_OUTPOST) continue;
          const { load: _l, authRejected: _r, authRejectedAt: _ra, usingPreviousToken: _p, ...rest } = o.data;
          this.outposts.set(rest.id, rest);
        }
        if (p.push) {
          const subs = Array.isArray(p.push.subscriptions) ? p.push.subscriptions.filter((x) => x?.endpoint && x.keys?.p256dh && x.keys.auth) : [];
          this.push = { ...(p.push.vapid?.publicKey && p.push.vapid.privateKey ? { vapid: p.push.vapid } : {}), subscriptions: subs };
        }
        this.usage.load(p.usage);
        if (Array.isArray(p.clientMessageIds)) this.clientMessageIds = new Set(p.clientMessageIds.filter((x) => typeof x === "string").slice(-MAX_CLIENT_MESSAGE_IDS));
        for (const s of p.schedules ?? []) if (s?.id && Number.isFinite(s.nextAt)) this.schedules.set(s.id, s);
        for (const [id, list] of Object.entries(p.pendingTurns ?? {})) {
          const turns = Array.isArray(list) ? list.filter((t) => typeof t?.text === "string") : [];
          if (turns.length) this.pendingTurns.set(id, turns);
        }
        for (const [id, t] of Object.entries(p.inFlightTurns ?? {})) if (typeof t?.text === "string") this.inFlightTurns.set(id, t);
        if (Array.isArray(p.carAnnouncements)) this.carAnnouncements = p.carAnnouncements.filter((a) => Number.isSafeInteger(a?.id) && typeof a.text === "string" && Number.isFinite(a.expires));
        if (Array.isArray(p.paperlessPending)) this.paperlessPending = p.paperlessPending.filter((x) => typeof x?.taskId === "string" && Number.isFinite(x.since));
        if (Array.isArray(p.usageWakes)) this.usageWakes = p.usageWakes.filter((w) => typeof w?.id === "string" && Number.isFinite(w.resetsAt) && Array.isArray(w.items));
        this.settings = {
          ...this.settings,
          ...(p.brainDefault ? { brain: p.brainDefault.kind, model: p.brainDefault.model } : {}),
          ...(p.voice ? { voice: p.voice.voice, voiceSpeed: p.voice.speed } : {}),
          ...p.settings,
        };
      } catch (e) {
        console.error("[world] could not load state:", e);
      }
    }
    if (!this.channels.size) {
      const now = Date.now();
      this.channels.set(DEFAULT_CHANNEL, { id: DEFAULT_CHANNEL, name: "General", createdAt: now, updatedAt: now, transcript: [], state: "idle" });
    }
    this.pruneOutposts();
    setInterval(() => this.pruneOutposts(), 60 * 60_000).unref();
    this.settleStorage(from);
    setInterval(() => this.housekeeping(), HOUSEKEEPING_EVERY).unref();
  }

  /** Boot: bring task events and hq.json into line, whatever the last run left. Order matters; see migrateEvents. */
  private settleStorage(source?: string) {
    const sizeBefore = source ? fs.statSync(source).size : 0;
    const moved = this.migrateEvents(source);
    const save = this.housekeeping() || moved;
    for (const t of this.tasks.values()) {
      if (this.inHqJson.has(t.id)) continue;
      try {
        const keys = this.log.reconcile(t);
        if (keys.length) this.unsettled.set(t.id, new Set(keys));
      } catch (e) {
        console.error(`[world] could not check the event file of task ${t.id}:`, (e as Error).message);
      }
    }
    if (save) this.saveNow();
    if (moved && fs.existsSync(this.file)) console.log(`[world] hq.json went from ${Math.round(sizeBefore / 1024)} KB to ${Math.round(fs.statSync(this.file).size / 1024)} KB`);
  }

  /**
   * One-time move of events out of hq.json, for tasks still in the old format: a dated backup first, then every event
   * file written and synced, and only then are the tasks trimmed in memory, for the caller to save. A crash anywhere
   * leaves the full lists in hq.json, and the next boot finds what already reached the files (TaskLog.adopt). A task that
   * can't be moved stays as it was. Returns whether anything changed.
   */
  private migrateEvents(source?: string): boolean {
    const tasks: StoredTask[] = [...this.tasks.values()].filter((t) => t.eventCount === undefined || t.events.length > TAIL_EVENTS);
    if (!tasks.length) return false;
    const keep = (t: StoredTask) => {
      this.inHqJson.add(t.id);
      delete t.eventCount;
    };
    const held = tasks.filter((t) => t.events.length > TAIL_EVENTS);
    const moved: Array<[StoredTask, ReturnType<TaskLog["adopt"]>]> = [];
    let backup = "";
    try {
      if (held.length && source) backup = preMigrationBackup(source, path.join(this.dataDir, "backups"));
      for (const t of tasks) {
        try {
          moved.push([t, this.log.adopt(t)]);
        } catch (e) {
          console.error(`[world] could not move the events of task ${t.id} to their file:`, (e as Error).message);
          keep(t);
        }
      }
      fsyncDir(this.log.dir);
    } catch (e) {
      console.error("[world] could not back up hq.json or sync the event files, so task events stay in hq.json for now:", (e as Error).message);
      moved.length = 0;
      for (const t of tasks) keep(t);
    }
    if (this.inHqJson.size) this.notify({ level: "error", title: "Task events could not be moved out of hq.json", body: `${this.inHqJson.size} task(s) keep their events in hq.json until the next start tries again. Nothing was lost; the log has the reason.` });
    for (const [t, r] of moved) {
      t.events = r.events;
      t.eventCount = r.eventCount;
      t.terminals = [];
      for (const k of r.terminals) rememberTerminal(t, k);
    }
    if (moved.length) console.log(`[world] moved the events of ${moved.length} task(s) from hq.json to ${path.basename(this.dataDir)}/tasks${backup ? `; backup of hq.json: ${path.relative(this.dataDir, backup)}` : ""}`);
    return moved.length > 0;
  }

  /** Boot and hourly: tasks ended over 30 days ago go to the archive, and read notifications are capped. Never throws. Returns whether anything changed. */
  housekeeping(now = Date.now()): boolean {
    let changed = capNotifications(this.notifications) > 0;
    try {
      const old = [...this.tasks.values()].filter((t) => ENDED_TASK.has(t.status) && now - t.updatedAt > ARCHIVE_AFTER && !this.inHqJson.has(t.id) && !this.log.busy(t.id));
      if (old.length) {
        archiveTasks(old, this.dataDir, this.log);
        for (const t of old) this.tasks.delete(t.id), this.unsettled.delete(t.id);
        console.log(`[world] archived ${old.length} task(s) that ended over 30 days ago`);
        changed = true;
      }
    } catch (e) {
      console.error("[world] could not archive old tasks:", (e as Error).message);
    }
    if (changed) this.changed();
    return changed;
  }

  /** Whether this is a result or error the task already has: an outpost re-sends one it can't be sure arrived. */
  isRepeatedTerminal(task: StoredTask, event: TaskEvent): boolean {
    if (!isTerminal(event)) return false;
    const key = terminalKey(event);
    if (this.unsettled.get(task.id)?.has(key)) return false;
    return !!task.terminals?.includes(key) || task.events.some((e) => e.ts === event.ts && e.type === event.type);
  }

  /** The one place a task gains an event: on its way to the task's file, and into the short list memory and hq.json keep. */
  addEvent(task: StoredTask, event: TaskEvent) {
    if (isTerminal(event)) {
      const key = terminalKey(event);
      rememberTerminal(task, key);
      const unsettled = this.unsettled.get(task.id);
      if (unsettled?.delete(key)) {
        if (!unsettled.size) this.unsettled.delete(task.id);
        return; // on file and in the tail already, from before the crash
      }
    }
    if (this.inHqJson.has(task.id)) {
      task.events.push(event);
      if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
      return;
    }
    if (task.eventCount === undefined) {
      task.eventCount = 0;
      for (const e of task.events) this.log.append(task.id, task.eventCount++, e);
    }
    this.log.append(task.id, task.eventCount++, event);
    task.events.push(event);
    if (task.events.length > TAIL_EVENTS) task.events.splice(0, task.events.length - TAIL_EVENTS);
  }

  /** A task's whole event list, up to MAX_EVENTS, oldest first. Only recent ones if its file is missing (a boot check's copy). */
  async taskEvents(task: Task): Promise<TaskEvent[]> {
    if (this.inHqJson.has(task.id) || task.eventCount === undefined) return task.events.slice(-MAX_EVENTS);
    const recs = await this.log.read(task.id);
    const byN = new Map(recs.map((r) => [r.n, r.e]));
    const first = task.eventCount - task.events.length;
    task.events.forEach((e, i) => byN.set(first + i, e)); // a batch that could not be written yet
    return [...byN.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e).slice(-MAX_EVENTS);
  }

  /** A task as anything outside HQ sees it: without what only dedupe needs, and counting the events it can actually return. */
  taskView(task: StoredTask): Task {
    const { terminals: _t, held: _h, heldSettled: _s, lost: _l, ...rest } = task;
    return { ...rest, eventCount: Math.min(task.eventCount ?? task.events.length, MAX_EVENTS) };
  }

  /** Forget offline remote outposts not seen for OUTPOST_MEMORY. Returns the ids dropped. */
  pruneOutposts(now = Date.now()): string[] {
    const gone = [...this.outposts.values()].filter((o) => o.status !== "online" && !o.embedded && o.id !== LOCAL_OUTPOST && now - o.lastSeen > OUTPOST_MEMORY);
    for (const o of gone) this.dropOutpost(o.id);
    if (gone.length) {
      console.log(`[world] forgot outposts not seen for 30 days: ${gone.map((o) => `${o.name} (${o.id})`).join(", ")}`);
      this.changed();
    }
    return gone.map((o) => o.id);
  }

  /** Forget a remembered outpost now (G.A.R.T.H.'s forget_outpost). Refuses the embedded outpost and online ones. */
  forgetOutpost(id: string): Outpost {
    const o = this.outposts.get(id);
    if (!o) throw new Error(`no outpost ${id}; see fleet_status`);
    if (o.embedded || id === LOCAL_OUTPOST) throw new Error("refusing: that is HQ's own local outpost");
    if (o.status === "online") throw new Error(`refusing: ${o.name} is online (it would reappear at once); forget it once it is offline`);
    this.dropOutpost(id);
    this.changed();
    return o;
  }

  private dropOutpost(id: string) {
    this.outposts.delete(id);
    for (const [aid, a] of this.agents) if (a.outpostId === id) this.agents.delete(aid);
  }

  /** Overall G.A.R.T.H. state: a pending decision wins, then any channel speaking or thinking. */
  garthState(): GarthState {
    if (this.notifications.some((n) => n.decision && !n.decision.answer)) return "alert";
    const states = [...this.channels.values()].map((c) => c.state);
    return states.includes("speaking") ? "speaking" : states.includes("thinking") ? "thinking" : "idle";
  }

  /** The brain a channel runs on: its own choice, else the last choice, else the preferred one, if installed. */
  brainOf(c: Channel): BrainChoice {
    return [c.brain, this.brainDefault].find((b) => b && this.brains.includes(b.kind)) ?? { kind: this.brains[0] ?? "api" };
  }

  snapshot(): Snapshot {
    return {
      hq: this.hq,
      outposts: [...this.outposts.values(), ...(this.phoneDevice ? [this.phoneDevice] : [])],
      agents: [...this.agents.values()],
      // only each task's latest events: the full lists (up to 500 apiece) are on file, for G.A.R.T.H. and the inspector's fetch
      tasks: [...this.tasks.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((t) => ({ ...this.taskView(t), events: t.events.slice(-UI_EVENTS) })),
      // the latest, and any older decision still waiting: it is what the orb's alert is about
      notifications: [...this.notifications].sort((a, b) => b.ts - a.ts).filter((n, i) => i < 200 || (n.decision && !n.decision.answer)),
      garth: {
        state: this.garthState(),
        channels: [...this.channels.values()]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((c) => ({ id: c.id, name: c.name, state: c.state, ...this.brainView(c), updatedAt: c.updatedAt, transcript: c.transcript.slice(-UI_TRANSCRIPT), surfaces: c.surfaces ?? [] })),
        brains: this.brains,
        ...(this.speaker ? { speaker: this.speaker } : {}),
      },
      settings: this.settings,
      schedules: [...this.schedules.values()].sort((a, b) => a.nextAt - b.nextAt),
      usage: this.usage.view(this.outposts.values()),
      ...(this.canvas.pointer() ? { canvas: this.canvas.pointer() } : {}),
      ...(this.experts.length ? { experts: this.experts } : {}),
    };
  }

  private brainView(c: Channel) {
    const b = this.brainOf(c);
    return { brain: b.kind, ...(b.model ? { model: b.model } : {}) };
  }

  changed() {
    this.emit("change");
    this.scheduleSave();
  }

  /** The operator has a page open. Saved without a snapshot broadcast: nothing on screen depends on it. */
  seen() {
    this.lastSeen = Date.now();
    this.scheduleSave();
  }

  /** Whether an operator message with this client id has already been accepted. */
  hasClientMessage(id: string) {
    return this.clientMessageIds.has(id);
  }

  /** Remember an accepted operator message; the oldest id goes once the set is full. Saved like any change. */
  rememberClientMessage(id: string) {
    this.clientMessageIds.add(id);
    for (const old of this.clientMessageIds) {
      if (this.clientMessageIds.size <= MAX_CLIENT_MESSAGE_IDS) break;
      this.clientMessageIds.delete(old);
    }
    this.scheduleSave();
  }

  /** Coalesce writes: everything changed in a burst lands in one save, at most one every SAVE_EVERY ms. */
  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.save(), Math.max(SAVE_DELAY, this.savedAt + SAVE_EVERY - Date.now()));
  }

  /** Write any pending change now (on shutdown, so nothing from the last second or so is lost). */
  flush() {
    this.canvas.flush();
    this.log.flushSync();
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.save();
  }

  /** Write now, changed or not: for the moment a turn starts or ends, which a kill -9 a moment later must not undo. */
  saveNow() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.save();
  }

  /**
   * saveNow, but a write that fails throws instead of being logged and passed over: for a caller that marks something as done only once
   * it is on disk (a pilot run's announcement, pilot-human-check.ts). Every other save keeps saveNow's way.
   */
  saveNowOrThrow() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.save(true);
  }

  /** Save soon without broadcasting a snapshot (for state the UI doesn't show, like G.A.R.T.H.'s queue). */
  persist() {
    this.scheduleSave();
  }

  /** Push a non-snapshot message to UI clients (streaming deltas, per-task events). */
  toUi(msg: HqToUi) {
    this.emit("ui", msg);
  }

  /** The one place notifications and decision requests are created. push.ts listens ("notification") and sends phone pushes. */
  notify(n: Omit<Notification, "id" | "ts" | "read">, opts: NotifyOptions = {}): Notification {
    const full: Notification = { id: newId("n_"), ts: Date.now(), read: false, ...n };
    this.notifications.push(full);
    capNotifications(this.notifications);
    this.changed();
    try {
      this.emit("notification", full, opts);
    } catch (e) {
      console.error("[world] notification listener failed:", (e as Error).message);
    }
    return full;
  }

  createChannel(name = "New channel"): Channel {
    const now = Date.now();
    const c: Channel = { id: newId("c_"), name, createdAt: now, updatedAt: now, transcript: [], state: "idle" };
    this.channels.set(c.id, c);
    this.changed();
    return c;
  }

  /** The Car channel, made again if the operator deleted it: channel() would otherwise send its turns to General. */
  carChannel(): Channel {
    const found = this.channels.get(CAR_CHANNEL);
    if (found) return found;
    const now = Date.now();
    const c: Channel = { id: CAR_CHANNEL, name: "Car", createdAt: now, updatedAt: now, transcript: [], state: "idle" };
    this.channels.set(c.id, c);
    this.changed();
    return c;
  }

  /** Delete a channel and its history. The default channel cannot be deleted. */
  deleteChannel(id: string) {
    if (id === DEFAULT_CHANNEL) throw new Error("General can't be deleted");
    if (!this.channels.delete(id)) throw new Error("no such channel");
    if (this.lastTurnChannel === id) this.lastTurnChannel = undefined;
    this.changed();
  }

  /** The channel with this id, or the default channel when the id is missing or unknown. */
  channel(id?: string): Channel {
    return (id && this.channels.get(id)) || this.channels.get(DEFAULT_CHANNEL) || [...this.channels.values()][0];
  }

  say(channelId: string | undefined, role: GarthMessage["role"], text: string) {
    const c = this.channel(channelId);
    c.transcript.push({ id: newId("m_"), ts: Date.now(), role, text });
    if (c.transcript.length > MAX_TRANSCRIPT) c.transcript.splice(0, c.transcript.length - MAX_TRANSCRIPT);
    c.updatedAt = Date.now();
    this.changed();
  }

  /** Put a panel on screen in a channel, or update the one with the same id where it stands. Returns what is open now. */
  showSurface(channelId: string, surface: Surface): Surface[] {
    const c = this.channel(channelId);
    const open = c.surfaces ?? [];
    const at = open.findIndex((x) => x.id === surface.id);
    c.surfaces = at >= 0 ? open.map((x, i) => (i === at ? { ...surface, createdAt: x.createdAt } : x)) : [surface, ...open].slice(0, MAX_SURFACES);
    this.changed();
    return c.surfaces;
  }

  /** Take a panel off screen (or all of a channel's panels). Returns how many closed. */
  closeSurface(channelId: string, id?: string): number {
    const c = this.channel(channelId);
    const before = c.surfaces?.length ?? 0;
    c.surfaces = id ? (c.surfaces ?? []).filter((x) => x.id !== id) : [];
    if (c.surfaces.length !== before) this.changed();
    return before - c.surfaces.length;
  }

  setChannelState(channelId: string, s: GarthState) {
    const c = this.channel(channelId);
    if (c.state !== s) {
      c.state = s;
      this.changed();
    }
  }

  private save(strict = false) {
    this.saveTimer = null;
    this.savedAt = Date.now();
    const p: Persisted = {
      tasks: [...this.tasks.values()],
      notifications: this.notifications,
      channels: [...this.channels.values()].map(({ state: _s, ...c }) => (c.surfaces ? { ...c, surfaces: c.surfaces.filter((x) => !x.id.startsWith(PRIVATE_SURFACE_PREFIX)) } : c)),
      lastTurnChannel: this.lastTurnChannel,
      speaker: this.speaker,
      lastSeen: this.lastSeen,
      settings: this.settings,
      schedules: [...this.schedules.values()],
      pendingTurns: Object.fromEntries([...this.pendingTurns].filter(([, list]) => list.length)),
      ...(this.inFlightTurns.size ? { inFlightTurns: Object.fromEntries(this.inFlightTurns) } : {}),
      // live state (status, load; agents live elsewhere) and HQ's refusal flags are re-learned after a restart
      outposts: [...this.outposts.values()]
        .filter((o) => !o.embedded && o.id !== LOCAL_OUTPOST)
        .map(({ status: _s, load: _l, authRejected: _r, authRejectedAt: _ra, usingPreviousToken: _p, ...o }): RememberedOutpost => o),
      push: this.push,
      clientMessageIds: [...this.clientMessageIds],
      usage: this.usage.toJSON(),
      ...(this.carAnnouncements.length ? { carAnnouncements: this.carAnnouncements } : {}),
      ...(this.paperlessPending.length ? { paperlessPending: this.paperlessPending } : {}),
      ...(this.usageWakes.length ? { usageWakes: this.usageWakes } : {}),
    };
    // atomic: write a temp file and rename it over the old one, so a restart mid-save can never leave a
    // half-written hq.json; the previous good copy is kept as hq.json.bak
    const tmp = this.file + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify(p));
      this.backupForTheDay(tmp);
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + ".bak");
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error("[world] save failed:", err);
      if (strict) throw err;
    }
  }

  /** The day's first save keeps a copy of what it is about to replace (.bak is overwritten every save). A failure here never stops the save. */
  private backupForTheDay(pending: string, now = Date.now()) {
    const day = localDay(now);
    if (this.backupDay === day) return;
    try {
      dailyBackup(fs.existsSync(this.file) ? this.file : pending, path.join(this.dataDir, "backups"), now);
      this.backupDay = day;
    } catch (e) {
      console.error("[world] could not write the daily backup:", (e as Error).message);
    }
  }
}

/**
 * Read saved state, and which file it came from. An unreadable hq.json is kept aside (hq.json.corrupt-<time>) and the
 * backup is used instead; starting empty would let the next save overwrite everything.
 */
function readState(file: string): { state: Persisted | null; from?: string } {
  for (const f of [file, file + ".bak"]) {
    if (!fs.existsSync(f)) continue;
    try {
      const p = JSON.parse(fs.readFileSync(f, "utf8")) as Persisted;
      if (f !== file) console.warn(`[world] ${path.basename(file)} was unreadable; recovered state from ${path.basename(f)}`);
      return { state: p, from: f };
    } catch (e) {
      if (f === file) {
        const keep = `${file}.corrupt-${Date.now()}`;
        fs.copyFileSync(file, keep);
        console.error(`[world] could not read ${path.basename(file)} (kept as ${path.basename(keep)}):`, (e as Error).message);
      }
    }
  }
  return { state: null };
}
