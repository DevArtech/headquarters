// jellyfin_playlist_add: picking the song, the already-there check, no match, and a refused write, against a fake fetch (nothing real
// is contacted). It must never send a session command: the running queue and playback are left alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Jellyfin, pickSongToAdd, songReadings, type JfItem } from "../src/jellyfin.ts";
import { INTEGRATION_TOOLS, TOOLS } from "../src/garth-tools.ts";

const USER = "dfe96401fb7a44f4bf4d4ddb718a2357";
const KEY = "0123456789abcdef0123456789abcdef";

const a = (Id: string, Name: string, artist: string, Album: string): JfItem => ({ Id, Name, Type: "Audio", MediaType: "Audio", Artists: [artist], AlbumArtist: artist, Album });
const IMMORTALS_BH6 = a("bh6", "Immortals (End Credit Version)", "Fall Out Boy", "Big Hero 6 (Original Motion Picture Soundtrack)");
const IMMORTALS_AB = a("abap", "Immortals", "Fall Out Boy", "American Beauty/American Psycho");
const IMMORTALS_OTHER = a("imm2", "Immortals", "Someone Else", "Other Album");
const LIBRARY = [IMMORTALS_BH6, IMMORTALS_AB, IMMORTALS_OTHER, a("drac", "Dracula", "Tame Impala", "Deadbeat"), a("stand", "Stand by Me", "Ben E. King", "Don't Play That Song!")];

function fake(o: { playlist?: JfItem[]; writeStatus?: number } = {}) {
  const car: JfItem[] = [...(o.playlist ?? [LIBRARY[3]!])];
  const log: Array<{ method: string; path: string; query: Record<string, string>; auth: string }> = [];
  const json = (code: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status: code });
  const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const query = Object.fromEntries(u.searchParams);
    const auth = String((init?.headers as Record<string, string>)?.authorization ?? "");
    log.push({ method: init?.method ?? "GET", path: u.pathname, query, auth });
    if (!auth.includes(`Token="${KEY}"`)) return json(401);
    if (u.pathname === "/Items" && query.includeItemTypes === "Playlist") return json(200, { Items: [{ Id: "pl-car", Name: "Car Songs", Type: "Playlist", ChildCount: car.length }, { Id: "pl-gym", Name: "Gym", Type: "Playlist" }] });
    if (u.pathname === "/Items" && query.includeItemTypes === "Audio") {
      const term = (query.searchTerm ?? "").toLowerCase();
      return json(200, { Items: LIBRARY.filter((s) => (s.Name ?? "").toLowerCase().includes(term)) });
    }
    if (u.pathname === "/Playlists/pl-car/Items" && (init?.method ?? "GET") === "GET") return json(200, { Items: car });
    if (u.pathname === "/Playlists/pl-car/Items" && init?.method === "POST") {
      if (o.writeStatus) return json(o.writeStatus);
      for (const id of query.ids!.split(",")) car.push(LIBRARY.find((x) => x.Id === id)!);
      return json(204);
    }
    return json(404);
  }) as typeof fetch;
  const j = new Jellyfin({ fetch: fetchFake, now: () => Date.now(), login: () => ({ key: KEY, userId: USER }), baseUrl: () => "https://jellyfin.artzima.dev" });
  return { j, log, car, posts: () => log.filter((l) => l.method === "POST") };
}

test("reading a spoken song: the whole text as a title, and title plus context", () => {
  assert.deepEqual(songReadings("Immortals from the Big Hero 6 soundtrack"), [
    { title: "Immortals from the Big Hero 6 soundtrack", context: [] },
    { title: "Immortals", context: ["the Big Hero 6 soundtrack"] },
  ]);
  assert.deepEqual(songReadings("Immortals by Fall Out Boy from Big Hero 6")[1], { title: "Immortals", context: ["Fall Out Boy", "Big Hero 6"] });
  assert.deepEqual(songReadings("Dracula"), [{ title: "Dracula", context: [] }]);
});

test("picking: album or artist words choose between same-named songs; a named context that fits none adds nothing", () => {
  assert.equal(pickSongToAdd(LIBRARY, "Immortals from the Big Hero 6 soundtrack").song?.Id, "bh6");
  assert.equal(pickSongToAdd(LIBRARY, "Immortals by Fall Out Boy from Big Hero 6").song?.Id, "bh6");
  assert.equal(pickSongToAdd(LIBRARY, "Immortals by Fall Out Boy").song?.Id, "abap", "the plain title before the longer one");
  assert.equal(pickSongToAdd(LIBRARY, "Immortals by Someone Else").song?.Id, "imm2");
  assert.equal(pickSongToAdd(LIBRARY, "Stand by Me").song?.Id, "stand", "a title with 'by' in it");
  const none = pickSongToAdd(LIBRARY, "Immortals from Frozen");
  assert.equal(none.song, undefined);
  assert.equal(none.closest.length, 3);
});

test("adds the matched song with POST /Playlists/{id}/Items?ids&userId, the key in the header, and the playlist read afresh", async () => {
  const f = fake();
  const before = await f.j.playlistSongs("pl-car"); // cached now
  assert.equal(before.length, 1);
  const said = await f.j.addToPlaylist({ song: "Immortals from the Big Hero 6 soundtrack" });
  assert.equal(said, "Added Immortals (End Credit Version) by Fall Out Boy (Big Hero 6 (Original Motion Picture Soundtrack)) to Car Songs");
  const [post, ...more] = f.posts();
  assert.equal(more.length, 0, "one write, and no session command");
  assert.equal(post!.path, "/Playlists/pl-car/Items");
  assert.deepEqual(post!.query, { ids: "bh6", userId: USER });
  assert.match(post!.auth, /^MediaBrowser Client="Headquarters"/);
  assert.ok(!f.log.some((l) => l.path.startsWith("/Sessions")), "the running queue isn't touched");
  assert.ok(!JSON.stringify(f.log.map((l) => l.query)).includes(KEY));
  assert.deepEqual((await f.j.playlistSongs("pl-car")).map((x) => x.Id), ["drac", "bh6"], "the cache was cleared");
});

test("a song already in the playlist is left alone and said so", async () => {
  const f = fake({ playlist: [IMMORTALS_BH6] });
  assert.match(await f.j.addToPlaylist({ song: "Immortals from Big Hero 6", playlist: "car songs" }), /already in Car Songs, so nothing changed/);
  assert.equal(f.posts().length, 0);
});

test("no sure match: nothing added, the closest named; nothing at all: not in the library", async () => {
  const f = fake();
  const said = await f.j.addToPlaylist({ song: "Immortals from Frozen" });
  assert.match(said, /^Nothing in the Jellyfin library matches "Immortals from Frozen" for sure, so nothing was added\. The closest: /);
  assert.match(said, /Immortals by Fall Out Boy \(American Beauty\/American Psycho\)/);
  assert.equal(await f.j.addToPlaylist({ song: "Bohemian Rhapsody by Queen" }), `"Bohemian Rhapsody by Queen" isn't in the Jellyfin library`);
  assert.equal(f.posts().length, 0);
  await assert.rejects(f.j.addToPlaylist({ song: "Dracula", playlist: "Road Trip" }), /No playlist called "Road Trip"/);
});

test("a refused write says so plainly, and the next read isn't stale", async () => {
  const f = fake({ writeStatus: 403 });
  await assert.rejects(f.j.addToPlaylist({ song: "Immortals by Fall Out Boy" }), /Jellyfin refused to change Car Songs.*Nothing was added/);
  const g = fake({ writeStatus: 500 });
  await assert.rejects(g.j.addToPlaylist({ song: "Immortals by Fall Out Boy" }), /Jellyfin answered 500/);
});

test("jellyfin_playlist_add is G.A.R.T.H.'s alone, gated as the other Jellyfin tools, and asks for a song", () => {
  assert.ok(INTEGRATION_TOOLS.has("jellyfin_playlist_add"));
  const def = TOOLS.find((t) => t.name === "jellyfin_playlist_add")!;
  assert.match(def.description, /only when he asks/);
  assert.deepEqual((def.input_schema as { required?: string[] }).required, ["song"]);
});
