// Car Songs when the phone connects to Android Auto (car-autoplay.ts): the setting, the debounce, the drive, the manners, the retry while
// the Jellyfin app has no session, and the real play path against a fake Jellyfin server. Nothing real is contacted and no play command
// goes to a phone: the fake clock never waits, and the fake Jellyfin is on loopback.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { CarAutoplay, MIN_GAP_MS, RETRY_EVERY_MS, RETRY_WINDOW_MS, type AutoplayDeps, type PhoneSample } from "../src/car-autoplay.ts";
import { reportConnected } from "../src/car.ts";
import { LastJellyfin, resumeAt, type LastTrack } from "../src/last-jellyfin.ts";
import { PhoneMedia } from "../src/phone-media.ts";
import { Jellyfin, JellyfinError, NO_SESSION, isPhoneSession, msToTicks, type JfSession } from "../src/jellyfin.ts";
import { updateSettings } from "../src/settings.ts";

const CALM = { mediaPlaying: false, inCall: false };

function fixture(o: Partial<AutoplayDeps> & { sessionAfter?: number; afterServerStart?: PhoneSample["playback"] } = {}) {
  // a fake phone: no Jellyfin session until something starts it, then it reads as [state]
  const phone: { on: boolean; state: PhoneSample["playback"] } = { on: false, state: "playing" };
  const phoneStarts: string[] = [];
  let t = 1_800_000_000_000;
  const played: boolean[] = [];
  const resumed: string[] = [];
  const logs: string[] = [];
  const started = t;
  const deps: AutoplayDeps = {
    now: () => t,
    mode: () => "shuffle",
    phoneSample: () => (phone.on ? { app: "Jellyfin", jellyfin: true, playback: phone.state, positionMs: 1000 } : undefined),
    phoneStart: async () => {
      phoneStarts.push("phone");
      phone.on = true;
      phone.state = "playing";
      return "Started from the phone";
    },
    spotifyPlaying: async () => false,
    play: async (shuffle) => {
      if (o.sessionAfter !== undefined && t - started < o.sessionAfter) throw new JellyfinError(NO_SESSION);
      played.push(shuffle);
      phone.on = true;
      phone.state = o.afterServerStart ?? "playing";
      return "Playing";
    },
    last: () => undefined,
    resume: async (last) => {
      if (o.sessionAfter !== undefined && t - started < o.sessionAfter) throw new JellyfinError(NO_SESSION);
      if (!last) return undefined;
      resumed.push(last.title);
      phone.on = true;
      phone.state = o.afterServerStart ?? "playing";
      return `Resumed ${last.title}`;
    },
    sleep: async (ms) => void (t += ms),
    log: (l) => void logs.push(l),
    ...o,
  };
  return { ap: new CarAutoplay(deps), phone, phoneStarts, played, resumed, logs, tick: (ms: number) => void (t += ms) };
}

test("a calm connection starts Car Songs shuffled by default", async () => {
  const { ap, played } = fixture();
  const r = await ap.connected(CALM);
  assert.equal(r.result, "started");
  assert.deepEqual(played, [true]);
});

test("in order when the setting says so; off does nothing", async () => {
  const a = fixture({ mode: () => "inorder" });
  assert.equal((await a.ap.connected(CALM)).result, "started");
  assert.deepEqual(a.played, [false]);
  const b = fixture({ mode: () => "off" });
  const r = await b.ap.connected(CALM);
  assert.deepEqual([r.result, b.played.length], ["skipped", 0]);
});

test("music already playing is left alone: the app's report, the phone's media sessions, or Spotify", async () => {
  for (const o of [{}, { phoneSample: () => ({ app: "Spotify", jellyfin: false, playback: "playing" as const, positionMs: 5000 }) }, { spotifyPlaying: async () => true }]) {
    const f = fixture(o);
    const r = await f.ap.connected({ mediaPlaying: Object.keys(o).length === 0, inCall: false });
    assert.equal(r.result, "skipped");
    assert.equal(f.played.length, 0);
  }
});

const LAST: LastTrack = { title: "Mr. Brightside", artist: "The Killers", queue: ["A", "Mr. Brightside", "B"], index: 1, positionMs: 83_000, durationMs: 222_000, wasPlaying: true, savedAt: 1 };

test("resume mode: starts the remembered song and does not shuffle a fresh playlist", async () => {
  const f = fixture({ mode: () => "resume", last: () => LAST });
  const r = await f.ap.connected(CALM);
  assert.equal(r.result, "started");
  assert.deepEqual(f.resumed, ["Mr. Brightside"]);
  assert.deepEqual(f.played, []);
});

test("resume mode with no memory, or a song that isn't in a playlist, falls back to Car Songs shuffled", async () => {
  const none = fixture({ mode: () => "resume" });
  assert.equal((await none.ap.connected(CALM)).result, "started");
  assert.deepEqual(none.played, [true]);
  const lost = fixture({ mode: () => "resume", last: () => LAST, resume: async () => undefined });
  assert.equal((await lost.ap.connected(CALM)).result, "started");
  assert.deepEqual(lost.played, [true]);
  assert.ok(lost.logs.some((l) => l.includes("resume found no song")));
});

test("resume mode obeys the same manners: off, a call, music playing, and not this drive", async () => {
  for (const [o, e] of [
    [{ mode: () => "off" as const }, CALM],
    [{}, { mediaPlaying: false, inCall: true }],
    [{}, { mediaPlaying: true, inCall: false }],
  ] as const) {
    const f = fixture({ mode: () => "resume", last: () => LAST, ...o });
    assert.equal((await f.ap.connected(e)).result, "skipped");
    assert.equal(f.resumed.length + f.played.length, 0);
  }
  const g = fixture({ mode: () => "resume", last: () => LAST });
  g.ap.skipThisDrive();
  assert.equal((await g.ap.connected(CALM)).result, "skipped");
});

test("resume mode retries while the Jellyfin app has no session, then resumes", async () => {
  const f = fixture({ mode: () => "resume", last: () => LAST, sessionAfter: 15_000, phoneStart: async () => undefined });
  assert.equal((await f.ap.connected(CALM)).result, "started");
  assert.deepEqual(f.resumed, ["Mr. Brightside"]);
});

test("a Spotify that can't be read doesn't stop it", async () => {
  const f = fixture({ spotifyPlaying: async () => { throw new Error("offline"); } });
  assert.equal((await f.ap.connected(CALM)).result, "started");
});

test("never during a phone call", async () => {
  const f = fixture();
  const r = await f.ap.connected({ mediaPlaying: false, inCall: true });
  assert.equal(r.result, "skipped");
  assert.equal(f.played.length, 0);
});

test("once per drive, and not again within ten minutes even after leaving", async () => {
  const f = fixture();
  assert.equal((await f.ap.connected(CALM)).result, "started");
  f.tick(60_000);
  assert.equal((await f.ap.connected(CALM)).result, "skipped", "the same drive");
  f.ap.left();
  f.tick(60_000);
  assert.equal((await f.ap.connected(CALM)).result, "skipped", "a dropout and back within ten minutes");
  f.ap.left();
  f.tick(MIN_GAP_MS);
  f.phone.on = false; // the first drive's music stopped when the car was switched off
  assert.equal((await f.ap.connected(CALM)).result, "started", "a new drive later");
  assert.equal(f.played.length, 2);
});

test("'not this drive' holds for the drive, also when said before setting off, and ends with it", async () => {
  const f = fixture();
  f.ap.skipThisDrive();
  f.ap.left(); // a repeated "not in the car" must not undo it
  assert.equal((await f.ap.connected(CALM)).result, "skipped");
  assert.equal(f.ap.status().skippingThisDrive, true);
  f.ap.left();
  assert.equal(f.ap.status().skippingThisDrive, false);
  f.tick(MIN_GAP_MS);
  assert.equal((await f.ap.connected(CALM)).result, "started");
  const g = fixture();
  g.ap.skipThisDrive();
  g.ap.allowThisDrive();
  assert.equal((await g.ap.connected(CALM)).result, "started");
});

test("no Jellyfin session yet: it retries every few seconds and starts when the app appears", async () => {
  const f = fixture({ sessionAfter: 20_000, phoneStart: async () => undefined });
  const r = await f.ap.connected(CALM);
  assert.equal(r.result, "started");
  assert.equal(f.played.length, 1);
});

test("no session for the whole window: one quiet line, a note for later, and no more tries", async () => {
  const f = fixture({ sessionAfter: 10 * 60_000, phoneStart: async () => undefined });
  const r = await f.ap.connected(CALM);
  assert.equal(r.result, "failed");
  assert.equal(f.logs.filter((l) => l.includes("couldn't start")).length, 1);
  assert.match(f.ap.status().lastProblem ?? "", /Couldn't start Car Songs/);
  assert.ok(RETRY_WINDOW_MS / RETRY_EVERY_MS >= 9);
});

test("something starting on the phone while it waits for a session ends the wait", async () => {
  let playing = false;
  const f = fixture({ sessionAfter: 60_000, phoneStart: async () => undefined, phoneSample: () => (playing ? { app: "Spotify", jellyfin: false, playback: "playing" as const, positionMs: 5 } : undefined), sleep: async () => void (playing = true) });
  const r = await f.ap.connected(CALM);
  assert.equal(r.result, "skipped");
  assert.equal(f.played.length, 0);
});

const jf = (playback: PhoneSample["playback"]): PhoneSample => ({ app: "Jellyfin", jellyfin: true, playback, positionMs: 0 });

test("a paused or buffering Jellyfin session at connect (Android Auto's own resume) does not stop the start, even if the car app saw media", async () => {
  for (const state of ["paused", "buffering", "stopped"] as const) {
    const f = fixture({ phoneSample: () => jf(state) });
    const r = await f.ap.connected({ mediaPlaying: true, inCall: false });
    assert.equal(r.result, "started", state);
    assert.equal(f.played.length, 1, state);
    assert.match(f.ap.status().lastConnection ?? "", /phone reading: Jellyfin .*not playing/);
  }
  assert.equal(fixture({ phoneSample: () => jf("paused") }).ap.wantsWake({ mediaPlaying: true, inCall: false }), true);
});

test("real playing music is not interrupted: another app playing, or Jellyfin still playing two seconds later", async () => {
  const spotify = fixture({ phoneSample: () => ({ app: "Spotify", jellyfin: false, playback: "playing", positionMs: 9000 }) });
  assert.equal((await spotify.ap.connected(CALM)).result, "skipped");
  const steady = fixture({ phoneSample: () => jf("playing") });
  assert.equal((await steady.ap.connected(CALM)).result, "skipped");
  assert.equal(steady.played.length + spotify.played.length, 0);
  // a Jellyfin that flashes "playing" and is paused two seconds on is not real playing
  let reads = 0;
  const flash = fixture({ phoneSample: () => jf(reads++ === 0 ? "playing" : "paused") });
  assert.equal((await flash.ap.connected(CALM)).result, "started");
});

test("a call at connect starts nothing, even with a paused Jellyfin session", async () => {
  const f = fixture({ phoneSample: () => jf("paused") });
  assert.equal((await f.ap.connected({ mediaPlaying: false, inCall: true })).result, "skipped");
  assert.deepEqual([f.played.length, f.phoneStarts.length], [0, 0]);
});

test("a start that leaves the session paused is retried once through the phone's own start, and the record says so", async () => {
  const f = fixture({ afterServerStart: "paused" });
  const r = await f.ap.connected(CALM);
  assert.equal(r.result, "started");
  assert.deepEqual([f.played.length, f.phoneStarts.length], [1, 1]);
  const text = f.ap.status().lastConnection ?? "";
  assert.match(text, /trying the phone's own start/);
  assert.match(text, /verified: playing/);
  assert.equal(f.ap.status().lastProblem, undefined);
});

test("a start that never plays on either route is recorded as not confirmed, with a note, and is not retried more", async () => {
  const f = fixture({ afterServerStart: "paused", phoneStart: async () => "Started from the phone" });
  const r = await f.ap.connected(CALM);
  assert.equal(r.result, "started");
  assert.match(f.ap.status().lastConnection ?? "", /NOT confirmed playing/);
  assert.match(f.ap.status().lastProblem ?? "", /couldn't confirm/);
});

test("no server session: the phone's own start is tried at once", async () => {
  const f = fixture({ sessionAfter: 20_000 });
  const r = await f.ap.connected(CALM);
  assert.equal(r.result, "started");
  assert.deepEqual([f.played.length, f.phoneStarts.length], [0, 1]);
});

test("another failure (Jellyfin refuses) isn't retried", async () => {
  let tries = 0;
  const f = fixture({ play: async () => { tries++; throw new JellyfinError("No playlist called \"Car Songs\""); } });
  assert.equal((await f.ap.connected(CALM)).result, "failed");
  assert.equal(tries, 1);
});

test("a later success clears the note", async () => {
  let ok = false;
  const f = fixture({ play: async () => { if (!ok) throw new JellyfinError("Jellyfin can't be reached"); return "Playing"; } });
  await f.ap.connected(CALM);
  assert.ok(f.ap.status().lastProblem);
  f.ap.left();
  f.tick(MIN_GAP_MS);
  ok = true;
  await f.ap.connected(CALM);
  assert.equal(f.ap.status().lastProblem, undefined);
});

test("the endpoint answers at once, checks its body, and hands the event on", async () => {
  const f = fixture();
  assert.equal(reportConnected(null, f.ap).status, 400);
  assert.equal(reportConnected({ mediaPlaying: "no", inCall: false }, f.ap).status, 400);
  assert.equal(reportConnected({ mediaPlaying: false, inCall: false }, f.ap).status, 200);
  await new Promise((r) => setImmediate(r));
  assert.equal(f.played.length, 1);
});

test("the reply says wake only when HQ is about to try", async () => {
  const f = fixture();
  assert.equal(reportConnected({ mediaPlaying: false, inCall: false }, f.ap).json.wake, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(reportConnected({ mediaPlaying: false, inCall: false }, f.ap).json.wake, false, "the same drive");
  assert.equal(fixture({ mode: () => "off" }).ap.wantsWake(CALM), false);
  assert.equal(fixture().ap.wantsWake({ mediaPlaying: true, inCall: false }), false);
  assert.equal(fixture().ap.wantsWake({ mediaPlaying: false, inCall: true }), false);
  const g = fixture();
  g.ap.skipThisDrive();
  assert.equal(g.ap.wantsWake(CALM), false);
});

test("the setting: shuffle, inorder or off, null back to the default, anything else refused", async () => {
  const world = { settings: { startupChannel: "last", voiceOn: true }, brains: [], channels: new Map(), changed() {} } as never;
  const w = world as { settings: { carAutoplay?: string } };
  await updateSettings(world, { carAutoplay: "inorder" });
  assert.equal(w.settings.carAutoplay, "inorder");
  await updateSettings(world, { carAutoplay: null });
  assert.equal(w.settings.carAutoplay, undefined);
  await assert.rejects(updateSettings(world, { carAutoplay: "loud" as never }), /carAutoplay must be one of/);
});

// ── the real play path, against a fake Jellyfin ──

const USER = "dfe96401fb7a44f4bf4d4ddb718a2357";
const song = (n: number) => ({ Id: `id${n}`, Name: `Song ${n}`, Type: "Audio", MediaType: "Audio", Artists: ["A"], RunTimeTicks: msToTicks(1000) });

test("Jellyfin.play with only: sends to the phone's session, not a browser's, and shuffles when asked", async () => {
  const sessions: JfSession[] = [
    { Id: "web", Client: "Jellyfin Web", SupportsRemoteControl: true, LastActivityDate: "2026-11-29T20:10:00Z" },
    { Id: "phone", Client: "Jellyfin Android", DeviceName: "Pixel", SupportsRemoteControl: true, LastActivityDate: "2026-11-29T20:00:00Z" },
  ];
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    seen.push(`${req.method} ${url.pathname}`);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/Sessions") return void res.end(JSON.stringify(sessions));
    if (url.pathname === "/Items") return void res.end(JSON.stringify({ Items: [{ Id: "pl1", Name: "Car Songs", Type: "Playlist" }] }));
    if (url.pathname === "/Playlists/pl1/Items") return void res.end(JSON.stringify({ Items: [1, 2, 3, 4, 5, 6].map(song) }));
    if (url.pathname === "/Sessions/phone/Playing") {
      seen.push(url.searchParams.get("itemIds") ?? "");
      return void res.end();
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as AddressInfo).port;
    const jf = new Jellyfin({
      login: () => ({ key: "k".repeat(32), userId: USER }),
      now: () => Date.now(),
      baseUrl: () => "https://jellyfin.artzima.dev",
      fetch: (url, init) => fetch(String(url).replace(/^https:\/\/jellyfin\.artzima\.dev/, `http://127.0.0.1:${port}`), init),
    });
    assert.equal(isPhoneSession(sessions[0]!), false);
    await jf.play({ playlist: "Car Songs", shuffle: false, only: isPhoneSession });
    assert.ok(seen.includes("POST /Sessions/phone/Playing"), seen.join(", "));
    assert.ok(!seen.some((l) => l.includes("/Sessions/web/")));
    assert.equal(seen[seen.indexOf("POST /Sessions/phone/Playing") + 1], "id1,id2,id3,id4,id5,id6", "in order");
    await jf.play({ playlist: "Car Songs", shuffle: true, only: isPhoneSession });
    const order = seen[seen.lastIndexOf("POST /Sessions/phone/Playing") + 1]!.split(",");
    assert.deepEqual([...order].sort(), ["id1", "id2", "id3", "id4", "id5", "id6"]);
    // no phone session at all: the same sentence as ever, so the retry knows to wait
    sessions.splice(1, 1);
    await assert.rejects(jf.play({ playlist: "Car Songs", only: isPhoneSession }), (e: Error) => e.message === NO_SESSION);
  } finally {
    server.close();
  }
});
