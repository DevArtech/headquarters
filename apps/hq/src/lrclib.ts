import fs from "node:fs";
import path from "node:path";

/**
 * LRCLIB (https://lrclib.net), free and keyless: line-synced lyrics in LRC format, for karaoke mode (karaoke.ts). Spotify's
 * Web API has no lyrics, and its app's internal lyrics endpoint is unofficial, so it's never used. LRCLIB asks for a
 * descriptive User-Agent. Results are kept per Spotify track id in memory and in a small file under HQ's data dir.
 */
const BASE = "https://lrclib.net";
export const LRCLIB_USER_AGENT = "Headquarters/0.1 (personal assistant)";
const CACHE_MAX = 300;
/**
 * A failure to reach LRCLIB (not a "no lyrics" answer, which is final) is kept apart, never written to the file, and
 * tried again after these waits, the last repeating, until it answers.
 */
export const FAILURE_BACKOFF_MS = [10_000, 30_000, 60_000];

export interface TrackQuery {
  trackId: string;
  name: string;
  artists: string[];
  album?: string;
  durationMs?: number;
}

export interface Lyrics {
  synced: string | null;
  plain: string | null;
  instrumental: boolean;
  /** Not found on LRCLIB (final), or it couldn't be reached: then [error] and [retryAt] are set. */
  found: boolean;
  error?: string;
  /** With [error]: when the next lookup will actually ask LRCLIB again. */
  retryAt?: number;
  at: number;
  /** The operator's nudge for this track (karaoke tool), ms: positive shows the lyrics earlier. Kept with the lyrics. */
  offsetMs?: number;
}

/** One nudge, and the most a track's nudges add up to either way. */
export const NUDGE_STEP_MS = 250;
export const NUDGE_MAX_MS = 10_000;

/** How far a search result's length may be from the track's and still be taken for the same recording. */
export const DURATION_TOLERANCE_MS = 3000;

/** Whether a search result is the same recording by its length: both lengths known, and within the tolerance. */
const sameLength = (r: { duration?: number }, durationMs: number | undefined) =>
  !!durationMs && typeof r.duration === "number" && Math.abs(r.duration * 1000 - durationMs) <= DURATION_TOLERANCE_MS;

type Fetch =(url: string, init?: RequestInit) => Promise<Response>;
type Record_ = { trackName?: string; artistName?: string; syncedLyrics?: string | null; plainLyrics?: string | null; instrumental?: boolean; duration?: number };

export class LyricsSource {
  /** Final answers: lyrics, instrumental, or none on LRCLIB. Kept in the file too. */
  private mem = new Map<string, Lyrics>();
  /** Failures to reach LRCLIB, by track: in memory only, with their back-off. */
  private failures = new Map<string, { result: Lyrics; attempts: number }>();
  private loaded = false;

  constructor(
    private file: string | undefined,
    private fetcher: Fetch = fetch,
    private now: () => number = Date.now,
  ) {}

  /** The track's lyrics, from the cache or LRCLIB. Never throws: a failure comes back as not found, with an error. */
  async get(q: TrackQuery): Promise<Lyrics> {
    this.load();
    const hit = this.mem.get(q.trackId);
    if (hit && !hit.error) return hit;
    const failed = this.failures.get(q.trackId);
    if (failed && this.now() < (failed.result.retryAt ?? 0)) return failed.result;
    const got = await this.fetchLyrics(q);
    if (got.error) {
      const attempts = (failed?.attempts ?? 0) + 1;
      const result = { ...got, retryAt: this.now() + FAILURE_BACKOFF_MS[Math.min(attempts, FAILURE_BACKOFF_MS.length) - 1] };
      this.failures.set(q.trackId, { result, attempts });
      while (this.failures.size > CACHE_MAX) this.failures.delete(this.failures.keys().next().value!);
      return result;
    }
    this.failures.delete(q.trackId);
    this.mem.delete(q.trackId);
    this.mem.set(q.trackId, got);
    while (this.mem.size > CACHE_MAX) this.mem.delete(this.mem.keys().next().value!);
    this.save();
    return got;
  }

  /**
   * Moves a cached track's lyrics earlier (positive) or later by [byMs], or back to none with reset, kept in the cache
   * file so the track stays corrected. Its new offset, or undefined if the track has no lyrics cached.
   */
  nudge(trackId: string, byMs: number, reset = false): number | undefined {
    this.load();
    const hit = this.mem.get(trackId);
    if (!hit || hit.error) return undefined;
    const offsetMs = reset ? 0 : Math.max(-NUDGE_MAX_MS, Math.min(NUDGE_MAX_MS, Math.round((hit.offsetMs ?? 0) + byMs)));
    const next = { ...hit };
    if (offsetMs) next.offsetMs = offsetMs;
    else delete next.offsetMs;
    this.mem.set(trackId, next);
    this.save();
    return offsetMs;
  }

  private async fetchLyrics(q: TrackQuery): Promise<Lyrics> {
    const at = this.now();
    const artist = q.artists[0] ?? "";
    try {
      const params = new URLSearchParams({ artist_name: artist, track_name: q.name });
      if (q.album) params.set("album_name", q.album);
      if (q.durationMs) params.set("duration", String(Math.round(q.durationMs / 1000)));
      const exact = await this.call(`/api/get?${params}`);
      let rec = exact && !Array.isArray(exact) ? (exact as Record_) : undefined;
      if (!rec || (!rec.syncedLyrics && !rec.instrumental)) {
        // /api/get wants an exact match; search is looser, so a result counts only if its length is within
        // DURATION_TOLERANCE_MS of the track's: another recording's timings would put every line in the wrong place.
        // Without that, the exact match's plain lyrics, or nothing ("No synced lyrics").
        const list = await this.call(`/api/search?${new URLSearchParams({ track_name: q.name, artist_name: artist })}`);
        const found = (Array.isArray(list) ? (list as Record_[]) : []).filter((r) => sameLength(r, q.durationMs) && sameSong(r, q.name, artist));
        rec = consensus(found.filter((r) => r.syncedLyrics)) ?? rec ?? found.find((r) => r.plainLyrics || r.instrumental);
      }
      if (!rec) return { synced: null, plain: null, instrumental: false, found: false, at };
      return { synced: rec.syncedLyrics || null, plain: rec.plainLyrics || null, instrumental: !!rec.instrumental, found: true, at };
    } catch (e) {
      return { synced: null, plain: null, instrumental: false, found: false, error: e instanceof Error ? e.message : String(e), at };
    }
  }

  /** One request: the parsed body, or undefined for a 404 (no such track). Anything else that fails throws. */
  private async call(pathname: string): Promise<unknown> {
    const r = await this.fetcher(`${BASE}${pathname}`, { headers: { "user-agent": LRCLIB_USER_AGENT, accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    if (r.status === 404) return undefined;
    if (!r.ok) throw new Error(`LRCLIB answered ${r.status}`);
    return r.json();
  }

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, Lyrics>;
      for (const [k, v] of Object.entries(j)) if (v && typeof v === "object" && !v.error) this.mem.set(k, v);
    } catch {
      /* none yet, or unreadable: start empty */
    }
  }

  private save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.mem)));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.warn(`[karaoke] couldn't save the lyrics cache: ${e instanceof Error ? e.message : e}`);
    }
  }
}

/** Line starts by their folded text, for comparing two LRC versions of one song. */
function stamped(lrc: string): Array<{ t: number; text: string }> {
  const out: Array<{ t: number; text: string }> = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const m = /^\s*\[(\d{1,3}):(\d{1,2}(?:\.\d{1,3})?)\](.*)$/.exec(raw);
    const text = m ? fold(m[3].replace(/<[^>]*>/g, "")) : "";
    if (m && text) out.push({ t: Number(m[1]) * 60_000 + Number(m[2]) * 1000, text });
  }
  return out;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
};

/** How far [b]'s lines are from [a]'s, in ms: the median gap between lines of the same text, taken in order. */
export function lrcOffset(a: string, b: string): number | undefined {
  const la = stamped(a), lb = stamped(b);
  const gaps: number[] = [];
  let j = 0;
  for (const l of la) {
    let k = j;
    while (k < lb.length && lb[k].text !== l.text) k++;
    if (k < lb.length) {
      gaps.push(lb[k].t - l.t);
      j = k + 1;
    }
  }
  return gaps.length >= 5 ? median(gaps) : undefined;
}

/**
 * Of several synced versions of one recording (LRCLIB holds many, by different people), the one the others agree with
 * most: the least total time from the rest. Measured on 12 popular songs (2026-11-26), versions of the same length sat
 * within about ±0.5 s of one another, with the odd one seconds off (6.3 s for one); the first found may be that one.
 */
export function consensus<T extends { syncedLyrics?: string | null }>(versions: T[]): T | undefined {
  if (versions.length < 3) return versions[0];
  let best: T | undefined;
  let bestCost = Infinity;
  for (const a of versions) {
    let cost = 0;
    for (const b of versions) if (a !== b) cost += Math.min(Math.abs(lrcOffset(a.syncedLyrics!, b.syncedLyrics!) ?? 2000), 10_000);
    if (cost < bestCost) {
      bestCost = cost;
      best = a;
    }
  }
  return best;
}

/** Folded for comparing names: case, accents, punctuation and a trailing "(feat. ...)" or " - Remastered" don't matter. */
const fold = (x: unknown) =>
  String(x ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s*[([].*?[)\]]\s*/g, " ")
    .replace(/\s+-\s+.*$/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** A search result is the same song only if its title and artist match the track's, not just its length. */
export function sameSong(r: { trackName?: unknown; artistName?: unknown }, name: string, artist: string): boolean {
  const t = fold(r.trackName), want = fold(name);
  const a = fold(r.artistName), wantA = fold(artist);
  if (!t || !want || t !== want) return false;
  return !wantA || a === wantA || a.includes(wantA) || wantA.includes(a);
}
