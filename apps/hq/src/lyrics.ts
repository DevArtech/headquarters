/**
 * Lyrics for karaoke mode (karaoke.ts): LRC parsing, when each word is sung, and which line and word are current at a
 * moment. Pure: no network, no clock of its own. Enhanced LRC's word stamps `<mm:ss.xx>` are used when a line has them
 * (LRCLIB almost never does: none of 399 synced records for 20 popular songs, 2026-11-26); otherwise word timing is
 * ESTIMATED from a singing rate in syllables a second, learnt from the song's own lines (estimateWords).
 */

export interface LyricLine {
  /** When the line starts, in ms from the track's start. */
  t: number;
  text: string;
  /** Real word starts from enhanced LRC, one per word of text, when every word had a stamp. */
  w?: number[];
  /** When the line's singing ends (enhanced LRC's closing stamp, or the estimate): no word is current after it. */
  e?: number;
}

/** A line with its words' start times (real or ESTIMATED), in ms from the track's start: one per whitespace-separated word of text. */
export interface TimedLine extends LyricLine {
  w: number[];
}

/** Where playback stood at a moment, by HQ's clock: what the car and the web animate from. */
export interface Anchor {
  progressMs: number;
  atEpochMs: number;
  playing: boolean;
}

const STAMP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const OFFSET = /^\s*\[offset:\s*([+-]?\d+)\s*\]\s*$/i;
const WORD_STAMP = /(<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>)/;

const ms = (min: string, sec: string, frac?: string) => Number(min) * 60_000 + Number(sec) * 1000 + (frac ? Number(frac.padEnd(3, "0").slice(0, 3)) : 0);

/**
 * A line's text after its stamps, with enhanced LRC's word stamps taken out: the text, each word's stamp (the last one
 * before the word or inside it, before any other), and a stamp after the last word, which ends the line.
 */
function wordStamps(rest: string): { text: string; w?: number[]; e?: number } {
  const words: Array<{ text: string; t?: number }> = [];
  let pending: number | undefined;
  let inWord = false;
  for (const part of rest.split(WORD_STAMP)) {
    const tag = /^<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>$/.exec(part);
    if (tag) {
      const t = ms(tag[1], tag[2], tag[3]);
      if (inWord && words[words.length - 1].t === undefined) words[words.length - 1].t = t;
      else if (!inWord) pending = t;
      continue;
    }
    for (const ch of part.replace(STAMP, "")) {
      if (/\s/.test(ch)) {
        inWord = false;
        continue;
      }
      if (!inWord) {
        words.push({ text: "", t: pending });
        pending = undefined;
        inWord = true;
      }
      words[words.length - 1].text += ch;
    }
  }
  const text = words.map((x) => x.text).join(" ");
  if (!words.length || words.some((x) => x.t === undefined)) return { text };
  const w = words.map((x) => x.t!);
  // stamps out of order are a broken file: its words are estimated instead
  if (w.some((t, i) => i > 0 && t < w[i - 1])) return { text };
  return { text, w, ...(pending !== undefined && pending >= w[w.length - 1] ? { e: pending } : {}) };
}

/**
 * Parses LRC: `[mm:ss.xx]text`, several stamps on one line (a repeated chorus), `[offset:±ms]` (positive shows lyrics
 * earlier, as the format says), metadata tags such as [ar:] ignored. Enhanced LRC's word stamps `<mm:ss.xx>` give the
 * words' real starts ([LyricLine.w], with [LyricLine.e] from a closing stamp) when every word of the line has one;
 * otherwise they're only stripped. A stamped line with no text is kept, as a gap (an instrumental break). Sorted by time,
 * never negative.
 */
export function parseLrc(lrc: string): LyricLine[] {
  let offset = 0;
  const out: LyricLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const off = OFFSET.exec(raw);
    if (off) {
      offset = Number(off[1]);
      continue;
    }
    const stamps: number[] = [];
    let rest = raw;
    // the stamps lead the line; anything after the last is its text
    for (;;) {
      const m = /^\s*\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(rest);
      if (!m) break;
      stamps.push(ms(m[1], m[2], m[3]));
      rest = rest.slice(m[0].length);
    }
    if (!stamps.length) continue;
    const { text, w, e } = wordStamps(rest);
    // word stamps are absolute, for the line's first stamp (and must be about there, or they're for some other line); a
    // repeat (a chorus stamped twice) moves them with it
    const real = w && w[0] >= stamps[0] - 1000 ? w : undefined;
    for (const t of stamps) {
      const by = t - stamps[0];
      out.push({ t, text, ...(real ? { w: real.map((x) => x + by), ...(e !== undefined ? { e: e + by } : {}) } : {}) });
    }
  }
  const at = (x: number) => Math.max(0, x - offset);
  return out
    .map((l) => ({ t: at(l.t), text: l.text, ...(l.w ? { w: l.w.map(at) } : {}), ...(l.e !== undefined ? { e: at(l.e) } : {}) }))
    .sort((a, b) => a.t - b.t);
}

/** The words of a line, as the car and the web split them. */
export const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/**
 * About how many syllables a word is sung in: vowel groups for Latin letters (a silent final e dropped), one a character
 * for Chinese, Japanese and Korean, one a digit, at least one. Rough on purpose: it only has to beat counting letters.
 */
export function syllables(word: string): number {
  const cjk = word.match(CJK)?.length ?? 0;
  const latin = word.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");
  let n = cjk;
  if (latin) {
    let groups = latin.match(/[aeiouy]+/g)?.length ?? 0;
    if (groups > 1 && /[^aeiouy]e$/.test(latin) && !/[^aeiouy]le$/.test(latin)) groups--;
    n += Math.max(1, groups);
  }
  if (!n) {
    const other = word.replace(CJK, "").replace(/[^\p{L}\p{N}]/gu, "");
    n = /^\p{N}+$/u.test(other) ? other.length : Math.ceil(other.length / 3);
  }
  return Math.max(1, n);
}

/** The singing rate's bounds, in syllables a second: a slow ballad to fast rap. Outside, the song's own lines are odd. */
export const MIN_RATE = 2;
export const MAX_RATE = 7;
/** The rate used when a song has too few lines to learn its own. */
export const DEFAULT_RATE = 3.5;
/** After a line's words are sung, its last word may be held this long into the gap before the highlight lets go. */
export const HOLD_MS = 600;
/** The last line has no next one to end it. */
const LAST_LINE_MS = 4000;

/**
 * The song's singing rate, in syllables a second, from its own lines: each line's syllables over the time to the next
 * line is at most the rate (a line can't be sung slower than the time it has, give or take a held note); lines sung
 * straight into the next come close to it, lines before a break fall well below. So the 60th percentile of those, bounded:
 * measured on 20 popular songs from LRCLIB (2026-11-26), lines sung straight into the next were predicted within 534 ms
 * (median), against 2980 ms by the old 220 ms a letter; the 50th, 75th and 90th did 553, 557 and 760 ms.
 */
export function singingRate(lines: LyricLine[], quantile = 0.6): number {
  const rates: number[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    const words = wordsOf(lines[i].text);
    const gap = lines[i + 1].t - lines[i].t;
    if (words.length && gap > 300) rates.push(words.reduce((n, w) => n + syllables(w), 0) / (gap / 1000));
  }
  if (rates.length < 4) return DEFAULT_RATE;
  rates.sort((a, b) => a - b);
  return Math.min(MAX_RATE, Math.max(MIN_RATE, rates[Math.min(rates.length - 1, Math.floor(rates.length * quantile))]));
}

/**
 * Word starts, and when each line's singing ends ([TimedLine.e]). A line with real word stamps keeps them. Otherwise
 * ESTIMATED: its words are sung at the song's rate ([singingRate]), each taking its syllables' share, so a line before an
 * instrumental break or a long held note is sung in the time it plausibly takes, not stretched across the break; the
 * highlight lets go [HOLD_MS] after the last word's sung (or at the next line, if sooner). A line too fast for the rate
 * is fitted into the time it has.
 */
export function estimateWords(lines: LyricLine[], durationMs?: number): TimedLine[] {
  const rate = singingRate(lines);
  return lines.map((l, i) => {
    const words = wordsOf(l.text);
    const next = lines[i + 1]?.t ?? (durationMs && durationMs > l.t ? Math.min(durationMs, l.t + LAST_LINE_MS) : l.t + LAST_LINE_MS);
    const gap = Math.max(0, next - l.t);
    if (!words.length) return { t: l.t, text: l.text, w: [] };
    if (l.w && l.w.length === words.length) {
      // real stamps: the line ends at its closing stamp, else a held moment after its last word, never past the next line
      const last = l.w[l.w.length - 1];
      return { t: l.t, text: l.text, w: l.w, e: Math.max(last, l.e ?? Math.min(next, last + HOLD_MS * 2)) };
    }
    const syl = words.map(syllables);
    const total = syl.reduce((a, b) => a + b, 0);
    const span = Math.min(gap, (total / rate) * 1000);
    let acc = 0;
    const w = syl.map((s) => {
      const at = Math.round(l.t + (span * acc) / total);
      acc += s;
      return at;
    });
    return { t: l.t, text: l.text, w, e: Math.round(l.t + Math.min(gap, span + HOLD_MS)) };
  });
}

/** Where playback is at [now] (HQ's clock), from an anchor: it stands still while paused, and never runs past the track. */
export function positionAt(anchor: Anchor, now: number, durationMs?: number): number {
  const p = anchor.progressMs + (anchor.playing ? Math.max(0, now - anchor.atEpochMs) : 0);
  return durationMs ? Math.min(p, durationMs) : p;
}

/** The current line: the last to have started by [pos], or -1 before the first. */
export function currentLine(lines: LyricLine[], pos: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= pos) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return at;
}

/** The current word of a line: the last to have started by [pos], or -1 before its first or once the line's sung ([TimedLine.e]). */
export function currentWord(line: TimedLine | undefined, pos: number): number {
  if (!line || (line.e !== undefined && pos >= line.e)) return -1;
  let at = -1;
  for (let i = 0; i < line.w.length; i++) if (line.w[i] <= pos) at = i;
  return at;
}

/** Further from where it should be than this, and playback was moved: a seek. */
export const SEEK_MS = 1500;

/** What changed between the anchor the car has and what Spotify now says, so HQ knows whether to send a new one. */
export function playbackChange(
  prev: { trackId: string; anchor: Anchor } | undefined,
  now: { trackId: string; progressMs: number; playing: boolean },
  at: number,
): "track" | "play-pause" | "seek" | null {
  if (!prev || prev.trackId !== now.trackId) return "track";
  if (prev.anchor.playing !== now.playing) return "play-pause";
  if (Math.abs(positionAt(prev.anchor, at) - now.progressMs) > SEEK_MS) return "seek";
  return null;
}
