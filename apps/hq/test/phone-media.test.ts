// What the phone's media sessions say is playing (phone-media.ts): the report endpoint's rules, staleness, the exact anchor, commands and
// their answers, the jellyfin_* tools' preference for the phone and fallback to the server, and karaoke following it. Nothing real is
// contacted: the phone and the command stream are fakes, and no clock but the fake one is read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JellyfinError } from "../src/jellyfin.ts";
import { PhonePlayer } from "../src/jellyfin-phone.ts";
import { phoneOrJellyfin, combinePlayers } from "../src/karaoke.ts";
import { MAX_BODY_CHARS, MAX_QUEUE, PhoneMedia, STALE_PLAYING_MS, STALE_RESTING_MS } from "../src/phone-media.ts";
import type { PlayerState } from "../src/spotify.ts";

const T = 1_800_000_000_000;
const queue = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 100 + i, title: `Song ${i + 1}`, sub: `Artist ${i + 1}` }));

function session(o: Record<string, unknown> = {}) {
  return {
    package: "org.jellyfin.mobile", app: "Jellyfin", title: "Dracula", artist: "Tame Impala", album: "Currents", durationMs: 200_000,
    playback: "playing", positionMs: 60_000, ageMs: 40, anchorEpochMs: 1, speed: 1, can: ["play", "pause", "next", "previous", "seek", "skipToQueueItem"],
    queueKey: "k1-5", queueTotal: 5, queueOffset: 0, queueId: 102, queue: queue(5), ...o,
  };
}
const report = (m: PhoneMedia, s: unknown, extra: Record<string, unknown> = {}) => m.accept(JSON.stringify({ access: true, rttMs: 60, session: s, ...extra }));

function fixture() {
  let now = T;
  const media = new PhoneMedia(() => now, 60);
  const sent: Array<Record<string, unknown>> = [];
  let link = { send: (f: string) => void sent.push(JSON.parse(f)) };
  return { media, sent, link: () => link, tick: (ms: number) => void (now += ms), at: () => now, setLink: (l: typeof link) => void (link = l) };
}

// ── the endpoint ──

test("a report is kept, and its anchor is HQ's receipt time less the age and half the round trip", () => {
  const { media } = fixture();
  assert.equal(report(media, session()).status, 200);
  const t = media.current()!;
  assert.equal(t.title, "Dracula");
  assert.equal(t.at, T - 40 - 30, "the age (40) and half the phone's last round trip (60 / 2)");
  assert.equal(t.positionMs, 60_000);
  assert.equal(t.queue.length, 5);
  assert.equal(media.positionNow(t, T + 1_000), 60_000 + 1_000 + 70, "exact: the position moved on by the time since the anchor");
  assert.equal(media.summary().notificationAccess, "granted");
});

test("a paused song's position stays put, a speed counts, and the end caps it", () => {
  const { media } = fixture();
  report(media, session({ playback: "paused" }));
  assert.equal(media.positionNow(media.current()!, T + 50_000), 60_000);
  report(media, session({ speed: 2, ageMs: 0 }), { rttMs: 0 });
  assert.equal(media.positionNow(media.current()!, T + 1_000), 62_000);
  assert.equal(media.positionNow(media.current()!, T + 10 * 60_000), 200_000);
});

test("bad reports change nothing: not JSON, no access flag, an unknown playback, a bad queue, an oversized body", () => {
  const { media } = fixture();
  report(media, session());
  assert.equal(media.accept("nope").status, 400);
  assert.equal(media.accept(JSON.stringify({ session: session() })).status, 400);
  assert.equal(report(media, session({ playback: "exploding" })).status, 400);
  assert.equal(report(media, session({ package: "" })).status, 400);
  assert.equal(report(media, session({ queue: [{ id: "x", title: 1 }] })).status, 400);
  assert.equal(report(media, session({ queue: queue(MAX_QUEUE + 1) })).status, 400);
  assert.equal(media.accept("x".repeat(MAX_BODY_CHARS + 1)).status, 413);
  assert.equal(media.current()?.title, "Dracula", "still the good one");
});

test("text is cleaned and cut: controls out, 200 characters at most", () => {
  const { media } = fixture();
  report(media, session({ title: `A\u0000B\n${"x".repeat(500)}`, queue: [{ id: 1, title: "Q\u0007R" }] }));
  const t = media.current()!;
  assert.ok(!/[\u0000-\u001f]/.test(t.title));
  assert.equal(t.title.length, 200);
  assert.equal(t.queue[0]!.title, "Q R");
});

test("reports are rate limited, per ten seconds", () => {
  const { media, tick } = fixture();
  let last = 200;
  for (let i = 0; i < 41; i++) last = report(media, session()).status;
  assert.equal(last, 429);
  tick(10_001);
  assert.equal(report(media, session()).status, 200);
});

test("staleness: playing goes stale after 30 s without a heartbeat, paused after 150 s", () => {
  const f = fixture();
  report(f.media, session());
  f.tick(STALE_PLAYING_MS);
  assert.ok(f.media.current());
  f.tick(1);
  assert.equal(f.media.current(), undefined);
  assert.equal(f.media.connected(), true, "the reader is still seen as there until the longer limit");
  report(f.media, session({ playback: "paused" }));
  f.tick(STALE_RESTING_MS);
  assert.ok(f.media.current());
  f.tick(1);
  assert.equal(f.media.current(), undefined);
  assert.equal(f.media.connected(), false);
});

test("no session and no access are told apart, and neither is a track", () => {
  const { media } = fixture();
  assert.equal(media.summary().reading, "nothing reported yet");
  assert.equal(media.accept(JSON.stringify({ access: true, session: null })).status, 200);
  assert.equal(media.current(), undefined);
  assert.equal(media.connected(), true);
  assert.equal(media.accept(JSON.stringify({ access: false, session: null })).status, 200);
  assert.match(String(media.summary().notificationAccess), /not granted/);
  media.clear();
  assert.equal(media.connected(), false);
});

test("a heartbeat without the queue keeps the one held, and one that doesn't match asks for it", () => {
  const { media } = fixture();
  report(media, session());
  const beat = session({ queue: undefined, positionMs: 70_000 });
  const r = report(media, beat);
  assert.equal(r.json.needQueue, undefined);
  assert.equal(media.current()!.queue.length, 5);
  assert.equal(media.current()!.positionMs, 70_000);
  const other = report(media, session({ queue: undefined, queueKey: "different-9", queueTotal: 9 }));
  assert.equal(other.json.needQueue, true);
  assert.equal(media.current()!.queue.length, 0);
  // after an HQ restart nothing is held either
  const fresh = fixture().media;
  assert.equal(report(fresh, session({ queue: undefined })).json.needQueue, true);
});

// ── commands ──

test("a command goes to the stream with an id and the package, and the app's answer resolves it", async () => {
  const f = fixture();
  f.media.attach(f.link());
  const p = f.media.command({ cmd: "seek", positionMs: 61_500 }, "org.jellyfin.mobile");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.cmd, "seek");
  assert.equal(f.sent[0]!.positionMs, 61_500);
  assert.equal(f.sent[0]!.package, "org.jellyfin.mobile");
  assert.match(String(f.sent[0]!.id), /^[0-9a-f]{16}$/);
  assert.equal(f.media.ack({ id: f.sent[0]!.id, result: "done" }).status, 200);
  assert.deepEqual(await p, { result: "done" });
});

test("a refusal carries its note, an unknown id or result is ignored or refused, and silence is 'no answer'", async () => {
  const f = fixture();
  f.media.attach(f.link());
  const p = f.media.command({ cmd: "next" });
  f.media.ack({ id: f.sent[0]!.id, result: "refused", note: "That song isn't in the queue any more" });
  assert.deepEqual(await p, { result: "refused", note: "That song isn't in the queue any more" });
  assert.equal(f.media.ack({ id: "nothing waits", result: "done" }).status, 200, "late or repeated answers are harmless");
  assert.equal(f.media.ack({ id: "x", result: "mystery" }).status, 400);
  assert.equal(f.media.ack(null).status, 400);
  assert.deepEqual(await f.media.command({ cmd: "pause" }), { result: "no answer" });
});

test("with no stream held there's no link, and nothing is sent; a replaced or closed stream stops getting commands", async () => {
  const f = fixture();
  assert.deepEqual(await f.media.command({ cmd: "pause" }), { result: "no link" });
  const first = f.link();
  f.media.attach(first);
  const second = { send: (frame: string) => void f.sent.push({ second: JSON.parse(frame) }) };
  f.media.attach(second);
  f.media.detach(first);
  assert.equal(f.media.linked, true, "the old stream closing doesn't drop the new one");
  void f.media.command({ cmd: "pause" });
  assert.ok("second" in f.sent[0]!);
  f.media.detach(second);
  assert.equal(f.media.linked, false);
});

// ── waking the Jellyfin app (car app 0.1.22 on) ──

test("wake: only the Jellyfin app may be woken; any other package is refused and nothing is sent", async () => {
  const f = fixture();
  report(f.media, null, { features: ["wakeMediaApp", "startFromBrowse"] });
  f.media.attach(f.link());
  for (const pkg of ["com.spotify.music", "org.jellyfin.mobile.evil", "com.android.settings", ""]) {
    assert.equal((await f.media.wake(pkg)).result, "refused", pkg);
    assert.equal((await f.media.startFromBrowse(pkg, { playlist: "Car Songs" })).result, "refused", pkg);
  }
  assert.equal(f.sent.length, 0, "nothing reached the phone");
});

test("wake: a car app whose reports don't list the feature is too old, and is never sent a command it would drop", async () => {
  const f = fixture();
  report(f.media, null);
  f.media.attach(f.link());
  assert.equal(f.media.wakeSupport(), "old app");
  assert.deepEqual(await f.media.wake("org.jellyfin.mobile"), { result: "refused", note: "the phone app is too old to wake Jellyfin" });
  assert.equal((await f.media.startFromBrowse("org.jellyfin.mobile", { playlist: "Car Songs" })).result, "refused");
  assert.equal(f.sent.length, 0);
  assert.equal(f.media.summary().canWakeJellyfin, "old app");
});

test("wake: unknown feature names are ignored, and without the command stream there's no wake", async () => {
  const f = fixture();
  report(f.media, null, { features: ["formatPhone", 7, "wakeMediaApp"] });
  assert.equal(f.media.wakeSupport(), "not connected", "reports alone, no command stream");
  assert.deepEqual(await f.media.wake("org.jellyfin.mobile"), { result: "no link" });
  f.media.attach(f.link());
  assert.equal(f.media.wakeSupport(), "yes");
  assert.equal(f.media.canStartFromBrowse(), false, "startFromBrowse wasn't listed");
});

test("wake and start: the frames sent carry the package, and the answer comes by its id", async () => {
  const f = fixture();
  report(f.media, null, { features: ["wakeMediaApp", "startFromBrowse"] });
  f.media.attach(f.link());
  const note = "The Jellyfin app started in the background: its media session is up";
  const w = f.media.wake("org.jellyfin.mobile");
  assert.deepEqual({ ...f.sent[0], id: "x" }, { id: "x", cmd: "wakeMediaApp", package: "org.jellyfin.mobile" });
  f.media.ack({ id: f.sent[0]!.id, result: "done", note });
  assert.deepEqual(await w, { result: "done", note });
  const s = f.media.startFromBrowse("org.jellyfin.mobile", { playlist: "Car Songs", song: "Immortals", shuffle: true });
  assert.deepEqual({ ...f.sent[1], id: "x" }, { id: "x", cmd: "startFromBrowse", playlist: "Car Songs", song: "Immortals", shuffle: true, package: "org.jellyfin.mobile" });
  f.media.ack({ id: f.sent[1]!.id, result: "refused", note: "Immortals isn't in Car Songs" });
  assert.deepEqual(await s, { result: "refused", note: "Immortals isn't in Car Songs" });
});

// ── the tools ──

function player(opts: { names?: (titles: string[]) => Promise<string | undefined>; answer?: (c: Record<string, unknown>) => Record<string, unknown> } = {}) {
  const f = fixture();
  const log: Array<Record<string, unknown>> = [];
  f.media.attach({
    send: (frame) => {
      const c = JSON.parse(frame) as Record<string, unknown>;
      log.push(c);
      queueMicrotask(() => f.media.ack({ id: c.id, ...(opts.answer?.(c) ?? { result: "done" }) }));
    },
  });
  const p = new PhonePlayer(f.media, opts.names ? { forTitles: opts.names } : undefined);
  return { ...f, p, log };
}

test("status: the phone's song with an exact position, the queue place, up next and the playlist found by its songs", async () => {
  const { media, p, tick } = player({ names: async (t) => (t.length === 5 ? "Car Songs" : undefined) });
  report(media, session());
  tick(5_000);
  const s = (await p.status()) as Record<string, unknown>;
  assert.equal(s.device, "Jellyfin for Android via the phone");
  assert.equal(s.state, "playing");
  assert.equal(s.song, "Dracula");
  assert.equal(s.position, "1:05");
  assert.equal(s.playlist, "Car Songs");
  assert.equal(s.queue, "3 of 5");
  assert.deepEqual(s.upNext, ["Song 4 by Artist 4", "Song 5 by Artist 5"]);
});

test("status: with nothing fresh from the phone it's undefined, so the server is asked; a stale reading too", async () => {
  const { media, p, tick } = player();
  assert.equal(await p.status(), undefined);
  report(media, session());
  tick(STALE_PLAYING_MS + 1);
  assert.equal(await p.status(), undefined);
});

test("control: each action becomes the right command for the package, and seeks are in the phone's milliseconds", async () => {
  const { media, p, log, tick } = player();
  report(media, session());
  assert.equal(await p.control("pause"), "Paused on Jellyfin for Android via the phone");
  assert.equal(await p.control("resume"), "Playing again on Jellyfin for Android via the phone");
  await p.control("toggle");
  await p.control("next");
  await p.control("previous");
  await p.control("stop");
  await p.control("seek", { toSeconds: 90 });
  tick(10_000);
  await p.control("seek", { bySeconds: -30 });
  assert.deepEqual(log.map((c) => c.cmd), ["pause", "play", "playPause", "next", "previous", "stop", "seek", "seek"]);
  assert.ok(log.every((c) => c.package === "org.jellyfin.mobile"));
  assert.equal(log[6]!.positionMs, 90_000);
  assert.equal(log[7]!.positionMs, 60_000 + 70 + 10_000 - 30_000, "from where it is now, not from where it was reported");
  await assert.rejects(p.control("seek", { toSeconds: 500 }), /only 3:20 long/);
  await assert.rejects(p.control("seek", {}), /needs a position/);
});

test("control falls back to the server when the phone's command stream isn't held, and doesn't when the phone answers no", async () => {
  const f = fixture();
  const p = new PhonePlayer(f.media);
  report(f.media, session());
  assert.equal(await p.control("pause"), undefined, "fresh data but no stream: the server is asked");
  const g = player({ answer: () => ({ result: "no session", note: "No music app is playing or paused on the phone" }) });
  report(g.media, session());
  await assert.rejects(g.p.control("pause"), (e) => e instanceof JellyfinError && /No music app/.test(e.message));
  const h = player({ answer: () => ({ result: "refused", note: "The phone is now playing Pocket Casts" }) });
  report(h.media, session());
  await assert.rejects(h.p.control("next"), /Pocket Casts/);
});

test("control: an unanswered command is said, never retried through the server", async () => {
  const f = fixture();
  f.media.attach({ send: () => {} });
  report(f.media, session());
  await assert.rejects(new PhonePlayer(f.media).control("pause"), /didn't answer in time/);
});

test("queue and jump: the list from the playing song, and a jump by name or by number sends the queue id", async () => {
  const { media, p, log } = player();
  report(media, session());
  const view = (await p.queueView(3)) as { total: number; playing: number; upcoming: string[] };
  assert.equal(view.total, 5);
  assert.equal(view.playing, 3);
  assert.deepEqual(view.upcoming, ["3. Song 3 by Artist 3 (playing)", "4. Song 4 by Artist 4", "5. Song 5 by Artist 5"]);
  assert.match((await p.jump({ name: "song 5" }))!, /Jumped to Song 5 by Artist 5 \(5 of 5\)/);
  assert.deepEqual({ cmd: log[0]!.cmd, queueId: log[0]!.queueId }, { cmd: "skipToQueueItem", queueId: 104 });
  await p.jump({ position: 1 });
  assert.equal(log[1]!.queueId, 100);
  await assert.rejects(p.jump({ position: 9 }), /5 songs/);
  await assert.rejects(p.jump({ name: "nothing like it" }), /isn't in the running playlist/);
});

test("a long queue is a window, and positions and playing are counted in the whole queue", async () => {
  const { media, p, log } = player();
  report(media, session({ queue: queue(500).map((e, i) => ({ ...e, id: 1000 + i, title: `Track ${i + 601}` })), queueTotal: 1200, queueOffset: 600, queueId: 1010, queueKey: "big-1200" }));
  const view = (await p.queueView(2)) as { playing: number; upcoming: string[] };
  assert.equal(view.playing, 611);
  assert.equal(view.upcoming[0], "611. Track 611 by Artist 11 (playing)");
  assert.match((await p.jump({ position: 700 }))!, /\(700 of 1200\)/);
  assert.equal(log[0]!.queueId, 1099);
  await assert.rejects(p.jump({ position: 10 }), /outside the part of the queue/);
});

test("an app with no queue is said plainly, for the list and for a jump", async () => {
  const { media, p } = player();
  report(media, session({ queue: [], queueTotal: 0, queueId: undefined, queueKey: "none-0" }));
  assert.match(String(((await p.queueView()) as { note: string }).note), /shows no queue/);
  await assert.rejects(p.jump({ name: "anything" }), /shows no queue to jump in/);
  assert.equal(((await p.status()) as { queue?: string }).queue, undefined);
});

// ── karaoke ──

test("karaoke reads the phone with the exact anchor, and for no fresh phone reading the server's state", async () => {
  const f = fixture();
  report(f.media, session({ ageMs: 25 }), { rttMs: 20 });
  const state = f.media.playerState()!;
  assert.equal(state.source, "phone");
  assert.equal(state.name, "Dracula");
  assert.deepEqual(state.artists, ["Tame Impala"]);
  assert.equal(state.album, "Currents");
  assert.equal(state.durationMs, 200_000);
  assert.equal(state.progressMs, 60_000);
  assert.equal(state.at, T - 25 - 10, "the anchor is the position's own instant, not the poll's");
  assert.equal(state.playing, true);
  assert.equal(state.pollMs, 1_000);
  const server: PlayerState = { trackId: "jf:1", name: "Server song", artists: ["A"], durationMs: 1, progressMs: 0, playing: true, at: T, source: "jellyfin" };
  const read = phoneOrJellyfin(() => f.media.playerState(), async () => server);
  assert.equal((await read())!.source, "phone", "the phone wins while it's fresh");
  f.tick(STALE_PLAYING_MS + 1);
  assert.equal((await read())!.source, "jellyfin", "and the server once the phone has gone quiet");
  const unset = phoneOrJellyfin(() => f.media.playerState(), () => Promise.reject(new Error("Jellyfin isn't set up.")));
  await assert.rejects(unset(), /isn't set up/);
});

test("karaoke's combined player follows the phone's song as the 'Jellyfin' slot: playing beats a paused Spotify", async () => {
  const f = fixture();
  report(f.media, session());
  const spotify = async (): Promise<PlayerState> => ({ trackId: "sp:1", name: "Spotify song", artists: ["S"], durationMs: 1, progressMs: 0, playing: false, at: T });
  const read = combinePlayers({ spotify, jellyfin: phoneOrJellyfin(() => f.media.playerState(), () => Promise.reject(new Error("off"))), now: () => f.at() });
  const state = (await read())!;
  assert.equal(state.name, "Dracula");
  assert.equal(state.source, "phone");
  report(f.media, session({ playback: "paused" }));
  assert.equal((await read())!.playing, false, "paused still reads, so the panel can say so");
});

test("a track change shows as a new track id, so the lyrics are looked up again", () => {
  const f = fixture();
  report(f.media, session());
  const a = f.media.playerState()!.trackId;
  report(f.media, session({ title: "Eventually" }));
  assert.notEqual(f.media.playerState()!.trackId, a);
});

test("the session's diagnostics (custom actions, actions bits, extras' keys, shuffle and repeat modes) are kept, bounded, and shown in the summary", () => {
  const f = fixture();
  const custom = Array.from({ length: 30 }, (_, i) => ({ action: `a${i}`, name: i ? `n${i}` : undefined }));
  const diag = { actionBits: (1 << 21) | 0x1237, customActions: custom, extras: ["k1", 7, "x".repeat(500)], shuffleMode: 1, repeatMode: 2, compat: "ready" };
  assert.equal(report(f.media, session({ diag })).status, 200);
  const t = f.media.current()!;
  assert.equal(t.diag?.customActions.length, 20);
  assert.deepEqual(t.diag?.customActions[0], { action: "a0", name: "" });
  assert.deepEqual(t.diag?.extras, ["k1", "x".repeat(120)]);
  assert.deepEqual([t.diag?.shuffleMode, t.diag?.repeatMode, t.diag?.compat], [1, 2, "ready"]);
  const d = (f.media.summary() as { session: Record<string, unknown> }).session;
  assert.equal(d.actionBits, "0x201237");
  assert.deepEqual([d.shuffleMode, d.repeatMode, d.compat], ["all", "all", "ready"]);
  assert.equal((d.customActions as string[])[1], "a1 (n1)");
  // an older car app sends none: nothing is made up, and a bad one is left out rather than refusing the report
  report(f.media, session());
  assert.equal(f.media.current()!.diag, undefined);
  assert.equal((f.media.summary() as Record<string, unknown>).session, undefined);
  assert.equal(report(f.media, session({ diag: "nonsense" })).status, 200);
  report(f.media, session({ diag: { shuffleMode: -1 } }));
  assert.equal((f.media.summary() as { session: { shuffleMode: string } }).session.shuffleMode, "unknown");
});
