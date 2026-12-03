// Car Songs resuming from the last Jellyfin song (last-jellyfin.ts, Jellyfin.resume): the memory on disk, the position rule, and the
// playlist started at the song in the order the app had, against a fake Jellyfin on loopback. No play command goes to a real phone.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Jellyfin, isPhoneSession, msToTicks, type JfItem } from "../src/jellyfin.ts";
import { LastJellyfin, resumeAt } from "../src/last-jellyfin.ts";
import { PhoneMedia } from "../src/phone-media.ts";
import { updateSettings } from "../src/settings.ts";

const USER = "dfe96401fb7a44f4bf4d4ddb718a2357";
const song = (n: number): JfItem => ({ Id: `id${n}`, Name: `Song ${n}`, Type: "Audio", MediaType: "Audio", Artists: ["A"], RunTimeTicks: msToTicks(1000) });

const pt = (o: Record<string, unknown> = {}) => ({
  package: "org.jellyfin.mobile", app: "Jellyfin", title: "Song 3", artist: "A", durationMs: 200_000, playback: "playing", positionMs: 83_000, ageMs: 0,
  can: ["play"], queueKey: "k", queueTotal: 5, queueOffset: 0, queueId: 11,
  queue: [4, 3, 1, 2, 5].map((n, i) => ({ id: 10 + i, title: `Song ${n}`, sub: "A" })), ...o,
});

test("resumeAt: past ten seconds and not within fifteen of the end, else the start of the song", () => {
  assert.equal(resumeAt({ positionMs: 10_000, durationMs: 200_000 }), 0);
  assert.equal(resumeAt({ positionMs: 10_001, durationMs: 200_000 }), 10_001);
  assert.equal(resumeAt({ positionMs: 185_000, durationMs: 200_000 }), 0);
  assert.equal(resumeAt({ positionMs: 184_000, durationMs: 200_000 }), 184_000);
  assert.equal(resumeAt({ positionMs: 90_000, durationMs: 0 }), 90_000, "no length known");
});

test("the memory keeps the Jellyfin song with its queue order and position, on disk across a restart, and ignores other apps", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-last-"));
  const file = path.join(dir, "last.json");
  try {
    let now = 1_800_000_000_000;
    const media = new PhoneMedia(() => now);
    const mem = new LastJellyfin(file, () => now);
    mem.attach(media);
    media.accept(JSON.stringify({ access: true, rttMs: 0, session: pt({ package: "com.spotify.music", title: "Not Jellyfin" }) }));
    assert.equal(mem.get(), undefined);
    media.accept(JSON.stringify({ access: true, rttMs: 0, session: pt() }));
    const got = mem.get()!;
    assert.deepEqual([got.title, got.index, got.wasPlaying], ["Song 3", 1, true]);
    assert.ok(Math.abs(got.positionMs - 83_000) < 50);
    assert.deepEqual(got.queue, ["Song 4", "Song 3", "Song 1", "Song 2", "Song 5"], "the shuffled order, as played");
    // paused later: the position then is kept; a stopped, empty report forgets nothing
    now += 5_000;
    media.accept(JSON.stringify({ access: true, rttMs: 0, session: pt({ playback: "paused", positionMs: 90_000 }) }));
    media.accept(JSON.stringify({ access: true, rttMs: 0, session: pt({ playback: "stopped", title: "", positionMs: 0 }) }));
    assert.deepEqual([mem.get()!.title, mem.get()!.positionMs, mem.get()!.wasPlaying], ["Song 3", 90_000, false]);
    // a restart: a new store over the same file
    const again = new LastJellyfin(undefined);
    again.open(file);
    assert.equal(again.get()?.title, "Song 3");
    assert.equal(again.get()?.positionMs, 90_000);
    assert.equal(fs.statSync(file).mode & 0o077, 0, "the file is private");
    // a damaged file is no memory
    fs.writeFileSync(file, "{nope");
    assert.equal(new LastJellyfin(file).get(), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Seen { play: URL[]; seek: URL[]; history: boolean }

async function withJellyfin(fn: (jf: Jellyfin, seen: Seen) => Promise<void>) {
  const seen: Seen = { play: [], seek: [], history: false };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/Sessions" && req.method === "GET") return void res.end(JSON.stringify([{ Id: "phone", Client: "Jellyfin Android", SupportsRemoteControl: true, LastActivityDate: "2026-11-29T20:00:00Z" }]));
    if (url.pathname === "/Items") {
      if (url.searchParams.get("includeItemTypes") === "Playlist") return void res.end(JSON.stringify({ Items: [{ Id: "pl1", Name: "Car Songs", Type: "Playlist", ChildCount: 6 }] }));
      if (url.searchParams.get("filters") === "IsPlayed") {
        seen.history = true;
        return void res.end(JSON.stringify({ Items: [song(3)] }));
      }
    }
    if (url.pathname === "/Playlists/pl1/Items") return void res.end(JSON.stringify({ Items: [1, 2, 3, 4, 5, 6].map(song) }));
    if (url.pathname === "/Sessions/phone/Playing") return void (seen.play.push(url), res.end());
    if (url.pathname === "/Sessions/phone/Playing/Seek") return void (seen.seek.push(url), res.end());
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as AddressInfo).port;
    await fn(
      new Jellyfin({
        login: () => ({ key: "k".repeat(32), userId: USER }),
        now: () => Date.now(),
        baseUrl: () => "https://jellyfin.artzima.dev",
        fetch: (url, init) => fetch(String(url).replace(/^https:\/\/jellyfin\.artzima\.dev/, `http://127.0.0.1:${port}`), init),
      }),
      seen,
    );
  } finally {
    server.close();
  }
}

test("Jellyfin.resume: a shuffled queue keeps its order and starts at the song, seeking to where he stopped", async () => {
  await withJellyfin(async (jf, seen) => {
    const said = await jf.resume({ title: "Song 3", queue: ["Song 6", "Song 3", "Song 1", "Song 2", "Song 5", "Song 4"], index: 1, positionMs: 83_000, only: isPhoneSession, settleMs: 0 });
    assert.match(said ?? "", /Resumed Song 3 by A at 1:23 in its playlist \(6 songs\)/);
    assert.equal(seen.play[0]!.searchParams.get("itemIds"), "id6,id3,id1,id2,id5,id4", "the order the app had");
    assert.equal(seen.play[0]!.searchParams.get("startIndex"), "1");
    assert.equal(seen.seek[0]!.searchParams.get("seekPositionTicks"), String(msToTicks(83_000)));
  });
});

test("Jellyfin.resume: from the start of the song when no position is given; the playlist's own order without a queue", async () => {
  await withJellyfin(async (jf, seen) => {
    await jf.resume({ title: "Song 4", artist: "A", positionMs: 0, only: isPhoneSession, settleMs: 0 });
    assert.equal(seen.play[0]!.searchParams.get("itemIds"), "id1,id2,id3,id4,id5,id6");
    assert.equal(seen.play[0]!.searchParams.get("startIndex"), "3");
    assert.equal(seen.seek.length, 0);
  });
});

test("Jellyfin.resume: a song that isn't in Car Songs plays nothing and gives undefined", async () => {
  await withJellyfin(async (jf, seen) => {
    assert.equal(await jf.resume({ title: "Not Here", only: isPhoneSession, settleMs: 0 }), undefined);
    assert.equal(seen.play.length, 0);
  });
});

test("the server's own play history can name the song when nothing is remembered", async () => {
  await withJellyfin(async (jf, seen) => {
    const item = await jf.lastPlayedSong();
    assert.equal(item?.Name, "Song 3");
    assert.equal(seen.history, true);
    assert.ok(await jf.resume({ title: item!.Name!, artist: item!.Artists?.[0], playlist: "Car Songs", only: isPhoneSession, settleMs: 0 }));
    assert.equal(seen.play[0]!.searchParams.get("startIndex"), "2");
  });
});

test("the setting accepts resume, and null goes back to the default", async () => {
  const world = { settings: { startupChannel: "last", voiceOn: true }, brains: [], channels: new Map(), changed() {} } as never;
  const w = world as { settings: { carAutoplay?: string } };
  await updateSettings(world, { carAutoplay: "resume" });
  assert.equal(w.settings.carAutoplay, "resume");
  await updateSettings(world, { carAutoplay: null });
  assert.equal(w.settings.carAutoplay, undefined);
});
