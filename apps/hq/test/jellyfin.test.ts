// Jellyfin: session picking, queue jumps, command URLs, the progress-report clock, and the client against a fake Jellyfin server
// (HTTP on loopback; the client's fetch is pointed at it). Nothing real is contacted, and no command goes to a real player.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  Jellyfin, JellyfinError, MAX_PLAY_IDS, NO_KEY, NO_SESSION, ReportClock, buildUrl, commandRequest, jumpTarget, matchName, msToTicks, parseJfDate,
  pickSession, playRequest, playWindow, queueOf, rankSongs, shuffled, splitQuery, ticksToMs, type JfItem, type JfSession,
} from "../src/jellyfin.ts";
import { Karaoke, SPOTIFY_WHILE_JELLYFIN_MS, combinePlayers } from "../src/karaoke.ts";
import type { PlayerState } from "../src/spotify.ts";

const USER = "dfe96401fb7a44f4bf4d4ddb718a2357";
const KEY = "0123456789abcdef0123456789abcdef";

const song = (n: number, name = `Song ${n}`, artist = "Artist"): JfItem => ({ Id: `id${String(n).padStart(3, "0")}`, Name: name, Type: "Audio", MediaType: "Audio", Artists: [artist], Album: "Album", RunTimeTicks: msToTicks(200_000) });
const session = (o: Partial<JfSession> & { Id: string }): JfSession => ({ SupportsRemoteControl: true, Client: "Jellyfin Android", DeviceName: "Pixel", LastActivityDate: "2026-11-29T20:00:00.0000000Z", ...o });

test("ticks and dates: ten thousand ticks a millisecond, and Jellyfin's seven fraction digits", () => {
  assert.equal(ticksToMs(1_234_560_000), 123_456);
  assert.equal(msToTicks(123_456), 1_234_560_000);
  assert.equal(parseJfDate("2026-11-29T20:00:01.1234567Z"), Date.parse("2026-11-29T20:00:01.123Z"));
  assert.equal(parseJfDate("nonsense"), undefined);
  assert.equal(parseJfDate(undefined), undefined);
});

test("picking the session: music playing wins, then the most recently reporting; HQ's own and non-remote ones never", () => {
  const idle = session({ Id: "idle", LastActivityDate: "2026-11-29T20:05:00Z" });
  const web = session({ Id: "web", Client: "Jellyfin Web", NowPlayingItem: song(1), LastPlaybackCheckInDate: "2026-11-29T20:01:00Z" });
  const phone = session({ Id: "phone", NowPlayingItem: song(2), LastPlaybackCheckInDate: "2026-11-29T20:02:00Z" });
  const hq = session({ Id: "hq", Client: "Headquarters", NowPlayingItem: song(3), LastPlaybackCheckInDate: "2026-11-29T20:09:00Z" });
  const deaf = session({ Id: "deaf", SupportsRemoteControl: false, NowPlayingItem: song(4), LastPlaybackCheckInDate: "2026-11-29T20:09:00Z" });
  assert.equal(pickSession([idle, web, phone, hq, deaf])?.Id, "phone");
  assert.equal(pickSession([idle, hq, deaf])?.Id, "idle", "nothing playing: the most recently active controllable one");
  assert.equal(pickSession([hq, deaf]), undefined);
  assert.equal(pickSession([]), undefined);
  // a video isn't music
  assert.equal(pickSession([session({ Id: "tv", NowPlayingItem: { Id: "m", Name: "Movie", MediaType: "Video" }, LastPlaybackCheckInDate: "2026-11-29T20:30:00Z" }), phone])?.Id, "phone");
});

test("the queue: ids in order, the playing index by playlist item id first, else by item id", () => {
  const s = session({ Id: "s", NowPlayingItem: song(2), NowPlayingQueue: [{ Id: "a", PlaylistItemId: "p1" }, { Id: "b", PlaylistItemId: "p2" }, { Id: "a", PlaylistItemId: "p3" }] });
  assert.deepEqual(queueOf(s), { ids: ["a", "b", "a"], index: -1 });
  const same = { ...s, NowPlayingItem: { Id: "a", Name: "A" }, PlaylistItemId: "p3" } as JfSession;
  assert.equal(queueOf(same).index, 2, "the same song twice: the playlist item id tells which");
  assert.equal(queueOf({ ...same, PlaylistItemId: undefined } as JfSession).index, 0);
  assert.deepEqual(queueOf(session({ Id: "x" })), { ids: [], index: -1 });
});

test("splitting and ranking a spoken song", () => {
  assert.deepEqual(splitQuery("Dracula by Tame Impala"), { title: "Dracula", artist: "Tame Impala" });
  const songs = [song(1, "Dracula (Remix)", "Other Band"), song(2, "Dracula", "Tame Impala"), song(3, "Dracula Dreams", "Tame Impala"), song(4, "Elephant", "Tame Impala"), song(7, "Stand by Me", "Ben E. King")];
  assert.deepEqual(rankSongs(songs, "Dracula by Tame Impala").map((x) => x.Id), ["id002", "id003", "id001"], "exact title and right artist first; a wrong artist ranks below");
  assert.equal(rankSongs(songs, "dracula by tame impala")[0]!.Id, "id002");
  assert.equal(rankSongs(songs, "dracula tame impala")[0]!.Id, "id002", "the artist inside the query");
  assert.equal(rankSongs(songs, "Dracula").at(-1)!.Id, "id003", "a bare title: the exact ones first");
  assert.deepEqual(rankSongs(songs, "Zebra"), []);
  assert.deepEqual(rankSongs(songs, "Elephant by Someone Else").map((x) => x.Id), ["id004"], "a wrong artist still finds the only song of that name");
  assert.equal(rankSongs(songs, "Stand by Me")[0]!.Id, "id007", "a title with 'by' in it");
});

test("matching names: exact first, 'my … playlist' filler ignored", () => {
  const lists = [{ Name: "Car Songs Old" }, { Name: "Car Songs" }, { Name: "Gym" }];
  assert.equal(matchName(lists, "my car songs playlist")?.Name, "Car Songs");
  assert.equal(matchName(lists, "gym")?.Name, "Gym");
  assert.equal(matchName(lists, "old")?.Name, "Car Songs Old");
  assert.equal(matchName(lists, "jazz"), undefined);
});

test("jump targets: by number (1-based) or name, with sentences for what's not there", () => {
  const q = [song(1, "Alpha"), song(2, "Bravo"), song(3, "Charlie")];
  assert.equal(jumpTarget(q, { position: 3 }), 2);
  assert.equal(jumpTarget(q, { name: "bravo" }), 1);
  assert.throws(() => jumpTarget(q, { position: 4 }), /3 songs/);
  assert.throws(() => jumpTarget(q, { position: 0 }), JellyfinError);
  assert.throws(() => jumpTarget(q, { name: "Delta" }), /isn't in the running playlist/);
  assert.throws(() => jumpTarget(q, {}), /Say which song/);
});

test("command and play requests: paths, ticks, ids, the user", () => {
  assert.deepEqual(commandRequest("S1", "pause"), { method: "POST", path: "/Sessions/S1/Playing/Pause" });
  assert.equal(commandRequest("S1", "resume").path, "/Sessions/S1/Playing/Unpause");
  assert.equal(commandRequest("S1", "toggle").path, "/Sessions/S1/Playing/PlayPause");
  assert.equal(commandRequest("S1", "next").path, "/Sessions/S1/Playing/NextTrack");
  assert.equal(commandRequest("S1", "previous").path, "/Sessions/S1/Playing/PreviousTrack");
  assert.equal(commandRequest("S1", "stop").path, "/Sessions/S1/Playing/Stop");
  const seek = commandRequest("S1", "seek", 90_500);
  assert.equal(seek.path, "/Sessions/S1/Playing/Seek");
  assert.deepEqual(seek.query, { seekPositionTicks: 905_000_000 });
  assert.throws(() => commandRequest("S1", "seek"), /needs a position/);
  assert.throws(() => commandRequest("S1", "seek", -5), JellyfinError);
  assert.equal(commandRequest("a/b", "pause").path, "/Sessions/a%2Fb/Playing/Pause", "an id can't change the path");

  const play = playRequest("S1", "PlayNow", ["x", "y", "z"], 2, USER);
  assert.equal(buildUrl("https://jellyfin.artzima.dev", play), `https://jellyfin.artzima.dev/Sessions/S1/Playing?playCommand=PlayNow&itemIds=x%2Cy%2Cz&startIndex=2&controllingUserId=${USER}`);
  assert.equal(playRequest("S1", "PlayLast", ["x"], 0, USER).query?.startIndex, undefined, "no start index for the first");
  assert.throws(() => playRequest("S1", "PlayNow", [], 0, USER), /nothing to play/);
  assert.throws(() => playRequest("S1", "PlayNow", Array(MAX_PLAY_IDS + 1).fill("x"), 0, USER), /Too many/);
});

test("a long list is windowed from the start; a short one is sent whole", () => {
  const ids = Array.from({ length: 450 }, (_, i) => `i${i}`);
  const w = playWindow(ids, 100);
  assert.equal(w.ids.length, MAX_PLAY_IDS);
  assert.equal(w.ids[0], "i100");
  assert.deepEqual([w.startIndex, w.cut], [0, true]);
  assert.deepEqual(playWindow(["a", "b", "c"], 2), { ids: ["a", "b", "c"], startIndex: 2, cut: false });
});

test("shuffling keeps every song once and starts where asked", () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const out = shuffled(ids, 3, () => 0.3);
  assert.equal(out[0], "d");
  assert.deepEqual([...out].sort(), ids);
  assert.deepEqual([...shuffled(ids, undefined, () => 0.9)].sort(), ids);
});

test("the report clock: the offset between the app's report time and HQ's, from reports seen to change; the first is never counted", () => {
  const c = new ReportClock();
  // first look, at HQ time 100_000, at a report stamped 93_000: it may be old, so no offset is learnt from it; the anchor is the report's time
  assert.equal(c.observe("s", 93_000, 100_000), 93_000);
  assert.equal(c.offsetMs(), 0);
  // the same report again: unchanged
  assert.equal(c.observe("s", 93_000, 102_000), 93_000);
  // a new report at 98_000 first seen at HQ's 99_000 (poll mid): HQ's clock reads 1 000 ms later than the report's (age + skew)
  assert.equal(c.observe("s", 98_000, 99_000), 99_000);
  assert.equal(c.offsetMs(), 1_000);
  // a later one seen sooner after it arrived: the smallest wins (the server's clock runs 400 ms behind HQ's, say)
  assert.equal(c.observe("s", 103_000, 103_400), 103_400);
  assert.equal(c.offsetMs(), 400);
  assert.equal(c.observe("s", 108_000, 109_900), 108_400, "an old sighting doesn't move it: the anchor is the report plus the smallest offset");
  assert.equal(c.intervalMs(), 5_000, "reports seen 5 s apart");
  // another session starts over
  assert.equal(c.observe("other", 50_000, 60_000), 50_000);
  assert.equal(c.offsetMs(), 0);
  assert.equal(c.intervalMs(), undefined);
  // no report time: HQ's own
  assert.equal(c.observe("none", undefined, 777), 777);
});

test("the report clock never anchors in the future", () => {
  const c = new ReportClock();
  c.observe("s", 10_000, 20_000);
  c.observe("s", 15_000, 14_000); // the server's clock ahead: offset -1 000
  assert.equal(c.observe("s", 15_000, 14_500), 14_000);
  assert.ok(c.observe("s", 15_000, 14_500) <= 14_500);
});

// ── the fake server ──

interface Fake {
  url: string;
  sessions: JfSession[];
  playlists: Array<JfItem & { songs: JfItem[] }>;
  songs: JfItem[];
  log: Array<{ method: string; path: string; query: Record<string, string>; auth: string }>;
  fail?: number;
  close(): Promise<void>;
}

async function fakeServer(): Promise<Fake> {
  const f = {
    sessions: [] as JfSession[],
    playlists: [] as Array<JfItem & { songs: JfItem[] }>,
    songs: [] as JfItem[],
    log: [] as Fake["log"],
  } as Fake;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const query = Object.fromEntries(u.searchParams);
    f.log.push({ method: req.method ?? "", path: u.pathname, query, auth: String(req.headers.authorization ?? "") });
    const send = (code: number, body?: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (f.fail) return send(f.fail);
    if (req.headers.authorization?.includes(`Token="${KEY}"`) !== true) return send(401);
    if (u.pathname === "/Sessions" && req.method === "GET") return send(200, f.sessions);
    if (u.pathname.startsWith("/Sessions/") && req.method === "POST") return send(204);
    if (u.pathname === "/Items") {
      const term = (query.searchTerm ?? "").toLowerCase();
      if (query.includeItemTypes === "Playlist") return send(200, { Items: f.playlists.map(({ songs, ...p }) => ({ ...p, ChildCount: songs.length })) });
      if (query.includeItemTypes === "MusicAlbum") return send(200, { Items: [] });
      if (query.includeItemTypes === "Audio") return send(200, { Items: f.songs.filter((s) => (s.Name ?? "").toLowerCase().includes(term)) });
      if (query.ids) return send(200, { Items: [...f.songs, ...f.playlists.flatMap((p) => p.songs)].filter((s) => query.ids!.split(",").includes(s.Id)) });
    }
    const pl = /^\/Playlists\/([^/]+)\/Items$/.exec(u.pathname);
    if (pl) return send(200, { Items: f.playlists.find((p) => p.Id === pl[1])?.songs ?? [] });
    const one = /^\/Items\/([^/]+)$/.exec(u.pathname);
    if (one) {
      const it = [...f.songs, ...f.playlists].find((x) => x.Id === one[1]);
      return it ? send(200, it) : send(404);
    }
    send(404);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.close = () => new Promise((r) => (server.close(() => r()), server.closeAllConnections()));
  return f;
}

/** The client, whose requests for jellyfin.artzima.dev go to the fake instead. */
function client(f: Fake, o: { now?: () => number; login?: () => { key: string; userId: string } | undefined; baseUrl?: string } = {}) {
  return new Jellyfin({
    fetch: (url, init) => fetch(String(url).replace(/^https:\/\/jellyfin\.artzima\.dev/, f.url), init),
    now: o.now ?? (() => Date.now()),
    login: o.login ?? (() => ({ key: KEY, userId: USER })),
    baseUrl: () => o.baseUrl ?? "https://jellyfin.artzima.dev",
  });
}

const carSongs = Array.from({ length: 6 }, (_, i) => song(i + 1, ["Dracula", "Blinding Lights", "Mr. Brightside", "Take On Me", "Africa", "Levitating"][i]!, ["Tame Impala", "The Weeknd", "The Killers", "a-ha", "Toto", "Dua Lipa"][i]!));
const playing = (extra: Partial<JfSession> = {}): JfSession =>
  session({
    Id: "phone1",
    NowPlayingItem: carSongs[2],
    NowPlayingQueue: carSongs.map((s) => ({ Id: s.Id, PlaylistItemId: `pi-${s.Id}` })),
    PlaylistItemId: "pi-id003",
    LastPlaybackCheckInDate: "2026-11-29T20:01:00.0000000Z",
    PlayState: { PositionTicks: msToTicks(83_000), IsPaused: false, RepeatMode: "RepeatNone", PlaybackOrder: "Default", CanSeek: true },
    ...extra,
  } as JfSession);

async function withFake(fn: (f: Fake) => Promise<void>) {
  const f = await fakeServer();
  f.songs = carSongs;
  f.playlists = [{ Id: "pl-car", Name: "Car Songs", Type: "Playlist", songs: carSongs }, { Id: "pl-gym", Name: "Gym", Type: "Playlist", songs: carSongs.slice(0, 2) }];
  try {
    await fn(f);
  } finally {
    await f.close();
  }
}

const posts = (f: Fake) => f.log.filter((l) => l.method === "POST");

test("status: what's playing, the playlist it is, the queue position and the next songs", async () => {
  await withFake(async (f) => {
    f.sessions = [session({ Id: "idle" }), playing()];
    const j = client(f);
    const st = (await j.status()) as Record<string, unknown>;
    assert.equal(st.state, "playing");
    assert.equal(st.song, "Mr. Brightside");
    assert.equal(st.artist, "The Killers");
    assert.equal(st.position, "1:23");
    assert.equal(st.length, "3:20");
    assert.equal(st.playlist, "Car Songs", "found by the songs in the queue");
    assert.equal(st.queue, "3 of 6");
    assert.deepEqual(st.upNext, ["Take On Me by a-ha", "Africa by Toto", "Levitating by Dua Lipa"]);
    assert.equal(st.shuffle, false);
    assert.equal(st.repeat, "none");
    assert.equal(st.device, "Pixel (Jellyfin Android)");
    // it asked for the operator's controllable sessions, with the key in the Authorization header and never in the URL
    const asked = f.log.find((l) => l.path === "/Sessions")!;
    assert.equal(asked.query.ControllableByUserId, USER);
    assert.ok(!JSON.stringify(f.log.map((l) => l.query)).includes(KEY));
    assert.match(asked.auth, /^MediaBrowser Client="Headquarters"/);
    assert.equal(posts(f).length, 0, "reading changes nothing");
  });
});

test("status when paused, when nothing plays, and when no app is open", async () => {
  await withFake(async (f) => {
    f.sessions = [playing({ PlayState: { PositionTicks: 0, IsPaused: true } })];
    assert.equal(((await client(f).status()) as { state: string }).state, "paused");
    f.sessions = [session({ Id: "idle" })];
    assert.equal(((await client(f).status()) as { state: string }).state, "nothing playing");
    f.sessions = [session({ Id: "web", SupportsRemoteControl: false })];
    await assert.rejects(client(f).status(), (e: Error) => e instanceof JellyfinError && e.message === NO_SESSION);
    f.sessions = [];
    await assert.rejects(client(f).control("pause"), /open the Jellyfin app/);
  });
});

test("controls: each goes to the picked session, once; nothing else is touched", async () => {
  await withFake(async (f) => {
    f.sessions = [session({ Id: "idle", LastActivityDate: "2026-11-29T20:09:00Z" }), playing()];
    const j = client(f);
    assert.match(await j.control("pause"), /^Paused on Pixel/);
    assert.match(await j.control("resume"), /^Playing again/);
    assert.match(await j.control("next"), /^Skipped/);
    assert.match(await j.control("previous"), /^Back/);
    assert.match(await j.control("seek", { toSeconds: 45 }), /Moved to 0:45/);
    assert.match(await j.control("seek", { bySeconds: -20, }), /Moved to/);
    await j.control("stop");
    assert.deepEqual(posts(f).map((p) => p.path), ["Pause", "Unpause", "NextTrack", "PreviousTrack", "Seek", "Seek", "Stop"].map((c) => `/Sessions/phone1/Playing/${c}`));
    assert.equal(posts(f)[4]!.query.seekPositionTicks, String(msToTicks(45_000)));
    await assert.rejects(j.control("seek"), /position in seconds/);
    await assert.rejects(j.control("seek", { toSeconds: 9999 }), /only 3:20 long/);
  });
});

test("a relative seek counts from the reported position plus the time since the report, never negative", async () => {
  await withFake(async (f) => {
    f.sessions = [playing()]; // 83 s at 20:01:00
    const at = Date.parse("2026-11-29T20:01:10Z");
    const j = client(f, { now: () => at });
    await j.control("seek", { bySeconds: 30 });
    assert.equal(Number(posts(f)[0]!.query.seekPositionTicks), msToTicks(83_000 + 10_000 + 30_000));
    await j.control("seek", { bySeconds: -500 });
    assert.equal(Number(posts(f)[1]!.query.seekPositionTicks), 0);
  });
});

test("jumping inside the running playlist plays the queue from that song", async () => {
  await withFake(async (f) => {
    f.sessions = [playing()];
    const j = client(f);
    assert.match(await j.jump({ name: "africa" }), /Jumped to Africa by Toto \(5 of 6\)/);
    const p = posts(f)[0]!;
    assert.equal(p.path, "/Sessions/phone1/Playing");
    assert.equal(p.query.playCommand, "PlayNow");
    assert.equal(p.query.itemIds, carSongs.map((s) => s.Id).join(","));
    assert.equal(p.query.startIndex, "4");
    assert.equal(p.query.controllingUserId, USER);
    await j.jump({ position: 1 });
    assert.equal(posts(f)[1]!.query.startIndex, undefined, "the first song needs no start index");
    await assert.rejects(j.jump({ name: "Thriller" }), /isn't in the running playlist/);
    await assert.rejects(j.jump({ position: 99 }), /6 songs/);
    assert.equal(posts(f).length, 2);
  });
});

test("jumping with no queue says there's no playlist", async () => {
  await withFake(async (f) => {
    f.sessions = [playing({ NowPlayingQueue: [{ Id: "id003" }] })];
    await assert.rejects(client(f).jump({ name: "Dracula" }), /no running playlist/);
    assert.equal(posts(f).length, 0);
  });
});

test("the queue view lists from the current song, and says when there's none", async () => {
  await withFake(async (f) => {
    f.sessions = [playing()];
    const v = (await client(f).queueView(3)) as { playlist: string; total: number; playing: number; upcoming: string[] };
    assert.equal(v.playlist, "Car Songs");
    assert.equal(v.total, 6);
    assert.equal(v.playing, 3);
    assert.deepEqual(v.upcoming, ["3. Mr. Brightside by The Killers (playing)", "4. Take On Me by a-ha", "5. Africa by Toto"]);
    f.sessions = [playing({ NowPlayingQueue: [] })];
    assert.match(((await client(f).queueView()) as { note: string }).note, /there's no queue/);
  });
});

test("play: a song in the running playlist jumps there; alone plays it alone; a song outside it plays alone", async () => {
  await withFake(async (f) => {
    f.sessions = [playing()];
    const j = client(f);
    assert.match(await j.play({ query: "Dracula by Tame Impala" }), /Jumped to Dracula by Tame Impala \(1 of 6\) in the running playlist/);
    assert.equal(posts(f)[0]!.query.itemIds, carSongs.map((s) => s.Id).join(","));
    assert.match(await j.play({ query: "Dracula", alone: true }), /on its own/);
    assert.deepEqual([posts(f)[1]!.query.itemIds, posts(f)[1]!.query.startIndex], ["id001", undefined]);
    f.sessions = [playing({ NowPlayingQueue: [] })];
    assert.match(await client(f).play({ query: "Levitating" }), /Playing Levitating by Dua Lipa on its own/);
    await assert.rejects(client(f).play({ query: "Nothing like this" }), /Nothing in Jellyfin matches/);
    await assert.rejects(client(f).play({}), /Say what to play/);
  });
});

test("play a playlist by name, from a song, from a number, shuffled; a missing one is a sentence", async () => {
  await withFake(async (f) => {
    f.sessions = [playing({ NowPlayingQueue: [] })];
    const j = client(f);
    assert.match(await j.play({ playlist: "my car songs playlist" }), /Playing Dracula by Tame Impala from the playlist Car Songs/);
    assert.equal(posts(f)[0]!.query.itemIds, carSongs.map((s) => s.Id).join(","));
    assert.equal(posts(f)[0]!.query.startIndex, undefined);
    await j.play({ query: "Car Songs", startSong: "Take On Me" });
    assert.equal(posts(f)[1]!.query.startIndex, "3");
    await j.play({ playlist: "Car Songs", startPosition: 6 });
    assert.equal(posts(f)[2]!.query.startIndex, "5");
    await j.play({ playlist: "Car Songs", startSong: "Africa", shuffle: true });
    const ids = posts(f)[3]!.query.itemIds!.split(",");
    assert.equal(ids[0], "id005");
    assert.deepEqual([...ids].sort(), carSongs.map((s) => s.Id).sort());
    assert.equal(posts(f)[3]!.query.startIndex, undefined);
    await assert.rejects(j.play({ playlist: "Jazz" }), /No playlist called "Jazz"/);
    await assert.rejects(j.play({ playlist: "Car Songs", startSong: "Thriller" }), /isn't in the running playlist/);
  });
});

test("play next and play last add to the queue instead", async () => {
  await withFake(async (f) => {
    f.sessions = [playing()];
    const j = client(f);
    assert.match(await j.play({ query: "Levitating", how: "next" }), /Added Levitating by Dua Lipa to play next/);
    assert.match(await j.play({ query: "Levitating", how: "last" }), /end of the queue/);
    assert.deepEqual(posts(f).map((p) => p.query.playCommand), ["PlayNext", "PlayLast"]);
    assert.equal(posts(f)[0]!.query.itemIds, "id006");
  });
});

test("play by item id: a song, a playlist; an unknown id is a sentence", async () => {
  await withFake(async (f) => {
    f.sessions = [playing({ NowPlayingQueue: [] })];
    const j = client(f);
    await j.play({ itemId: "id004" });
    assert.equal(posts(f)[0]!.query.itemIds, "id004");
    await j.play({ itemId: "pl-gym" });
    assert.equal(posts(f)[1]!.query.itemIds, "id001,id002");
    await assert.rejects(j.play({ itemId: "nope" }), /doesn't have that/);
  });
});

test("errors: no key, a refused key, a server error, an unreachable server, a key sent nowhere else", async () => {
  await withFake(async (f) => {
    f.sessions = [playing()];
    await assert.rejects(client(f, { login: () => undefined }).status(), (e: Error) => e.message === NO_KEY);
    await assert.rejects(client(f, { login: () => ({ key: "f".repeat(32), userId: USER }) }).status(), /refused HQ's key.*revoked/);
    f.fail = 500;
    await assert.rejects(client(f).status(), /answered 500/);
    f.fail = undefined;
    await assert.rejects(client(f, { baseUrl: "https://evil.example.com" }).status(), /only to jellyfin/);
    await assert.rejects(client(f, { baseUrl: "not a url" }).status(), /isn't a web address/);
    assert.equal(f.log.filter((l) => l.path === "/Sessions").length, 2, "only the first two reached the server");
    await assert.rejects(client(f, { login: () => { throw new Error("secret detail"); } }).status(), (e: Error) => e.message === "HQ's saved Jellyfin key can't be opened");
  });
  const down = await fakeServer();
  await down.close();
  await assert.rejects(client(down).status(), /can't be reached/);
});

// ── karaoke: the player state and the source switch ──

const rep = (s: string) => Date.parse(s);

test("the player state: the song, exact duration, the position as reported at the report's time", async () => {
  await withFake(async (f) => {
    f.sessions = [playing()];
    let t = rep("2026-11-29T20:01:03Z");
    const j = client(f, { now: () => t });
    const first = (await j.playerState())!;
    assert.equal(first.trackId, "jf:id003");
    assert.deepEqual([first.name, first.artists, first.album, first.durationMs, first.progressMs, first.playing, first.source], ["Mr. Brightside", ["The Killers"], "Album", 200_000, 83_000, true, "jellyfin"]);
    assert.equal(first.at, rep("2026-11-29T20:01:00Z"), "the first sighting trusts the report's own time");
    // a new report 5 s on, seen 300 ms after: the offset is learnt and the anchor is the report time plus it
    f.sessions = [playing({ LastPlaybackCheckInDate: "2026-11-29T20:01:05.0000000Z", PlayState: { PositionTicks: msToTicks(88_000), IsPaused: false } })];
    t = rep("2026-11-29T20:01:05.3Z");
    const second = (await j.playerState())!;
    assert.equal(second.progressMs, 88_000);
    assert.equal(second.at, rep("2026-11-29T20:01:05.3Z"));
    assert.equal(j.reportIntervalMs(), 5_000);
    // paused, and a video or nothing: null
    f.sessions = [playing({ PlayState: { PositionTicks: msToTicks(90_000), IsPaused: true } })];
    assert.equal((await j.playerState())!.playing, false);
    f.sessions = [session({ Id: "idle" })];
    assert.equal(await j.playerState(), null);
    f.sessions = [];
    assert.equal(await j.playerState(), null);
  });
});

const ps = (source: "spotify" | "jellyfin", playing: boolean, id = source): PlayerState => ({ trackId: id, name: id, artists: [], durationMs: 1, progressMs: 0, playing, at: 0, source });
const reads = (...results: Array<PlayerState | null | Error>) => {
  let n = 0;
  const f = async () => {
    const r = results[Math.min(n++, results.length - 1)];
    if (r instanceof Error) throw r;
    return r ?? null;
  };
  return Object.defineProperty(f, "count", { get: () => n });
};

test("karaoke follows whichever is playing; the one followed last when both or neither are", async () => {
  const sp = reads(ps("spotify", true), ps("spotify", false), ps("spotify", true));
  const jf = reads(ps("jellyfin", false), ps("jellyfin", true), ps("jellyfin", true));
  const p = combinePlayers({ spotify: sp, jellyfin: jf });
  assert.equal((await p())!.source, "spotify");
  assert.equal((await p())!.source, "jellyfin", "Spotify paused, Jellyfin playing");
  assert.equal((await p())!.source, "jellyfin", "both playing: the one followed last");
  const none = combinePlayers({ spotify: reads(null), jellyfin: reads(null) });
  assert.equal(await none(), null);
  const paused = combinePlayers({ spotify: reads(ps("spotify", false)), jellyfin: reads(ps("jellyfin", false)) });
  assert.equal((await paused())!.source, "spotify", "neither playing: Spotify at first");
});

test("karaoke's sources: one that fails is passed over; all failing throws Spotify's own sentence; Jellyfin unset changes nothing", async () => {
  const notConnected = new Error("Spotify isn't connected.");
  const down = new Error("Jellyfin can't be reached");
  assert.equal((await combinePlayers({ spotify: reads(notConnected), jellyfin: reads(ps("jellyfin", true)) })())!.source, "jellyfin");
  assert.equal(await combinePlayers({ spotify: reads(notConnected), jellyfin: reads(null) })(), null, "Jellyfin answered: nothing playing is an answer");
  assert.equal((await combinePlayers({ spotify: reads(ps("spotify", true)), jellyfin: reads(down) })())!.source, "spotify");
  await assert.rejects(combinePlayers({ spotify: reads(notConnected), jellyfin: reads(down) })(), /Spotify isn't connected/);
  await assert.rejects(combinePlayers({ spotify: reads(notConnected) })(), /Spotify isn't connected/, "no Jellyfin: as before");
  assert.equal((await combinePlayers({ spotify: reads(ps("spotify", true)) })())!.source, "spotify");
});

test("while Jellyfin plays, Spotify is read only now and then", async () => {
  let t = 0;
  const sp = reads(ps("spotify", false));
  const jf = reads(ps("jellyfin", true));
  const p = combinePlayers({ spotify: sp, jellyfin: jf, now: () => t });
  await p(); // Spotify read (followed last: Spotify), Jellyfin playing wins
  await p(); // Jellyfin is last now, and playing: Spotify's held
  const after = sp.count;
  t += 5_000;
  await p();
  assert.equal(sp.count, after, "not read again within the interval");
  t += SPOTIFY_WHILE_JELLYFIN_MS;
  const r = await p();
  assert.equal(sp.count, after + 1, "read again after it");
  assert.equal(r!.source, "jellyfin");
  // a Spotify that starts playing is then followed
  const sp2 = reads(ps("spotify", false), ps("spotify", true));
  const p2 = combinePlayers({ spotify: sp2, jellyfin: reads(ps("jellyfin", true)), now: () => t });
  assert.equal((await p2())!.source, "jellyfin");
  t += SPOTIFY_WHILE_JELLYFIN_MS + 1;
  assert.equal((await p2())!.source, "jellyfin", "both playing: stays with Jellyfin");
});

test("karaoke polls a Jellyfin song at its own pace and shows its title and exact duration to the lyrics lookup", async () => {
  const state: PlayerState = { ...ps("jellyfin", true, "jf:x"), name: "Dracula", artists: ["Tame Impala"], album: "Currents", durationMs: 200_000, progressMs: 5_000, at: 1_000_000, pollMs: 2_000 };
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const clock = { now: () => 1_000_100, setTimeout: (fn: () => void, ms: number) => (timers.push({ fn, ms }), timers.length), clearTimeout: () => {} };
  const asked: unknown[] = [];
  const k = new Karaoke({
    player: async () => state,
    lyrics: async (q) => (asked.push(q), { synced: "[00:01.00]Hello", offsetMs: 0 } as never),
    show: () => {},
    close: () => {},
    clock,
  });
  await k.start();
  assert.deepEqual(asked, [{ trackId: "jf:x", name: "Dracula", artists: ["Tame Impala"], album: "Currents", durationMs: 200_000 }]);
  assert.equal(timers.at(-1)!.ms, 2_000, "Jellyfin's own poll interval while playing");
  k.stop();
});
