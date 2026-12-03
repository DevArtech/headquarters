import crypto from "node:crypto";
import type { PlayerState } from "./spotify.js";

/**
 * What the operator's phone says it's playing, from Android's media sessions (apps/car, PhoneMediaReader): any music app, but in
 * practice the official Jellyfin app, which doesn't tell its server what it plays over Android Auto (jellyfin-android #433).
 * Held in memory only, with its age. Nothing here is saved, and nothing is logged but counts and states.
 *
 * The car app reports on each change and every 15 s while playing (45 s otherwise) over POST /api/car/media, and holds
 * GET /api/car/media/commands open so HQ can send pause, play, next, previous, seek, skip-to-queue-item and shuffle, each answered with
 * POST /api/car/media/ack. G.A.R.T.H.'s jellyfin_* tools and karaoke prefer this when it is fresh (jellyfin-phone.ts, karaoke.ts).
 *
 * Time: the app measures with elapsedRealtime, so a report says "position P was true AGE ms before I sent this". HQ's own clock
 * does the rest (receipt time, less the age, less half the app's last round trip), so the phone's wall clock never matters.
 */

export const MAX_BODY_CHARS = 262_144;
export const MAX_QUEUE = 500;
const MAX_TEXT = 200;
const MAX_REPORTS_PER_10S = 40;
/** A report that's playing (or buffering) is stale after this long without a heartbeat; the app sends one every 15 s. */
export const STALE_PLAYING_MS = 30_000;
/** Paused or stopped: the app's heartbeat is every 45 s. */
export const STALE_RESTING_MS = 150_000;
/** How long to wait for the app to answer a command. */
export const COMMAND_WAIT_MS = 8_000;
const PLAYBACKS = ["playing", "paused", "buffering", "stopped"] as const;
const KNOWN_ACTIONS = new Set(["play", "pause", "playPause", "stop", "next", "previous", "seek", "skipToQueueItem", "setShuffle"]);

export type Playback = (typeof PLAYBACKS)[number];
export interface PhoneQueueEntry { id: number; title: string; sub?: string }
/**
 * What the playing app's media session offers, as the car app read it (car apps after 0.1.20): for working out which shuffle or
 * other request the app really takes. No song data: action ids and names, the PlaybackState actions bits, the extras' keys, and
 * the shuffle and repeat modes (MediaControllerCompat's numbers: shuffle 0 none, 1 all, 2 group; repeat 0 none, 1 one, 2 all, 3 group;
 * -1 when the session hasn't said).
 */
export interface PhoneSessionDiag {
  actionBits: number;
  customActions: Array<{ action: string; name: string }>;
  extras: string[];
  shuffleMode?: number;
  repeatMode?: number;
  /** Whether the AndroidX controller reached the session's extra binder (needed for the modes): "ready", "pending" or a reason. */
  compat?: string;
}
export interface PhoneTrack {
  package: string;
  app: string;
  title: string;
  artist?: string;
  album?: string;
  /** 0 when the app doesn't say. */
  durationMs: number;
  playback: Playback;
  /** The position at [at] (HQ's clock), not now: see [positionNow]. */
  positionMs: number;
  at: number;
  speed: number;
  can: string[];
  queue: PhoneQueueEntry[];
  queueKey?: string;
  queueTotal: number;
  /** Where [queue] starts in the whole queue, when the app's queue was too long to send whole. */
  queueOffset: number;
  queueId?: number;
  diag?: PhoneSessionDiag;
}

/** The report's `diag`, bounded; undefined when absent or not an object. */
export function parseDiag(v: unknown): PhoneSessionDiag | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const customActions = Array.isArray(o.customActions)
    ? (o.customActions as unknown[]).slice(0, 20).flatMap((e) => {
        const r = e as Record<string, unknown> | null;
        const action = clip(r?.action, 120);
        return action ? [{ action, name: clip(r?.name, 60) ?? "" }] : [];
      })
    : [];
  const extras = Array.isArray(o.extras) ? (o.extras as unknown[]).slice(0, 20).flatMap((k) => (clip(k, 120) ? [clip(k, 120)!] : [])) : [];
  const shuffleMode = int(o.shuffleMode, -1, 10);
  const repeatMode = int(o.repeatMode, -1, 10);
  const compat = clip(o.compat, 80);
  return {
    actionBits: int(o.actionBits, 0, Number.MAX_SAFE_INTEGER) ?? 0,
    customActions,
    extras,
    ...(shuffleMode !== undefined ? { shuffleMode } : {}),
    ...(repeatMode !== undefined ? { repeatMode } : {}),
    ...(compat ? { compat } : {}),
  };
}

/** The diag in a line a person can read: hex bits, the custom actions, the modes. */
export function describeDiag(d: PhoneSessionDiag) {
  return {
    actionBits: `0x${d.actionBits.toString(16)}`,
    customActions: d.customActions.length ? d.customActions.map((c) => `${c.action}${c.name ? ` (${c.name})` : ""}`) : "none",
    ...(d.extras.length ? { extras: d.extras } : {}),
    shuffleMode: d.shuffleMode === undefined || d.shuffleMode < 0 ? "unknown" : (["none", "all", "group"][d.shuffleMode] ?? String(d.shuffleMode)),
    repeatMode: d.repeatMode === undefined || d.repeatMode < 0 ? "unknown" : (["none", "one", "all", "group"][d.repeatMode] ?? String(d.repeatMode)),
    ...(d.compat ? { compat: d.compat } : {}),
  };
}

export type MediaCommand =
  | { cmd: "play" | "pause" | "playPause" | "stop" | "next" | "previous" }
  | { cmd: "seek"; positionMs: number }
  | { cmd: "skipToQueueItem"; queueId: number }
  /** Only car apps that list "setShuffle" in a report's `can` know it; an older one drops it unanswered. */
  | { cmd: "setShuffle"; on: boolean }
  /** Start the app (the command's package) in the background: send only through [PhoneMedia.wake], which checks the allow-list. */
  | { cmd: "wakeMediaApp" }
  /** Play a playlist from the app's own browse tree: send only through [PhoneMedia.startFromBrowse]. */
  | { cmd: "startFromBrowse"; playlist: string; song?: string; shuffle?: boolean; orFirst?: boolean };

/** The only app HQ may wake or start on the phone. The car app keeps the same list (WakePolicy in apps/car) and refuses others. */
export const JELLYFIN_PACKAGE = "org.jellyfin.mobile";
export const WAKE_PACKAGES: ReadonlySet<string> = new Set([JELLYFIN_PACKAGE]);
/** The car app waits up to 15 s for the woken app's session (MediaAppWaker.WAKE_MILLIS); HQ a little longer for its answer. */
export const WAKE_WAIT_MS = 20_000;
/** The car app gives a start from the browse tree 14 s (MediaAppWaker.START_MILLIS). */
export const START_WAIT_MS = 17_000;
/** What a car app's reports list in `features` when it takes the wake and start commands (car app 0.1.22 on). */
export const FEATURE_WAKE = "wakeMediaApp";
export const FEATURE_START = "startFromBrowse";
const KNOWN_FEATURES = new Set([FEATURE_WAKE, FEATURE_START]);
/** Whether the phone can wake the Jellyfin app: it can; its car app predates the wake; or its reader isn't there at all. */
export type WakeSupport = "yes" | "old app" | "not connected";

export interface CommandAnswer { result: "done" | "refused" | "no session" | "no answer" | "no link"; note?: string }

/** The held-open commands stream: what [PhoneMedia] writes a command to. */
export interface CommandLink {
  send(frame: string): void;
}

const clip = (v: unknown, n = MAX_TEXT) => (typeof v === "string" ? v.replace(/[\p{Cc}]+/gu, " ").trim().slice(0, n) : undefined);
const int = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v) : undefined);

export class PhoneMedia {
  private access: boolean | undefined;
  private track: PhoneTrack | null | undefined; // null: reported, no session; undefined: nothing reported yet
  private receivedAt = 0;
  private link: CommandLink | undefined;
  private linkAt = 0;
  private pending = new Map<string, { resolve: (a: CommandAnswer) => void; timer: NodeJS.Timeout }>();
  private recent: number[] = [];
  private reports = 0;
  /** What the car app's last report said its command link takes beyond the media controls; empty from an app before 0.1.22. */
  private features: string[] = [];

  /** Told of each stored report's song, or null when it had none. For the Jellyfin memory (last-jellyfin.ts). */
  onReport?: (t: PhoneTrack | null) => void;

  constructor(private now: () => number = Date.now, private waitMs = COMMAND_WAIT_MS) {}

  /** POST /api/car/media. Bounded in size and rate; a bad body changes nothing. */
  accept(text: string): { status: 200 | 400 | 413 | 429; json: Record<string, unknown> } {
    if (text.length > MAX_BODY_CHARS) return { status: 413, json: { error: "too large" } };
    const t = this.now();
    this.recent = this.recent.filter((x) => t - x < 10_000);
    if (this.recent.length >= MAX_REPORTS_PER_10S) return { status: 429, json: { error: "too many reports" } };
    this.recent.push(t);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { status: 400, json: { error: "bad report" } };
    }
    const o = body as { access?: unknown; rttMs?: unknown; session?: unknown; features?: unknown } | null;
    if (!o || typeof o !== "object" || typeof o.access !== "boolean") return { status: 400, json: { error: "bad report" } };
    this.features = Array.isArray(o.features) ? (o.features as unknown[]).filter((f): f is string => typeof f === "string" && KNOWN_FEATURES.has(f)) : [];
    const rtt = int(o.rttMs, 0, 60_000) ?? 0;
    if (o.session === null || o.session === undefined || !o.access) {
      this.store(o.access, null, t);
      return { status: 200, json: { ok: true } };
    }
    const parsed = this.parseSession(o.session, t, rtt);
    if (!parsed) return { status: 400, json: { error: "bad report" } };
    this.store(true, parsed.track, t);
    return { status: 200, json: { ok: true, ...(parsed.needQueue ? { needQueue: true } : {}) } };
  }

  private store(access: boolean, track: PhoneTrack | null, t: number) {
    this.access = access;
    this.track = track;
    this.receivedAt = t;
    this.reports++;
    try {
      this.onReport?.(track);
    } catch {
      // a listener's trouble never refuses a report
    }
  }

  private parseSession(s: unknown, t: number, rtt: number): { track: PhoneTrack; needQueue: boolean } | undefined {
    const o = s as Record<string, unknown>;
    if (!o || typeof o !== "object") return undefined;
    const pkg = clip(o.package, 120);
    const app = clip(o.app, 80);
    const playback = PLAYBACKS.find((p) => p === o.playback);
    if (!pkg || !app || !playback) return undefined;
    const age = int(o.ageMs, 0, 10_000) ?? 0;
    const position = int(o.positionMs, 0, 1e9) ?? 0;
    const speed = typeof o.speed === "number" && Number.isFinite(o.speed) && o.speed > 0 && o.speed <= 4 ? o.speed : 1;
    const key = clip(o.queueKey, 80);
    let queue: PhoneQueueEntry[] | undefined;
    if (o.queue !== undefined) {
      if (!Array.isArray(o.queue) || o.queue.length > MAX_QUEUE) return undefined;
      queue = [];
      for (const e of o.queue as Array<Record<string, unknown>>) {
        const id = int(e?.id, 0, Number.MAX_SAFE_INTEGER);
        const title = clip(e?.title);
        if (id === undefined || title === undefined) return undefined;
        const sub = clip(e.sub);
        queue.push({ id, title, ...(sub ? { sub } : {}) });
      }
    }
    // a heartbeat leaves the queue out: it's the one held, if the keys agree
    const held = this.track && this.track.package === pkg ? this.track : undefined;
    let needQueue = false;
    if (!queue) {
      if (held && key && held.queueKey === key) queue = held.queue;
      else {
        queue = [];
        needQueue = !!key && (int(o.queueTotal, 0, 1e6) ?? 0) > 0; // a queue this heartbeat is about, and none held for it
      }
    }
    const title = clip(o.title) ?? "";
    const diag = parseDiag(o.diag);
    const track: PhoneTrack = {
      package: pkg,
      app,
      title,
      ...(clip(o.artist) ? { artist: clip(o.artist) } : {}),
      ...(clip(o.album) ? { album: clip(o.album) } : {}),
      durationMs: int(o.durationMs, 0, 1e9) ?? 0,
      playback,
      positionMs: position,
      at: Math.round(t - age - Math.min(rtt, 5_000) / 2),
      speed,
      can: Array.isArray(o.can) ? (o.can as unknown[]).filter((x): x is string => typeof x === "string" && KNOWN_ACTIONS.has(x)) : [],
      queue,
      ...(key ? { queueKey: key } : {}),
      queueTotal: int(o.queueTotal, 0, 1e6) ?? queue.length,
      queueOffset: int(o.queueOffset, 0, 1e6) ?? 0,
      ...(int(o.queueId, 0, Number.MAX_SAFE_INTEGER) !== undefined ? { queueId: int(o.queueId, 0, Number.MAX_SAFE_INTEGER) } : {}),
      ...(diag ? { diag } : {}),
    };
    return { track, needQueue };
  }

  // ── reading ──

  /** The position now: the reported one, moved on by the time since while it plays. */
  positionNow(t: PhoneTrack, at = this.now()): number {
    let p = t.positionMs;
    if (t.playback === "playing") p += Math.max(0, at - t.at) * t.speed;
    if (t.durationMs > 0) p = Math.min(p, t.durationMs);
    return Math.max(0, Math.round(p));
  }

  private staleAfter(t: PhoneTrack | null) {
    return t && (t.playback === "playing" || t.playback === "buffering") ? STALE_PLAYING_MS : STALE_RESTING_MS;
  }

  /** The reading, if it's recent enough to believe. A paused reading is believed longer than a playing one. */
  current(at = this.now()): PhoneTrack | undefined {
    if (!this.track || at - this.receivedAt > this.staleAfter(this.track)) return undefined;
    return this.track;
  }

  /** Whether the phone's reader is there: it reported lately (even "no session" or "no access"), or it holds the commands stream. */
  connected(at = this.now()): boolean {
    return this.access !== undefined && (!!this.link || at - this.receivedAt <= STALE_RESTING_MS);
  }

  summary(at = this.now()) {
    const t = this.current(at);
    return {
      reading: this.access === undefined ? "nothing reported yet" : this.connected(at) ? "the phone is reporting" : "the phone hasn't reported lately",
      ...(this.access !== undefined ? { notificationAccess: this.access ? "granted" : "not granted: the operator turns it on in the app's phone screen" } : {}),
      commandLink: this.link ? "connected" : "not connected",
      ...(this.access !== undefined ? { canWakeJellyfin: this.wakeSupport(at) } : {}),
      ...(t ? { playing: `${t.title || "something"}${t.artist ? ` by ${t.artist}` : ""} in ${t.app} (${t.playback})`, ageSeconds: Math.round((at - this.receivedAt) / 1000) } : {}),
      ...(t ? { can: t.can, queue: `${t.queue.length} of ${t.queueTotal} sent` } : {}),
      ...(t?.diag ? { session: describeDiag(t.diag) } : {}),
      reports: this.reports,
    };
  }

  /** The karaoke reading: the song with its exact anchor, or undefined when the phone has nothing fresh playing or paused. */
  playerState(): PlayerState | undefined {
    const t = this.current();
    if (!t || !t.title) return undefined;
    return {
      trackId: `ph:${t.package}:${t.title}|${t.artist ?? ""}|${t.durationMs}`,
      name: t.title,
      artists: t.artist ? [t.artist] : [],
      ...(t.album ? { album: t.album } : {}),
      durationMs: t.durationMs,
      progressMs: t.positionMs,
      playing: t.playback === "playing",
      at: t.at,
      source: "phone",
      pollMs: 1_000,
    };
  }

  // ── commands ──

  /** The app's commands stream opened (or a new one replaced an old). */
  attach(link: CommandLink) {
    this.link = link;
    this.linkAt = this.now();
  }

  detach(link: CommandLink) {
    if (this.link === link) this.link = undefined;
  }

  get linked() {
    return !!this.link;
  }

  /** Whether the phone's car app can wake the Jellyfin app now: it must hold the commands stream and have said it takes the wake. */
  wakeSupport(at = this.now()): WakeSupport {
    if (!this.link || !this.connected(at)) return "not connected";
    return this.features.includes(FEATURE_WAKE) ? "yes" : "old app";
  }

  /** Whether the phone's car app can start a playlist from the app's browse tree. */
  canStartFromBrowse(at = this.now()): boolean {
    return !!this.link && this.connected(at) && this.features.includes(FEATURE_START);
  }

  /**
   * Asks the phone to start [pkg] in the background (MediaAppWaker in apps/car): "done" once its media session exists. Only
   * packages in [WAKE_PACKAGES]; anything else is refused here and nothing is sent. An app too old to know the command is not sent
   * it either (it would drop it unanswered): "refused" with a note that says so.
   */
  wake(pkg: string): Promise<CommandAnswer> {
    if (!WAKE_PACKAGES.has(pkg)) return Promise.resolve({ result: "refused", note: `${pkg} isn't an app HQ may wake` });
    const s = this.wakeSupport();
    if (s === "not connected") return Promise.resolve({ result: "no link" });
    if (s === "old app") return Promise.resolve({ result: "refused", note: "the phone app is too old to wake Jellyfin" });
    return this.command({ cmd: "wakeMediaApp" }, pkg, WAKE_WAIT_MS);
  }

  /** Asks the phone to play [o.playlist] in [pkg] from the app's own browse tree. Same allow-list and age checks as [wake]. */
  startFromBrowse(pkg: string, o: { playlist: string; song?: string; shuffle?: boolean; orFirst?: boolean }): Promise<CommandAnswer> {
    if (!WAKE_PACKAGES.has(pkg)) return Promise.resolve({ result: "refused", note: `${pkg} isn't an app HQ may start` });
    if (!this.link) return Promise.resolve({ result: "no link" });
    if (!this.canStartFromBrowse()) return Promise.resolve({ result: "refused", note: "the phone app is too old to start a playlist itself" });
    const c: MediaCommand = { cmd: "startFromBrowse", playlist: o.playlist.slice(0, 200), ...(o.song ? { song: o.song.slice(0, 200) } : {}), ...(o.shuffle ? { shuffle: true } : {}), ...(o.orFirst ? { orFirst: true } : {}) };
    return this.command(c, pkg, START_WAIT_MS);
  }

  /** Sends one command and waits for the app's answer. "no link" when the app isn't holding the stream: nothing was sent. */
  command(c: MediaCommand, pkg?: string, waitMs = this.waitMs): Promise<CommandAnswer> {
    const link = this.link;
    if (!link) return Promise.resolve({ result: "no link" });
    const id = crypto.randomBytes(8).toString("hex");
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ result: "no answer" });
      }, waitMs);
      this.pending.set(id, { resolve, timer });
      try {
        link.send(JSON.stringify({ id, ...c, ...(pkg ? { package: pkg } : {}) }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ result: "no link" });
      }
    });
  }

  /** POST /api/car/media/ack. An answer to nothing HQ is waiting for (late, repeated) is ignored. */
  ack(body: unknown): { status: 200 | 400; json: Record<string, unknown> } {
    const o = body as { id?: unknown; result?: unknown; note?: unknown } | null;
    const results = ["done", "refused", "no session"] as const;
    const result = results.find((r) => r === o?.result);
    if (!o || typeof o.id !== "string" || o.id.length > 64 || !result) return { status: 400, json: { error: "bad answer" } };
    const p = this.pending.get(o.id);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(o.id);
      const note = clip(o.note, 160);
      p.resolve({ result, ...(note ? { note } : {}) });
    }
    return { status: 200, json: { ok: true } };
  }

  /** Forgets the phone's reading, as when it's unpaired. */
  clear() {
    this.access = undefined;
    this.track = undefined;
    this.receivedAt = 0;
    this.reports = 0;
    this.features = [];
  }

  /** When the commands stream opened, for a note in a tool's answer. */
  linkSince() {
    return this.link ? this.linkAt : undefined;
  }
}

export const phoneMedia = new PhoneMedia();
