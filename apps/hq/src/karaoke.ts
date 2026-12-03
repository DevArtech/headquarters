import path from "node:path";
import type { UiBlock } from "@hq/protocol";
import { estimateWords, parseLrc, playbackChange, positionAt, type Anchor, type TimedLine } from "./lyrics.js";
import { LyricsSource, NUDGE_STEP_MS, type Lyrics, type TrackQuery } from "./lrclib.js";
import * as spotify from "./spotify.js";
import { jellyfin, jellyfinConfigured } from "./jellyfin.js";
import { phoneMedia } from "./phone-media.js";
import type { PlayerState } from "./spotify.js";
import { showOnCar } from "./car.js";
import { CAR_CHANNEL, type World } from "./world.js";

/**
 * Karaoke mode (the operator approved it 2026-11-26): the lyrics of what's playing on his Spotify, in one car panel
 * (KARAOKE_PANEL), the current line and an ESTIMATED current word highlighted. The car and the web animate from an anchor
 * by their own clocks, so HQ doesn't send every word: it reads Spotify's player state every POLL_MS while playing, backs
 * off while paused or with nothing playing, and sends a new panel only on a track change, play or pause, a seek (more than
 * SEEK_MS from where it should be), playback DRIFT_TOLERANCE_MS off the anchor sent (the car eases into the new one rather
 * than jumping), or every DRIFT_MS anyway, so the car keeps fresh samples of HQ's clock. It stops by itself after
 * IDLE_STOP_MS paused or idle. The operator can nudge a song's lyrics earlier or later ([Karaoke.nudge]), kept per track.
 *
 * Spotify's own `timestamp` in /me/player isn't used for the anchor: it's when the playback state last changed (a play,
 * seek or skip), not when progress_ms was read, so the anchor's time is HQ's clock at the request's midpoint (spotify.ts).
 *
 * It only reads: never play, pause or skip. Lyrics come from LRCLIB (lrclib.ts), never Spotify's internal endpoint.
 *
 * It follows whichever player is active, Spotify or his Jellyfin app ([combinePlayers]); a Jellyfin reading is the same PlayerState,
 * its anchor made from the app's own progress reports (jellyfin.ts, docs/jellyfin.md).
 */
export const KARAOKE_PANEL = "ui_car_karaoke";
export const POLL_MS = 4000;
export const PAUSED_POLL_MS = 10_000;
export const IDLE_POLL_MS = 15_000;
export const ERROR_POLL_MS = 20_000;
export const DRIFT_MS = 15_000;
/** Playback further than this from the anchor the car has, though not a seek: a corrected anchor goes out. */
export const DRIFT_TOLERANCE_MS = 300;
export const IDLE_STOP_MS = 10 * 60_000;
/** A failed lookup's retry when the source gives no time of its own. */
const LOOKUP_RETRY_MS = 60_000;
/** Plain (unsynced) lyrics this short are shown whole and still; longer ones would only be cut off on a car screen. */
const PLAIN_MAX_LINES = 12;

export interface KaraokeClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface KaraokeDeps {
  player(): Promise<PlayerState | null>;
  /** What the panel says when nothing plays; "Nothing playing on Spotify" unless the player has more than one source. */
  nothingNote?: () => string;
  lyrics(q: TrackQuery): Promise<Lyrics>;
  /** Moves a track's cached lyrics earlier (positive ms) or later, or resets it; its new offset, undefined if not cached. */
  nudge?(trackId: string, byMs: number, reset: boolean): number | undefined;
  show(id: string, title: string, blocks: UiBlock[]): void;
  close(id: string): void;
  clock?: KaraokeClock;
  /** Said when it stops by itself (idle), for a log line. */
  stopped?: (why: string) => void;
}

const realClock: KaraokeClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

type LyricsBlock = Extract<UiBlock, { type: "lyrics" }>;

interface Shown {
  trackId: string;
  anchor: Anchor;
  sentAt: number;
  title: string;
  base: Omit<LyricsBlock, "anchor">;
  /** The lyrics lookup failed (not "no lyrics": LRCLIB couldn't be reached): when to try again, for this track. */
  retryAt?: number;
  /** The track and its lyrics the block was made from, so a nudge can make it again. */
  track?: Pick<PlayerState, "name" | "artists" | "durationMs">;
  lyrics?: Lyrics;
}

export class Karaoke {
  private on = false;
  private timer: unknown;
  private shown: Shown | undefined;
  private idleSince: number | undefined;
  private gen = 0;
  private linesOnly = false;
  /** How many panels it has sent, so start can tell whether one went out. */
  private sends = 0;
  private readonly clock: KaraokeClock;

  constructor(private deps: KaraokeDeps) {
    this.clock = deps.clock ?? realClock;
  }

  get running() {
    return this.on;
  }

  /**
   * Turns it on and reads Spotify once at once, so a Spotify that isn't connected is said now, by the tool. Each start is a
   * session of its own ([gen]): a stop, or a newer start, while this one waits on Spotify or LRCLIB supersedes it, and its
   * result is dropped rather than reopening the panel or polling again.
   */
  async start(opts: { linesOnly?: boolean } = {}): Promise<{ on: boolean; linesOnly: boolean; track?: string; lyrics?: string; note?: string }> {
    const wasOn = this.on;
    const gen = ++this.gen;
    this.on = true;
    // the full view with the estimated word highlight unless the operator asked for lines only; asking again switches it
    const modeChanged = wasOn && this.linesOnly !== !!opts.linesOnly;
    this.linesOnly = !!opts.linesOnly;
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    if (!wasOn) {
      this.idleSince = undefined;
      this.shown = undefined;
    }
    let first: PlayerState | null;
    try {
      first = await this.deps.player(); // throws Spotify's own sentence if it isn't connected
    } catch (e) {
      if (gen === this.gen) {
        if (wasOn) this.schedule(ERROR_POLL_MS, gen); // it was running: carry on, reading again later
        else this.on = false;
      }
      throw e;
    }
    const superseded = { on: this.on, linesOnly: this.linesOnly, note: "Superseded: karaoke was turned off or started again meanwhile." };
    if (gen !== this.gen) return superseded;
    const sends = this.sends;
    await this.apply(first, gen);
    if (gen !== this.gen) return { ...superseded, on: this.on };
    // the view changed but nothing else did: the panel goes again in the new view
    const s = this.shown;
    if (modeChanged && s && this.sends === sends) this.send(s.trackId, s.title, s.base, s.anchor, this.clock.now(), s.retryAt);
    return { on: true, linesOnly: this.linesOnly, ...(first ? { track: `${first.name} by ${first.artists.join(", ")}` } : {}), ...(this.shown ? { lyrics: this.shown.base.synced ? "synced" : this.shown.base.note ?? "plain" } : {}) };
  }

  /** Turns it off and takes the panel down. */
  stop(why = "turned off") {
    const was = this.on;
    this.on = false;
    this.gen++;
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    this.shown = undefined;
    this.idleSince = undefined;
    this.deps.close(KARAOKE_PANEL);
    if (was && why !== "turned off") this.deps.stopped?.(why);
    return { on: false };
  }

  private schedule(ms: number, gen: number) {
    this.clock.clearTimeout(this.timer);
    this.timer = this.clock.setTimeout(() => void this.poll(gen), ms);
  }

  /** One timer per session, so polls never overlap; one from a session since stopped finds its gen stale and drops its result. */
  private async poll(gen: number) {
    if (!this.on || gen !== this.gen) return;
    let state: PlayerState | null;
    try {
      state = await this.deps.player();
    } catch {
      if (!this.on || gen !== this.gen) return;
      // Spotify unreachable or rate-limiting: counts as idle, read again later
      if (this.idle(this.clock.now())) return;
      this.schedule(ERROR_POLL_MS, gen);
      return;
    }
    if (!this.on || gen !== this.gen) return;
    await this.apply(state, gen);
  }

  /** Paused or nothing playing since when; stops at IDLE_STOP_MS. True if it stopped. */
  private idle(now: number) {
    this.idleSince ??= now;
    if (now - this.idleSince >= IDLE_STOP_MS) {
      this.stop("playback was idle or paused for 10 minutes");
      return true;
    }
    return false;
  }

  private async apply(state: PlayerState | null, gen: number) {
    const now = this.clock.now();
    if (!state || !state.playing) {
      if (this.idle(now)) return;
    } else this.idleSince = undefined;

    if (!state) {
      if (!this.shown || this.shown.trackId !== "") this.send("", "Karaoke", { type: "lyrics", title: "Nothing playing", lines: [], synced: false, note: this.deps.nothingNote?.() ?? "Nothing playing on Spotify" }, { progressMs: 0, atEpochMs: now, playing: false }, now);
      this.schedule(IDLE_POLL_MS, gen);
      return;
    }

    const anchor: Anchor = { progressMs: state.progressMs, atEpochMs: state.at, playing: state.playing };
    const change = playbackChange(this.shown && { trackId: this.shown.trackId, anchor: this.shown.anchor }, { trackId: state.trackId, progressMs: state.progressMs, playing: state.playing }, state.at);
    const lookup = () => this.deps.lyrics({ trackId: state.trackId, name: state.name, artists: state.artists, album: state.album, durationMs: state.durationMs });
    const failedUntil = (l: Lyrics) => (l.error ? l.retryAt ?? now + LOOKUP_RETRY_MS : undefined);
    if (change === "track") {
      const lyr = await lookup();
      if (!this.on || gen !== this.gen) return;
      this.send(state.trackId, title(state), lyricsBlock(state, lyr), anchor, this.clock.now(), failedUntil(lyr), { track: state, lyrics: lyr });
    } else {
      const shown = this.shown!;
      let base = shown.base;
      let retryAt = shown.retryAt;
      let arrived: Lyrics | undefined;
      // the same track, whose lookup failed and is due again (LRCLIB unreachable: LyricsSource backs off)
      if (retryAt !== undefined && now >= retryAt) {
        const lyr = await lookup();
        if (!this.on || gen !== this.gen) return;
        retryAt = failedUntil(lyr);
        if (!lyr.error) {
          base = lyricsBlock(state, lyr);
          arrived = lyr;
        }
      }
      // playing on, but off the anchor the car has by more than the tolerance (Spotify's progress, or HQ's timer, wandered)
      const drifted = state.playing && Math.abs(positionAt(shown.anchor, state.at) - state.progressMs) > DRIFT_TOLERANCE_MS;
      // the playback anchor goes out on its own terms, whatever the lookup did: a play, pause or seek is never held back
      if (arrived || change || drifted || (state.playing && now - shown.sentAt >= DRIFT_MS)) this.send(state.trackId, shown.title, base, anchor, now, retryAt, arrived && { track: state, lyrics: arrived });
      else shown.retryAt = retryAt;
    }
    this.schedule(state.playing ? state.pollMs ?? POLL_MS : PAUSED_POLL_MS, gen);
  }

  /**
   * Moves the playing song's lyrics earlier (positive [byMs]) or later, or back to as they came ([reset]), remembered for
   * the track in the lyrics cache, and sends the panel again at once. Throws a sentence to say if there's nothing to nudge.
   */
  nudge(byMs: number, reset = false): { offsetMs: number; track: string } {
    const s = this.shown;
    if (!this.on || !s || !s.trackId || !s.track || !s.lyrics?.synced) throw new Error("Karaoke isn't showing a song's synced lyrics now, so there's nothing to move.");
    const offsetMs = this.deps.nudge?.(s.trackId, byMs, reset);
    if (offsetMs === undefined) throw new Error("This song's lyrics aren't saved, so they can't be moved.");
    const lyrics = { ...s.lyrics, offsetMs };
    this.send(s.trackId, s.title, lyricsBlock(s.track, lyrics), s.anchor, this.clock.now(), s.retryAt, { track: s.track, lyrics });
    return { offsetMs, track: s.track.name };
  }

  private send(trackId: string, panelTitle: string, base: Omit<LyricsBlock, "anchor">, anchor: Anchor, now: number, retryAt?: number, src?: Pick<Shown, "track" | "lyrics">) {
    const kept = this.shown?.trackId === trackId ? { track: this.shown.track, lyrics: this.shown.lyrics } : {};
    this.shown = { trackId, anchor, sentAt: now, title: panelTitle, base, retryAt, ...kept, ...src };
    this.sends++;
    this.deps.show(KARAOKE_PANEL, panelTitle, [{ ...base, anchor, ...(this.linesOnly ? { linesOnly: true } : {}) } as LyricsBlock]);
  }
}

const title = (s: PlayerState) => {
  const t = `♪ ${s.name}${s.artists.length ? ` · ${s.artists[0]}` : ""}`;
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
};

/**
 * The block for a track: synced lines with their word starts (real from word stamps, else ESTIMATED) and ends, moved by
 * the track's nudge ([Lyrics.offsetMs], positive is earlier); or short plain lyrics still, or a note saying why not.
 */
export function lyricsBlock(s: Pick<PlayerState, "name" | "artists" | "durationMs">, l: Lyrics): Omit<LyricsBlock, "anchor"> {
  const head = { type: "lyrics" as const, title: s.name.slice(0, 200), ...(s.artists.length ? { artist: s.artists.join(", ").slice(0, 200) } : {}), ...(s.durationMs ? { durationMs: s.durationMs } : {}) };
  const by = (x: number) => Math.max(0, Math.round(x - (l.offsetMs ?? 0)));
  const clip = (lines: TimedLine[]) => lines.slice(0, 600).map((x) => ({ t: by(x.t), text: x.text.slice(0, 400), w: x.w.slice(0, 80).map(by), ...(x.e !== undefined ? { e: by(x.e) } : {}) }));
  if (l.instrumental) return { ...head, lines: [], synced: false, note: "Instrumental" };
  if (l.synced) {
    const parsed = parseLrc(l.synced);
    if (parsed.some((x) => x.text)) return { ...head, lines: clip(estimateWords(parsed, s.durationMs)), synced: true };
  }
  const plain = (l.plain ?? "").split(/\r?\n/).map((x) => x.trim());
  while (plain.length && !plain[plain.length - 1]) plain.pop();
  if (plain.length && plain.length <= PLAIN_MAX_LINES) return { ...head, lines: plain.map((text) => ({ t: 0, text: text.slice(0, 400) })), synced: false, note: "No synced lyrics" };
  return { ...head, lines: [], synced: false, note: l.error ? "Couldn't reach the lyrics service" : "No synced lyrics" };
}

// ── Spotify or Jellyfin ──

/** Spotify is read at most this often while Jellyfin is the one playing, so a Spotify that starts is still noticed. */
export const SPOTIFY_WHILE_JELLYFIN_MS = 12_000;

export interface PlayerSources {
  spotify(): Promise<PlayerState | null>;
  /** Undefined or rejecting when Jellyfin isn't set up. */
  jellyfin?(): Promise<PlayerState | null>;
  now?(): number;
}

/**
 * The player karaoke follows. A source that's playing wins; with both playing, or neither, the one followed last (Spotify at first).
 * A source that fails (Spotify not connected, Jellyfin unreachable) is passed over while the other answers, even "nothing
 * playing"; if every source fails, Spotify's own sentence is thrown, as before Jellyfin existed.
 */
export function combinePlayers(src: PlayerSources): () => Promise<PlayerState | null> {
  let last: "spotify" | "jellyfin" = "spotify";
  let spotifyAt = -Infinity;
  let spotifyHeld: PlayerState | null = null;
  const now = src.now ?? (() => Date.now());
  type Read = { ok: true; state: PlayerState | null } | { ok: false; error: unknown };
  const read = (f: () => Promise<PlayerState | null>): Promise<Read> => f().then((state): Read => ({ ok: true, state }), (error): Read => ({ ok: false, error }));
  return async () => {
    const jf: Read = src.jellyfin ? await read(src.jellyfin) : { ok: false, error: new Error("Jellyfin isn't set up.") };
    let sp: Read;
    // while Jellyfin plays, Spotify is only looked at now and then
    if (last === "jellyfin" && jf.ok && jf.state?.playing && now() - spotifyAt < SPOTIFY_WHILE_JELLYFIN_MS) sp = { ok: true, state: spotifyHeld && { ...spotifyHeld, playing: false } };
    else {
      spotifyAt = now();
      sp = await read(src.spotify);
      if (sp.ok) spotifyHeld = sp.state;
    }
    if (!sp.ok && !jf.ok) throw sp.error;
    const states = [sp, jf].map((r, i) => ({ who: (i ? "jellyfin" : "spotify") as "spotify" | "jellyfin", state: r.ok ? r.state : null })).filter((x) => x.state);
    const playing = states.filter((x) => x.state!.playing);
    const pool = playing.length ? playing : states;
    if (!pool.length) return null;
    const pick = pool.find((x) => x.who === last) ?? pool[0]!;
    last = pick.who;
    return pick.state;
  };
}

/**
 * The "Jellyfin" slot of [combinePlayers]: the phone's own media session when it has a fresh reading (an exact anchor, from the app that
 * is actually playing, even when it doesn't report to the server over Android Auto), else the Jellyfin server as before. The phone
 * wins even while the server also lists the same player, so a song is never followed twice.
 */
export function phoneOrJellyfin(phone: () => PlayerState | undefined, server: () => Promise<PlayerState | null>): () => Promise<PlayerState | null> {
  return async () => phone() ?? server();
}

const musicBeyondSpotify = () => jellyfinConfigured() || phoneMedia.connected();

// ── the one HQ runs ──

let running: Karaoke | undefined;

/** At boot: makes the karaoke HQ's tools use, and takes down a panel a previous run left on the car (karaoke starts off). */
export function startKaraoke(w: World, dataDir: string) {
  const source = new LyricsSource(path.join(dataDir, "lyrics-cache.json"));
  running = new Karaoke({
    player: combinePlayers({
      spotify: () => spotify.playerState(),
      jellyfin: phoneOrJellyfin(() => phoneMedia.playerState(), () => (jellyfinConfigured() ? jellyfin().playerState() : Promise.reject(new Error("Jellyfin isn't set up.")))),
    }),
    nothingNote: () => (musicBeyondSpotify() ? "Nothing playing on Spotify, Jellyfin or the phone" : "Nothing playing on Spotify"),
    lyrics: (q) => source.get(q),
    nudge: (id, byMs, reset) => source.nudge(id, byMs, reset),
    show: (id, panelTitle, blocks) => showOnCar(id, panelTitle, blocks),
    close: (id) => void w.closeSurface(CAR_CHANNEL, id),
    stopped: (why) => console.log(`[karaoke] stopped: ${why}`),
  });
  w.closeSurface(CAR_CHANNEL, KARAOKE_PANEL);
}

/** karaoke tool: on or off, or the playing song's lyrics nudged earlier or later by [steps] of NUDGE_STEP_MS, or reset. */
export async function karaoke(on: boolean, linesOnly = false, nudge?: { direction: "earlier" | "later" | "reset"; steps?: number }) {
  if (!running) throw new Error("Karaoke isn't available on this Headquarters.");
  if (nudge && on) {
    const steps = Math.max(1, Math.min(20, Math.round(nudge.steps ?? 1)));
    const r = running.nudge((nudge.direction === "later" ? -1 : 1) * steps * NUDGE_STEP_MS, nudge.direction === "reset");
    const s = Math.abs(r.offsetMs) / 1000;
    return { on: true, ...r, note: r.offsetMs ? `${r.track}'s lyrics now show ${s} s ${r.offsetMs > 0 ? "earlier" : "later"} than LRCLIB has them, kept for this song.` : `${r.track}'s lyrics are back to LRCLIB's timing.` };
  }
  if (!on) return { ...running.stop(), note: "Karaoke is off and its panel is closed." };
  const r = await running.start({ linesOnly });
  return {
    ...r,
    note: `Karaoke is on: the lyrics follow ${musicBeyondSpotify() ? "whatever is playing on Spotify, in Jellyfin or in a music app on his phone" : "Spotify"} on the car screen${linesOnly ? ", one line at a time" : ", with the current word highlighted (its timing is estimated)"}. It stops by itself after 10 minutes paused or idle.`,
  };
}

export const karaokeRunning = () => running?.running ?? false;
