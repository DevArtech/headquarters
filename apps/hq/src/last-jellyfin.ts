import fs from "node:fs";
import path from "node:path";
import type { PhoneMedia, PhoneTrack } from "./phone-media.js";

/**
 * The last song the operator's Jellyfin app played on the phone, kept on disk so it survives an HQ restart, for Car Songs to resume
 * from when the phone connects to the car (car-autoplay.ts). Fed by the phone media reader (phone-media.ts). Only the Jellyfin app is
 * remembered, and only titles, position and the queue's titles: nothing else leaves the phone's report. Written when the song or its
 * state changes, and at most every [WRITE_EVERY_MS] while it plays, so the file is never more than that stale.
 */

export const WRITE_EVERY_MS = 15_000;
const MAX_QUEUE = 500;

export interface LastTrack {
  title: string;
  artist?: string;
  album?: string;
  /** The queue's titles in play order (so a shuffled order is kept), only when the app sent the whole queue. */
  queue?: string[];
  /** Where the song is in [queue], when known. */
  index?: number;
  /** Where it was, when last seen; 0 when unknown. */
  positionMs: number;
  durationMs: number;
  wasPlaying: boolean;
  /** HQ's clock when this was seen. */
  savedAt: number;
}

/** A position worth resuming to: past 10 s, and not within 15 s of the end. Otherwise the song starts again from its beginning. */
export function resumeAt(t: Pick<LastTrack, "positionMs" | "durationMs">): number {
  if (t.positionMs <= 10_000) return 0;
  if (t.durationMs > 0 && t.positionMs >= t.durationMs - 15_000) return 0;
  return t.positionMs;
}

const isJellyfin = (t: PhoneTrack) => t.package.startsWith("org.jellyfin.");

export class LastJellyfin {
  private last: LastTrack | undefined;
  private wroteAt = 0;
  private wroteKey = "";

  constructor(private file: string | undefined, private now: () => number = Date.now) {
    this.last = this.read();
  }

  /** Keeps the memory in [file] from now on, and picks up what an earlier run left there. */
  open(file: string) {
    this.file = file;
    this.last = this.read() ?? this.last;
  }

  get(): LastTrack | undefined {
    return this.last;
  }

  /** Starts watching a phone media reader. Replaces any earlier watch. */
  attach(media: PhoneMedia) {
    media.onReport = (t) => t && this.seen(t, media.positionNow(t));
  }

  /** One report from the phone. Anything but the Jellyfin app, or a report with no song, changes nothing. */
  seen(t: PhoneTrack | null, positionMs: number) {
    if (!t || !isJellyfin(t) || !t.title || t.playback === "stopped") return;
    const whole = t.queue.length > 1 && t.queue.length === t.queueTotal && t.queue.length <= MAX_QUEUE;
    const at = whole && t.queueId !== undefined ? t.queue.findIndex((q) => q.id === t.queueId) : -1;
    const keep = this.last && this.last.title === t.title && this.last.artist === t.artist;
    this.last = {
      title: t.title,
      ...(t.artist ? { artist: t.artist } : {}),
      ...(t.album ? { album: t.album } : {}),
      ...(whole ? { queue: t.queue.map((q) => q.title) } : keep && this.last?.queue ? { queue: this.last.queue } : {}),
      ...(at >= 0 ? { index: at } : keep && this.last?.index !== undefined && !whole ? { index: this.last.index } : {}),
      positionMs,
      durationMs: t.durationMs,
      wasPlaying: t.playback === "playing" || t.playback === "buffering",
      savedAt: this.now(),
    };
    const key = `${t.title}|${t.artist ?? ""}|${t.playback}`;
    if (key !== this.wroteKey || this.now() - this.wroteAt >= WRITE_EVERY_MS) this.write(key);
  }

  forget() {
    this.last = undefined;
    if (this.file) fs.rmSync(this.file, { force: true });
  }

  private write(key: string) {
    this.wroteAt = this.now();
    this.wroteKey = key;
    if (!this.file || !this.last) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.last), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      // a disk that won't take it: the memory in this process still works
    }
  }

  private read(): LastTrack | undefined {
    if (!this.file) return undefined;
    try {
      const o = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<LastTrack>;
      if (typeof o.title !== "string" || !o.title || typeof o.positionMs !== "number" || typeof o.savedAt !== "number") return undefined;
      return {
        title: o.title.slice(0, 200),
        ...(typeof o.artist === "string" ? { artist: o.artist.slice(0, 200) } : {}),
        ...(typeof o.album === "string" ? { album: o.album.slice(0, 200) } : {}),
        ...(Array.isArray(o.queue) && o.queue.length <= MAX_QUEUE && o.queue.every((x) => typeof x === "string") ? { queue: o.queue } : {}),
        ...(Number.isInteger(o.index) ? { index: o.index } : {}),
        positionMs: Math.max(0, o.positionMs),
        durationMs: typeof o.durationMs === "number" ? Math.max(0, o.durationMs) : 0,
        wasPlaying: o.wasPlaying === true,
        savedAt: o.savedAt,
      };
    } catch {
      return undefined;
    }
  }
}

export const lastJellyfin = new LastJellyfin(undefined);
