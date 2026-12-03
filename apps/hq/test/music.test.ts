// The `music` tool (music.ts): one call that picks the route, checks the real player afterwards, and reports only what it saw.
// Nothing real is contacted: the phone and the Jellyfin server are one simulated player behind fake ports, with a fake clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JellyfinError, NO_KEY, NO_SESSION } from "../src/jellyfin.ts";
import { INTEGRATION_TOOLS, TOOLS, createToolRunner, turnCause } from "../src/garth-tools.ts";
import { MUSIC_ACTIONS, MUSIC_TIMING, Music, WAKE_LIMIT, WAKE_WINDOW_MS, useMusic, type Now, type MusicPorts, type PhoneCmd } from "../src/music.ts";

const SONGS = [
  { title: "Dracula", artist: "Tame Impala" },
  { title: "Immortals", artist: "Fall Out Boy" },
  { title: "Dog Days Are Over", artist: "Florence + The Machine" },
  { title: "Stand by Me", artist: "Ben E. King" },
  { title: "Take On Me", artist: "a-ha" },
];

interface Knobs {
  /** the phone's reader reports, and holds its command stream */
  phoneUp?: boolean;
  phoneObeys?: boolean;
  /** the server has a session for the app */
  serverUp?: boolean;
  serverObeys?: boolean;
  /** a song started by the server loads paused at 2 s */
  stallsOnLoad?: boolean;
  /** an ignored resume leaves it stalled for good */
  resumeWorks?: boolean;
  startPaused?: boolean;
  nothingLoaded?: boolean;
  /** a single song with no queue */
  noQueue?: boolean;
  serverFault?: string;
  last?: boolean;
  libraryExtras?: Array<{ title: string; artist: string }>;
  /** the phone's app lists setShuffle (a car app that can send it) */
  canShuffle?: boolean;
  /** the app takes the shuffle: its next song is then not the one due in order */
  shuffleWorks?: boolean;
  /** the car app reads the app's shuffle mode and reports it (after 0.1.20) */
  reportsShuffle?: boolean;
  /** the name the running queue is identified as (default Car Songs) */
  running?: string;
  /** the running queue holds exactly the songs of the playlist asked for */
  queueIs?: boolean;
  /** what the phone says about waking Jellyfin; left out, the port is absent (as before the wake existed) */
  wake?: "yes" | "old app" | "not connected";
  /** the wake brings the app's media session up (else the phone refuses after its wait) */
  wakeWorks?: boolean;
  /** the woken app also makes a server session (its WebView ran) */
  serverAfterWake?: boolean;
  /** the phone can start a playlist from the app's browse tree, and the app obeys it */
  phoneStarts?: boolean;
  /** the woken app takes shuffle mode with a start */
  startShuffleWorks?: boolean;
  /** his last Jellyfin song, from last-jellyfin.ts */
  lastSong?: string;
  /** HQ is on a call with him */
  call?: boolean;
}

function world(k: Knobs = {}) {
  const o = { phoneUp: true, phoneObeys: true, serverUp: true, serverObeys: true, resumeWorks: true, ...k };
  let clock = 1_000_000;
  const p = {
    queue: k.noQueue ? [SONGS[1]!] : [...SONGS],
    index: k.noQueue ? 0 : 1,
    state: (k.startPaused ? "paused" : "playing") as Now["state"],
    pos: 61_000,
    loaded: !k.nothingLoaded,
    ids: 0,
    shuffle: false,
  };
  const sent: string[] = [];
  const view = (source: "phone" | "server"): Now | undefined => {
    if (!p.loaded) return undefined;
    const s = p.queue[p.index]!;
    return {
      source,
      state: p.state,
      title: s.title,
      artist: s.artist,
      positionMs: p.pos,
      durationMs: 180_000,
      ...(p.queue.length > 1 ? { index: p.index, total: p.queue.length } : {}),
      key: `${p.index}|${s.title}`,
      ...(source === "phone" ? { queue: p.queue.map((q, i) => ({ id: 100 + i, title: q.title, sub: q.artist })), queueOffset: 0, can: ["play", "pause", "next", ...(k.canShuffle ? ["setShuffle"] : [])], ...(k.reportsShuffle ? { shuffle: p.shuffle } : {}) } : {}),
    };
  };
  const apply = (c: string | { skipTo: number } | { shuffle: boolean }) => {
    if (c === "pause") p.state = "paused";
    else if (c === "play" || c === "resume") p.state = "playing";
    else if (typeof c === "object" && "shuffle" in c) p.shuffle = c.shuffle && !!k.shuffleWorks;
    // shuffled, the next song is three on (never the one due in order)
    else if (c === "next") (p.index = (p.index + (p.shuffle ? 3 : 1)) % p.queue.length), (p.pos = 0);
    else if (c === "previous") p.index > 0 && ((p.index -= 1), (p.pos = 0));
    else if (typeof c === "object" && "skipTo" in c) (p.index = c.skipTo - 100), (p.pos = 0);
  };
  const load = (queue: typeof SONGS, index: number) => {
    p.queue = queue;
    p.index = index;
    p.loaded = true;
    p.pos = o.stallsOnLoad ? 2000 : 0;
    p.state = o.stallsOnLoad ? "paused" : "playing";
  };
  // the end-of-song checks, held until a test runs them
  const later: Array<{ ms: number; f: () => void }> = [];
  const ports: MusicPorts = {
    later: (ms, f) => void later.push({ ms, f }),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    phone: () => (o.phoneUp ? view("phone") : undefined),
    phoneLinked: () => o.phoneUp,
    phoneSend: async (c: PhoneCmd) => {
      sent.push(`phone:${typeof c === "string" ? c : "skipTo" in c ? `skipTo ${c.skipTo}` : `shuffle ${c.shuffle}`}`);
      if (!o.phoneUp) throw new JellyfinError("the phone isn't connected to HQ");
      if (o.phoneObeys && !(o.stallsOnLoad && c === "play" && !o.resumeWorks)) apply(c);
    },
    configured: () => true,
    server: async () => {
      if (k.serverFault) throw new JellyfinError(k.serverFault);
      return o.serverUp ? view("server") : undefined;
    },
    serverControl: async (a) => {
      sent.push(`server:${a}`);
      if (!o.serverUp) throw new JellyfinError(NO_SESSION);
      if (o.serverObeys && !(o.stallsOnLoad && a === "resume" && !o.resumeWorks)) apply(a);
    },
    serverJump: async (song) => {
      sent.push(`server:jump ${song}`);
      if (!o.serverUp) throw new JellyfinError(NO_SESSION);
      if (!p.loaded || p.queue.length < 2) throw new JellyfinError("There's no running playlist to jump in: use jellyfin_play to start something");
      const at = p.queue.findIndex((q) => q.title.toLowerCase() === song.toLowerCase());
      if (at < 0) throw new JellyfinError(`"${song}" isn't in the running playlist`);
      if (o.serverObeys) (p.index = at), (p.pos = 0), (p.state = "playing");
    },
    serverPlaylist: async ({ playlist, startSong, shuffle }) => {
      sent.push(`server:playlist ${playlist}${startSong ? ` from ${startSong}` : ""}${shuffle ? " shuffled" : ""}`);
      if (!o.serverUp) throw new JellyfinError(NO_SESSION);
      const at = startSong ? SONGS.findIndex((q) => q.title.toLowerCase() === startSong.toLowerCase()) : 0;
      if (startSong && at < 0) throw new JellyfinError(`"${startSong}" isn't in the running playlist`);
      if (o.serverObeys) load(shuffle ? [SONGS[3]!, SONGS[0]!, SONGS[4]!, SONGS[1]!, SONGS[2]!] : [...SONGS], at);
    },
    serverResumeLast: async () => {
      sent.push("server:resume-last");
      if (!o.serverUp) throw new JellyfinError(NO_SESSION);
      if (!k.last) return false;
      if (o.serverObeys) load([...SONGS], 3);
      return true;
    },
    serverPlaySong: async (song) => {
      sent.push(`server:library ${song}`);
      if (!o.serverUp) throw new JellyfinError(NO_SESSION);
      const hit = (k.libraryExtras ?? []).find((x) => x.title.toLowerCase() === song.toLowerCase());
      if (!hit) throw new JellyfinError(`Nothing in Jellyfin matches "${song}"`);
      if (o.serverObeys) load([hit], 0);
    },
    playlistName: async () => k.running ?? "Car Songs",
    queueIs: async () => !!k.queueIs,
    random: () => 0.99,
    ...(k.wake
      ? {
          wakeSupport: () => k.wake!,
          phoneWake: async () => {
            sent.push("phone:wake");
            clock += 4000; // the phone binds the app's service and waits for its session
            if (!k.wakeWorks) throw new JellyfinError("The Jellyfin app didn't start in the background: its media service didn't answer in 15 s");
            if (k.serverAfterWake) o.serverUp = true;
            return "The Jellyfin app started in the background: its media service answered";
          },
          canPhoneStart: () => k.wake === "yes",
          phoneStart: async ({ playlist, song, shuffle, orFirst }: { playlist: string; song?: string; shuffle?: boolean; orFirst?: boolean }) => {
            sent.push(`phone:start ${playlist}${song ? ` at ${song}` : ""}${shuffle ? " shuffled" : ""}${orFirst ? " or first" : ""}`);
            clock += 1500;
            if (!k.phoneStarts) throw new JellyfinError("The Jellyfin app wouldn't list its library (is it signed in?)");
            if (playlist !== "Car Songs") throw new JellyfinError(`No playlist called ${playlist} in The Jellyfin app`);
            let at = song ? SONGS.findIndex((q) => song.toLowerCase().startsWith(q.title.toLowerCase())) : 0;
            if (at < 0 && !orFirst && !shuffle) throw new JellyfinError(`${song} isn't in Car Songs`);
            if (shuffle) (at = SONGS.length - 1), (p.shuffle = !!k.startShuffleWorks);
            load([...SONGS], Math.max(0, at));
            return `Started Car Songs at ${SONGS[Math.max(0, at)]!.title}`;
          },
        }
      : {}),
    lastSong: () => k.lastSong,
    callActive: () => !!k.call,
  };
  return { m: new Music(ports), p, sent, later, elapsed: () => clock - 1_000_000, o, advance: (ms: number) => void (clock += ms) };
}

// ── what it reports, and when it waits ──

test("pause by the phone: sent once, checked in the real state, and no second route is used", async () => {
  const w = world();
  const r = await w.m.run({ action: "pause" });
  assert.deepEqual([r.ok, r.said, r.quiet], [true, "Paused.", false]);
  assert.deepEqual(w.sent, ["phone:pause"]);
  assert.ok(w.elapsed() <= 2000, "returns as soon as the effect is seen, not after the full wait");
});

test("skip: a phone that says done but changes nothing is caught, and the server route does it", async () => {
  const w = world({ phoneObeys: false });
  const r = await w.m.run({ action: "next" });
  assert.equal(r.ok, true);
  assert.equal(r.said, "Skipped; now playing Dog Days Are Over by Florence + The Machine, number 3 of 5 in Car Songs.");
  assert.equal(r.quiet, true);
  assert.deepEqual(w.sent, ["phone:next", "server:next"]);
  assert.ok(w.elapsed() <= MUSIC_TIMING.totalMs);
});

test("both routes ignored: an honest failure sentence with what was tried, inside the time limit", async () => {
  const w = world({ phoneObeys: false, serverObeys: false });
  const r = await w.m.run({ action: "pause" });
  assert.equal(r.ok, false);
  assert.equal(r.quiet, false);
  assert.match(r.said, /^I couldn't pause: the Jellyfin app ignored it; it still shows Immortals by Fall Out Boy playing\. I tried the phone's pause \(answered done, but nothing changed\); then the server's pause \(answered done, but nothing changed\)\.$/);
  assert.equal(r.tried?.length, 2);
  assert.ok(w.elapsed() <= MUSIC_TIMING.totalMs, `took ${w.elapsed()} ms`);
});

test("no app anywhere: a skip says nothing is playing and offers to play; a play it can't wake for says it needs opening", async () => {
  const w = world({ phoneUp: false, serverUp: false });
  const r = await w.m.run({ action: "next" });
  assert.equal(r.ok, false);
  assert.match(r.said, /nothing is playing: the Jellyfin app isn't running on the phone\. Ask me to play music/);
  assert.doesNotMatch(r.said, /needs opening/);
  const p = await world({ phoneUp: false, serverUp: false, nothingLoaded: true }).m.run({ action: "play" });
  assert.equal(p.ok, false);
  assert.match(p.said, /the Jellyfin app isn't running/);
  assert.match(p.said, /needs opening there/);
  const n = await world({ phoneUp: false, serverUp: false }).m.run({ action: "now_playing" });
  assert.equal(n.ok, false);
  assert.match(n.said, /nothing is playing/);
});

test("a server that can't be used is named, and the phone alone is still tried", async () => {
  const w = world({ phoneObeys: false, serverFault: NO_KEY });
  const r = await w.m.run({ action: "pause" });
  assert.equal(r.ok, false);
  assert.deepEqual(w.sent, ["phone:pause"], "the server isn't sent anything once it is known to be unusable");
});

test("a song that loads and sits stopped at 2 s gets one resume, and then plays", async () => {
  const w = world({ nothingLoaded: true, phoneUp: false, stallsOnLoad: true });
  const r = await w.m.run({ action: "jump", song: "Immortals" });
  assert.equal(r.ok, true);
  assert.equal(r.said, "Playing Immortals by Fall Out Boy, number 2 of 5 in Car Songs.");
  assert.equal(w.sent.filter((s) => /resume$/.test(s)).length, 1, "one resume");
  assert.ok(w.elapsed() >= MUSIC_TIMING.startMs, "it gave the song a moment to start first");
});

test("a stall a resume can't fix is said as it is", async () => {
  const w = world({ nothingLoaded: true, phoneUp: false, stallsOnLoad: true, resumeWorks: false });
  const r = await w.m.run({ action: "jump", song: "Immortals" });
  assert.equal(r.ok, false);
  assert.match(r.said, /Immortals by Fall Out Boy is loaded but won't start/);
  assert.equal(r.quiet, false);
});

// ── jumping ──

test("jump when the playlist is running on the phone: skip to the item in its queue, no server command", async () => {
  const w = world();
  const r = await w.m.run({ action: "jump", song: "Immortals by Fall Out Boy" });
  assert.equal(r.ok, true);
  // Immortals is already playing here, so that's a plain "already"
  assert.equal(r.said, "Already playing Immortals by Fall Out Boy, number 2 of 5 in Car Songs.");
  const w2 = world();
  const r2 = await w2.m.run({ action: "play", song: "Take On Me" });
  assert.equal(r2.said, "Playing Take On Me by a-ha, number 5 of 5 in Car Songs.");
  assert.deepEqual(w2.sent, ["phone:skipTo 104"]);
  assert.equal(r2.quiet, true);
});

test("jump when the phone ignores the skip: the server's jump in the running queue", async () => {
  const w = world({ phoneObeys: false });
  const r = await w.m.run({ action: "jump", song: "Dracula" });
  assert.equal(r.said, "Playing Dracula by Tame Impala, number 1 of 5 in Car Songs.");
  assert.deepEqual(w.sent, ["phone:skipTo 100", "server:jump Dracula"]);
});

test("jump when nothing is running: Car Songs is started with the song as its start item", async () => {
  const w = world({ nothingLoaded: true, phoneUp: false });
  const r = await w.m.run({ action: "jump", song: "Stand by Me" });
  assert.equal(r.said, "Playing Stand by Me by Ben E. King, number 4 of 5 in Car Songs.");
  assert.deepEqual(w.sent, ["server:jump Stand by Me", "server:playlist Car Songs from Stand by Me"]);
});

test("a song that isn't in Car Songs is played from the library on its own", async () => {
  const w = world({ nothingLoaded: true, phoneUp: false, libraryExtras: [{ title: "Bohemian Rhapsody", artist: "Queen" }] });
  const r = await w.m.run({ action: "jump", song: "Bohemian Rhapsody" });
  assert.equal(r.said, "Playing Bohemian Rhapsody by Queen.");
  assert.ok(w.sent.at(-1)!.startsWith("server:library"));
  const none = await world({ nothingLoaded: true, phoneUp: false }).m.run({ action: "jump", song: "Nonexistent Tune" });
  assert.equal(none.ok, false);
  assert.match(none.said, /couldn't play Nonexistent Tune/);
});

test("jump with no song asks which", async () => {
  const r = await world().m.run({ action: "jump" });
  assert.equal(r.ok, false);
  assert.match(r.said, /Which song/);
});

// ── pause, resume, play, previous, now playing ──

test("pause when already paused sends nothing", async () => {
  const w = world({ startPaused: true });
  const r = await w.m.run({ action: "stop" });
  assert.deepEqual([r.ok, r.said], [true, "Already paused."]);
  assert.deepEqual(w.sent, []);
});

test("play resumes what is loaded; with something already playing it says so; with nothing it starts Car Songs", async () => {
  const a = world({ startPaused: true });
  const ra = await a.m.run({ action: "play" });
  assert.equal(ra.said, "Playing Immortals by Fall Out Boy, number 2 of 5 in Car Songs.");
  assert.deepEqual(a.sent, ["phone:play"]);
  const b = world();
  assert.match((await b.m.run({ action: "resume" })).said, /^Already playing Immortals/);
  assert.deepEqual(b.sent, []);
  const c = world({ nothingLoaded: true, phoneUp: false });
  const rc = await c.m.run({ action: "play" });
  assert.equal(rc.said, "Playing Dracula by Tame Impala, number 1 of 5 in Car Songs.");
  assert.deepEqual(c.sent, ["server:resume-last", "server:playlist Car Songs"], "no memory of a last song: the playlist from the top");
});

test("play with nothing loaded resumes his last song when it was remembered", async () => {
  const w = world({ nothingLoaded: true, phoneUp: false, last: true });
  const r = await w.m.run({ action: "play" });
  assert.equal(r.said, "Playing Stand by Me by Ben E. King, number 4 of 5 in Car Songs.");
  assert.deepEqual(w.sent, ["server:resume-last"]);
  const s = world({ nothingLoaded: true, phoneUp: false, last: true });
  await s.m.run({ action: "play", shuffle: true });
  assert.deepEqual(s.sent, ["server:playlist Car Songs shuffled"], "shuffle asks for a fresh start");
});

// ── shuffle ──

test("shuffle A: the phone's app takes shuffle mode, and a next that isn't the song due in order proves it; quiet like a jump", async () => {
  const w = world({ canShuffle: true, shuffleWorks: true });
  const r = await w.m.run({ action: "shuffle" });
  assert.equal(r.ok, true);
  assert.equal(r.said, "Skipped to a song out of order: Take On Me by a-ha, number 5 of 5 in Car Songs. The Jellyfin app doesn't report its shuffle mode, so I can't confirm shuffle is on.");
  assert.equal(r.quiet, false, "an unconfirmed shuffle is said, not hidden");
  assert.deepEqual(w.sent, ["phone:shuffle true", "phone:next"]);
});

test("shuffle A with a car app that reads the mode: 'Shuffle on' only when the phone reports it on", async () => {
  const w = world({ canShuffle: true, shuffleWorks: true, reportsShuffle: true });
  const r = await w.m.run({ action: "shuffle" });
  assert.deepEqual([r.ok, r.quiet], [true, true]);
  assert.equal(r.said, "Shuffle on; now playing Take On Me by a-ha, number 5 of 5 in Car Songs.");
});

test("shuffle A: a mode that reads off is never called shuffle, even when the song landed out of order", async () => {
  const w = world({ canShuffle: true, shuffleWorks: false, reportsShuffle: true });
  const r = await w.m.run({ action: "shuffle" });
  assert.doesNotMatch(r.said, /Skipped to a song out of order/);
  assert.ok(!w.sent.includes("phone:next"), "no next is sent on a mode that reads off, and the server's shuffled start takes over");
  assert.equal(w.later.length, 0, "no end check for a shuffle that came from another route");
});

test("shuffle then the song ends stopped with songs queued: the check traces it, sets shuffle again if off, and sends a next", async () => {
  const w = world({ canShuffle: true, shuffleWorks: true, reportsShuffle: true });
  await w.m.run({ action: "shuffle" });
  assert.equal(w.later.length, 1, "one check is waiting for the song's end");
  assert.ok(w.later[0]!.ms >= 3000);
  w.p.state = "stopped";
  w.p.shuffle = false;
  w.p.index = 2;
  w.later[0]!.f();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.sent.slice(2), ["phone:shuffle true", "phone:next"]);
  const trace = w.m.recent().join("\n");
  assert.match(trace, /end check of "Take On Me": phone phone stopped/);
  assert.match(trace, /end check: stopped with 2 songs queued; shuffle reads off, setting it again; sending next/);
});

test("shuffle then the song carries on: the check only traces it and watches the next song", async () => {
  const w = world({ canShuffle: true, shuffleWorks: true, reportsShuffle: true });
  await w.m.run({ action: "shuffle" });
  w.p.index = 0;
  w.later[0]!.f();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.sent.length, 2, "nothing is sent while it plays");
  assert.equal(w.later.length, 2, "the next song is watched too");
});

test("shuffle then stopped on the last song: left alone, said so in the trace", async () => {
  const w = world({ canShuffle: true, shuffleWorks: true, reportsShuffle: true });
  await w.m.run({ action: "shuffle" });
  w.p.state = "stopped";
  w.later[0]!.f();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.sent.length, 2);
  assert.match(w.m.recent().join("\n"), /nothing queued after it; left alone/);
});

test("shuffle A not taken: the next song came in order, so that isn't called shuffle, and the server's shuffled start is used", async () => {
  const w = world({ canShuffle: true, shuffleWorks: false });
  const r = await w.m.run({ action: "shuffle" });
  assert.deepEqual([r.ok, r.quiet], [true, true]);
  assert.equal(r.said, "Shuffle on; now playing Stand by Me by Ben E. King, number 1 of 5 in Car Songs.");
  assert.deepEqual(w.sent, ["phone:shuffle true", "phone:next", "server:playlist Car Songs shuffled"]);
});

test("shuffle with an older car app and no server session (Android Auto): a random song, said and spoken, with the playlist in order", async () => {
  const w = world({ serverUp: false });
  const r = await w.m.run({ action: "shuffle" });
  assert.deepEqual([r.ok, r.quiet], [true, false]);
  assert.equal(r.said, "Shuffle couldn't be turned on, so I jumped to a random song: Take On Me by a-ha, number 5 of 5 in Car Songs. The playlist carries on in order from there.");
  assert.deepEqual(w.sent, ["server:playlist Car Songs shuffled", "phone:skipTo 104"], "never the playing song or the one due next");
});

test("shuffle that no route can do: an honest sentence with each route tried", async () => {
  const w = world({ serverUp: false, phoneObeys: false });
  const r = await w.m.run({ action: "shuffle" });
  assert.deepEqual([r.ok, r.quiet], [false, false]);
  assert.match(r.said, /^I couldn't shuffle Car Songs: the Jellyfin app ignored it; it still shows Immortals by Fall Out Boy playing\. I tried the phone's shuffle \(not offered: .*\); then the server's shuffled start of Car Songs \(No Jellyfin app is open and controllable right now[^)]*\); then the phone's jump to a random song \(answered done, but nothing changed\)\.$/);
  const none = await world({ phoneUp: false, serverUp: false, nothingLoaded: true }).m.run({ action: "shuffle" });
  assert.equal(none.ok, false);
  assert.match(none.said, /the Jellyfin app isn't running, and the G\.A\.R\.T\.H\. app on the phone isn't connected to HQ to wake it/);
});

test("shuffle of another playlist than the one playing: only the server can start it, shuffled", async () => {
  const w = world({ canShuffle: true, shuffleWorks: true });
  const r = await w.m.run({ action: "shuffle", playlist: "Gym" });
  assert.equal(r.ok, true);
  assert.deepEqual(w.sent, ["server:playlist Gym shuffled"]);
  const x = world({ canShuffle: true, shuffleWorks: true, serverUp: false });
  const rx = await x.m.run({ action: "shuffle", playlist: "Gym" });
  assert.equal(rx.ok, false, "the phone can't start another playlist, so no random jump in the wrong one");
  assert.deepEqual(x.sent, ["server:playlist Gym shuffled"]);
  assert.match(rx.said, /the phone's shuffle \(not tried: Gym isn't the playlist playing now \(that is Car Songs\)\)/, "a skipped phone route says why");
});

test("shuffle with the phone's routes unusable says why in tried and in the trace, never silently", async () => {
  const w = world({ canShuffle: true, phoneUp: false, serverObeys: false });
  const r = await w.m.run({ action: "shuffle" });
  assert.equal(r.ok, false);
  assert.equal(r.tried?.[0], "the phone's shuffle (not tried: no fresh reading from the phone)");
  assert.match(r.tried?.[1] ?? "", /^the server's shuffled start of Car Songs \(answered done, but nothing played\)$/);
  const trace = w.m.recent().join("\n");
  assert.match(trace, /shuffle Car Songs: .*phone routes off: no fresh reading from the phone/);
  assert.match(trace, /B: PlayNow of Car Songs shuffled sent; the server said: done/);
  assert.match(trace, /B: nothing new played; phone nothing; server server playing "Immortals" #2\/5/);
});

test("shuffle A with the shuffle mode read back: a mode that stays off sends no next, so his song isn't skipped in order", async () => {
  const w = world({ canShuffle: true, shuffleWorks: false, reportsShuffle: true, serverUp: false });
  const r = await w.m.run({ action: "shuffle" });
  assert.equal(w.sent[0], "phone:shuffle true");
  assert.ok(!w.sent.includes("phone:next"), "no next after a shuffle that didn't take");
  assert.match(r.said, /^Shuffle couldn't be turned on, so I jumped to a random song/);
  assert.match(w.m.recent().join("\n"), /A: setShuffle sent, answered done; shuffle mode read back still off/);
  assert.deepEqual(w.sent.slice(-1), ["phone:skipTo 104"], "then the random-song fallback");
  const on = world({ canShuffle: true, shuffleWorks: true, reportsShuffle: true });
  const ro = await on.m.run({ action: "shuffle" });
  assert.deepEqual([ro.ok, ro.quiet], [true, true]);
  assert.deepEqual(on.sent, ["phone:shuffle true", "phone:next"]);
  assert.match(on.m.recent().join("\n"), /shuffle mode read back on[\s\S]*A: next moved to phone playing "Take On Me" #5\/5 shuffle on; due in order "Dog Days Are Over" #3; shuffle mode reads on; shuffle on/);
});

test("shuffle of Car Songs while the queue was named after a copy holding the same songs still uses the phone", async () => {
  const w = world({ canShuffle: true, shuffleWorks: true, running: "Car Songs copy", queueIs: true });
  const r = await w.m.run({ action: "shuffle", playlist: "Car Songs" });
  assert.equal(r.ok, true);
  assert.deepEqual(w.sent, ["phone:shuffle true", "phone:next"]);
  const other = world({ canShuffle: true, shuffleWorks: true, running: "Gym", queueIs: false });
  await other.m.run({ action: "shuffle", playlist: "Car Songs" });
  assert.deepEqual(other.sent, ["server:playlist Car Songs shuffled"]);
});

test("resume the phone ignores falls back to the server, and then to starting the playlist", async () => {
  const w = world({ startPaused: true, phoneObeys: false });
  const r = await w.m.run({ action: "resume" });
  assert.equal(r.ok, true);
  assert.deepEqual(w.sent, ["phone:play", "server:resume"]);
  const x = world({ startPaused: true, phoneObeys: false, serverObeys: false });
  const rx = await x.m.run({ action: "play" });
  assert.equal(rx.ok, false);
  assert.ok(x.elapsed() <= MUSIC_TIMING.totalMs);
});

test("previous goes to the previous song; past 4 s into a song that first restarts it, so it goes once more", async () => {
  const w = world();
  w.p.index = 2;
  const r = await w.m.run({ action: "previous" });
  assert.equal(r.said, "Back; now playing Immortals by Fall Out Boy, number 2 of 5 in Car Songs.");
  assert.equal(r.quiet, true);
});

test("skip with no queue: the one song can't change, so that's said, not a success", async () => {
  const w = world({ noQueue: true });
  const r = await w.m.run({ action: "next" });
  // a one-song player that stays on its song is not a track change
  assert.equal(r.ok, false);
  assert.match(r.said, /^I couldn't skip: the Jellyfin app ignored it; it still shows Immortals by Fall Out Boy playing/);
});

test("now_playing reads, never sends, and is spoken", async () => {
  const w = world();
  const r = await w.m.run({ action: "now_playing" });
  assert.deepEqual([r.ok, r.quiet, r.said], [true, false, "Playing Immortals by Fall Out Boy, number 2 of 5 in Car Songs."]);
  const p = await world({ startPaused: true }).m.run({ action: "now_playing" });
  assert.equal(p.said, "Paused on Immortals by Fall Out Boy, number 2 of 5 in Car Songs.");
  assert.deepEqual(w.sent, []);
});

test("quiet is true after a verified start or song change, and false for a pause, a question and a failure", async () => {
  assert.equal((await world().m.run({ action: "next" })).quiet, true);
  assert.equal((await world().m.run({ action: "pause" })).quiet, false);
  assert.equal((await world({ phoneObeys: false, serverObeys: false }).m.run({ action: "next" })).quiet, false);
});

// ── the tool: gating, the schema, and the silent car reply ──

test("music is G.A.R.T.H.'s alone like the other Jellyfin tools, and its schema names the actions", () => {
  assert.ok(INTEGRATION_TOOLS.has("music"));
  const def = TOOLS.find((t) => t.name === "music")!;
  assert.deepEqual((def.input_schema as { required?: string[] }).required, ["action"]);
  assert.deepEqual((def.input_schema as { properties: { action: { enum: string[] } } }).properties.action.enum, [...MUSIC_ACTIONS]);
  for (const old of ["jellyfin_control", "jellyfin_play", "jellyfin_queue", "jellyfin_status"]) {
    assert.ok(TOOLS.some((t) => t.name === old), `${old} stays registered`);
    assert.match(TOOLS.find((t) => t.name === old)!.description, /`music`/, `${old} points to music`);
  }
});

test("the runner refuses music to a bridge without the key and in a turn the operator didn't start, and in the car a verified change ends silent", async () => {
  const run = createToolRunner({} as never, {} as never, {} as never, {} as never);
  await assert.rejects(run("music", { action: "pause" }, { channelId: "car", garth: false }), /unknown tool music/);
  turnCause.set("car", { operator: false, car: true });
  try {
    await assert.rejects(run("music", { action: "pause" }, { channelId: "car", garth: true }), /only available in a turn the operator started/);
    turnCause.set("car", { operator: true, car: true });
    await assert.rejects(run("music", { action: "fly" }, { channelId: "car", garth: true }), /action must be one of/);
    useMusic(world().m);
    const ok = (await run("music", { action: "next" }, { channelId: "car", garth: true })) as Record<string, unknown>;
    assert.equal(ok.ok, true);
    assert.equal(ok.quiet, true);
    assert.equal(ok.reply, "No response requested");
    useMusic(world({ canShuffle: true, shuffleWorks: true, reportsShuffle: true }).m);
    const shuffled = (await run("music", { action: "shuffle" }, { channelId: "car", garth: true })) as Record<string, unknown>;
    assert.deepEqual([shuffled.ok, shuffled.quiet, shuffled.reply], [true, true, "No response requested"], "a verified shuffle ends silent");
    const pause = (await run("music", { action: "pause" }, { channelId: "car", garth: true })) as Record<string, unknown>;
    assert.equal(pause.quiet, false, "a pause is spoken");
    assert.equal(pause.reply, undefined);
    useMusic(world({ phoneObeys: false, serverObeys: false }).m);
    const bad = (await run("music", { action: "next" }, { channelId: "car", garth: true })) as Record<string, unknown>;
    assert.deepEqual([bad.ok, bad.quiet, bad.reply], [false, false, undefined], "a failure is spoken");
    turnCause.set("general", { operator: true });
    useMusic(world().m);
    const elsewhere = (await run("music", { action: "next" }, { channelId: "general", garth: true })) as Record<string, unknown>;
    assert.equal(elsewhere.quiet, true, "a verified change ends silent in any channel, as the operator asked on 2026-11-29");
  } finally {
    turnCause.delete("car");
    turnCause.delete("general");
    useMusic(undefined);
  }
});

// ── waking the Jellyfin app on the phone when no player exists ──

// the phone's car app is connected (phoneUp) but the Jellyfin app isn't running: no reading, no server session
const asleep = (k: Knobs = {}) => world({ nothingLoaded: true, serverUp: false, wake: "yes", wakeWorks: true, phoneStarts: true, ...k });
const wakes = (sent: string[]) => sent.filter((s) => s === "phone:wake").length;

test("play with no player: wake, then Car Songs from the app's own library at his last song, verified and quiet", async () => {
  const w = asleep({ lastSong: "Stand by Me" });
  const r = await w.m.run({ action: "play" });
  assert.deepEqual([r.ok, r.quiet], [true, true]);
  assert.equal(r.said, "Playing Stand by Me by Ben E. King, number 4 of 5 in Car Songs.");
  assert.equal(w.sent[0], "phone:wake");
  assert.ok(w.sent.includes("phone:start Car Songs at Stand by Me or first"), w.sent.join(" | "));
  assert.ok(w.elapsed() <= MUSIC_TIMING.wakeTotalMs, `took ${w.elapsed()} ms`);
});

test("play with no player and nothing remembered: wake, then Car Songs from its first song", async () => {
  const w = asleep();
  const r = await w.m.run({ action: "play" });
  assert.equal(r.ok, true);
  assert.equal(r.said, "Playing Dracula by Tame Impala, number 1 of 5 in Car Songs.");
  assert.ok(w.sent.includes("phone:start Car Songs"), w.sent.join(" | "));
});

test("play when the woken app also makes a server session: the server's resume of his last song is used", async () => {
  const w = asleep({ serverAfterWake: true, last: true });
  const r = await w.m.run({ action: "play" });
  assert.equal(r.ok, true);
  assert.deepEqual(w.sent, ["phone:wake", "server:resume-last"]);
});

test("a song with no player: wake, then Car Songs started at that song", async () => {
  const w = asleep();
  const r = await w.m.run({ action: "play", song: "Immortals by Fall Out Boy" });
  assert.deepEqual([r.ok, r.quiet], [true, true]);
  assert.equal(r.said, "Playing Immortals by Fall Out Boy, number 2 of 5 in Car Songs.");
  assert.equal(w.sent[0], "phone:wake");
  assert.ok(w.sent.includes("phone:start Car Songs at Immortals by Fall Out Boy"), w.sent.join(" | "));
});

test("shuffle with no player: wake, shuffle mode on, and the first song of the shuffled order plays", async () => {
  const w = asleep({ startShuffleWorks: true, reportsShuffle: true });
  const r = await w.m.run({ action: "shuffle" });
  assert.deepEqual([r.ok, r.quiet], [true, true]);
  assert.equal(r.said, "Shuffle on; now playing Take On Me by a-ha, number 5 of 5 in Car Songs.");
  assert.equal(w.sent[0], "phone:wake");
  assert.ok(w.sent.includes("phone:start Car Songs shuffled"), w.sent.join(" | "));
  assert.deepEqual([w.p.shuffle, w.p.state], [true, "playing"]);
});

test("shuffle whose mode doesn't take: the random song still plays, and he hears it carries on in order", async () => {
  const w = asleep({ startShuffleWorks: false, reportsShuffle: true });
  const r = await w.m.run({ action: "shuffle" });
  assert.deepEqual([r.ok, r.quiet], [true, false]);
  assert.match(r.said, /^Shuffle didn't turn on, so I started a random song: Take On Me by a-ha.*The playlist carries on in order from there\.$/);
});

test("a wake that fails: an honest sentence naming the wake, and only then that the app needs opening", async () => {
  const w = asleep({ wakeWorks: false });
  const r = await w.m.run({ action: "play" });
  assert.deepEqual([r.ok, r.quiet], [false, false]);
  assert.match(r.said, /^I couldn't start the music: the Jellyfin app isn't running and didn't start in the background\. It needs opening there\. I tried waking the Jellyfin app in the background \(The Jellyfin app didn't start in the background: its media service didn't answer in 15 s\)/);
  assert.equal(wakes(w.sent), 1, "one wake per call");
  assert.ok(w.elapsed() <= MUSIC_TIMING.wakeTotalMs);
});

test("woken but the app won't play: it says so, with each route tried", async () => {
  const w = asleep({ phoneStarts: false });
  const r = await w.m.run({ action: "play" });
  assert.equal(r.ok, false);
  assert.match(r.said, /the Jellyfin app started in the background, but nothing would play in it/);
  assert.match(r.said, /the phone's start of Car Songs \(The Jellyfin app wouldn't list its library/);
});

test("wakes are limited: after three in ten minutes no fourth is sent, and the limit lifts after the window", async () => {
  const w = asleep({ wakeWorks: false });
  for (let i = 0; i < WAKE_LIMIT; i++) await w.m.run({ action: "play" });
  assert.equal(wakes(w.sent), WAKE_LIMIT);
  const r = await w.m.run({ action: "play" });
  assert.equal(wakes(w.sent), WAKE_LIMIT, "no fourth wake");
  assert.match(r.said, /I've woken it 3 times in the last 10 minutes already without it staying up, so I didn't try again\. It needs opening there/);
  w.advance(WAKE_WINDOW_MS);
  await w.m.run({ action: "play" });
  assert.equal(wakes(w.sent), WAKE_LIMIT + 1, "woken again after the window");
});

test("never during a call: no wake is sent, and he hears why", async () => {
  const w = asleep({ call: true });
  const r = await w.m.run({ action: "play" });
  assert.equal(r.ok, false);
  assert.equal(wakes(w.sent), 0);
  assert.match(r.said, /a call is on, so I didn't wake the Jellyfin app/);
});

test("a phone app too old to wake: said at once, never waited on", async () => {
  const w = asleep({ wake: "old app" });
  const r = await w.m.run({ action: "shuffle" });
  assert.equal(r.ok, false);
  assert.ok(!w.sent.some((s) => s.startsWith("phone:wake") || s.startsWith("phone:start")), w.sent.join(" | "));
  assert.match(r.said, /the phone app is too old to wake Jellyfin; open it once/);
  assert.ok(w.elapsed() <= 2000, `took ${w.elapsed()} ms`);
});

test("pause, stop, next and previous never wake the app: nothing loaded is said plainly", async () => {
  for (const action of ["pause", "stop", "next", "previous"] as const) {
    const w = asleep();
    const r = await w.m.run({ action });
    assert.equal(r.ok, false, action);
    assert.equal(wakes(w.sent), 0, action);
    assert.match(r.said, /nothing is playing/, action);
  }
});

test("a player that exists is never woken", async () => {
  const w = world({ wake: "yes", wakeWorks: true, phoneStarts: true, startPaused: true });
  const r = await w.m.run({ action: "play" });
  assert.equal(r.ok, true);
  assert.equal(wakes(w.sent), 0);
});
