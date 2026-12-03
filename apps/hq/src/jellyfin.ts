import { JELLYFIN_HOSTS, hasLoginFor, openLoginFor } from "./credentials.js";
import type { PlayerState } from "./spotify.js";

/**
 * The operator's Jellyfin music, for G.A.R.T.H.'s jellyfin_* tools and for karaoke mode (docs/jellyfin.md).
 *
 * HQ doesn't play anything itself: it remote-controls the Jellyfin app the operator already uses (the official Android app registers
 * as a controllable session) through the Sessions API, and reads what it reports. The credential is a Jellyfin API key made for
 * Headquarters (scripts/jellyfin-setup.sh), kept as a sealed login with use "jellyfin" whose username is his Jellyfin user id. It's
 * sent only to a host in JELLYFIN_HOSTS (HQ_JELLYFIN_URL may change the URL, never leave those names), with redirects refused, and
 * no tool, route or log line returns it.
 *
 * Progress is only as fresh as the app's last report. A session carries PositionTicks "as last reported by the client" and
 * LastPlaybackCheckInDate, the server's time of that report; [ReportClock] turns these into an anchor (position at an instant) that
 * karaoke advances by wall-clock time, and tells how often the app reports.
 */

export const JELLYFIN_URL = "https://jellyfin.artzima.dev";
export const NO_KEY = "Jellyfin isn't set up: the operator runs scripts/jellyfin-setup.sh on the Headquarters machine (docs/jellyfin.md)";
export const NO_SESSION = "No Jellyfin app is open and controllable right now: open the Jellyfin app on the phone, then try again";
const TICKS_PER_MS = 10_000;
const REQUEST_MS = 12_000;
/** A session untouched for longer than this isn't offered: the app is closed. */
const ACTIVE_WITHIN_S = 3600;
/** One PlayNow carries its item ids in the URL, which servers cap near 8 KB: 32 hex digits and a comma each. */
export const MAX_PLAY_IDS = 200;
const NAME_CHUNK = 100;

export class JellyfinError extends Error {}

/** The server's view of the player, as [Jellyfin.nowPlaying] gives it. */
export interface ServerNow {
  device: string;
  paused: boolean;
  title: string;
  artist?: string;
  itemId: string;
  positionMs: number;
  /** 0-based place in the queue, when known. */
  index?: number;
  total: number;
  playlist?: string;
}

export const ticksToMs = (t: number | undefined) => Math.round((t ?? 0) / TICKS_PER_MS);
export const msToTicks = (ms: number) => Math.max(0, Math.round(ms)) * TICKS_PER_MS;

// ── what the server sends ──

export interface JfItem {
  Id: string;
  Name?: string;
  Type?: string;
  MediaType?: string;
  Artists?: string[];
  AlbumArtist?: string;
  Album?: string;
  RunTimeTicks?: number;
  ChildCount?: number;
}
export interface JfSession {
  Id: string;
  UserId?: string;
  UserName?: string;
  Client?: string;
  DeviceName?: string;
  LastActivityDate?: string;
  LastPlaybackCheckInDate?: string;
  SupportsRemoteControl?: boolean;
  NowPlayingItem?: JfItem;
  NowPlayingQueue?: Array<{ Id: string; PlaylistItemId?: string }>;
  NowPlayingQueueFullItems?: JfItem[];
  PlayState?: { PositionTicks?: number; IsPaused?: boolean; RepeatMode?: string; PlaybackOrder?: string; ShuffleMode?: string; CanSeek?: boolean };
}

/** An ISO time as Jellyfin writes it (up to 7 fraction digits) in ms since the epoch; undefined if it isn't one. */
export function parseJfDate(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const t = Date.parse(s.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(t) ? t : undefined;
}

// ── sessions ──

const reportedAt = (s: JfSession) => parseJfDate(s.LastPlaybackCheckInDate) ?? 0;
const activeAt = (s: JfSession) => parseJfDate(s.LastActivityDate) ?? 0;
const hasMusic = (s: JfSession) => !!s.NowPlayingItem && (s.NowPlayingItem.MediaType ?? "Audio") === "Audio";

/**
 * The session to read and control: one that takes remote control (and isn't HQ's own), preferring the one playing music, the most
 * recently reporting if several, else the most recently active.
 */
export function pickSession(sessions: JfSession[]): JfSession | undefined {
  const can = sessions.filter((s) => s.Id && s.SupportsRemoteControl && s.Client !== "Headquarters");
  const playing = can.filter(hasMusic).sort((a, b) => reportedAt(b) - reportedAt(a) || activeAt(b) - activeAt(a));
  if (playing[0]) return playing[0];
  return can.sort((a, b) => activeAt(b) - activeAt(a))[0];
}

/** The Jellyfin app on a phone (its client is "Jellyfin Android"), as against a browser or a TV. */
export const isPhoneSession = (s: JfSession) => /android/i.test(s.Client ?? "");
export const deviceOf = (s: JfSession) => [s.DeviceName, s.Client ? `(${s.Client})` : ""].filter(Boolean).join(" ") || "a Jellyfin app";
export const isPlaying = (s: JfSession) => hasMusic(s) && s.PlayState?.IsPaused !== true;
export const isShuffled = (s: JfSession) => s.PlayState?.PlaybackOrder === "Shuffle" || s.PlayState?.ShuffleMode === "Shuffle";
export const artistsOf = (i: JfItem) => (i.Artists?.length ? i.Artists : i.AlbumArtist ? [i.AlbumArtist] : []);
export const describe = (i: JfItem) => `${i.Name ?? "unknown"}${artistsOf(i).length ? ` by ${artistsOf(i)[0]}` : ""}`;
export const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

/** The ids in a session's queue, in play order, and where the playing item is in it (-1 when it isn't in it or there is no queue). */
export function queueOf(s: JfSession): { ids: string[]; index: number } {
  const ids = (s.NowPlayingQueue ?? []).map((q) => q.Id).filter(Boolean);
  const cur = s.NowPlayingItem?.Id;
  const pid = (s as { PlaylistItemId?: string }).PlaylistItemId;
  let index = -1;
  if (pid) index = (s.NowPlayingQueue ?? []).findIndex((q) => q.PlaylistItemId === pid);
  if (index < 0 && cur) index = ids.indexOf(cur);
  return { ids, index };
}

// ── anchors: position from the app's reports ──

/**
 * Makes an anchor from the app's progress reports. A session says "position P as last reported" and the server's time of that report
 * R (LastPlaybackCheckInDate). P holds at R, and playing time then runs on HQ's clock. Two clocks may differ, so the offset between
 * R and HQ's clock is measured: each time a report is seen to CHANGE between two polls, it arrived within the last poll interval,
 * so (HQ's time of the poll - R) is the offset plus under one interval; the smallest of the last few is the offset (the report seen
 * soonest after it arrived). The first report seen is never counted (it may be old), and until a change has been seen the offset is
 * taken as 0. It also counts the time between reports: [intervalMs] is the median of the recent gaps.
 */
const SAMPLES = 8;
export class ReportClock {
  private deltas: number[] = [];
  private gaps: number[] = [];
  private last: number | undefined;
  private key = "";

  /** [key] names what is reported (the session): a different one starts again. [pollMidMs] is HQ's time of the request. */
  observe(key: string, reportMs: number | undefined, pollMidMs: number): number {
    if (key !== this.key) {
      this.key = key;
      this.deltas = [];
      this.gaps = [];
      this.last = undefined;
    }
    if (reportMs === undefined) return pollMidMs;
    if (this.last !== undefined && reportMs !== this.last) {
      this.deltas = [...this.deltas, pollMidMs - reportMs].slice(-SAMPLES);
      const gap = reportMs - this.last;
      if (gap > 0 && gap <= 60_000) this.gaps = [...this.gaps, gap].slice(-SAMPLES);
    }
    this.last = reportMs;
    return Math.min(pollMidMs, reportMs + this.offsetMs());
  }

  offsetMs() {
    return this.deltas.length ? Math.min(...this.deltas) : 0;
  }

  /** How often the app reports, the median of the recent gaps; undefined before two reports. */
  intervalMs(): number | undefined {
    if (!this.gaps.length) return undefined;
    const g = [...this.gaps].sort((a, b) => a - b);
    return g[g.length >> 1];
  }
}

// ── matching names ──

export const norm = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\b(feat|ft|featuring)\b.*$/, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** "Song by Artist" into its parts; the whole text is the title when there's no "by". */
export function splitQuery(q: string): { title: string; artist?: string } {
  const m = /^(.*\S)\s+by\s+(\S.*)$/i.exec(q.trim());
  return m ? { title: m[1]!, artist: m[2]! } : { title: q.trim() };
}

function titleScore(name: string, want: string): number {
  const n = norm(name);
  const w = norm(want);
  if (!w) return 0;
  if (n === w) return 10;
  if (n.startsWith(`${w} `)) return 6;
  if (` ${n} `.includes(` ${w} `)) return 4;
  const words = w.split(" ");
  return words.every((x) => n.split(" ").includes(x)) ? 2 : 0;
}

/**
 * Songs best first for a spoken query ("Dracula by Tame Impala", or "dracula tame impala"). A song with no title match is dropped;
 * an artist that was named and doesn't match costs a song its place. Pure.
 */
export function rankSongs(items: JfItem[], query: string): JfItem[] {
  const { title, artist } = splitQuery(query);
  const wantArtist = artist ? norm(artist) : "";
  const scored = items.map((i) => {
    const artists = [...(i.Artists ?? []), ...(i.AlbumArtist ? [i.AlbumArtist] : [])].map(norm);
    let t = titleScore(i.Name ?? "", title);
    let a = 0;
    if (wantArtist) a = artists.some((x) => x === wantArtist || x.includes(wantArtist) || wantArtist.includes(x)) ? 5 : -4;
    else {
      // "dracula tame impala": the artist is in the query, so the title is the query without it
      const hit = artists.find((x) => x && ` ${norm(title)} `.includes(` ${x} `));
      if (hit) {
        const rest = norm(title).replace(hit, " ").replace(/\s+/g, " ").trim();
        t = Math.max(t, titleScore(i.Name ?? "", rest));
        a = t > 0 ? 3 : 0;
      }
    }
    // "Stand by Me" is a title, not an artist named Me: the whole phrase counts as a title too
    return { i, score: Math.max(t > 0 ? t + a : 0, artist ? titleScore(i.Name ?? "", query) : 0) };
  });
  return scored.filter((x) => x.score > 0).sort((x, y) => y.score - x.score).map((x) => x.i);
}

/** A name the operator said ("car songs", "my car songs playlist") against playlist or album names: the exact one, else one that contains it. */
export function matchName<T extends { Name?: string }>(items: T[], said: string): T | undefined {
  const w = norm(said.replace(/\b(my|the|playlist|album)\b/gi, " "));
  if (!w) return undefined;
  return items.find((i) => norm(i.Name ?? "") === w) ?? items.find((i) => ` ${norm(i.Name ?? "")} `.includes(` ${w} `));
}

/** Where a queue jump goes: a 1-based position, or the song best matching a name; the index into the queue. Throws a sentence. */
export function jumpTarget(queue: JfItem[], target: { position?: number; name?: string }): number {
  if (target.position !== undefined) {
    if (!Number.isInteger(target.position) || target.position < 1 || target.position > queue.length) throw new JellyfinError(`The running playlist has ${queue.length} songs, so there's no number ${target.position}`);
    return target.position - 1;
  }
  if (!target.name?.trim()) throw new JellyfinError("Say which song to jump to, by name or by its number in the queue");
  const hit = rankSongs(queue, target.name)[0];
  if (!hit) throw new JellyfinError(`"${target.name}" isn't in the running playlist`);
  return queue.findIndex((q) => q.Id === hit.Id);
}

// ── picking a song to add to a playlist ──

/** Words that say what kind of thing a context is, not which one: "the Big Hero 6 soundtrack" is "big hero 6". */
const CONTEXT_FILLER = new Set(["the", "a", "soundtrack", "original", "motion", "picture", "ost", "album", "movie", "film", "score", "music", "from", "version"]);

/**
 * The ways to read a spoken song: the whole text as a title, and the title before "by", "from", "off", a comma or a dash, with the
 * rest as context (artist or album words). "Stand by Me" stays a title in the first reading.
 */
export function songReadings(said: string): Array<{ title: string; context: string[] }> {
  const whole = said.trim();
  const parts = whole.split(/\s+(?:by|from|off)\s+|\s*,\s+|\s+[-–—]\s+/i).map((x) => x.trim()).filter(Boolean);
  const out = [{ title: whole, context: [] as string[] }];
  if (parts.length > 1) out.push({ title: parts[0]!, context: parts.slice(1) });
  return out;
}

const contextWords = (c: string) => norm(c).split(" ").filter((w) => w && !CONTEXT_FILLER.has(w));
/** A context ("Fall Out Boy", "the Big Hero 6 soundtrack") names this song's artist or album when all its words are in one of them. */
function contextHits(i: JfItem, c: string): boolean {
  const want = contextWords(c);
  if (!want.length) return true;
  return [...artistsOf(i), ...(i.AlbumArtist ? [i.AlbumArtist] : []), ...(i.Album ? [i.Album] : [])].some((name) => {
    const have = norm(name).split(" ");
    return want.every((w) => have.includes(w));
  });
}

export const describeFull = (i: JfItem) => `${describe(i)}${i.Album ? ` (${i.Album})` : ""}`;

/**
 * The song to add for what the operator said, or none, with the closest results. Taken only when sure: the exact title with every
 * named artist or album word matching, or a title containing the words with all of them matching. Pure.
 */
export function pickSongToAdd(items: JfItem[], said: string): { song?: JfItem; closest: JfItem[] } {
  const readings = songReadings(said);
  const scored = items.map((i) => {
    let best = { score: -Infinity, sure: false };
    for (const r of readings) {
      const t = titleScore(i.Name ?? "", r.title);
      const hits = r.context.filter((c) => contextHits(i, c)).length;
      const misses = r.context.length - hits;
      const score = t + hits * 5 - misses * 6;
      const sure = (t === 10 && misses === 0) || (t >= 4 && hits > 0 && misses === 0);
      if (Number(sure) > Number(best.sure) || (sure === best.sure && score > best.score)) best = { score, sure };
    }
    return { i, ...best };
  });
  // the best first; between equals, the plainer title ("Immortals" before "Immortals (End Credits)")
  scored.sort((a, b) => Number(b.sure) - Number(a.sure) || b.score - a.score || (a.i.Name ?? "").length - (b.i.Name ?? "").length);
  const top = scored[0];
  return { song: top?.sure ? top.i : undefined, closest: scored.slice(0, 3).map((x) => x.i) };
}

// ── the requests the Sessions API wants ──

export type Control = "pause" | "resume" | "toggle" | "next" | "previous" | "stop" | "seek";
const PLAYING_COMMAND: Record<Exclude<Control, "seek">, string> = { pause: "Pause", resume: "Unpause", toggle: "PlayPause", next: "NextTrack", previous: "PreviousTrack", stop: "Stop" };

export interface Req {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | number | boolean | string[] | undefined>;
}
export function commandRequest(sessionId: string, action: Control, seekMs?: number): Req {
  if (action === "seek") {
    if (seekMs === undefined || !Number.isFinite(seekMs) || seekMs < 0) throw new JellyfinError("A seek needs a position of zero or more seconds");
    return { method: "POST", path: `/Sessions/${encodeURIComponent(sessionId)}/Playing/Seek`, query: { seekPositionTicks: msToTicks(seekMs) } };
  }
  return { method: "POST", path: `/Sessions/${encodeURIComponent(sessionId)}/Playing/${PLAYING_COMMAND[action]}` };
}
export type PlayHow = "PlayNow" | "PlayNext" | "PlayLast";
export function playRequest(sessionId: string, how: PlayHow, ids: string[], startIndex: number | undefined, userId: string): Req {
  if (!ids.length) throw new JellyfinError("There's nothing to play");
  if (ids.length > MAX_PLAY_IDS) throw new JellyfinError(`Too many songs for one command (${ids.length}, at most ${MAX_PLAY_IDS})`);
  return { method: "POST", path: `/Sessions/${encodeURIComponent(sessionId)}/Playing`, query: { playCommand: how, itemIds: ids, ...(startIndex ? { startIndex } : {}), controllingUserId: userId } };
}

/** The ids to send for a start: the whole list, or a window from the start when it's too long for one command. */
export function playWindow(ids: string[], start: number): { ids: string[]; startIndex: number; cut: boolean } {
  if (ids.length <= MAX_PLAY_IDS) return { ids, startIndex: start, cut: false };
  return { ids: ids.slice(start, start + MAX_PLAY_IDS), startIndex: 0, cut: true };
}

/** A shuffled copy with `first` (an index into ids) played first when given. */
export function shuffled(ids: string[], first?: number, rand: () => number = Math.random): string[] {
  const head = first !== undefined && first >= 0 ? [ids[first]!] : [];
  const rest = ids.filter((_, i) => i !== first);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [rest[i], rest[j]] = [rest[j]!, rest[i]!];
  }
  return [...head, ...rest];
}

export function buildUrl(base: string, req: Req): string {
  const u = new URL(req.path, base.endsWith("/") ? base : `${base}/`);
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) u.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
  return u.toString();
}

// ── the client ──

export interface JellyfinDeps {
  fetch: typeof fetch;
  now(): number;
  /** The saved key and user id, undefined when none; throws if a saved login can't be opened. */
  login(): { key: string; userId: string } | undefined;
  baseUrl(): string;
}

export function realJellyfinDeps(): JellyfinDeps {
  return {
    fetch: (...a) => fetch(...a),
    now: () => Date.now(),
    login: () => {
      const l = openLoginFor("jellyfin");
      return l ? { key: l.password, userId: l.username } : undefined;
    },
    baseUrl: () => process.env.HQ_JELLYFIN_URL?.trim() || JELLYFIN_URL,
  };
}

export const jellyfinConfigured = () => hasLoginFor("jellyfin");

const AUTH_PARTS = 'Client="Headquarters", Device="Headquarters", DeviceId="headquarters-hq", Version="1"';

export class Jellyfin {
  private readonly reports = new ReportClock();
  private names = new Map<string, JfItem>();
  private playlists: { at: number; items: JfItem[] } | undefined;
  private playlistItems = new Map<string, { at: number; items: JfItem[] }>();

  constructor(private deps: JellyfinDeps = realJellyfinDeps()) {}

  private creds() {
    let l: { key: string; userId: string } | undefined;
    try {
      l = this.deps.login();
    } catch {
      throw new JellyfinError("HQ's saved Jellyfin key can't be opened");
    }
    if (!l) throw new JellyfinError(NO_KEY);
    const base = this.deps.baseUrl();
    let host: string;
    try {
      host = new URL(base).hostname;
    } catch {
      throw new JellyfinError("HQ_JELLYFIN_URL isn't a web address");
    }
    if (!JELLYFIN_HOSTS.includes(host)) throw new JellyfinError(`HQ sends its Jellyfin key only to ${JELLYFIN_HOSTS.join(", ")}`);
    return { ...l, base };
  }

  /** One request; the JSON back, or undefined for an empty answer. Errors are sentences. */
  async call<T = unknown>(req: Req): Promise<T | undefined> {
    const { key, base } = this.creds();
    const url = buildUrl(base, req);
    let res: Response;
    try {
      res = await this.deps.fetch(url, {
        method: req.method,
        headers: { authorization: `MediaBrowser ${AUTH_PARTS}, Token="${key}"`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_MS),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new JellyfinError(timeout ? "Jellyfin didn't answer in time" : "Jellyfin can't be reached");
    }
    if (res.status === 401 || res.status === 403) throw new JellyfinError("Jellyfin refused HQ's key: it may have been revoked (Dashboard, API Keys); the operator runs scripts/jellyfin-setup.sh again");
    if (res.status === 404) throw new JellyfinError("Jellyfin doesn't have that");
    if (!res.ok) throw new JellyfinError(`Jellyfin answered ${res.status}`);
    const text = await res.text();
    if (!text) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined;
    }
  }

  private get userId() {
    return this.creds().userId;
  }

  async sessions(): Promise<JfSession[]> {
    return (await this.call<JfSession[]>({ method: "GET", path: "/Sessions", query: { ControllableByUserId: this.userId, ActiveWithinSeconds: ACTIVE_WITHIN_S } })) ?? [];
  }

  /** The session to use, or a sentence saying to open the app. */
  async session(only?: (s: JfSession) => boolean): Promise<JfSession> {
    const all = await this.sessions();
    const s = pickSession(only ? all.filter(only) : all);
    if (!s) throw new JellyfinError(NO_SESSION);
    return s;
  }

  /** The player as karaoke reads it: null when nothing is playing or loaded, else the song with the anchor from the app's last report. */
  async playerState(): Promise<PlayerState | null> {
    const sent = this.deps.now();
    const sessions = await this.sessions();
    const mid = Math.round(sent + Math.max(0, this.deps.now() - sent) / 2);
    const s = pickSession(sessions);
    if (!s || !hasMusic(s)) return null;
    const i = s.NowPlayingItem!;
    const at = this.reports.observe(s.Id, parseJfDate(s.LastPlaybackCheckInDate), mid);
    return {
      trackId: `jf:${i.Id}`,
      name: i.Name ?? "",
      artists: artistsOf(i),
      ...(i.Album ? { album: i.Album } : {}),
      durationMs: ticksToMs(i.RunTimeTicks),
      progressMs: ticksToMs(s.PlayState?.PositionTicks),
      playing: s.PlayState?.IsPaused !== true,
      at,
      source: "jellyfin",
      pollMs: JELLYFIN_POLL_MS,
    };
  }

  /** How often the app reports progress, as seen so far; undefined before two reports. */
  reportIntervalMs = () => this.reports.intervalMs();

  // ── names and playlists ──

  /** Items by id (batched, cached): the queue's songs with their names. */
  async items(ids: string[]): Promise<JfItem[]> {
    const need = ids.filter((id) => !this.names.has(id));
    for (let i = 0; i < need.length; i += NAME_CHUNK) {
      const got = await this.call<{ Items?: JfItem[] }>({ method: "GET", path: "/Items", query: { userId: this.userId, ids: need.slice(i, i + NAME_CHUNK), limit: NAME_CHUNK } });
      for (const it of got?.Items ?? []) this.names.set(it.Id, it);
    }
    return ids.map((id) => this.names.get(id) ?? { Id: id });
  }

  async queueItems(s: JfSession): Promise<{ items: JfItem[]; index: number }> {
    const { ids, index } = queueOf(s);
    for (const it of s.NowPlayingQueueFullItems ?? []) this.names.set(it.Id, it);
    if (s.NowPlayingItem) this.names.set(s.NowPlayingItem.Id, s.NowPlayingItem);
    return { items: await this.items(ids), index };
  }

  async allPlaylists(): Promise<JfItem[]> {
    const now = this.deps.now();
    if (this.playlists && now - this.playlists.at < 60_000) return this.playlists.items;
    const r = await this.call<{ Items?: JfItem[] }>({ method: "GET", path: "/Items", query: { userId: this.userId, includeItemTypes: "Playlist", recursive: true, fields: "ChildCount", limit: 500 } });
    this.playlists = { at: now, items: r?.Items ?? [] };
    return this.playlists.items;
  }

  async playlistSongs(id: string): Promise<JfItem[]> {
    const now = this.deps.now();
    const had = this.playlistItems.get(id);
    if (had && now - had.at < 5 * 60_000) return had.items;
    let r: { Items?: JfItem[] } | undefined;
    try {
      r = await this.call<{ Items?: JfItem[] }>({ method: "GET", path: `/Playlists/${encodeURIComponent(id)}/Items`, query: { userId: this.userId, limit: 5000 } });
    } catch (e) {
      if (!(e instanceof JellyfinError) || !/doesn't have that/.test(e.message)) throw e;
      r = await this.call<{ Items?: JfItem[] }>({ method: "GET", path: "/Items", query: { userId: this.userId, parentId: id, limit: 5000 } });
    }
    const items = r?.Items ?? [];
    for (const it of items) this.names.set(it.Id, it);
    this.playlistItems.set(id, { at: now, items });
    return items;
  }

  /** Which of his playlists is the running queue: the one holding exactly these songs. Undefined when none is. */
  async identifyPlaylist(queueIds: string[]): Promise<JfItem | undefined> {
    if (queueIds.length < 2) return undefined;
    const want = new Set(queueIds);
    const candidates = (await this.allPlaylists()).filter((p) => p.ChildCount === undefined || p.ChildCount === queueIds.length).slice(0, 8);
    for (const p of candidates) {
      const songs = await this.playlistSongs(p.Id);
      if (songs.length === want.size && songs.every((x) => want.has(x.Id))) return p;
    }
    return undefined;
  }

  /**
   * As [identifyPlaylist], for a queue the phone's media session reports: it has titles, not Jellyfin ids, so the playlist is the one
   * whose songs have exactly these titles (compared as sorted, normalised names).
   */
  async identifyPlaylistByTitles(titles: string[]): Promise<JfItem | undefined> {
    if (titles.length < 2) return undefined;
    const want = titles.map(norm).sort().join("\n");
    const candidates = (await this.allPlaylists()).filter((p) => p.ChildCount === undefined || p.ChildCount === titles.length).slice(0, 8);
    for (const p of candidates) {
      const songs = await this.playlistSongs(p.Id);
      if (songs.length === titles.length && songs.map((x) => norm(x.Name ?? "")).sort().join("\n") === want) return p;
    }
    return undefined;
  }

  async searchSongs(query: string): Promise<JfItem[]> {
    const { title } = splitQuery(query);
    const run = async (term: string) => (await this.call<{ Items?: JfItem[] }>({ method: "GET", path: "/Items", query: { userId: this.userId, searchTerm: term, includeItemTypes: "Audio", recursive: true, limit: 40 } }))?.Items ?? [];
    let found = rankSongs(await run(title), query);
    if (!found.length && title !== query.trim()) found = rankSongs(await run(query.trim()), query);
    // "dracula tame impala": the server matches titles, so retry with the leading words
    const words = title.split(/\s+/);
    for (let n = words.length - 1; !found.length && n >= 1 && words.length > 1; n--) found = rankSongs(await run(words.slice(0, n).join(" ")), query);
    for (const it of found) this.names.set(it.Id, it);
    return found;
  }

  async searchAlbums(name: string): Promise<JfItem[]> {
    const r = await this.call<{ Items?: JfItem[] }>({ method: "GET", path: "/Items", query: { userId: this.userId, searchTerm: name.replace(/\b(the|album)\b/gi, " ").trim(), includeItemTypes: "MusicAlbum", recursive: true, limit: 20 } });
    return r?.Items ?? [];
  }

  // ── what the tools do ──

  async status() {
    const s = await this.session();
    const { items, index } = await this.queueItems(s);
    const pl = await this.identifyPlaylist(items.map((x) => x.Id)).catch(() => undefined);
    const i = s.NowPlayingItem;
    const gap = this.reportIntervalMs();
    return {
      device: deviceOf(s),
      state: !i ? "nothing playing" : s.PlayState?.IsPaused ? "paused" : "playing",
      ...(i ? { song: i.Name, artist: artistsOf(i).join(", "), ...(i.Album ? { album: i.Album } : {}), position: clock(ticksToMs(s.PlayState?.PositionTicks)), length: clock(ticksToMs(i.RunTimeTicks)) } : {}),
      ...(pl ? { playlist: pl.Name } : {}),
      ...(items.length > 1 ? { queue: `${index >= 0 ? index + 1 : "?"} of ${items.length}`, upNext: index >= 0 ? items.slice(index + 1, index + 4).map(describe) : [] } : {}),
      repeat: s.PlayState?.RepeatMode?.replace(/^Repeat/, "").toLowerCase() || "none",
      shuffle: isShuffled(s),
      ...(gap ? { note: `The app reports its position about every ${Math.round(gap / 1000)} seconds, so the position shown can be that old.` } : {}),
    };
  }

  /**
   * What the server's session says is loaded, structured, for the `music` tool to compare before and after a command (music.ts).
   * Undefined when no app has a session or nothing is loaded in it; a real fault (no key, unreachable) still throws a JellyfinError.
   * The playlist's name costs requests, so it is looked up only when asked for.
   */
  async nowPlaying(o: { only?: (s: JfSession) => boolean; withPlaylist?: boolean } = {}): Promise<ServerNow | undefined> {
    const all = await this.sessions();
    const s = pickSession(o.only ? all.filter(o.only) : all);
    const i = s?.NowPlayingItem;
    if (!s || !i) return undefined;
    const { ids, index } = queueOf(s);
    const pl = o.withPlaylist && ids.length > 1 ? await this.identifyPlaylist(ids).catch(() => undefined) : undefined;
    return {
      device: deviceOf(s),
      paused: s.PlayState?.IsPaused === true,
      title: i.Name ?? "",
      ...(artistsOf(i)[0] ? { artist: artistsOf(i)[0] } : {}),
      itemId: i.Id,
      positionMs: ticksToMs(s.PlayState?.PositionTicks),
      ...(index >= 0 ? { index } : {}),
      total: ids.length,
      ...(pl?.Name ? { playlist: pl.Name } : {}),
    };
  }

  async control(action: Control, opts: { toSeconds?: number; bySeconds?: number } = {}) {
    const s = await this.session();
    if (action !== "stop" && !s.NowPlayingItem) throw new JellyfinError("Nothing is playing in Jellyfin");
    let seekMs: number | undefined;
    if (action === "seek") {
      if (opts.toSeconds !== undefined) seekMs = opts.toSeconds * 1000;
      else if (opts.bySeconds !== undefined) {
        // the reported position, moved on by the time since it was reported
        const rep = parseJfDate(s.LastPlaybackCheckInDate);
        const run = !s.PlayState?.IsPaused && rep ? Math.max(0, Math.min(this.deps.now() - rep, 60_000)) : 0;
        seekMs = Math.max(0, ticksToMs(s.PlayState?.PositionTicks) + run + opts.bySeconds * 1000);
      } else throw new JellyfinError("A seek needs a position in seconds (toSeconds) or a step (bySeconds)");
      const len = ticksToMs(s.NowPlayingItem?.RunTimeTicks);
      if (len && seekMs >= len) throw new JellyfinError(`The song is only ${clock(len)} long`);
    }
    await this.call(commandRequest(s.Id, action, seekMs));
    const what: Record<Control, string> = { pause: "Paused", resume: "Playing again", toggle: "Toggled play and pause", next: "Skipped to the next song", previous: "Back to the previous song", stop: "Stopped", seek: `Moved to ${clock(seekMs ?? 0)}` };
    return `${what[action]} on ${deviceOf(s)}`;
  }

  /** Plays ids from `start` in the app, as the running queue: a PlayNow, windowed if it's very long. */
  private async playIds(s: JfSession, ids: string[], start: number) {
    const w = playWindow(ids, start);
    await this.call(playRequest(s.Id, "PlayNow", w.ids, w.startIndex, this.userId));
    return w;
  }

  async queueView(max = 10) {
    const s = await this.session();
    const { items, index } = await this.queueItems(s);
    if (!items.length) return { note: s.NowPlayingItem ? `Only ${describe(s.NowPlayingItem)} is playing; there's no queue` : "Nothing is queued" };
    const pl = await this.identifyPlaylist(items.map((x) => x.Id)).catch(() => undefined);
    const from = index >= 0 ? index : 0;
    return {
      ...(pl ? { playlist: pl.Name } : {}),
      total: items.length,
      playing: index >= 0 ? index + 1 : undefined,
      upcoming: items.slice(from, from + Math.max(1, Math.min(30, max))).map((it, k) => `${from + k + 1}. ${describe(it)}${from + k === index ? " (playing)" : ""}`),
    };
  }

  /** Jumps to a song in the running queue, which keeps playing from there. */
  async jump(target: { position?: number; name?: string }) {
    const s = await this.session();
    const { items } = await this.queueItems(s);
    if (items.length < 2) throw new JellyfinError("There's no running playlist to jump in: use jellyfin_play to start something");
    const at = jumpTarget(items, target);
    await this.playIds(s, items.map((x) => x.Id), at);
    return `Jumped to ${describe(items[at]!)} (${at + 1} of ${items.length}) in the running playlist`;
  }

  /** His most recently played song according to the server's own play history (UserData), if any. The Android app seldom reports, so a fallback. */
  async lastPlayedSong(): Promise<JfItem | undefined> {
    const r = await this.call<{ Items?: JfItem[] }>({ method: "GET", path: "/Items", query: { userId: this.userId, includeItemTypes: "Audio", recursive: true, filters: "IsPlayed", sortBy: "DatePlayed", sortOrder: "Descending", limit: 1 } });
    return r?.Items?.[0];
  }

  /**
   * Plays a playlist from a song he was last on: [queue] (the titles in the order the app played them, shuffled or not) names the
   * playlist and keeps that order; without it the playlist [playlist] (default Car Songs) plays in its own order. It starts at [title]
   * ([index] says which, in [queue], if a title repeats), from [positionMs] if given, else from the song's start. Undefined, having
   * played nothing, when the playlist or the song in it can't be found.
   */
  async resume(o: { title: string; artist?: string; queue?: string[]; index?: number; positionMs?: number; playlist?: string; only?: (s: JfSession) => boolean; settleMs?: number }): Promise<string | undefined> {
    const s = await this.session(o.only);
    let pl = o.queue && o.queue.length > 1 ? await this.identifyPlaylistByTitles(o.queue) : undefined;
    const byQueue = !!pl;
    pl ??= matchName(await this.allPlaylists(), o.playlist ?? "Car Songs");
    if (!pl) return undefined;
    const songs = await this.playlistSongs(pl.Id);
    let ordered = songs;
    let start = -1;
    if (byQueue) {
      const used = new Set<string>();
      ordered = [];
      o.queue!.forEach((qt, i) => {
        const hit = songs.find((x) => !used.has(x.Id) && norm(x.Name ?? "") === norm(qt));
        if (!hit) return;
        used.add(hit.Id);
        if (i === o.index) start = ordered.length;
        ordered.push(hit);
      });
    }
    if (start < 0) {
      const want = norm(o.title);
      const named = ordered.map((x, i) => ({ x, i })).filter(({ x }) => norm(x.Name ?? "") === want);
      start = (named.find(({ x }) => o.artist && artistsOf(x).some((a) => norm(a) === norm(o.artist!))) ?? named[0])?.i ?? -1;
    }
    if (start < 0) return undefined;
    const w = await this.playIds(s, ordered.map((x) => x.Id), start);
    const from = o.positionMs && o.positionMs > 0 ? o.positionMs : 0;
    if (from) {
      // the app needs a moment to have the song up before it can be moved within it
      await new Promise((r) => setTimeout(r, o.settleMs ?? 2500));
      await this.call(commandRequest(s.Id, "seek", from)).catch(() => undefined);
    }
    return `Resumed ${describe(ordered[start]!)}${from ? ` at ${clock(from)}` : ""} in ${byQueue ? "its playlist" : `the playlist ${pl.Name}`} (${ordered.length} songs${w.cut ? `, the first ${MAX_PLAY_IDS} from there` : ""}) on ${deviceOf(s)}`;
  }

  async play(o: { query?: string; itemId?: string; playlist?: string; startSong?: string; startPosition?: number; alone?: boolean; shuffle?: boolean; how?: "now" | "next" | "last"; only?: (s: JfSession) => boolean }) {
    const s = await this.session(o.only);
    const how = o.how ?? "now";
    const sendSongs = async (songs: JfItem[], start: number, label: string) => {
      if (how === "now") {
        const ids = o.shuffle ? shuffled(songs.map((x) => x.Id), start) : songs.map((x) => x.Id);
        const w = await this.playIds(s, ids, o.shuffle ? 0 : start);
        const first = o.shuffle ? songs[start]! : songs[start]!;
        return `Playing ${describe(first)}${label}${w.cut ? ` (the first ${MAX_PLAY_IDS} songs from there)` : ""} on ${deviceOf(s)}`;
      }
      const ids = songs.slice(start).map((x) => x.Id).slice(0, MAX_PLAY_IDS);
      await this.call(playRequest(s.Id, how === "next" ? "PlayNext" : "PlayLast", ids, undefined, this.userId));
      return `Added ${ids.length === 1 ? describe(songs[start]!) : `${ids.length} songs`} to ${how === "next" ? "play next" : "the end of the queue"} on ${deviceOf(s)}`;
    };
    const fromList = async (songs: JfItem[], name: string) => {
      if (!songs.length) throw new JellyfinError(`${name} has no songs`);
      let start = 0;
      if (o.startPosition !== undefined) start = jumpTarget(songs, { position: o.startPosition });
      else if (o.startSong) start = jumpTarget(songs, { name: o.startSong });
      return sendSongs(songs, start, ` from ${name}`);
    };
    const song = async (it: JfItem) => {
      // inside the running playlist unless he said alone
      if (!o.alone && how === "now") {
        const { items } = await this.queueItems(s);
        const at = items.findIndex((x) => x.Id === it.Id);
        if (items.length > 1 && at >= 0) {
          await this.playIds(s, items.map((x) => x.Id), at);
          return `Jumped to ${describe(it)} (${at + 1} of ${items.length}) in the running playlist`;
        }
      }
      return sendSongs([it], 0, how === "now" ? " on its own" : "");
    };

    if (o.itemId) {
      const it = await this.call<JfItem>({ method: "GET", path: `/Items/${encodeURIComponent(o.itemId)}`, query: { userId: this.userId } });
      if (!it) throw new JellyfinError("Jellyfin doesn't have that");
      if (it.Type === "Audio") return song(it);
      if (it.Type === "Playlist") return fromList(await this.playlistSongs(it.Id), `the playlist ${it.Name}`);
      if (it.Type === "MusicAlbum") return fromList(await this.albumSongs(it.Id), `the album ${it.Name}`);
      throw new JellyfinError("That isn't a song, album or playlist");
    }
    if (o.playlist) {
      const p = matchName(await this.allPlaylists(), o.playlist);
      if (!p) throw new JellyfinError(`No playlist called "${o.playlist}"`);
      return fromList(await this.playlistSongs(p.Id), `the playlist ${p.Name}`);
    }
    const q = o.query?.trim();
    if (!q) throw new JellyfinError("Say what to play: a song, album or playlist name, or an item id");
    const pl = matchName(await this.allPlaylists(), q);
    if (pl && norm(pl.Name ?? "") === norm(q.replace(/\b(my|the|playlist)\b/gi, " "))) return fromList(await this.playlistSongs(pl.Id), `the playlist ${pl.Name}`);
    const songs = await this.searchSongs(q);
    if (songs[0]) return song(songs[0]);
    const album = (await this.searchAlbums(q))[0];
    if (album) return fromList(await this.albumSongs(album.Id), `the album ${album.Name}`);
    if (pl) return fromList(await this.playlistSongs(pl.Id), `the playlist ${pl.Name}`);
    throw new JellyfinError(`Nothing in Jellyfin matches "${q}"`);
  }

  /**
   * Adds a song from his library to one of his playlists (default Car Songs), only when the song is matched for sure; a song that's
   * there already is left alone. Touches no session: the running queue and playback are unchanged. Returns a sentence to say.
   */
  async addToPlaylist(o: { song: string; playlist?: string }): Promise<string> {
    const said = o.song?.trim();
    if (!said) throw new JellyfinError("Say which song to add");
    const plName = o.playlist?.trim() || "Car Songs";
    const pl = matchName(await this.allPlaylists(), plName);
    if (!pl) throw new JellyfinError(`No playlist called "${plName}" in Jellyfin`);

    const found = new Map<string, JfItem>();
    const run = async (term: string) => {
      const r = await this.call<{ Items?: JfItem[] }>({ method: "GET", path: "/Items", query: { userId: this.userId, searchTerm: term, includeItemTypes: "Audio", recursive: true, limit: 40 } });
      for (const it of r?.Items ?? []) found.set(it.Id, it);
    };
    const titles = [...new Set(songReadings(said).map((r) => r.title).reverse())];
    for (const t of titles) await run(t);
    // the server matches titles: a title with extra words in it finds nothing, so try its leading words
    const words = titles[0]!.split(/\s+/);
    for (let n = words.length - 1; !found.size && n >= 1; n--) await run(words.slice(0, n).join(" "));
    if (!found.size) return `"${said}" isn't in the Jellyfin library`;

    const { song, closest } = pickSongToAdd([...found.values()], said);
    if (!song) return `Nothing in the Jellyfin library matches "${said}" for sure, so nothing was added. The closest: ${closest.map(describeFull).join("; ")}`;

    this.playlistItems.delete(pl.Id);
    const have = await this.playlistSongs(pl.Id);
    const same = have.find((x) => x.Id === song.Id || (norm(x.Name ?? "") === norm(song.Name ?? "") && norm(artistsOf(x)[0] ?? "") === norm(artistsOf(song)[0] ?? "")));
    if (same) return `${describeFull(same)} is already in ${pl.Name}, so nothing changed`;

    try {
      await this.call({ method: "POST", path: `/Playlists/${encodeURIComponent(pl.Id)}/Items`, query: { ids: song.Id, userId: this.userId } });
    } catch (e) {
      if (e instanceof JellyfinError && /refused/.test(e.message)) throw new JellyfinError(`Jellyfin refused to change ${pl.Name}: HQ's key, or his user, may not edit that playlist. Nothing was added`);
      throw e;
    } finally {
      // whatever happened, read the playlist afresh next time (its songs and its count)
      this.playlistItems.delete(pl.Id);
      this.playlists = undefined;
    }
    return `Added ${describeFull(song)} to ${pl.Name}`;
  }

  async albumSongs(id: string): Promise<JfItem[]> {
    const r = await this.call<{ Items?: JfItem[] }>({ method: "GET", path: "/Items", query: { userId: this.userId, parentId: id, includeItemTypes: "Audio", recursive: true, sortBy: "ParentIndexNumber,IndexNumber,SortName", limit: 500 } });
    return r?.Items ?? [];
  }
}

export const JELLYFIN_POLL_MS = 2000;

/** The client HQ's tools and karaoke share, so the report clock and the caches persist. */
let shared: Jellyfin | undefined;
export const jellyfin = () => (shared ??= new Jellyfin());
