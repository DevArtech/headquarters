import { JellyfinError, NO_SESSION, isPhoneSession, jellyfin, jellyfinConfigured } from "./jellyfin.js";
import { lastJellyfin, resumeAt, type LastTrack } from "./last-jellyfin.js";
import { JELLYFIN_PACKAGE, phoneMedia } from "./phone-media.js";
import { spotifyConnected, playerState as spotifyPlayerState } from "./spotify.js";
import type { CarAutoplayMode } from "@hq/protocol";

/**
 * When the phone connects to Android Auto, start the Jellyfin playlist "Car Songs" on the phone's Jellyfin app, because that app
 * answers "Tap to start songs" and never resumes by itself. The car app sends one POST /api/car/connected per drive (see
 * CarConnectGate in apps/car); everything else is decided here, so the rules can change without a new app.
 *
 * Manners, in order: the setting must not be off; "not this drive" wasn't said; the phone isn't on a call; nothing is already playing
 * (the phone's own media sessions, which includes Spotify there, and Spotify's own player as HQ can read it); only then play, on the
 * phone's own Jellyfin session and nobody else's, at whatever volume the phone has. No Jellyfin session yet is retried for a while,
 * since the app may be starting. A failure is one quiet log line and a note that G.A.R.T.H. says only when he asks (car_autoplay).
 */

export const MIN_GAP_MS = 10 * 60_000;
export const RETRY_WINDOW_MS = 45_000;
export const RETRY_EVERY_MS = 5_000;
/** A "not this drive" that nobody ended with a drive's end lapses after this. */
export const SKIP_LAPSE_MS = 12 * 3_600_000;
/** A drive whose end was never reported is over after this. */
export const DRIVE_LAPSE_MS = 4 * 3_600_000;
export const PLAYLIST = "Car Songs";
/** A Jellyfin session that reads "playing" counts as real only if it still does this long after: the app's own resume can flash a state. */
export const REAL_PLAYING_MS = 2_000;
/** After a start: how long to look for real playback before trying the other route, and how often. */
export const VERIFY_WINDOW_MS = 8_000;
export const VERIFY_EVERY_MS = 1_000;

/** What the phone's media session says, as far as HQ can tell, without the song. */
export interface PhoneSample { app: string; jellyfin: boolean; playback: "playing" | "paused" | "buffering" | "stopped"; positionMs: number }

export interface ConnectedEvent { mediaPlaying: boolean; inCall: boolean }
export type Outcome =
  | { result: "started"; said: string }
  | { result: "skipped"; why: string }
  | { result: "failed"; why: string };

export interface AutoplayDeps {
  now(): number;
  mode(): CarAutoplayMode;
  /** HQ's last fresh reading of the phone's media session, if any (any app, Spotify included). */
  phoneSample(): PhoneSample | undefined;
  /**
   * Starts the playlist from the Jellyfin app's own browse tree on the phone (playFromMediaId), at [last]'s song if there is one.
   * Undefined when the phone can't do that (old app, no link); throws a JellyfinError sentence if it tried and failed.
   */
  phoneStart(last: LastTrack | undefined, shuffle: boolean): Promise<string | undefined>;
  /** Spotify's player, if it's connected and can be read; false when it can't. */
  spotifyPlaying(): Promise<boolean>;
  /** Starts the playlist on the phone's Jellyfin session. Throws JellyfinError with NO_SESSION while the app has none. */
  play(shuffle: boolean): Promise<string>;
  /** Resume mode: the last Jellyfin song he was on, if HQ remembers one. */
  last(): LastTrack | undefined;
  /**
   * Starts the playlist at [last] (or, with none remembered, at what the server says he played last) and carries on from there, in the
   * order it had. Undefined, having played nothing, when there is nothing to resume or it isn't in a playlist. Throws like [play].
   */
  resume(last: LastTrack | undefined): Promise<string | undefined>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

export class CarAutoplay {
  private lastHandled = 0;
  private driveAt = 0;
  private skipAt = 0;
  private note: { at: number; text: string } | undefined;
  /** The last thing decided on a connection, whatever it was, so "why didn't it play" can be answered later. */
  private decision: { at: number; text: string } | undefined;
  private running = false;

  constructor(private d: AutoplayDeps) {}

  /** POST /api/car/connected. Returns what happened, for the log and the tool; the phone is told only "ok". */
  async connected(e: ConnectedEvent): Promise<Outcome> {
    const t = this.d.now();
    this.decision = { at: t, text: "the phone connected to the car; deciding" };
    if (this.running) return { result: "skipped", why: "already working on this connection" };
    if (this.driveAt && t - this.driveAt < DRIVE_LAPSE_MS) return this.skip("the same drive");
    if (this.lastHandled && t - this.lastHandled < MIN_GAP_MS) return this.skip("connected again within ten minutes");
    this.lastHandled = t;
    this.driveAt = t;
    const mode = this.d.mode();
    if (mode === "off") return this.skip("car autoplay is off");
    if (this.skipAt && t - this.skipAt < SKIP_LAPSE_MS) return this.skip("not this drive, as he asked");
    if (e.inCall) return this.skip("a phone call is on");
    this.steps = [];
    const real = await this.realPlayback();
    this.step(`phone reading: ${real.why}`);
    if (real.playing) return this.skip(`something is already playing on the phone (${real.why})`);
    // the app's own flag at connect is only believed when the phone's session doesn't contradict it: a Jellyfin session that is
    // paused, buffering or stopped is Android Auto's own resume, not music
    if (e.mediaPlaying && !real.contradicts) return this.skip("the car app saw media playing at connect");
    if (await this.d.spotifyPlaying().catch(() => false)) return this.skip("Spotify is already playing");

    this.running = true;
    try {
      const end = t + RETRY_WINDOW_MS;
      let phoneTried = false;
      const viaPhone = async (): Promise<string | undefined> => {
        phoneTried = true;
        const said = await this.d.phoneStart(mode === "resume" ? this.d.last() : undefined, mode === "shuffle" || mode === "resume");
        this.step(said === undefined ? "phone start: not possible (app too old or no link)" : `phone start: ${said}`);
        return said;
      };
      const done = (text: string, ok: boolean, why: string, said: string): Outcome => {
        this.d.log(`[car-autoplay] ${text}: ${this.steps.join(" | ")}`);
        this.decision = { at: this.d.now(), text: `${text}: ${this.steps.join("; ")}` };
        this.note = ok ? undefined : { at: this.d.now(), text: `Started ${PLAYLIST} when the phone connected, but couldn't confirm it was playing (${why})` };
        return { result: "started", said };
      };
      for (;;) {
        try {
          let how: string = mode;
          let said: string | undefined;
          if (mode === "resume") {
            said = await this.d.resume(this.d.last());
            if (said === undefined) how = "resume found no song, so shuffle";
          }
          said ??= await this.d.play(mode === "shuffle" || mode === "resume");
          this.step(`server start (${how}): ${said}`);
          let v = await this.verify();
          if (!v.ok && !phoneTried) {
            this.step(`not playing after the server start (${v.why}); trying the phone's own start`);
            try {
              if ((await viaPhone()) !== undefined) v = await this.verify();
            } catch (err) {
              this.step(`phone start failed: ${err instanceof Error ? err.message : "unknown"}`);
            }
          }
          this.step(`verified: ${v.why}`);
          return done(`started ${PLAYLIST} (${how}); ${v.ok ? "playing" : "NOT confirmed playing"}`, v.ok, v.why, said);
        } catch (err) {
          const noSession = err instanceof JellyfinError && err.message === NO_SESSION;
          if (!noSession || this.d.now() + RETRY_EVERY_MS > end) return this.fail(err);
          this.step("server has no phone session yet");
          if (!phoneTried) {
            // the phone can start it itself without a server session: the route a freshly woken app needs
            try {
              const said = await viaPhone();
              if (said !== undefined) {
                const v = await this.verify();
                this.step(`verified: ${v.why}`);
                if (v.ok) return done(`started ${PLAYLIST} (phone start, playing)`, true, v.why, said);
              }
            } catch (e2) {
              this.step(`phone start failed: ${e2 instanceof Error ? e2.message : "unknown"}`);
            }
          }
          await this.d.sleep(RETRY_EVERY_MS);
          // something real started on the phone while waiting: leave it be. A quiet or buffering session is not that.
          const now = await this.realPlayback();
          if (now.playing) return this.skip(`something started playing on the phone meanwhile (${now.why})`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private steps: string[] = [];
  private step(s: string) {
    this.steps.push(s);
    this.d.log(`[car-autoplay] step: ${s}`);
  }

  /**
   * Real playback only: a session of another app that says "playing", or a Jellyfin one that still says "playing" two seconds later.
   * Paused, buffering, stopped or no session is not playing. [contradicts]: the reading is fresh and says Jellyfin is quiet.
   */
  private async realPlayback(): Promise<{ playing: boolean; contradicts: boolean; why: string }> {
    const a = this.d.phoneSample();
    if (!a) return { playing: false, contradicts: false, why: "no fresh media session" };
    const label = `${a.app} ${a.playback}`;
    if (a.playback !== "playing") return { playing: false, contradicts: a.jellyfin, why: `${label}, which is not playing` };
    if (!a.jellyfin) return { playing: true, contradicts: false, why: label };
    await this.d.sleep(REAL_PLAYING_MS);
    const b = this.d.phoneSample();
    if (b && b.jellyfin && b.playback === "playing") return { playing: true, contradicts: false, why: `${label} for ${REAL_PLAYING_MS / 1000}s+` };
    return { playing: false, contradicts: true, why: `${label}, then ${b ? b.playback : "nothing"} two seconds later` };
  }

  /** After a start: real Jellyfin playback within [VERIFY_WINDOW_MS], held for [REAL_PLAYING_MS]. */
  private async verify(): Promise<{ ok: boolean; why: string }> {
    const end = this.d.now() + VERIFY_WINDOW_MS;
    let seen = "no session";
    let firstPlayingAt = 0;
    let firstPos = 0;
    for (;;) {
      const s = this.d.phoneSample();
      if (s && s.jellyfin) {
        seen = s.playback;
        if (s.playback === "playing") {
          if (!firstPlayingAt) {
            firstPlayingAt = this.d.now();
            firstPos = s.positionMs;
          } else if (this.d.now() - firstPlayingAt >= REAL_PLAYING_MS) return { ok: true, why: `playing, position ${Math.round(firstPos / 1000)}s to ${Math.round(s.positionMs / 1000)}s` };
        } else firstPlayingAt = 0;
      } else if (s) {
        seen = `${s.app} ${s.playback}`;
        firstPlayingAt = 0;
      }
      if (this.d.now() + VERIFY_EVERY_MS > end) return { ok: false, why: `last reading: ${seen}` };
      await this.d.sleep(VERIFY_EVERY_MS);
    }
  }

  /**
   * Whether [connected] is about to try to play, judged now and without side effects: the phone is told, so it can rouse the Jellyfin
   * app. Spotify isn't asked here (it's a network call); a false "yes" only wakes an app that then isn't used.
   */
  wantsWake(e: ConnectedEvent): boolean {
    const t = this.d.now();
    if (this.running || (this.driveAt && t - this.driveAt < DRIVE_LAPSE_MS)) return false;
    if (this.lastHandled && t - this.lastHandled < MIN_GAP_MS) return false;
    const a = this.d.phoneSample();
    // a quiet Jellyfin session doesn't stop a wake; real music of another app does
    if (this.d.mode() === "off" || e.inCall || (a && a.playback === "playing" && !a.jellyfin)) return false;
    if (e.mediaPlaying && !(a && a.jellyfin)) return false;
    return !(this.skipAt && t - this.skipAt < SKIP_LAPSE_MS);
  }

  /** The phone left Android Auto: the drive is over, and so is a "not this drive". */
  left() {
    if (!this.driveAt) return; // a repeated "not in the car" mustn't undo a "not this drive" said before setting off
    this.driveAt = 0;
    this.skipAt = 0;
  }

  /** "Don't auto-play this drive". Holds until the drive ends; said before the car connects, it holds for the coming drive. */
  skipThisDrive() {
    this.skipAt = this.d.now();
  }

  allowThisDrive() {
    this.skipAt = 0;
  }

  status() {
    const t = this.d.now();
    return {
      setting: this.d.mode(),
      skippingThisDrive: !!this.skipAt && t - this.skipAt < SKIP_LAPSE_MS,
      ...(this.decision ? { lastConnection: `${this.decision.text}`, lastConnectionMinutesAgo: Math.round((t - this.decision.at) / 60_000) } : {}),
      ...(this.note ? { lastProblem: this.note.text, minutesAgo: Math.round((t - this.note.at) / 60_000) } : {}),
    };
  }

  private skip(why: string): Outcome {
    this.d.log(`[car-autoplay] not starting: ${why}`);
    this.decision = { at: this.d.now(), text: `did not start: ${why}` };
    return { result: "skipped", why };
  }

  private fail(err: unknown): Outcome {
    const why = err instanceof Error ? err.message : "unknown error";
    this.note = { at: this.d.now(), text: `Couldn't start ${PLAYLIST} when the phone connected to the car: ${why}` };
    this.d.log(`[car-autoplay] couldn't start: ${why}`);
    this.decision = { at: this.d.now(), text: `couldn't start: ${why}` };
    return { result: "failed", why };
  }
}

/** The real thing: HQ's own settings, phone media reading, Spotify and Jellyfin. [mode] reads the live setting. */
export function realCarAutoplay(mode: () => CarAutoplayMode | undefined): CarAutoplay {
  return new CarAutoplay({
    now: Date.now,
    mode: () => mode() ?? "resume",
    phoneSample: () => {
      const t = phoneMedia.current();
      return t ? { app: t.app, jellyfin: t.package === JELLYFIN_PACKAGE, playback: t.playback, positionMs: phoneMedia.positionNow(t) } : undefined;
    },
    phoneStart: async (last, shuffle) => {
      if (!phoneMedia.canStartFromBrowse()) return undefined;
      const a = await phoneMedia.startFromBrowse(JELLYFIN_PACKAGE, { playlist: PLAYLIST, ...(last ? { song: last.title } : {}), shuffle: shuffle && !last, orFirst: true });
      if (a.result !== "done") throw new JellyfinError(a.note || `the phone's Jellyfin app: ${a.result}`);
      return a.note || "started";
    },
    spotifyPlaying: async () => (spotifyConnected() ? !!(await spotifyPlayerState())?.playing : false),
    play: async (shuffle) => {
      if (!jellyfinConfigured()) throw new JellyfinError("Jellyfin isn't set up on HQ");
      return jellyfin().play({ playlist: PLAYLIST, shuffle, only: isPhoneSession });
    },
    last: () => lastJellyfin.get(),
    resume: async (last) => {
      if (!jellyfinConfigured()) throw new JellyfinError("Jellyfin isn't set up on HQ");
      const jf = jellyfin();
      if (last) {
        return jf.resume({ title: last.title, artist: last.artist, queue: last.queue, index: last.index, positionMs: resumeAt(last), only: isPhoneSession });
      }
      // nothing remembered (HQ is new, or the app never reported): the server's own history, if it is a Car Songs song
      const item = await jf.lastPlayedSong().catch(() => undefined);
      return item?.Name ? jf.resume({ title: item.Name, artist: item.Artists?.[0], playlist: PLAYLIST, only: isPhoneSession }) : undefined;
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (l) => console.log(l),
  });
}
