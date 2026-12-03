import { JellyfinError, NO_KEY, NO_SESSION, isPhoneSession, jellyfin, jellyfinConfigured, matchName, norm, rankSongs, type JfItem } from "./jellyfin.js";
import { phonePlayer } from "./jellyfin-phone.js";
import { lastJellyfin, resumeAt } from "./last-jellyfin.js";
import { JELLYFIN_PACKAGE, phoneMedia, type CommandAnswer, type MediaCommand, type PhoneMedia, type PhoneTrack, type WakeSupport } from "./phone-media.js";

/**
 * The `music` tool: start, stop, skip, go back, jump to a song, shuffle, and say what's playing, in the operator's Jellyfin app on his phone,
 * as ONE call that decides the route itself and checks the result (docs/jellyfin.md). Built for the car, where the model kept choosing
 * between jellyfin_control, jellyfin_play and jellyfin_queue and reporting "done" from a command's own answer, which the Jellyfin app
 * over Android Auto does not honour (it answers "done" to pause, previous and skipToQueueItem and then ignores them).
 *
 * The rule: success is only ever what is SEEN afterwards. Each command is followed by reading the real state (the phone's media
 * session first, then the Jellyfin server's session), polling until it shows the intended effect or the time for that route is up;
 * then the next route is tried: the phone's media session, then the server's remote control, and for starting a song the server's
 * PlayNow of the playlist with the song as the start item. A song that loads and then sits stopped gets one resume.
 *
 * When no player exists anywhere (no phone reading, no server session) and he asked to play, resume, jump to a song or shuffle,
 * the tool first wakes the Jellyfin app on the phone, in the background (the car app binds its media service: MediaAppWaker in
 * apps/car), and then starts the music: by the routes above if the app made a server session, else from the app's own browse
 * tree on the phone (the playlist, at the song, or shuffled from a random song). Pause, stop, next and previous never wake it:
 * with nothing loaded there is nothing to pause or skip, and he is told so. Waking is limited to [WAKE_LIMIT] per
 * [WAKE_WINDOW_MS], never during a call, and a car app too old to wake is named rather than waited on.
 */

export type MusicAction = "play" | "pause" | "resume" | "stop" | "next" | "previous" | "jump" | "shuffle" | "now_playing";
export const MUSIC_ACTIONS: readonly MusicAction[] = ["play", "pause", "resume", "stop", "next", "previous", "jump", "shuffle", "now_playing"];
export interface MusicInput {
  action: MusicAction;
  song?: string;
  playlist?: string;
  shuffle?: boolean;
}
export interface MusicResult {
  ok: boolean;
  /** The one short sentence, as the operator should hear it. */
  said: string;
  /** True after a verified song change or start: in the car the turn then ends silent, because a spoken reply pauses the music. */
  quiet: boolean;
  /** What was tried, in order, when it failed. */
  tried?: string[];
}

export const DEFAULT_PLAYLIST = "Car Songs";

/** The player as seen from one place, in the same terms whichever place it is. */
export interface Now {
  source: "phone" | "server";
  state: "playing" | "paused" | "stopped";
  title: string;
  artist?: string;
  positionMs: number;
  /** 0-based place in the whole queue, and its length, when known. */
  index?: number;
  total?: number;
  /** Which track this is, so a change of track shows even when the title repeats. */
  key: string;
  playlist?: string;
  /** The phone's queue (a window of it), with ids a skip-to-item command takes. */
  queue?: Array<{ id: number; title: string; sub?: string }>;
  queueOffset?: number;
  /** The controls the phone's app lists (phone only); "setShuffle" only from a car app that can send it. */
  can?: string[];
  /** The phone app's shuffle mode, when the car app could read it (after 0.1.20); undefined when unknown. */
  shuffle?: boolean;
  /** The song's length, when the phone's app says it. */
  durationMs?: number;
}

export type PhoneCmd = "play" | "pause" | "next" | "previous" | { skipTo: number } | { shuffle: boolean };

/** Everything the tool touches outside itself, so tests can stand in for the phone and the server. Every method that sends throws a JellyfinError sentence on trouble. */
export interface MusicPorts {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The phone's fresh reading, or undefined. */
  phone(): Now | undefined;
  phoneLinked(): boolean;
  phoneSend(c: PhoneCmd): Promise<void>;
  configured(): boolean;
  /** The server's session reading; undefined when no app has one. */
  server(): Promise<Now | undefined>;
  serverControl(a: "pause" | "resume" | "next" | "previous"): Promise<void>;
  /** Jump inside the server session's running queue. */
  serverJump(song: string): Promise<void>;
  /** PlayNow of a playlist in the phone's Jellyfin app, from a song if given. May return the server's sentence (which device it went to). */
  serverPlaylist(o: { playlist: string; startSong?: string; shuffle?: boolean }): Promise<string | void>;
  /** Resume what the phone last played (last-jellyfin.ts). False: nothing remembered, or it couldn't be found. */
  serverResumeLast(): Promise<boolean>;
  /** Play a song from the whole library on its own. */
  serverPlaySong(song: string): Promise<void>;
  playlistName(n: Now): Promise<string | undefined>;
  /** Whether the phone's whole queue is exactly the songs of [playlist] (by title): two playlists can hold the same songs. */
  queueIs?(n: Now, playlist: string): Promise<boolean>;
  /** 0 to 1, for the random-song fallback of shuffle; Math.random when left out. */
  random?(): number;
  /** Whether the phone's car app can wake the Jellyfin app (0.1.22 on); "not connected" when left out. */
  wakeSupport?(): WakeSupport;
  /** Wakes the Jellyfin app on the phone in the background. Resolves (with the phone's note) once its media session exists; throws a JellyfinError sentence otherwise. */
  phoneWake?(): Promise<string | void>;
  /** Whether the phone can start a playlist from the Jellyfin app's browse tree (0.1.22 on). */
  canPhoneStart?(): boolean;
  /** Plays a playlist from the Jellyfin app's browse tree on the phone, needing no server session. Resolves with the phone's note; throws a JellyfinError sentence. */
  phoneStart?(o: { playlist: string; song?: string; shuffle?: boolean; orFirst?: boolean }): Promise<string | void>;
  /** The song he last played in the Jellyfin app (last-jellyfin.ts), to start Car Songs at; undefined when none is remembered. */
  lastSong?(): string | undefined;
  /** HQ is on a phone call with him (twilio-call.ts): no waking then. The phone refuses a wake during its own calls too. */
  callActive?(): boolean;
  /** Runs [f] after [ms], without holding the process open (setTimeout, unref'd); tests pass their own. */
  later?(ms: number, f: () => void): void;
}

export interface MusicTiming {
  /** How often the phone's own reading is looked at (it is in memory, so this can be quick). */
  pollMs: number;
  /** How often the Jellyfin server is asked, which is a network call. */
  serverPollMs: number;
  /** The longest to wait for one route to show its effect. */
  routeMs: number;
  /** The longest the whole call takes. */
  totalMs: number;
  /** How long a loaded song gets to start before it is called stalled. */
  startMs: number;
  /** The longest a call that wakes the Jellyfin app takes, the wake included. */
  wakeTotalMs: number;
  /** After a wake, how long to look for a reading or a server session before going on with what the phone said. */
  wakeSettleMs: number;
}
export const MUSIC_TIMING: MusicTiming = { pollMs: 250, serverPollMs: 1000, routeMs: 9000, totalMs: 25_000, startMs: 1500, wakeTotalMs: 45_000, wakeSettleMs: 3000 };

/** At most this many wakes in [WAKE_WINDOW_MS], so a wake that doesn't take can't loop. */
export const WAKE_LIMIT = 3;
export const WAKE_WINDOW_MS = 10 * 60_000;
/** The actions worth waking the Jellyfin app for: each ends with music playing. */
export const WAKE_FOR: ReadonlySet<MusicAction> = new Set<MusicAction>(["play", "resume", "jump", "shuffle"]);
export const TOO_OLD = "the phone app is too old to wake Jellyfin; open it once (the car app update fixes this)";

const phrase = (n: Now) => `${n.title || "unknown"}${n.artist ? ` by ${n.artist}` : ""}`;
const isSessionProblem = (m: string) => m === NO_SESSION || m === NO_KEY || /can't be reached|didn't answer|refused HQ's key|can't be opened|isn't set up/.test(m);
const msg = (e: unknown) => (e instanceof JellyfinError ? e.message : "an unexpected error");
const sameSong = (n: Now, song: string) => rankSongs([{ Id: "x", Name: n.title, ...(n.artist ? { Artists: [n.artist] } : {}) }], song).length > 0;
const playingState = (n: Now) => n.state === "playing";

interface Seen {
  phone?: Now;
  server?: Now;
}
/** What a run knows as it goes. */
interface Run {
  end: number;
  tried: string[];
  /** The Jellyfin server has no session or can't be reached: no use sending it more. */
  serverDown?: string;
  /** What the first look found. */
  first: Seen;
  phoneRoute: boolean;
  action: MusicAction;
  /** The Jellyfin app was woken on the phone for this call. */
  woke?: boolean;
  /** Why the app wasn't woken, or that waking it failed: the reason a failure gives. */
  wakeBar?: string;
}

const brief = (n: Now | undefined) =>
  n ? `${n.source} ${n.state} "${n.title}"${n.index !== undefined ? ` #${n.index + 1}${n.total ? `/${n.total}` : ""}` : ""}${n.shuffle !== undefined ? ` shuffle ${n.shuffle ? "on" : "off"}` : ""}` : "nothing";
export const MUSIC_TRACE_LINES = 40;
/** How many songs a shuffle is followed through, one check at each song's end. */
const END_CHECKS = 4;

export class Music {
  private log: string[] = [];
  /** When each recent wake was sent, for [WAKE_LIMIT]. */
  private wakes: number[] = [];

  constructor(private p: MusicPorts, private t: MusicTiming = MUSIC_TIMING) {}

  /** The last few routes tried, what was sent and what was read back, oldest first: for integrations_status. */
  recent(): string[] {
    return [...this.log];
  }

  private trace(line: string) {
    const s = `${new Date(this.p.now()).toISOString().slice(11, 19)} ${line}`;
    this.log.push(s);
    if (this.log.length > MUSIC_TRACE_LINES) this.log.splice(0, this.log.length - MUSIC_TRACE_LINES);
    console.log(`[music] ${line}`);
  }

  async run(input: MusicInput): Promise<MusicResult> {
    const run: Run = { end: this.p.now() + this.t.totalMs, tried: [], first: {}, phoneRoute: false, action: input.action };
    try {
      run.first = await this.read(run);
      if (WAKE_FOR.has(input.action) && !run.first.phone && !run.first.server) await this.wake(run);
      switch (input.action) {
        case "now_playing": return await this.nowPlaying(run);
        case "pause":
        case "stop": return await this.pause(run);
        case "resume": return await this.play(run, { ...input, song: undefined, shuffle: false });
        case "play": return input.song?.trim() ? await this.jump(run, input) : await this.play(run, input);
        case "jump": return await this.jump(run, input);
        case "next": return await this.skip(run, "next");
        case "previous": return await this.skip(run, "previous");
        case "shuffle": return await this.shuffle(run, input);
        default: return this.fail(run, "do that", `${String(input.action)} isn't a music action (${MUSIC_ACTIONS.join(", ")})`);
      }
    } catch (e) {
      if (!(e instanceof JellyfinError)) console.log(`[music] unexpected error: ${e instanceof Error ? e.stack : String(e)}`);
      return this.fail(run, input.action, msg(e));
    }
  }

  // ── looking ──

  /** Both places, once. The server's trouble is remembered, not thrown. */
  private async read(run: Run): Promise<Seen> {
    const seen: Seen = { phone: this.p.phone() };
    if (this.p.configured() && !run.serverDown) {
      try {
        seen.server = await this.p.server();
      } catch (e) {
        if (isSessionProblem(msg(e))) run.serverDown = msg(e);
      }
    }
    return seen;
  }

  /** The place to believe: the phone's fresh reading, else the server's. */
  private primary(s: Seen) {
    return s.phone ?? s.server;
  }

  /**
   * Waits for [ok] to hold, looking at the phone and then the server each [pollMs], up to [routeMs] (never past the run's end).
   * A place that already satisfied [ok] before the command proves nothing and is ignored. Returns the reading that confirmed it.
   */
  private async see(run: Run, before: Seen, ok: (n: Now, b: Now | undefined) => boolean, ms = this.t.routeMs): Promise<Now | undefined> {
    const until = Math.min(run.end, this.p.now() + ms);
    const credible = (b: Now | undefined) => !b || !ok(b, b);
    let serverAt = -Infinity;
    for (;;) {
      const ph = this.p.phone();
      if (ph && credible(before.phone) && ok(ph, before.phone)) return ph;
      // the phone's reading is free to look at often; the server is a network call, so it is asked less often
      if (this.p.configured() && !run.serverDown && this.p.now() - serverAt >= this.t.serverPollMs) {
        serverAt = this.p.now();
        try {
          const sv = await this.p.server();
          if (sv && credible(before.server) && ok(sv, before.server)) return sv;
        } catch (e) {
          if (isSessionProblem(msg(e))) run.serverDown = msg(e);
        }
      }
      if (this.p.now() + this.t.pollMs > until) return undefined;
      await this.p.sleep(this.t.pollMs);
    }
  }

  // ── waking the app ──

  /**
   * No player anywhere: wake the Jellyfin app on the phone, in the background. The phone answers once the app's media session
   * exists; then a short look for a reading or a server session (the app may make one), and the run goes on to its action with
   * more time. Anything that stops the wake is kept in [Run.wakeBar] for the failure sentence; nothing is thrown.
   */
  private async wake(run: Run): Promise<void> {
    const t = this.p.now();
    const support = this.p.wakeSupport?.() ?? "not connected";
    const bar = (why: string, tried?: string) => {
      run.wakeBar = why;
      if (tried) run.tried.push(tried);
      this.trace(`wake: not done: ${tried ?? why}`);
    };
    if (this.p.callActive?.()) return bar("a call is on, so I didn't wake the Jellyfin app", "waking the Jellyfin app (not tried: a call is on)");
    if (support === "old app") return bar(`the Jellyfin app isn't running, and ${TOO_OLD}`);
    if (support === "not connected" || !this.p.phoneWake) return bar("the Jellyfin app isn't running, and the G.A.R.T.H. app on the phone isn't connected to HQ to wake it. It needs opening there");
    this.wakes = this.wakes.filter((w) => t - w < WAKE_WINDOW_MS);
    if (this.wakes.length >= WAKE_LIMIT) {
      return bar(
        `the Jellyfin app isn't running, and I've woken it ${WAKE_LIMIT} times in the last ${WAKE_WINDOW_MS / 60_000} minutes already without it staying up, so I didn't try again. It needs opening there`,
        `waking the Jellyfin app (not tried: ${WAKE_LIMIT} wakes in ${WAKE_WINDOW_MS / 60_000} minutes)`,
      );
    }
    this.wakes.push(t);
    run.end = Math.max(run.end, t + this.t.wakeTotalMs);
    let note: string | void = undefined;
    if (!(await this.attempt(run, "waking the Jellyfin app in the background", async () => void (note = await this.p.phoneWake!())))) {
      const why = run.tried[run.tried.length - 1] ?? "";
      run.wakeBar = /call is on/i.test(why) ? "a call is on on the phone, so I didn't wake the Jellyfin app" : "the Jellyfin app isn't running and didn't start in the background. It needs opening there";
      this.trace(`wake: failed: ${why}`);
      return;
    }
    run.woke = true;
    this.trace(`wake: the phone says: ${note ?? "done"}`);
    // the app may have made a server session too: the server is worth asking again
    if (run.serverDown === NO_SESSION) run.serverDown = undefined;
    const settle = Math.min(run.end, this.p.now() + this.t.wakeSettleMs);
    for (;;) {
      run.first = await this.read(run);
      if (run.first.phone || run.first.server || this.p.now() + this.t.serverPollMs > settle) break;
      await this.p.sleep(this.t.serverPollMs);
    }
    this.trace(`wake: after it, phone ${brief(run.first.phone)}; server ${brief(run.first.server)}`);
  }

  /**
   * Plays [o.playlist] from the Jellyfin app's browse tree on the phone (MediaAppWaker.start in apps/car): the route that needs no
   * server session, which a woken app usually lacks. Returns the reading that shows it playing, or undefined (and says why in tried).
   */
  private async startOnPhone(run: Run, label: string, o: { playlist: string; song?: string; shuffle?: boolean; orFirst?: boolean }, ok: (n: Now, b: Now | undefined) => boolean): Promise<Now | undefined> {
    // a start binds the app's service, so it would wake a sleeping app too: never after a wake was barred or failed
    if (run.wakeBar || !this.p.phoneStart || !this.p.canPhoneStart?.() || this.p.now() >= run.end) return undefined;
    run.phoneRoute = true;
    const before = await this.read(run);
    let note: string | void = undefined;
    if (!(await this.attempt(run, `the phone's start of ${label}`, async () => void (note = await this.p.phoneStart!(o))))) return undefined;
    this.trace(`phone start of ${label}: ${note ?? "done"}`);
    const seen = await this.see(run, before, ok);
    if (!seen) run.tried.push(`the phone's start of ${label} (answered ${note ?? "done"}, but nothing played)`);
    return seen;
  }

  // ── sending ──

  private async attempt(run: Run, route: string, send: () => Promise<unknown>): Promise<boolean> {
    try {
      await send();
      return true;
    } catch (e) {
      const m = msg(e);
      run.tried.push(`${route} (${m})`);
      if (route.startsWith("the server") && isSessionProblem(m)) run.serverDown = m;
      return false;
    }
  }

  /** Sends one simple command by the phone, then the server, until its effect is seen. */
  private async command(run: Run, what: string, phone: PhoneCmd, server: "pause" | "resume" | "next" | "previous", before: Seen, ok: (n: Now, b: Now | undefined) => boolean): Promise<Now | undefined> {
    if (this.p.phone() && this.p.phoneLinked()) {
      run.phoneRoute = true;
      if (await this.attempt(run, `the phone's ${what}`, () => this.p.phoneSend(phone))) {
        const n = await this.see(run, before, ok);
        if (n) return n;
        run.tried.push(`the phone's ${what} (answered done, but nothing changed)`);
      }
    } else {
      run.tried.push(`the phone's ${what} (the phone isn't connected to HQ)`);
    }
    if (this.p.configured() && !run.serverDown && this.p.now() < run.end) {
      if (await this.attempt(run, `the server's ${what}`, () => this.p.serverControl(server))) {
        const n = await this.see(run, before, ok);
        if (n) return n;
        run.tried.push(`the server's ${what} (answered done, but nothing changed)`);
      }
    }
    return undefined;
  }

  // ── what the operator hears ──

  private async place(n: Now): Promise<string> {
    if (!n.total || n.total < 2 || n.index === undefined || n.index < 0) return "";
    const name = n.playlist ?? (await this.p.playlistName(n).catch(() => undefined));
    return `, number ${n.index + 1} of ${n.total}${name ? ` in ${name}` : ""}`;
  }

  private async playing(n: Now, lead = "Playing"): Promise<string> {
    return `${lead} ${phrase(n)}${await this.place(n)}.`;
  }

  private fail(run: Run, what: string, why?: string): MusicResult {
    const first = this.primary(run.first);
    let reason = why;
    if (!reason) {
      if (run.wakeBar) reason = run.wakeBar;
      else if (run.woke && !first) reason = "the Jellyfin app started in the background, but nothing would play in it";
      else if (!run.first.phone && !run.phoneRoute && run.serverDown === NO_SESSION && !WAKE_FOR.has(run.action)) reason = "nothing is playing: the Jellyfin app isn't running on the phone. Ask me to play music and I'll start it";
      else if (!run.first.phone && !run.phoneRoute && run.serverDown === NO_SESSION) reason = "the Jellyfin app isn't running on the phone, so there is no player to see or control. It needs opening there";
      else if (run.serverDown === NO_KEY) reason = "Jellyfin isn't set up on HQ";
      else if (run.serverDown && !run.first.phone) reason = `the Jellyfin server can't be used (${run.serverDown.replace(/[.:].*$/, "")}) and the phone isn't reporting`;
      else if (run.tried.length) reason = `the Jellyfin app ignored it${first ? `; it still shows ${phrase(first)} ${first.state}` : ""}`;
      else reason = "no player could be reached";
    }
    const verb = what.replace(/_/g, " ");
    return { ok: false, quiet: false, said: `I couldn't ${verb}: ${reason}${run.tried.length ? `. I tried ${run.tried.join("; then ")}` : ""}.`, ...(run.tried.length ? { tried: run.tried } : {}) };
  }

  private async nowPlaying(run: Run): Promise<MusicResult> {
    const n = this.primary(run.first);
    if (!n) return this.fail(run, "see what's playing", "nothing is playing, and no Jellyfin app is reporting from the phone or has a session on the server");
    const said = await this.playing(n, n.state === "playing" ? "Playing" : n.state === "paused" ? "Paused on" : "Stopped on");
    return { ok: true, said, quiet: false };
  }

  // ── the actions ──

  private async pause(run: Run): Promise<MusicResult> {
    const n = this.primary(run.first);
    // nothing seen at all isn't proof that nothing plays (the phone's reading may be old): the command is still sent
    if (n && n.state !== "playing") return { ok: true, said: "Already paused.", quiet: false };
    const seen = await this.command(run, "pause", "pause", "pause", run.first, (x) => x.state !== "playing");
    return seen ? { ok: true, said: "Paused.", quiet: false } : this.fail(run, "pause");
  }

  /** next or previous. */
  private async skip(run: Run, dir: "next" | "previous"): Promise<MusicResult> {
    const before = this.primary(run.first);
    // with no earlier reading to compare, all that can be seen is a song now playing
    const changed = (n: Now, b: Now | undefined) => (!b ? playingState(n) : n.key !== b.key || (n.index !== undefined && b.index !== undefined && n.index !== b.index));
    // "previous" past the first seconds of a song only restarts it, as in every player: that shows as the position falling back
    const restarted = (n: Now, b: Now | undefined) => !!b && n.key === b.key && b.positionMs > 4000 && n.positionMs < b.positionMs - 2500;
    const ok = dir === "previous" ? (n: Now, b: Now | undefined) => changed(n, b) || restarted(n, b) : changed;
    let seen = await this.command(run, dir, dir, dir, run.first, ok);
    if (seen && before && dir === "previous" && seen.key === before.key) {
      // it only restarted this song: once more for the one before
      const again = await this.command(run, "previous", "previous", "previous", { [seen.source]: seen }, changed);
      seen = again ?? seen;
    }
    if (!seen) return this.fail(run, dir === "next" ? "skip" : "go back");
    const live = await this.ensurePlaying(run, seen);
    if (!live) return this.stalled(run, seen);
    if (before && live.key === before.key) return { ok: true, said: await this.playing(live, "Restarted"), quiet: true };
    return { ok: true, said: await this.playing(live, dir === "next" ? "Skipped; now playing" : "Back; now playing"), quiet: true };
  }

  private stalled(run: Run, n: Now): MusicResult {
    return { ok: false, quiet: false, said: `${phrase(n)} is loaded but won't start${run.tried.length ? `; I tried ${run.tried.join("; then ")}` : ""}.`, ...(run.tried.length ? { tried: run.tried } : {}) };
  }

  /** A song that is loaded but not playing (a stall) gets a moment, then one resume. Returns the playing reading, or undefined. */
  private async ensurePlaying(run: Run, n: Now): Promise<Now | undefined> {
    if (playingState(n)) return n;
    const wait = await this.see(run, {}, playingState, this.t.startMs);
    if (wait) return wait;
    const before = await this.read(run);
    return this.command(run, "resume", "play", "resume", before, playingState);
  }

  /** play with no song, and resume. */
  private async play(run: Run, input: MusicInput): Promise<MusicResult> {
    const n = this.primary(run.first);
    const named = !!input.playlist?.trim() && input.playlist.trim().toLowerCase() !== DEFAULT_PLAYLIST.toLowerCase();
    const forced = input.shuffle === true || named;
    if (n && !forced) {
      if (playingState(n)) return { ok: true, said: await this.playing(n, "Already playing"), quiet: true };
      const seen = await this.command(run, "resume", "play", "resume", run.first, playingState);
      if (seen) return { ok: true, said: await this.playing(seen), quiet: true };
      // it would not resume: start the playlist instead
    }
    const playlist = input.playlist?.trim() || DEFAULT_PLAYLIST;
    const before = run.first;
    // not forced and nothing loaded: pick up where he left off
    const started = (x: Now, b: Now | undefined) => playingState(x) && (!forced || !b || x.key !== b.key);
    if (!forced && this.p.configured() && !run.serverDown) {
      let resumed = false;
      if (await this.attempt(run, "the server's resume of his last song", async () => void (resumed = await this.p.serverResumeLast()))) {
        if (resumed) {
          const seen = await this.see(run, before, started);
          if (seen) return { ok: true, said: await this.playing(seen), quiet: true };
          run.tried.push("the server's resume of his last song (answered done, but nothing played)");
        }
      }
    }
    if (this.p.configured() && !run.serverDown && this.p.now() < run.end) {
      if (await this.attempt(run, `the server's start of ${playlist}`, () => this.p.serverPlaylist({ playlist, shuffle: input.shuffle }))) {
        const seen = await this.see(run, before, started);
        if (seen) return { ok: true, said: await this.playing(seen), quiet: true };
        run.tried.push(`the server's start of ${playlist} (answered done, but nothing played)`);
      }
    }
    // no server session (a woken app has none): the phone starts it from the app's own library, at his last song when it's in there
    const last = !forced ? this.p.lastSong?.() : undefined;
    const st = await this.startOnPhone(run, last ? `${playlist} at his last song` : playlist, { playlist, ...(last ? { song: last, orFirst: true } : {}), ...(input.shuffle ? { shuffle: true } : {}) }, started);
    if (st) {
      const live = await this.ensurePlaying(run, st);
      return live ? { ok: true, said: await this.playing(live), quiet: true } : this.stalled(run, st);
    }
    return this.fail(run, "start the music");
  }

  /** A song: inside the running playlist if it's there, else by starting the playlist at it, else on its own from the library. */
  private async jump(run: Run, input: MusicInput): Promise<MusicResult> {
    const song = input.song?.trim();
    if (!song) return { ok: false, quiet: false, said: "Which song? Say its name." };
    const here = this.primary(run.first);
    if (here && sameSong(here, song) && input.shuffle !== true) {
      if (playingState(here)) return { ok: true, said: await this.playing(here, "Already playing"), quiet: true };
      const seen = await this.command(run, "resume", "play", "resume", run.first, playingState);
      if (seen) return { ok: true, said: await this.playing(seen), quiet: true };
    }
    const matches = (n: Now) => sameSong(n, song);
    const finish = async (n: Now): Promise<MusicResult> => {
      const live = await this.ensurePlaying(run, n);
      return live ? { ok: true, said: await this.playing(live), quiet: true } : this.stalled(run, n);
    };
    const before = run.first;
    const target = (n: Now, b: Now | undefined) => matches(n) && (!b || n.key !== b.key || b.state !== "playing");

    // 1. the phone's own queue: skip straight to it
    const ph = this.p.phone();
    if (ph && this.p.phoneLinked() && ph.queue?.length) {
      const items: JfItem[] = ph.queue.map((q) => ({ Id: String(q.id), Name: q.title, ...(q.sub ? { Artists: [q.sub] } : {}) }));
      const hit = rankSongs(items, song)[0];
      if (hit) {
        run.phoneRoute = true;
        if (await this.attempt(run, "the phone's jump in its queue", () => this.p.phoneSend({ skipTo: Number(hit.Id) }))) {
          const seen = await this.see(run, before, target);
          if (seen) return finish(seen);
          run.tried.push("the phone's jump in its queue (answered done, but nothing changed)");
        }
      }
    }
    // 2. the server's session: jump in its running queue
    if (this.p.configured() && !run.serverDown && this.p.now() < run.end) {
      if (await this.attempt(run, "the server's jump in the running playlist", () => this.p.serverJump(song))) {
        const seen = await this.see(run, before, target);
        if (seen) return finish(seen);
        run.tried.push("the server's jump in the running playlist (answered done, but nothing changed)");
      }
    }
    // 3. start the playlist at the song
    const playlist = input.playlist?.trim() || DEFAULT_PLAYLIST;
    if (this.p.configured() && !run.serverDown && this.p.now() < run.end) {
      if (await this.attempt(run, `the server's start of ${playlist} at that song`, () => this.p.serverPlaylist({ playlist, startSong: song, shuffle: input.shuffle }))) {
        const seen = await this.see(run, before, target);
        if (seen) return finish(seen);
        run.tried.push(`the server's start of ${playlist} at that song (answered done, but nothing changed)`);
      }
    }
    // 3b. the same from the Jellyfin app's own library on the phone, which needs no server session
    const st = await this.startOnPhone(run, `${playlist} at that song`, { playlist, song, ...(input.shuffle ? { shuffle: true } : {}) }, target);
    if (st) return finish(st);
    // 4. not in that playlist: the song alone, from the whole library
    if (this.p.configured() && !run.serverDown && this.p.now() < run.end) {
      if (await this.attempt(run, "the server's play of it from the library", () => this.p.serverPlaySong(song))) {
        const seen = await this.see(run, before, target);
        if (seen) return finish(seen);
        run.tried.push("the server's play of it from the library (answered done, but nothing changed)");
      }
    }
    return this.fail(run, `play ${song}`);
  }

  /**
   * After a shuffle the song is watched to its end: a few seconds past it the phone is read again and the result traced, so a drive
   * shows whether play carried on. If the player stopped at the end with songs still queued, shuffle is set again if it reads off
   * and one `next` is sent. Checks follow the next songs too, up to END_CHECKS.
   */
  private watchEnd(n: Now, left = END_CHECKS) {
    if (!this.p.later || n.source !== "phone" || left <= 0) return;
    const wait = Math.min(15 * 60_000, Math.max(3000, (n.durationMs ?? 0) - n.positionMs + 3000));
    this.p.later(wait, () => void this.endCheck(n, left).catch((e) => this.trace(`end check failed: ${msg(e)}`)));
  }

  private async endCheck(was: Now, left: number) {
    const now = this.p.phone();
    this.trace(`end check of "${was.title}": phone ${brief(now)} at ${Math.round((now?.positionMs ?? 0) / 1000)}s of ${Math.round((now?.durationMs ?? 0) / 1000)}s`);
    if (!now) return;
    if (now.state === "playing") return this.watchEnd(now, now.key === was.key ? left : left - 1);
    const queued = now.total !== undefined && now.index !== undefined && now.index + 1 < now.total;
    if (now.state !== "stopped" || !queued || !this.p.phoneLinked()) return void this.trace(`end check: ${now.state}${queued ? "" : ", nothing queued after it"}; left alone`);
    this.trace(`end check: stopped with ${now.total! - now.index! - 1} songs queued; ${now.shuffle === false ? "shuffle reads off, setting it again; " : ""}sending next`);
    try {
      if (now.shuffle === false && now.can?.includes("setShuffle")) await this.p.phoneSend({ shuffle: true });
      await this.p.phoneSend("next");
      await this.p.sleep(2500);
      this.trace(`end check: after next the phone reads ${brief(this.p.phone())}`);
      const after = this.p.phone();
      if (after?.state === "playing") this.watchEnd(after, left - 1);
    } catch (e) {
      this.trace(`end check: next failed: ${msg(e)}`);
    }
  }

  /**
   * Shuffle: the playlist playing now (else the one named, else Car Songs), so a random song plays now and random ones follow.
   * A. The phone's app takes shuffle mode through its media session, then a next; proven only by a song that isn't the one due next
   *    in order (the Jellyfin app keeps its queue in playlist order, so a shuffled next lands elsewhere).
   * B. The server starts the playlist afresh with its songs in a random order (needs the app's server session, which it lacks over
   *    Android Auto). A shuffled copy of the playlist would not help the phone: the app plays any playlist it starts sorted by name.
   * C. A jump to a random song in the phone's queue, said plainly and spoken, since the playlist then carries on in order.
   */
  private async shuffle(run: Run, input: MusicInput): Promise<MusicResult> {
    const here = this.primary(run.first);
    const asked = input.playlist?.trim();
    const hasQueue = !!here && (here.total ?? 0) > 1;
    const running = hasQueue ? (here.playlist ?? (await this.p.playlistName(here).catch(() => undefined))) : undefined;
    const playlist = asked || running || DEFAULT_PLAYLIST;
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    // the queue playing now is the one to shuffle unless another was named; a queue with no known name counts as Car Songs, his usual
    let shuffleHere = hasQueue && (!asked || (running ? same(running, asked) : same(asked, DEFAULT_PLAYLIST)));
    // the queue was named after another playlist holding the same songs (a copy of Car Songs, say): it is still the one asked for
    if (hasQueue && asked && running && !shuffleHere && here.source === "phone") shuffleHere = await this.p.queueIs?.(here, asked).catch(() => false) ?? false;
    const changed = (n: Now, b: Now | undefined) => (!b ? playingState(n) : n.key !== b.key || (n.index !== undefined && b.index !== undefined && n.index !== b.index));
    const done = async (n: Now, lead: string, tail = ""): Promise<MusicResult> => {
      const live = await this.ensurePlaying(run, n);
      if (!live) return this.stalled(run, n);
      const said = await this.playing(live, lead);
      return tail ? { ok: true, quiet: false, said: `${said} ${tail}` } : { ok: true, quiet: true, said };
    };
    const inWindow = (n: Now) => (n.index !== undefined && n.queue ? n.index - (n.queueOffset ?? 0) : -1);
    const ph = this.p.phone();
    // why the phone's routes (A and C) can't be used, if they can't: said in `tried` and the trace, so a skip is never silent
    const phoneBar = !ph
      ? "no fresh reading from the phone"
      : !this.p.phoneLinked()
        ? "the phone isn't holding its command link to HQ"
        : !hasQueue
          ? `the phone shows no queue (${here === ph ? `${ph.total ?? ph.queue?.length ?? 0} songs` : `the reading used was the server's`})`
          : !shuffleHere
            ? `${asked} isn't the playlist playing now${running ? ` (that is ${running})` : ""}`
            : undefined;
    this.trace(`shuffle ${playlist}: asked ${asked ?? "none"}, running ${running ?? "unknown"}; phone ${brief(ph)} can [${ph?.can?.join(",") ?? ""}] linked ${this.p.phoneLinked()}; server ${brief(run.first.server)}${run.serverDown ? ` (down: ${run.serverDown.slice(0, 60)})` : ""}${phoneBar ? `; phone routes off: ${phoneBar}` : ""}`);

    // A. shuffle mode in the phone's app, then the next song, which must not be the one due in order
    if (phoneBar) {
      run.tried.push(`the phone's shuffle (not tried: ${phoneBar})`);
    } else if (ph) {
      if (!ph.can?.includes("setShuffle")) {
        run.tried.push("the phone's shuffle (not offered: the Jellyfin app doesn't list it, or the car app on the phone is too old to send it)");
        this.trace("A: not tried, setShuffle isn't in the phone's can list");
      } else {
        run.phoneRoute = true;
        const at = inWindow(ph);
        const dueNext = at >= 0 ? ph.queue?.[at + 1]?.title : undefined;
        const dueIndex = ph.index !== undefined && ph.total ? (ph.index + 1) % ph.total : undefined;
        if (await this.attempt(run, "the phone's shuffle", () => this.p.phoneSend({ shuffle: true }))) {
          // a car app that reads the shuffle mode says whether it took, before a next that would otherwise only move on in order
          let modeOff = false;
          if (ph.shuffle !== undefined) {
            const on = await this.see(run, { phone: ph }, (n) => n.source === "phone" && n.shuffle === true, Math.min(this.t.routeMs, 4000));
            modeOff = !on;
            this.trace(`A: setShuffle sent, answered done; shuffle mode read back ${on ? "on" : `still ${this.p.phone()?.shuffle === undefined ? "unknown" : "off"}`}`);
          } else this.trace("A: setShuffle sent, answered done; the phone doesn't report its shuffle mode, so a next decides");
          if (modeOff) {
            run.tried.push("the phone's shuffle (answered done, but the app's shuffle mode still reads off)");
          } else {
            const moved = await this.command(run, "next after shuffle", "next", "next", { phone: ph, ...(run.first.server ? { server: run.first.server } : {}) }, changed);
            if (moved) {
              // the mode read again after the next: a reading beats the landing, which only shows the song wasn't the one due in order
              const mode = this.p.phone()?.shuffle;
              const offOrder = (dueNext !== undefined && !same(moved.title, dueNext)) || (dueIndex !== undefined && moved.index !== undefined && moved.index !== dueIndex);
              const proven = mode === true || (mode === undefined && offOrder);
              this.trace(`A: next moved to ${brief(moved)}; due in order "${dueNext ?? "?"}"${dueIndex !== undefined ? ` #${dueIndex + 1}` : ""}; shuffle mode reads ${mode === undefined ? "unknown" : mode ? "on" : "off"}; ${proven ? (mode === true ? "shuffle on" : "off the order, mode unconfirmed") : "not shuffled"}`);
              if (proven) {
                const result = mode === true ? await done(moved, "Shuffle on; now playing") : await done(moved, "Skipped to a song out of order:", "The Jellyfin app doesn't report its shuffle mode, so I can't confirm shuffle is on.");
                if (result.ok) this.watchEnd(moved);
                return result;
              }
              run.tried.push(mode === false ? "the phone's shuffle (answered done, but the app's shuffle mode reads off after the next)" : "the phone's shuffle (answered done, but the next song came in order, so shuffle didn't take)");
            } else this.trace(`A: next after shuffle changed nothing; phone reads ${brief(this.p.phone())}`);
          }
        } else this.trace(`A: setShuffle failed: ${run.tried[run.tried.length - 1] ?? ""}`);
      }
    }

    // B. the server starts the playlist shuffled
    if (this.p.configured() && this.p.now() < run.end) {
      if (run.serverDown) {
        run.tried.push(`the server's shuffled start of ${playlist} (${run.serverDown.replace(/[.:].*$/, "")})`);
        this.trace(`B: not tried, the server is down: ${run.serverDown.slice(0, 80)}`);
      } else {
        const before = await this.read(run);
        const got: { said?: string } = {};
        if (!run.serverDown && (await this.attempt(run, `the server's shuffled start of ${playlist}`, async () => void (got.said = (await this.p.serverPlaylist({ playlist, shuffle: true })) || undefined)))) {
          this.trace(`B: PlayNow of ${playlist} shuffled sent; the server said: ${got.said ?? "done"}`);
          const seen = await this.see(run, before, (x, b) => playingState(x) && (!b || x.key !== b.key));
          if (seen) return done(seen, "Shuffle on; now playing");
          const after = await this.read(run);
          this.trace(`B: nothing new played; phone ${brief(after.phone)}; server ${brief(after.server)}`);
          const to = got.said ? / on (.+)$/.exec(got.said)?.[1] : undefined;
          run.tried.push(`the server's shuffled start of ${playlist} (answered done${to ? ` for ${to}` : ""}, but nothing played)`);
        } else this.trace(`B: failed: ${run.tried[run.tried.length - 1] ?? run.serverDown ?? ""}`);
      }
    }

    // B2. the phone starts the playlist from the Jellyfin app's own library: shuffle mode on, then a random song, which is the
    //     first of the shuffled order; needs no server session, so it is the route after a wake
    const st = await this.startOnPhone(run, `${playlist} shuffled`, { playlist, shuffle: true }, (x, b) => playingState(x) && (!b || x.key !== b.key));
    if (st) {
      const mode = this.p.phone()?.shuffle;
      this.trace(`B2: the phone started ${brief(st)}; shuffle mode reads ${mode === undefined ? "unknown" : mode ? "on" : "off"}`);
      return mode === false ? done(st, "Shuffle didn't turn on, so I started a random song:", "The playlist carries on in order from there.") : done(st, "Shuffle on; now playing");
    }

    // C. a random song in the phone's queue; the playlist carries on in order from it, and he hears that
    const now = this.p.phone();
    if (!phoneBar && now && this.p.phoneLinked() && (now.queue?.length ?? 0) >= 3 && this.p.now() < run.end) {
      const at = inWindow(now);
      const pool = now.queue!.filter((_, i) => i !== at && i !== at + 1);
      const r = this.p.random?.() ?? Math.random();
      const pick = pool[Math.min(pool.length - 1, Math.max(0, Math.floor(r * pool.length)))]!;
      run.phoneRoute = true;
      if (await this.attempt(run, "the phone's jump to a random song", () => this.p.phoneSend({ skipTo: pick.id }))) {
        const seen = await this.see(run, { phone: now }, (n, b) => same(n.title, pick.title) && (!b || n.key !== b.key));
        this.trace(`C: skipToQueueItem ${pick.id} sent; read back ${brief(seen ?? this.p.phone())}`);
        if (seen) return done(seen, "Shuffle couldn't be turned on, so I jumped to a random song:", "The playlist carries on in order from there.");
        run.tried.push("the phone's jump to a random song (answered done, but nothing changed)");
      }
    } else if (!phoneBar) this.trace(`C: not tried (${!now ? "no fresh phone reading" : !this.p.phoneLinked() ? "no command link" : (now.queue?.length ?? 0) < 3 ? "queue under 3 songs" : "out of time"})`);
    if (!here && !run.tried.length && !run.wakeBar) return this.fail(run, `shuffle ${playlist}`, "nothing is playing on the phone, and the Jellyfin server can't start a playlist");
    return this.fail(run, `shuffle ${playlist}`);
  }
}

// ── the real ports ──

const nowFromPhone = (t: PhoneTrack, media: PhoneMedia): Now | undefined => {
  if (!t.title && t.playback === "stopped") return undefined;
  const at = t.queueId === undefined ? -1 : t.queue.findIndex((q) => q.id === t.queueId);
  return {
    source: "phone",
    state: t.playback === "buffering" ? "playing" : t.playback,
    title: t.title,
    ...(t.artist ? { artist: t.artist } : {}),
    positionMs: media.positionNow(t),
    ...(at >= 0 ? { index: t.queueOffset + at } : {}),
    ...(t.queueTotal > 1 ? { total: t.queueTotal } : {}),
    key: `${t.queueId ?? ""}|${t.title}|${t.artist ?? ""}`,
    queue: t.queue,
    queueOffset: t.queueOffset,
    can: t.can,
    ...(t.durationMs ? { durationMs: t.durationMs } : {}),
    ...(t.diag?.shuffleMode !== undefined && t.diag.shuffleMode >= 0 ? { shuffle: t.diag.shuffleMode > 0 } : {}),
  };
};

/** The phone's answer to a command, as a JellyfinError sentence unless it was done. Returns the note of a "done". */
function phoneAnswer(a: CommandAnswer): string | undefined {
  if (a.result === "no answer") throw new JellyfinError("the phone didn't answer in time");
  if (a.result === "refused") throw new JellyfinError(a.note || "the phone's music app refused it");
  if (a.result === "no session") throw new JellyfinError(a.note || "no music app is playing on the phone");
  if (a.result === "no link") throw new JellyfinError("the phone isn't connected to HQ");
  return a.note;
}

let callCheck: () => boolean = () => false;
/** Tells the music tool how to know HQ is on a call with him (index.ts passes twilio-call's callActive; kept out of this module's imports). */
export const musicCallCheck = (f: () => boolean) => void (callCheck = f);

export function realMusicPorts(media: PhoneMedia = phoneMedia): MusicPorts {
  const fresh = () => media.current();
  return {
    wakeSupport: () => media.wakeSupport(),
    phoneWake: async () => phoneAnswer(await media.wake(JELLYFIN_PACKAGE)),
    canPhoneStart: () => media.canStartFromBrowse(),
    phoneStart: async (o) => phoneAnswer(await media.startFromBrowse(JELLYFIN_PACKAGE, o)),
    lastSong: () => lastJellyfin.get()?.title,
    callActive: () => callCheck(),
    now: Date.now,
    later: (ms, f) => void setTimeout(f, ms).unref(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    phone: () => {
      const t = fresh();
      return t ? nowFromPhone(t, media) : undefined;
    },
    phoneLinked: () => media.linked,
    phoneSend: async (c) => {
      const t = fresh();
      if (!t) throw new JellyfinError("no music app is reporting from the phone");
      const cmd: MediaCommand = typeof c === "string" ? { cmd: c } : "skipTo" in c ? { cmd: "skipToQueueItem", queueId: c.skipTo } : { cmd: "setShuffle", on: c.shuffle };
      phoneAnswer(await media.command(cmd, t.package));
    },
    configured: jellyfinConfigured,
    server: async () => {
      const s = await jellyfin().nowPlaying();
      if (!s) return undefined;
      return {
        source: "server",
        state: s.paused ? "paused" : "playing",
        title: s.title,
        ...(s.artist ? { artist: s.artist } : {}),
        positionMs: s.positionMs,
        ...(s.index !== undefined ? { index: s.index } : {}),
        ...(s.total > 1 ? { total: s.total } : {}),
        key: s.itemId,
      };
    },
    serverControl: async (a) => void (await jellyfin().control(a)),
    serverJump: async (song) => void (await jellyfin().jump({ name: song })),
    serverPlaylist: async (o) => await jellyfin().play({ playlist: o.playlist, startSong: o.startSong, shuffle: o.shuffle, only: isPhoneSession }),
    serverResumeLast: async () => {
      const last = lastJellyfin.get();
      if (!last) return false;
      const said = await jellyfin().resume({ title: last.title, artist: last.artist, queue: last.queue, index: last.index, positionMs: resumeAt(last), only: isPhoneSession });
      return said !== undefined;
    },
    serverPlaySong: async (song) => void (await jellyfin().play({ query: song, alone: true, only: isPhoneSession })),
    playlistName: async (n) => {
      if (n.source === "phone") {
        const t = fresh();
        return t ? await phonePlayer.playlistOf(t) : undefined;
      }
      return (await jellyfin().nowPlaying({ withPlaylist: true }))?.playlist;
    },
    queueIs: async (n, playlist) => {
      const t = fresh();
      if (n.source !== "phone" || !t || t.queue.length < 2 || t.queue.length !== t.queueTotal || !jellyfinConfigured()) return false;
      const pl = matchName(await jellyfin().allPlaylists(), playlist);
      if (!pl) return false;
      const songs = await jellyfin().playlistSongs(pl.Id);
      const titles = (xs: string[]) => xs.map(norm).sort().join("\n");
      return songs.length === t.queue.length && titles(songs.map((x) => x.Name ?? "")) === titles(t.queue.map((q) => q.title));
    },
  };
}

let shared: Music | undefined;
/** The one the tool uses. */
export const music = () => (shared ??= new Music(realMusicPorts()));
/** For tests: the tool runs against this instead (undefined puts the real one back). */
export const useMusic = (m: Music | undefined) => void (shared = m);
