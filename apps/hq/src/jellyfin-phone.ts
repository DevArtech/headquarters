import { JellyfinError, clock, jellyfin, jellyfinConfigured, jumpTarget, type Control, type JfItem } from "./jellyfin.js";
import { phoneMedia, type CommandAnswer, type MediaCommand, type PhoneMedia, type PhoneTrack } from "./phone-media.js";

/**
 * jellyfin_status, jellyfin_control and jellyfin_queue through the phone's own media session (phone-media.ts), for when the Jellyfin app
 * is played over Android Auto and doesn't report to the server (jellyfin-android #433). Each method gives undefined when the phone has
 * no fresh reading, and the caller then asks the Jellyfin server as before. jellyfin_play still goes to the server: it starts a
 * playlist in the app, and this then follows what the phone reports.
 */

const isJellyfinApp = (t: PhoneTrack) => t.package.startsWith("org.jellyfin.");
export const deviceOf = (t: PhoneTrack) => (isJellyfinApp(t) ? "Jellyfin for Android via the phone" : `${t.app} on the phone`);

const entryItem = (e: { id: number; title: string; sub?: string }): JfItem => ({ Id: String(e.id), Name: e.title, ...(e.sub ? { Artists: [e.sub] } : {}) });
const describe = (e: { title: string; sub?: string }) => `${e.title || "unknown"}${e.sub ? ` by ${e.sub}` : ""}`;

export interface PlaylistNames {
  /** The name of the playlist whose songs are exactly these titles, if one is. Never throws: an unreachable Jellyfin is no name. */
  forTitles(titles: string[]): Promise<string | undefined>;
}

const MODES_SHUFFLE = ["off", "on", "on (by group)"];
const MODES_REPEAT = ["off", "one song", "all", "all (by group)"];
/** What the phone's session says of shuffle and repeat, or that it doesn't say. */
const modeNote = (t: PhoneTrack) => {
  const d = t.diag;
  const sh = d?.shuffleMode !== undefined && d.shuffleMode >= 0 ? MODES_SHUFFLE[d.shuffleMode] : undefined;
  const rp = d?.repeatMode !== undefined && d.repeatMode >= 0 ? MODES_REPEAT[d.repeatMode] : undefined;
  return sh || rp ? `Shuffle ${sh ?? "unknown"}, repeat ${rp ?? "unknown"} (read from the app).` : "The app doesn't report its shuffle or repeat mode, so neither is known.";
};

export class PhonePlayer {
  private names = new Map<string, string | null>();

  constructor(private phone: PhoneMedia = phoneMedia, private playlists?: PlaylistNames) {}

  /** The playlist's name for a whole queue, remembered per queue; only for the Jellyfin app, only when the whole queue was sent. */
  async playlistOf(t: PhoneTrack): Promise<string | undefined> {
    if (!this.playlists || !isJellyfinApp(t) || !t.queueKey || t.queue.length < 2 || t.queue.length !== t.queueTotal) return undefined;
    const known = this.names.get(t.queueKey);
    if (known !== undefined) return known ?? undefined;
    const name = await this.playlists.forTitles(t.queue.map((q) => q.title)).catch(() => undefined);
    if (this.names.size > 20) this.names.clear();
    this.names.set(t.queueKey, name ?? null);
    return name;
  }

  private where(t: PhoneTrack) {
    if (!t.queue.length) return { index: -1 };
    const i = t.queueId === undefined ? -1 : t.queue.findIndex((q) => q.id === t.queueId);
    return { index: i };
  }

  async status() {
    const t = this.phone.current();
    if (!t) return undefined;
    if (!t.title && t.playback === "stopped") return { device: deviceOf(t), state: "nothing playing" };
    const { index } = this.where(t);
    const playlist = await this.playlistOf(t);
    const position = this.phone.positionNow(t);
    const place = index >= 0 ? t.queueOffset + index + 1 : undefined;
    return {
      device: deviceOf(t),
      state: t.playback,
      song: t.title,
      ...(t.artist ? { artist: t.artist } : {}),
      ...(t.album ? { album: t.album } : {}),
      position: clock(position),
      ...(t.durationMs ? { length: clock(t.durationMs) } : {}),
      ...(playlist ? { playlist } : {}),
      ...(t.queueTotal > 1 ? { queue: `${place ?? "?"} of ${t.queueTotal}`, upNext: index >= 0 ? t.queue.slice(index + 1, index + 4).map(describe) : [] } : {}),
      note: `Read from the phone's own media session, so the position is exact. ${modeNote(t)}${t.queue.length ? "" : " This app shows no queue."}`,
    };
  }

  private async send(t: PhoneTrack, c: MediaCommand): Promise<CommandAnswer> {
    const a = await this.phone.command(c, t.package);
    if (a.result === "no answer") throw new JellyfinError("The phone didn't answer in time, so I can't say whether it took the command");
    if (a.result === "refused") throw new JellyfinError(a.note || "The phone's music app refused that");
    if (a.result === "no session") throw new JellyfinError(a.note || "No music app is playing or paused on the phone now");
    return a;
  }

  /** Undefined: nothing fresh from the phone, or it isn't holding its command stream; ask the server instead. */
  async control(action: Control, opts: { toSeconds?: number; bySeconds?: number } = {}): Promise<string | undefined> {
    const t = this.phone.current();
    if (!t || !this.phone.linked) return undefined;
    let command: MediaCommand;
    let said: string;
    switch (action) {
      case "pause": command = { cmd: "pause" }; said = "Paused"; break;
      case "resume": command = { cmd: "play" }; said = "Playing again"; break;
      case "toggle": command = { cmd: "playPause" }; said = "Toggled play and pause"; break;
      case "next": command = { cmd: "next" }; said = "Skipped to the next song"; break;
      case "previous": command = { cmd: "previous" }; said = "Back to the previous song"; break;
      case "stop": command = { cmd: "stop" }; said = "Stopped"; break;
      case "seek": {
        let ms: number;
        if (opts.toSeconds !== undefined) ms = opts.toSeconds * 1000;
        else if (opts.bySeconds !== undefined) ms = Math.max(0, this.phone.positionNow(t) + opts.bySeconds * 1000);
        else throw new JellyfinError("A seek needs a position in seconds (toSeconds) or a step (bySeconds)");
        if (!Number.isFinite(ms) || ms < 0) throw new JellyfinError("A seek needs a position of zero or more seconds");
        if (t.durationMs && ms >= t.durationMs) throw new JellyfinError(`The song is only ${clock(t.durationMs)} long`);
        command = { cmd: "seek", positionMs: Math.round(ms) };
        said = `Moved to ${clock(Math.round(ms))}`;
        break;
      }
    }
    await this.send(t, command);
    return `${said} on ${deviceOf(t)}`;
  }

  async queueView(max = 10) {
    const t = this.phone.current();
    if (!t) return undefined;
    if (!t.queue.length) return { note: t.title ? `Only ${t.title}${t.artist ? ` by ${t.artist}` : ""} is playing; ${t.app} shows no queue` : "Nothing is queued", device: deviceOf(t) };
    const { index } = this.where(t);
    const playlist = await this.playlistOf(t);
    const from = Math.max(0, index);
    return {
      device: deviceOf(t),
      ...(playlist ? { playlist } : {}),
      total: t.queueTotal,
      playing: index >= 0 ? t.queueOffset + index + 1 : undefined,
      upcoming: t.queue.slice(from, from + Math.max(1, Math.min(30, max))).map((e, k) => `${t.queueOffset + from + k + 1}. ${describe(e)}${from + k === index ? " (playing)" : ""}`),
    };
  }

  /** Jumps to a song in the running queue, by name or 1-based position in the whole queue. */
  async jump(target: { position?: number; name?: string }): Promise<string | undefined> {
    const t = this.phone.current();
    if (!t || !this.phone.linked) return undefined;
    if (!t.queue.length) throw new JellyfinError(`${t.app} on the phone shows no queue to jump in, so I can't jump to a song there: use jellyfin_play to start something`);
    const items = t.queue.map(entryItem);
    let at: number;
    if (target.position !== undefined) {
      const rel = target.position - 1 - t.queueOffset;
      if (!Number.isInteger(target.position) || target.position < 1 || target.position > t.queueTotal) throw new JellyfinError(`The running playlist has ${t.queueTotal} songs, so there's no number ${target.position}`);
      if (rel < 0 || rel >= t.queue.length) throw new JellyfinError(`Song ${target.position} is outside the part of the queue the phone shared (${t.queueOffset + 1} to ${t.queueOffset + t.queue.length})`);
      at = rel;
    } else {
      at = jumpTarget(items, { name: target.name });
    }
    const e = t.queue[at]!;
    // an app that doesn't list skipToQueueItem among its actions may still take it, so it's tried; a refusal comes back as the answer
    await this.send(t, { cmd: "skipToQueueItem", queueId: e.id });
    return `Jumped to ${describe(e)} (${t.queueOffset + at + 1} of ${t.queueTotal}) in the running playlist on ${deviceOf(t)}`;
  }
}

/** The one the tools use: the playlist name comes from the Jellyfin server when it is set up and can be asked. */
export const phonePlayer = new PhonePlayer(phoneMedia, {
  forTitles: async (titles) => (jellyfinConfigured() ? (await jellyfin().identifyPlaylistByTitles(titles))?.Name : undefined),
});
