// Karaoke mode: LRC parsing, the estimated word timing, which line and word are current, seek and track-change detection,
// the LRCLIB client with a fake fetch, and the poller's back-off and auto-stop with a fake clock. Nothing real is fetched.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { UiBlock } from "@hq/protocol";
import { DEFAULT_RATE, HOLD_MS, MAX_RATE, currentLine, currentWord, estimateWords, parseLrc, playbackChange, positionAt, singingRate, syllables, wordsOf } from "../src/lyrics.ts";
import { LRCLIB_USER_AGENT, LyricsSource, NUDGE_MAX_MS, consensus, lrcOffset, type Lyrics } from "../src/lrclib.ts";
import { DRIFT_MS, DRIFT_TOLERANCE_MS, IDLE_POLL_MS, IDLE_STOP_MS, KARAOKE_PANEL, Karaoke, PAUSED_POLL_MS, POLL_MS, lyricsBlock, type KaraokeClock } from "../src/karaoke.ts";
import { requestMidpoint } from "../src/spotify.ts";
import type { PlayerState } from "../src/spotify.ts";

test("LRC: stamps, several on a line, offsets, metadata, word stamps and blank lines", () => {
  const lines = parseLrc([
    "[ar:Tame Impala]",
    "[ti:Dracula]",
    "[offset:+500]",
    "[00:12.34]First line",
    "[00:20.5][01:10.00]  Chorus   again ",
    "[00:30.123]",
    "[00:31]<00:31.20>Word <00:31.80>stamps",
    "not a lyric",
  ].join("\r\n"));
  assert.deepEqual(lines, [
    { t: 11_840, text: "First line" },
    { t: 20_000, text: "Chorus again" },
    { t: 29_623, text: "" },
    { t: 30_500, text: "Word stamps", w: [30_700, 31_300] },
    { t: 69_500, text: "Chorus again" },
  ]);
  assert.deepEqual(parseLrc("[offset:-250]\n[00:00.10]a"), [{ t: 350, text: "a" }], "a negative offset shows them later");
  assert.deepEqual(parseLrc("[offset:+900]\n[00:00.10]a"), [{ t: 0, text: "a" }], "never before the start");
  assert.deepEqual(parseLrc("[00:01.5]x"), [{ t: 1500, text: "x" }], "one digit is tenths");
  assert.deepEqual(parseLrc(""), []);
});

test("enhanced LRC: word stamps are the words' real starts, with a closing stamp as the line's end", () => {
  const [a, b, c, d] = parseLrc([
    "[offset:+100]",
    "[00:10.00]<00:10.00>Hel<00:10.40>lo <00:10.80>dar<00:11.00>ling <00:12.50>",
    "[00:20.00]<00:20.10> spaced   <00:20.90>out",
    "[00:30.00]half <00:30.50>stamped",
    "[00:40.00]<00:41.00>out <00:40.50>of order",
  ].join("\n"));
  assert.deepEqual(a, { t: 9900, text: "Hello darling", w: [9900, 10_700], e: 12_400 }, "a stamp inside a word doesn't start another");
  assert.deepEqual(b, { t: 19_900, text: "spaced out", w: [20_000, 20_800] }, "no closing stamp: no end");
  assert.deepEqual(c, { t: 29_900, text: "half stamped" }, "a word without a stamp: estimated instead");
  assert.deepEqual(d, { t: 39_900, text: "out of order" });
  const [first, again] = parseLrc("[00:05.00][01:05.00]<00:05.00>la <00:05.50>la <00:06.00>");
  assert.deepEqual(again.w, [65_000, 65_500], "a repeated line's word stamps move with it");
  assert.equal(again.e, 66_000);
  assert.deepEqual(first.w, [5000, 5500]);
  const [timed] = estimateWords([a, { t: 15_000, text: "next" }]);
  assert.deepEqual([timed.w, timed.e], [[9900, 10_700], 12_400], "real stamps are kept as they are");
  const [noEnd] = estimateWords([b, { t: 21_000, text: "next" }]);
  assert.equal(noEnd.e, 21_000, "without a closing stamp it ends a held moment after the last word, by the next line at the latest");
});

test("syllables are counted roughly: vowel groups, a silent e, CJK characters, digits", () => {
  assert.deepEqual(["I", "love", "you", "wonderful", "fire", "little", "rhythm", "beautiful", "東京", "99", "&"].map(syllables), [1, 1, 1, 3, 1, 2, 1, 3, 2, 2, 1]);
  assert.deepEqual(wordsOf("  a  b\tc "), ["a", "b", "c"]);
});

test("word timing: sung at the song's rate, so a long gap doesn't stretch the words, and a fast line is fitted to its time", () => {
  // a song sung at 3 syllables a second: six syllables a line, two seconds apart
  const verse = Array.from({ length: 8 }, (_, i) => ({ t: i * 2000, text: "we sing it all a day" }));
  assert.ok(Math.abs(singingRate(verse) - 3) < 0.01, `rate ${singingRate(verse)}`);
  // then a line before a 30 s instrumental break, and a fast line (12 syllables in a second)
  const lines = estimateWords([...verse, { t: 16_000, text: "we sing it all a day" }, { t: 46_000, text: "" }, { t: 50_000, text: "we sing it all a day we sing it all a day" }, { t: 51_000, text: "end" }]);
  const beforeBreak = lines[8];
  assert.deepEqual(beforeBreak.w, [16_000, 16_333, 16_667, 17_000, 17_333, 17_667], "a syllable a third of a second, not spread over 30 s");
  assert.equal(beforeBreak.e, 16_000 + 2000 + HOLD_MS, "the highlight lets go a held moment after the line is sung");
  assert.equal(currentWord(beforeBreak, 17_900), 5);
  assert.equal(currentWord(beforeBreak, 30_000), -1, "and nothing is highlighted through the break");
  const fast = lines[10];
  assert.equal(fast.w[0], 50_000);
  assert.ok(fast.w[11] < 51_000 && fast.w[11] > 50_800, "a line too fast for the rate is fitted into its second");
  assert.equal(fast.e, 51_000, "and ends at the next line");
  assert.deepEqual(lines[9].w, [], "a blank line has no words");
  const [last] = estimateWords([{ t: 10_000, text: "end of song" }], 11_000);
  assert.ok(last.w.every((t) => t >= 10_000 && t < 11_000) && last.e! <= 11_000, "the last line ends with the track");
  assert.equal(singingRate([{ t: 0, text: "a" }]), DEFAULT_RATE, "too few lines: the default rate");
  // a song whose lines run at 15 syllables a second is bounded
  assert.equal(singingRate(Array.from({ length: 8 }, (_, i) => ({ t: i * 400, text: "we sing it all a day" }))), MAX_RATE);
});

test("the current line and word follow the anchor and the clock, and stand still when paused", () => {
  const lines = estimateWords([{ t: 1000, text: "one two" }, { t: 5000, text: "three four" }, { t: 9000, text: "five" }]);
  const anchor = { progressMs: 4000, atEpochMs: 100_000, playing: true };
  assert.equal(positionAt(anchor, 100_000), 4000);
  assert.equal(positionAt(anchor, 102_000), 6000);
  assert.equal(positionAt(anchor, 99_000), 4000, "a clock behind the anchor doesn't go backwards");
  assert.equal(positionAt({ ...anchor, playing: false }, 160_000), 4000);
  assert.equal(positionAt(anchor, 500_000, 200_000), 200_000, "not past the track's end");
  assert.equal(currentLine(lines, 0), -1, "before the first line");
  assert.equal(currentLine(lines, 1000), 0);
  assert.equal(currentLine(lines, 4999), 0);
  assert.equal(currentLine(lines, positionAt(anchor, 102_000)), 1);
  assert.equal(currentLine(lines, 1e9), 2);
  assert.equal(currentWord(lines[1], 4999), -1);
  assert.equal(currentWord(lines[1], 5000), 0);
  assert.equal(currentWord(lines[1], lines[1].w[1]), 1);
  assert.equal(currentWord(lines[1], lines[1].e! - 1), 1, "the last word stays while it's sung and held");
  assert.equal(currentWord(lines[1], 8999), -1, "but not until the next line: it was sung long before");
  assert.equal(currentWord(undefined, 1), -1);
});

test("a seek, a play or pause and a track change are told apart from playback running on", () => {
  const prev = { trackId: "a", anchor: { progressMs: 10_000, atEpochMs: 1_000_000, playing: true } };
  assert.equal(playbackChange(undefined, { trackId: "a", progressMs: 0, playing: true }, 0), "track");
  assert.equal(playbackChange(prev, { trackId: "b", progressMs: 14_000, playing: true }, 1_004_000), "track");
  assert.equal(playbackChange(prev, { trackId: "a", progressMs: 14_000, playing: false }, 1_004_000), "play-pause");
  assert.equal(playbackChange(prev, { trackId: "a", progressMs: 15_000, playing: true }, 1_004_000), null, "1 s off is drift, not a seek");
  assert.equal(playbackChange(prev, { trackId: "a", progressMs: 16_000, playing: true }, 1_004_000), "seek");
  assert.equal(playbackChange(prev, { trackId: "a", progressMs: 2_000, playing: true }, 1_004_000), "seek", "back to the start");
});

// ── LRCLIB ──

function fakeFetch(routes: Record<string, { status: number; body?: unknown }>) {
  const calls: Array<{ url: string; agent?: string }> = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({ url, agent: (init?.headers as Record<string, string>)["user-agent"] });
    const u = new URL(url);
    const r = routes[u.pathname] ?? { status: 404 };
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status });
  };
  return { f, calls };
}
const dracula = { trackId: "t1", name: "Dracula", artists: ["Tame Impala", "x"], album: "Deadbeat", durationMs: 214_000 };

test("LRCLIB: an exact match, with the user agent and the track's details, cached in memory and on disk", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyrics-"));
  const file = path.join(dir, "lyrics-cache.json");
  const { f, calls } = fakeFetch({ "/api/get": { status: 200, body: { syncedLyrics: "[00:01.00]hi", plainLyrics: "hi", instrumental: false } } });
  const src = new LyricsSource(file, f);
  const got = await src.get(dracula);
  assert.equal(got.synced, "[00:01.00]hi");
  assert.equal(got.found, true);
  assert.equal(calls.length, 1);
  const q = new URL(calls[0].url).searchParams;
  assert.equal(calls[0].agent, LRCLIB_USER_AGENT);
  assert.deepEqual([q.get("artist_name"), q.get("track_name"), q.get("album_name"), q.get("duration")], ["Tame Impala", "Dracula", "Deadbeat", "214"]);
  await src.get(dracula);
  assert.equal(calls.length, 1, "the second time is from memory");
  const again = new LyricsSource(file, async () => {
    throw new Error("no network");
  });
  assert.equal((await again.get(dracula)).synced, "[00:01.00]hi", "and after a restart, from the file");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("LRCLIB: search when there's no exact match, preferring synced lyrics of the right length", async () => {
  const { f, calls } = fakeFetch({
    "/api/get": { status: 404 },
    "/api/search": { status: 200, body: [{ trackName: "Dracula", artistName: "Tame Impala", plainLyrics: "plain only", duration: 214 }, { trackName: "Dracula", artistName: "Tame Impala", syncedLyrics: "[00:01.00]wrong length", duration: 100 }, { trackName: "Dracula", artistName: "Tame Impala", syncedLyrics: "[00:01.00]right", duration: 213 }] },
  });
  const got = await new LyricsSource(undefined, f).get(dracula);
  assert.equal(got.synced, "[00:01.00]right");
  assert.equal(calls.length, 2);
});

test("LRCLIB: a search result counts only within 3 s of the track's length; otherwise the exact plain match, or none", async () => {
  const offLength = [{ trackName: "Dracula", artistName: "Tame Impala", syncedLyrics: "[00:01.00]another recording", duration: 210 }, { trackName: "Dracula", artistName: "Tame Impala", syncedLyrics: "[00:01.00]no length" }, { trackName: "Dracula", artistName: "Tame Impala", syncedLyrics: "[00:01.00]live", duration: 260 }];
  // the exact match has only plain lyrics, and every synced search result is another length
  const plainExact = fakeFetch({ "/api/get": { status: 200, body: { trackName: "Dracula", artistName: "Tame Impala", plainLyrics: "the exact words", syncedLyrics: null, duration: 214 } }, "/api/search": { status: 200, body: offLength } });
  const got = await new LyricsSource(undefined, plainExact.f).get(dracula);
  assert.deepEqual([got.synced, got.plain], [null, "the exact words"], "the exact plain match, not another recording's timings");
  assert.equal(lyricsBlock(dracula, got).synced, false);

  // nothing exact and nothing the right length: no lyrics, so the panel says "No synced lyrics"
  const nothing = fakeFetch({ "/api/get": { status: 404 }, "/api/search": { status: 200, body: [...offLength, { trackName: "Dracula", artistName: "Tame Impala", plainLyrics: "plain, wrong length", duration: 100 }] } });
  const none = await new LyricsSource(undefined, nothing.f).get(dracula);
  assert.deepEqual([none.found, none.synced, none.plain], [false, null, null]);
  assert.equal(lyricsBlock(dracula, none).note, "No synced lyrics");

  // the edge of the tolerance counts, just past it doesn't
  const edge = fakeFetch({ "/api/get": { status: 404 }, "/api/search": { status: 200, body: [{ trackName: "Dracula", artistName: "Tame Impala", syncedLyrics: "[00:01.00]past", duration: 217.001 }, { trackName: "Dracula", artistName: "Tame Impala", syncedLyrics: "[00:01.00]edge", duration: 211 }] } });
  assert.equal((await new LyricsSource(undefined, edge.f).get(dracula)).synced, "[00:01.00]edge");

  // a track whose length isn't known can't be matched by search at all
  const unknown = fakeFetch({ "/api/get": { status: 404 }, "/api/search": { status: 200, body: [{ trackName: "Dracula", artistName: "Tame Impala", syncedLyrics: "[00:01.00]x", duration: 214 }] } });
  assert.equal((await new LyricsSource(undefined, unknown.f).get({ ...dracula, durationMs: 0 })).found, false);
});

test("LRCLIB: a search result of the right length but another song or artist doesn't count", async () => {
  const other = fakeFetch({ "/api/get": { status: 404 }, "/api/search": { status: 200, body: [{ trackName: "Someone Else's Song", artistName: "Another Band", syncedLyrics: "[00:01.00]wrong song", duration: 214 }, { trackName: "Dracula", artistName: "Another Band", syncedLyrics: "[00:01.00]wrong artist", duration: 214 }] } });
  assert.equal((await new LyricsSource(undefined, other.f).get(dracula)).found, false);
  const decorated = fakeFetch({ "/api/get": { status: 404 }, "/api/search": { status: 200, body: [{ trackName: "Dracula (Remastered)", artistName: "Tame Impala", syncedLyrics: "[00:01.00]same song", duration: 214 }] } });
  assert.equal((await new LyricsSource(undefined, decorated.f).get(dracula)).synced, "[00:01.00]same song");
});

test("LRCLIB: not found, instrumental, and a failure that's retried rather than remembered", async () => {
  const none = fakeFetch({ "/api/get": { status: 404 }, "/api/search": { status: 200, body: [] } });
  assert.deepEqual({ ...(await new LyricsSource(undefined, none.f).get(dracula)), at: 0 }, { synced: null, plain: null, instrumental: false, found: false, at: 0 });
  const inst = fakeFetch({ "/api/get": { status: 200, body: { instrumental: true, syncedLyrics: null, plainLyrics: null } } });
  const got = await new LyricsSource(undefined, inst.f).get(dracula);
  assert.equal(got.instrumental, true);
  assert.equal(inst.calls.length, 1, "instrumental needs no search");
  let now = 0;
  const down = fakeFetch({ "/api/get": { status: 503 } });
  const src = new LyricsSource(undefined, down.f, () => now);
  assert.match((await src.get(dracula)).error ?? "", /503/);
  await src.get(dracula);
  assert.equal(down.calls.length, 1, "not hammered");
  now = 3 * 60_000;
  await src.get(dracula);
  assert.equal(down.calls.length, 2, "tried again a few minutes later");
});

test("LRCLIB: a failure backs off 10, 30, then 60 s, apart from final answers, and isn't saved; not found is final", async () => {
  let now = 0;
  let up = false;
  let calls = 0;
  const f = async (url: string) => {
    calls++;
    if (!up) return new Response("", { status: 502 });
    return new URL(url).pathname === "/api/get" ? new Response("", { status: 404 }) : new Response("[]", { status: 200 });
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyrics-"));
  const file = path.join(dir, "c.json");
  const src = new LyricsSource(file, f, () => now);
  const first = await src.get(dracula);
  assert.equal(first.retryAt, 10_000);
  for (const [at, expectCalls, retryAt] of [[9_999, 1, 10_000], [10_000, 2, 40_000], [39_999, 2, 40_000], [40_000, 3, 100_000], [100_000, 4, 160_000]] as const) {
    now = at;
    const r = await src.get(dracula);
    assert.equal(calls, expectCalls, `at ${at}`);
    assert.equal(r.retryAt, retryAt, `at ${at}`);
    assert.ok(r.error);
  }
  assert.equal(fs.existsSync(file), false, "a failure is never written to the file");
  up = true;
  now = 160_000;
  const none = await src.get(dracula);
  assert.deepEqual([none.found, none.error, none.retryAt], [false, undefined, undefined], "LRCLIB answered: none");
  const after = calls;
  now = 1e12;
  await src.get(dracula);
  assert.equal(calls, after, "not found is final, even much later");
  await new LyricsSource(file, f, () => now).get(dracula);
  assert.equal(calls, after, "and kept in the file");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the block: synced lines with estimated words, short plain lyrics, instrumental, none", () => {
  const s = { name: "Dracula", artists: ["Tame Impala"], durationMs: 214_000 };
  const base = (l: Partial<Lyrics>): Lyrics => ({ synced: null, plain: null, instrumental: false, found: true, at: 0, ...l });
  const anchor = { progressMs: 0, atEpochMs: 0, playing: true };
  const synced = lyricsBlock(s, base({ synced: "[00:01.00]one two\n[00:03.00]three" }));
  assert.equal(synced.synced, true);
  assert.deepEqual(synced.lines.map((l) => l.w?.length), [2, 1]);
  assert.ok(UiBlock.safeParse({ ...synced, anchor }).success, "the protocol accepts it");
  const plain = lyricsBlock(s, base({ plain: "a\nb\n\n" }));
  assert.deepEqual([plain.synced, plain.lines.map((l) => l.text), plain.note], [false, ["a", "b"], "No synced lyrics"]);
  assert.deepEqual(lyricsBlock(s, base({ plain: Array(40).fill("x").join("\n") })).lines, [], "long plain lyrics aren't shown");
  assert.equal(lyricsBlock(s, base({ instrumental: true })).note, "Instrumental");
  assert.equal(lyricsBlock(s, base({ found: false, error: "down" })).note, "Couldn't reach the lyrics service");
  for (const b of [plain, lyricsBlock(s, base({ instrumental: true }))]) assert.ok(UiBlock.safeParse({ ...b, anchor }).success);
});

// ── the poller ──

class FakeClock implements KaraokeClock {
  t = 1_000_000;
  timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private n = 0;
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.n;
    this.timers.push({ at: this.t + ms, fn, id });
    return id;
  };
  clearTimeout = (h: unknown) => {
    this.timers = this.timers.filter((x) => x.id !== h);
  };
  /** The next timer's delay, without running it. */
  get nextIn() {
    return this.timers.length ? Math.min(...this.timers.map((x) => x.at)) - this.t : undefined;
  }
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
      for (let i = 0; i < 5; i++) await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    }
    this.t = end;
  }
}

function rig(states: () => PlayerState | null) {
  const clock = new FakeClock();
  const shown: Array<{ id: string; title: string; block: any; at: number }> = [];
  const closed: string[] = [];
  const lookups: string[] = [];
  const stops: string[] = [];
  let reads = 0;
  const k = new Karaoke({
    clock,
    player: async () => {
      reads++;
      const s = states();
      return s && { ...s, at: clock.now() };
    },
    lyrics: async (q) => {
      lookups.push(q.trackId);
      return { synced: "[00:01.00]one two\n[00:05.00]three", plain: null, instrumental: false, found: true, at: 0 };
    },
    show: (id, title, blocks) => shown.push({ id, title, block: blocks[0], at: clock.now() }),
    close: (id) => closed.push(id),
    stopped: (why) => stops.push(why),
  });
  return { k, clock, shown, closed, lookups, stops, reads: () => reads };
}

test("the poller sends a panel on start, then only on a seek, a pause or a track change, or every 15 s for drift", async () => {
  let state: PlayerState | null = { trackId: "a", name: "Dracula", artists: ["Tame Impala"], durationMs: 214_000, progressMs: 10_000, playing: true, at: 0 };
  let startedAt = 0;
  const r = rig(() => state && { ...state, progressMs: state.playing ? state.progressMs + (r.clock.now() - startedAt) : state.progressMs });
  startedAt = r.clock.now();
  const out = await r.k.start();
  assert.equal(out.on, true);
  assert.equal(r.shown.length, 1);
  assert.equal(r.shown[0].id, KARAOKE_PANEL);
  assert.equal(r.shown[0].title, "♪ Dracula · Tame Impala");
  assert.equal(r.shown[0].block.type, "lyrics");
  assert.deepEqual(r.shown[0].block.anchor, { progressMs: 10_000, atEpochMs: r.clock.now(), playing: true });
  assert.equal(r.clock.nextIn, POLL_MS);

  await r.clock.advance(POLL_MS * 3);
  assert.equal(r.shown.length, 1, "playing on as expected: nothing sent");
  assert.ok(POLL_MS * 4 >= DRIFT_MS);
  await r.clock.advance(POLL_MS);
  assert.equal(r.shown.length, 2, "a drift correction after 15 s");

  // a seek forward
  state = { ...state!, progressMs: state!.progressMs + 30_000 };
  await r.clock.advance(POLL_MS);
  assert.equal(r.shown.length, 3);
  assert.equal(r.lookups.length, 1, "the same track's lyrics aren't fetched again");

  // a pause
  const pausedAt = state!.progressMs + (r.clock.now() - startedAt);
  state = { ...state!, progressMs: pausedAt, playing: false };
  await r.clock.advance(POLL_MS);
  assert.equal(r.shown.length, 4);
  assert.equal(r.shown[3].block.anchor.playing, false);
  assert.equal(r.clock.nextIn, PAUSED_POLL_MS, "backs off while paused");
  await r.clock.advance(PAUSED_POLL_MS * 3);
  assert.equal(r.shown.length, 4, "nothing sent while it stays paused, not even for drift");

  // a new track, playing
  startedAt = r.clock.now();
  state = { trackId: "b", name: "Other", artists: [], durationMs: 100_000, progressMs: 0, playing: true, at: 0 };
  await r.clock.advance(PAUSED_POLL_MS);
  assert.equal(r.shown.length, 5);
  assert.equal(r.shown[4].title, "♪ Other");
  assert.deepEqual(r.lookups, ["a", "b"]);
  assert.equal(r.clock.nextIn, POLL_MS);

  assert.deepEqual(r.k.stop(), { on: false });
  assert.deepEqual(r.closed, [KARAOKE_PANEL], "off closes the panel");
  assert.equal(r.clock.timers.length, 0, "and stops polling");
  const reads = r.reads();
  await r.clock.advance(60_000);
  assert.equal(r.reads(), reads);
  assert.deepEqual(r.stops, [], "turned off by the tool, not by itself");
});

test("lines only is off by default, on when asked, and asking again switches the panel at once", async () => {
  const state: PlayerState = { trackId: "a", name: "A", artists: [], durationMs: 214_000, progressMs: 1_000, playing: false, at: 0 };
  const r = rig(() => state);
  const first = await r.k.start();
  assert.equal(first.linesOnly, false);
  assert.equal(r.shown.length, 1);
  assert.equal(r.shown[0].block.linesOnly, undefined, "the full view by default");
  assert.ok(r.shown[0].block.lines.every((l: { w?: number[] }) => Array.isArray(l.w)), "with its estimated word times");
  assert.ok(UiBlock.safeParse({ ...r.shown[0].block }).success);

  const calm = await r.k.start({ linesOnly: true });
  assert.equal(calm.linesOnly, true);
  assert.equal(r.shown.length, 2, "switched at once, though playback didn't change");
  assert.equal(r.shown[1].block.linesOnly, true);
  assert.ok(UiBlock.safeParse({ ...r.shown[1].block }).success, "the protocol accepts it");
  assert.equal(r.lookups.length, 1, "the same lyrics, not looked up again");

  await r.k.start({ linesOnly: true });
  assert.equal(r.shown.length, 2, "asking for the same view again sends nothing");
  await r.k.start();
  assert.equal(r.shown.length, 3);
  assert.equal(r.shown[2].block.linesOnly, undefined, "back to the full view");
  r.k.stop();
});

test("the poller backs off with nothing playing and stops by itself after 10 minutes paused or idle", async () => {
  let state: PlayerState | null = null;
  const r = rig(() => state);
  await r.k.start();
  assert.equal(r.shown[0].block.note, "Nothing playing on Spotify");
  assert.equal(r.clock.nextIn, IDLE_POLL_MS);
  await r.clock.advance(IDLE_STOP_MS - IDLE_POLL_MS * 2);
  assert.equal(r.k.running, true);
  assert.equal(r.shown.length, 1, "the nothing-playing panel isn't sent again");
  // music comes back: the idle count starts over
  state = { trackId: "a", name: "A", artists: ["B"], durationMs: 60_000, progressMs: 0, playing: false, at: 0 };
  await r.clock.advance(IDLE_POLL_MS);
  assert.equal(r.k.running, true, "paused, but not yet 10 minutes idle");
  state = { ...state, playing: true };
  await r.clock.advance(PAUSED_POLL_MS);
  assert.equal(r.k.running, true);
  state = { ...state, playing: false };
  await r.clock.advance(IDLE_STOP_MS - 30_000);
  assert.equal(r.k.running, true, "the clock restarted when it played");
  await r.clock.advance(60_000);
  assert.equal(r.k.running, false, "10 minutes paused: off");
  assert.deepEqual(r.closed, [KARAOKE_PANEL]);
  assert.equal(r.stops.length, 1);
  assert.equal(r.clock.timers.length, 0);
});

test("starting says Spotify's own error and stays off; a failure while on is waited out", async () => {
  const clock = new FakeClock();
  let fail: Error | null = new Error("Spotify isn't connected.");
  const k = new Karaoke({
    clock,
    player: async () => {
      if (fail) throw fail;
      return null;
    },
    lyrics: async () => ({ synced: null, plain: null, instrumental: false, found: false, at: 0 }),
    show: () => {},
    close: () => {},
  });
  await assert.rejects(k.start(), /isn't connected/);
  assert.equal(k.running, false);
  assert.equal(clock.timers.length, 0);
  fail = null;
  await k.start();
  fail = new Error("rate limited");
  await clock.advance(IDLE_POLL_MS);
  assert.equal(k.running, true);
  assert.ok((clock.nextIn ?? 0) > POLL_MS, "backs off after an error");
});

/** A promise the test answers when it chooses. */
function gate<T>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => (open = r));
  return { p, open };
}
const settle = () => new Promise((r) => setImmediate(r));

test("turning karaoke off while start waits on Spotify: the stale start doesn't reopen the panel or poll", async () => {
  const clock = new FakeClock();
  const reads: Array<ReturnType<typeof gate<PlayerState | null>>> = [];
  const shown: string[] = [];
  const closed: string[] = [];
  const k = new Karaoke({
    clock,
    player: () => {
      const g = gate<PlayerState | null>();
      reads.push(g);
      return g.p;
    },
    lyrics: async () => ({ synced: "[00:01.00]hi", plain: null, instrumental: false, found: true, at: 0 }),
    show: (_id, title) => shown.push(title),
    close: (id) => closed.push(id),
  });
  const starting = k.start();
  assert.equal(k.running, true, "on while it waits");
  k.stop();
  reads[0].open({ trackId: "a", name: "A", artists: [], durationMs: 60_000, progressMs: 0, playing: true, at: clock.now() });
  const out = await starting;
  assert.equal(out.on, false, "the tool's answer says it's off");
  assert.equal(k.running, false);
  assert.deepEqual(shown, [], "no panel reopened");
  assert.deepEqual(closed, [KARAOKE_PANEL]);
  assert.equal(clock.timers.length, 0, "no poll scheduled");
  await clock.advance(60_000);
  assert.equal(reads.length, 1, "and Spotify isn't read again");

  // a newer start supersedes an older one still waiting: only the newer one's result shows
  const older = k.start();
  const newer = k.start();
  reads[2].open({ trackId: "new", name: "New", artists: [], durationMs: 60_000, progressMs: 0, playing: true, at: clock.now() });
  await newer;
  reads[1].open({ trackId: "old", name: "Old", artists: [], durationMs: 60_000, progressMs: 0, playing: true, at: clock.now() });
  assert.equal((await older).on, true, "still on, by the newer start");
  assert.deepEqual(shown, ["♪ New"], "the older start's track never shows");
  assert.equal(clock.timers.length, 1, "one poll, the newer session's");
  k.stop();
});

test("turning karaoke off while a lookup or a poll is in flight drops their results", async () => {
  const clock = new FakeClock();
  const lookups: Array<ReturnType<typeof gate<Lyrics>>> = [];
  let pending: ReturnType<typeof gate<PlayerState | null>> | undefined;
  const shown: string[] = [];
  let n = 0;
  const playing = (): PlayerState => ({ trackId: `t${n++}`, name: "A", artists: [], durationMs: 60_000, progressMs: 0, playing: true, at: clock.now() });
  const k = new Karaoke({
    clock,
    player: async () => (pending ? pending.p : playing()),
    lyrics: () => {
      const g = gate<Lyrics>();
      lookups.push(g);
      return g.p;
    },
    show: (id) => shown.push(id),
    close: () => {},
  });
  const starting = k.start();
  await settle();
  assert.equal(lookups.length, 1);
  k.stop();
  lookups[0].open({ synced: "[00:01.00]hi", plain: null, instrumental: false, found: true, at: 0 });
  assert.equal((await starting).on, false);
  assert.deepEqual(shown, [], "the lookup's answer came after off: dropped");
  assert.equal(clock.timers.length, 0);

  // a poll in flight when it's turned off
  const again = k.start();
  await settle();
  lookups[1].open({ synced: "[00:01.00]hi", plain: null, instrumental: false, found: true, at: 0 });
  await again;
  assert.equal(shown.length, 1);
  pending = gate<PlayerState | null>();
  await clock.advance(POLL_MS);
  k.stop();
  pending.open({ ...playing(), trackId: "other" });
  await settle();
  assert.equal(lookups.length, 2, "no lookup for the stale poll's track");
  assert.equal(shown.length, 1);
  assert.equal(clock.timers.length, 0);
});

test("a pause or a seek on the poll whose lyrics retry fails still goes out, with the failure kept for the next retry", async () => {
  const clock = new FakeClock();
  let state: PlayerState = { trackId: "a", name: "A", artists: [], durationMs: 200_000, progressMs: 0, playing: true, at: 0 };
  const startedAt = clock.now();
  let lookups = 0;
  const shown: Array<Record<string, any>> = [];
  const k = new Karaoke({
    clock,
    player: async () => ({ ...state, progressMs: state.playing ? state.progressMs + (clock.now() - startedAt) : state.progressMs, at: clock.now() }),
    // LRCLIB is down throughout: each lookup fails and asks again 10 s on
    lyrics: async () => {
      lookups++;
      return { synced: null, plain: null, instrumental: false, found: false, error: "LRCLIB answered 503", retryAt: clock.now() + 10_000, at: clock.now() };
    },
    show: (_id, _t, blocks) => shown.push(blocks[0] as Record<string, any>),
    close: () => {},
  });
  await k.start();
  assert.equal(shown.length, 1);
  await clock.advance(8_000);
  assert.equal(lookups, 1);
  // paused just before the retry is due: that poll retries, fails, and must still send the pause
  state = { ...state, progressMs: 11_000, playing: false };
  await clock.advance(4_000);
  assert.equal(lookups, 2, "the retry ran on this poll");
  assert.equal(shown.length, 2, "and the pause went out anyway");
  assert.deepEqual(shown[1].anchor, { progressMs: 11_000, atEpochMs: clock.now(), playing: false });
  assert.equal(shown[1].note, "Couldn't reach the lyrics service", "the panel keeps its note");

  // a seek on a later retry's poll goes out too
  state = { ...state, progressMs: 90_000 };
  await clock.advance(10_000);
  assert.equal(lookups, 3);
  assert.equal(shown.length, 3);
  assert.equal(shown[2].anchor.progressMs, 90_000, "the seek, despite the failed retry");
  await clock.advance(10_000);
  assert.equal(lookups, 4, "and it keeps retrying after that");
  k.stop();
});

test("a failed lookup is retried during the same track, and the lyrics appear once LRCLIB answers", async () => {
  const clock = new FakeClock();
  const state: PlayerState = { trackId: "a", name: "A", artists: ["B"], durationMs: 200_000, progressMs: 0, playing: true, at: 0 };
  const startedAt = clock.now();
  let up = false;
  let calls = 0;
  const src = new LyricsSource(
    undefined,
    async (url: string) => {
      calls++;
      if (!up) return new Response("", { status: 503 });
      return new URL(url).pathname === "/api/get" ? new Response(JSON.stringify({ syncedLyrics: "[00:01.00]one two" }), { status: 200 }) : new Response("[]");
    },
    clock.now,
  );
  const shown: Array<Record<string, any>> = [];
  const k = new Karaoke({
    clock,
    player: async () => ({ ...state, progressMs: clock.now() - startedAt, at: clock.now() }),
    lyrics: (q) => src.get(q),
    show: (_id, _t, blocks) => shown.push(blocks[0] as Record<string, any>),
    close: () => {},
  });
  await k.start();
  assert.equal(shown[0].note, "Couldn't reach the lyrics service");
  assert.equal(calls, 1);
  await clock.advance(9_000);
  assert.equal(calls, 1, "not before 10 s");
  await clock.advance(4_000);
  assert.equal(calls, 2, "tried again after 10 s, on the same track");
  await clock.advance(25_000);
  assert.equal(calls, 2, "then waits 30 s");
  await clock.advance(8_000);
  assert.equal(calls, 3);
  up = true;
  await clock.advance(64_000);
  assert.equal(calls, 4, "then 60 s");
  const last = shown[shown.length - 1];
  assert.equal(last.synced, true, "the lyrics are on the panel now");
  assert.equal(last.lines[0].text, "one two");
  await clock.advance(120_000);
  assert.equal(calls, 4, "found: never looked up again");
  k.stop();
});

// ── timing ──

test("the anchor: a reading is true at the request's midpoint, so its latency counts neither way", () => {
  assert.equal(requestMidpoint(1_000_000, 1_000_400), 1_000_200, "a 400 ms round trip: 200 ms each way");
  assert.equal(requestMidpoint(1_000_000, 1_000_000), 1_000_000);
  assert.equal(requestMidpoint(1_000_000, 999_000), 1_000_000, "a clock stepped back mid-request doesn't move it before the request");
  // Spotify read 30 000 ms into the song, sent at 1 000 000 and answered at 1 000 400: at 1 000 700 it's 30 500 in
  const anchor = { progressMs: 30_000, atEpochMs: requestMidpoint(1_000_000, 1_000_400), playing: true };
  assert.equal(positionAt(anchor, 1_000_700), 30_500);
});

test("the poller corrects drift over 300 ms at the next poll, and leaves drift under it alone", async () => {
  let skew = 0;
  const state: PlayerState = { trackId: "a", name: "Dracula", artists: ["Tame Impala"], durationMs: 214_000, progressMs: 10_000, playing: true, at: 0 };
  let startedAt = 0;
  const r = rig(() => ({ ...state, progressMs: state.progressMs + (r.clock.now() - startedAt) + skew }));
  startedAt = r.clock.now();
  await r.k.start();
  assert.equal(r.shown.length, 1);
  skew = DRIFT_TOLERANCE_MS - 50;
  await r.clock.advance(POLL_MS * 2);
  assert.equal(r.shown.length, 1, "250 ms off: within the tolerance, nothing sent");
  skew = DRIFT_TOLERANCE_MS + 100;
  await r.clock.advance(POLL_MS);
  assert.equal(r.shown.length, 2, "400 ms off: a corrected anchor at once");
  const a = r.shown[1].block.anchor;
  assert.equal(a.progressMs - (a.atEpochMs - startedAt), 10_000 + skew, "the new anchor is Spotify's reading");
  await r.clock.advance(POLL_MS);
  assert.equal(r.shown.length, 2, "and once corrected, it holds");
  r.k.stop();
});

test("a nudge moves the playing song's lyrics earlier or later in 250 ms steps, kept per track in the cache", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyrics-"));
  const file = path.join(dir, "lyrics-cache.json");
  const { f } = fakeFetch({ "/api/get": { status: 200, body: { syncedLyrics: "[00:01.00]one two\n[00:05.00]three", instrumental: false } } });
  const src = new LyricsSource(file, f);
  const clock = new FakeClock();
  const shown: any[] = [];
  const state: PlayerState = { trackId: "t1", name: "Dracula", artists: ["Tame Impala"], durationMs: 214_000, progressMs: 0, playing: true, at: 0 };
  const k = new Karaoke({
    clock,
    player: async () => ({ ...state, at: clock.now() }),
    lyrics: (q) => src.get(q),
    nudge: (id, by, reset) => src.nudge(id, by, reset),
    show: (_id, _t, blocks) => shown.push(blocks[0]),
    close: () => {},
  });
  assert.throws(() => k.nudge(250), /nothing to move/, "not on: nothing to nudge");
  await k.start();
  assert.deepEqual(shown[0].lines.map((l: any) => l.t), [1000, 5000]);
  assert.deepEqual(k.nudge(2 * 250), { offsetMs: 500, track: "Dracula" });
  assert.equal(shown.length, 2, "sent again at once");
  assert.deepEqual(shown[1].lines.map((l: any) => l.t), [500, 4500], "earlier: every time comes forward");
  assert.equal(shown[1].lines[0].w[0], 500);
  assert.ok(shown[1].lines[0].e < shown[0].lines[0].e);
  assert.deepEqual(shown[1].anchor, shown[0].anchor, "the anchor is Spotify's, untouched");
  assert.equal(k.nudge(-3 * 250).offsetMs, -250, "later");
  assert.deepEqual(shown[2].lines.map((l: any) => l.t), [1250, 5250]);
  k.stop();
  // a restart, and the track comes up again: the nudge is still there
  const again = new LyricsSource(file, f);
  assert.equal((await again.get({ trackId: "t1", name: "Dracula", artists: ["Tame Impala"] })).offsetMs, -250);
  assert.equal(again.nudge("t1", 0, true), 0, "reset");
  assert.equal((await new LyricsSource(file, f).get({ trackId: "t1", name: "Dracula", artists: ["Tame Impala"] })).offsetMs, undefined);
  assert.equal(again.nudge("t1", 60_000), NUDGE_MAX_MS, "bounded");
  assert.equal(again.nudge("unknown", 250), undefined, "a track not cached can't be nudged");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("LRCLIB: of several synced versions in a search, the one the others agree with, not an outlier listed first", async () => {
  const lrc = (shift: number) => Array.from({ length: 8 }, (_, i) => `[00:${String(10 + i * 2 + shift).padStart(2, "0")}.00]line number ${i}`).join("\n");
  assert.equal(lrcOffset(lrc(0), lrc(3)), 3000);
  const versions = [{ id: "off", syncedLyrics: lrc(6) }, { id: "a", syncedLyrics: lrc(0) }, { id: "b", syncedLyrics: lrc(1) }, { id: "c", syncedLyrics: lrc(0) }];
  assert.equal(consensus(versions)?.id, "a");
  const { f } = fakeFetch({ "/api/get": { status: 404 }, "/api/search": { status: 200, body: versions.map((v) => ({ trackName: "Dracula", artistName: "Tame Impala", duration: 214, syncedLyrics: v.syncedLyrics })) } });
  assert.equal((await new LyricsSource(undefined, f).get(dracula)).synced, lrc(0));
});
