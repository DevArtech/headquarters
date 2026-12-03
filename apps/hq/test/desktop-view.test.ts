// The live view of a session VM: names, gates, the one capture process and what happens to slow viewers. A stand-in capture
// (HQ_DESKTOP_CAPTURE_CMD, or an injected function) speaks the real script's protocol, so none of this needs Hyper-V. The real
// thing is proved by test/browser/desktop-live.ts.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import { CanvasStore } from "../src/canvas.ts";
import { DESKTOP_MAX_VIEWERS, DesktopViews, desktopSessionName } from "../src/desktop-view.ts";
import { loginCookie, installToolBrain } from "./canvas-rig.ts";
import { Sandbox, sleep, waitFor } from "./helpers.ts";

/** The real script's protocol. What it does depends on the session's name; it writes its pid, and when it stopped, to a directory. */
const FAKE = (dir: string) => `#!${process.execPath}
const fs = require("node:fs");
const session = process.argv[2];
const log = (s) => fs.appendFileSync(${JSON.stringify(dir)} + "/" + session + ".log", s + "\\n");
log("start " + process.pid);
const message = (b) => { const h = Buffer.alloc(4); h.writeUInt32LE(b.length); process.stdout.write(Buffer.concat([h, b])); };
const jpeg = (n, size = 64) => { const b = Buffer.alloc(size, n % 251); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return b; };
if (session.startsWith("gone")) process.exit(3);
if (session.startsWith("nohyperv")) process.exit(5);
if (session.startsWith("crash")) { setTimeout(() => process.exit(1), 30); return; }
process.stdin.on("end", () => { log("stop"); process.exit(0); });
process.stdin.resume();
let n = 0;
const big = session.startsWith("big");
if (session.startsWith("quiet")) { message(jpeg(1)); setInterval(() => message(Buffer.alloc(0)), 200); }
else setInterval(() => message(jpeg(++n, big ? 1024 * 1024 : 64)), big ? 50 : 100);
`;

const sb = new Sandbox();
const dir = path.join(sb.root, "capture-log");
const lines = (session: string) => {
  try {
    return fs.readFileSync(path.join(dir, `${session}.log`), "utf8").trim().split("\n");
  } catch {
    return [];
  }
};
const starts = (session: string) => lines(session).filter((l) => l.startsWith("start")).length;
const stops = (session: string) => lines(session).filter((l) => l === "stop").length;
let cookie: string;
let call: ReturnType<typeof installToolBrain>;
let hqPid = 0;
const route = (s: string) => `/api/canvas/desktop/${s}`;
const page = (p: string, headers: Record<string, string> = {}, signal?: AbortSignal) => fetch(sb.url(p), { headers: { cookie, ...headers }, redirect: "manual", signal });
const show = async (...sessions: string[]) => {
  const r = await call("canvas_open", { windows: sessions.map((session, i) => ({ type: "desktop", id: `d${i}`, title: session, session })) });
  assert.equal(r.status, 200, r.body.error);
};

/** Read a stream until it has shown n JPEG frames, then leave it open. */
async function frames(r: Response, n: number) {
  const reader = r.body!.getReader();
  // each frame ends with the next part's headers, so the first headers on their own are no frame
  let seen = -1;
  while (seen < n) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += (Buffer.from(value).toString("latin1").match(/Content-Type: image\/jpeg/g) ?? []).length;
  }
  return { seen, reader };
}

before(async () => {
  fs.mkdirSync(dir);
  const fake = path.join(sb.bin, "fake-capture");
  fs.writeFileSync(fake, FAKE(dir), { mode: 0o755 });
  call = installToolBrain(sb);
  const hq = await sb.startHq({ HQ_DESKTOP_CAPTURE_CMD: fake, HQ_CAR_URL: "https://hq.example-tailnet.ts.net" });
  hqPid = hq.pid;
  cookie = await loginCookie(sb);
});
after(() => sb.dispose());

test("session names: letters, digits and dashes up to 32, and nothing that names another VM", () => {
  for (const good of ["x", "viewtest", "demo-1", "A1", "a".repeat(32)]) assert.equal(desktopSessionName(good), good);
  for (const bad of ["", "-x", "HQ-Master", "hq-master", "master", "MASTER", "HQ-Session-x", "a".repeat(33), "..", "../x", "a/b", "a\\b", "a b", "a'b", "a\n", "x\n", "x;y", "x$y", "é", undefined, null, 7, {}, ["x"]]) {
    assert.equal(desktopSessionName(bad), undefined, JSON.stringify(bad));
  }
});

test("a desktop window goes through parse, is refused a bad name, and its session is kept across a restart", async () => {
  const file = path.join(sb.root, "canvas-saved.json");
  const first = new CanvasStore(() => {}, Date.now, file);
  for (const session of ["HQ-Master", "../../etc", "", undefined, 3]) await assert.rejects(first.open({ windows: [{ type: "desktop", session }] }), /session/);
  const { rev } = await first.open({ windows: [{ type: "desktop", id: "d", title: "Pilot", session: "viewtest" }] });
  const before = first.manifest()!.windows[0].rev;
  await first.changeWindows({ update: [{ id: "d", title: "Renamed", x: 40 }] });
  assert.equal(first.manifest()!.windows[0].rev, before, "a move or a new title doesn't restart the stream");
  await assert.rejects(first.changeWindows({ update: [{ id: "d", session: "HQ-Master" }] }), /session/);
  await first.changeWindows({ update: [{ id: "d", session: "other" }] });
  assert.notEqual(first.manifest()!.windows[0].rev, before, "another session does");
  first.flush();
  const second = new CanvasStore(() => {}, Date.now, file);
  const w = second.manifest()!.windows[0];
  assert.equal(w.type, "desktop");
  assert.ok(w.type === "desktop" && w.session === "other" && w.title === "Renamed");
  assert.ok(second.manifest()!.rev > rev);
  assert.ok(second.namesDesktop("other") && second.namesDesktop("OTHER") && !second.namesDesktop("viewtest"));
  second.clear();
  assert.ok(!second.namesDesktop("other"), "a cleared canvas names nothing, though Undo could still bring it back");
});

test("canvas_open and canvas_window take a desktop window, through the real tools", async () => {
  await show("toolcheck");
  const added = await call("canvas_window", { add: [{ type: "desktop", id: "more", session: "another" }] });
  assert.equal(added.status, 200, added.body.error);
  const refused = await call("canvas_window", { add: [{ type: "desktop", session: "HQ-Master" }] });
  assert.ok(refused.status !== 200 || refused.body.error, "the master is refused");
  const { canvas } = (await (await page("/api/canvas")).json()) as { canvas: { windows: Array<{ type: string; session?: string }> } };
  assert.deepEqual(canvas.windows.map((w) => w.session), ["toolcheck", "another"]);
});

test("the route: refused without the cookie, to a bearer token, to the car, to a frame, and for anything no window names", async () => {
  await show("gates");
  const anon = await sb.anon(route("gates"));
  assert.ok(anon.status === 401 || anon.status === 403, `no cookie: ${anon.status}`);
  await anon.body?.cancel();
  assert.equal((await sb.api(route("gates"))).status, 403, "the bearer token outposts and scripts hold");
  // the car's real credential, paired the real way, and shown to work on a route of its own
  const paired = await call("car_pair", {});
  assert.equal(paired.status, 200, paired.body.error);
  const panel = (await sb.state()).garth.channels.find((c: { id: string }) => c.id === "general").surfaces.find((s: { id: string }) => s.id === paired.body.result.panelId);
  const code = /garth-car:\/\/pair\?url=[^&<\s]+&(?:amp;)?code=([A-Z0-9]{10})/.exec(panel.blocks.filter((b: { type: string }) => b.type === "html").map((b: { html: string }) => b.html).join("\n"))![1];
  const redeemed = await sb.anon("/car/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  const { credential: carCredential } = (await redeemed.json()) as { credential: string };
  assert.ok(carCredential, "the car has a credential");
  const asCar = (p: string, init: RequestInit = {}) => fetch(sb.url(p), { redirect: "manual", ...init, headers: { authorization: `Bearer ${carCredential}` } });
  assert.equal((await asCar("/api/car/announcements/alive", { method: "POST" })).status, 200, "control: the credential is good");
  assert.ok([401, 403].includes((await asCar(route("gates"))).status), "the car's credential");
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }, { "sec-fetch-dest": "document" }, { origin: "null" }]) {
    const r = await page(route("gates"), headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.equal((await page(route("gates"), { "sec-fetch-dest": "iframe" })).status, 403, "a frame");
  assert.equal((await page(route("not-on-the-canvas"))).status, 404);
  for (const bad of ["HQ-Master", "hq-master", "master", "HQ-Session-gates", "..%2F..%2Fetc", "..%5C..%5Cetc", "gates%0a", "gates%27", "gates%00", "a".repeat(33)]) {
    const r = await page(route(bad));
    assert.equal(r.status, 404, bad);
  }
  // a client collapses this one before it's sent, so it arrives as another route altogether, and streams nothing
  const dots = await page(route("%2e%2e"));
  assert.doesNotMatch(dots.headers.get("content-type") ?? "", /multipart/);
  const head = await fetch(sb.url(route("gates")), { method: "HEAD", headers: { cookie } });
  assert.equal(head.status, 405, "a HEAD starts nothing");
  assert.equal(starts("gates"), 0, "nothing above started a capture");
  for (const path_ of [route("HQ-Master"), route("not-on-the-canvas")]) assert.equal(starts(path_.split("/").pop()!), 0);
});

test("a stream: the right headers, real frames, no snapshot for each one, and a window closed cuts it", async () => {
  await show("headers");
  const ui = new WebSocket(`ws://127.0.0.1:${sb.port}/ws/ui`, { headers: { cookie } });
  let snapshots = 0;
  ui.on("message", (d) => {
    if ((JSON.parse(d.toString()) as { type: string }).type === "snapshot") snapshots++;
  });
  await new Promise((resolve, reject) => (ui.once("open", resolve), ui.once("error", reject)));
  await sleep(1000); // what opening the canvas and this socket set off
  const snapshotsBefore = snapshots;
  const r = await page(route("headers"), { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type")!, /^multipart\/x-mixed-replace; boundary=hqframe-[a-f0-9]+$/);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin");
  const { seen, reader } = await frames(r, 15);
  assert.ok(seen >= 15);
  assert.equal(snapshots, snapshotsBefore, "15 frames, and not one snapshot");
  ui.close();
  await call("canvas_clear");
  // the sweep, within a couple of seconds, ends the stream although this viewer goes on reading
  await waitFor("the stream to end", async () => {
    const { done } = await reader.read();
    return done || undefined;
  }, { timeout: 8000 });
  await waitFor("the capture to stop", () => stops("headers") === 1 || undefined, { timeout: 8000 });
});

test("one process across two viewers, and it stops within a few seconds of the last leaving, not before", async () => {
  await show("shared");
  const a = new AbortController(), b = new AbortController();
  const first = await page(route("shared"), {}, a.signal);
  const second = await page(route("shared"), {}, b.signal);
  await frames(first, 2);
  await frames(second, 2);
  assert.equal(starts("shared"), 1, "one process for two viewers");
  a.abort();
  await sleep(4000);
  assert.equal(stops("shared"), 0, "one still watching");
  b.abort();
  await waitFor("the capture to stop", () => stops("shared") === 1 || undefined, { timeout: 7000 });
  assert.equal(starts("shared"), 1);
});

test("a viewer coming back within the linger reuses the process", async () => {
  await show("linger");
  const a = new AbortController();
  await frames(await page(route("linger"), {}, a.signal), 1);
  a.abort();
  await sleep(500);
  const b = new AbortController();
  await frames(await page(route("linger"), {}, b.signal), 1);
  assert.equal(starts("linger"), 1);
  b.abort();
  await waitFor("the capture to stop", () => stops("linger") === 1 || undefined, { timeout: 7000 });
});

test("the status route says how a viewer's stream is, and starts nothing", async () => {
  await show("status-a", "gone-a");
  const idle = (await (await page(`${route("status-a")}/status`)).json()) as { state: string };
  assert.equal(idle.state, "idle");
  assert.equal(starts("status-a"), 0);
  const a = new AbortController();
  await frames(await page(`${route("status-a")}?v=abc123`, {}, a.signal), 1);
  const up = (await (await page(`${route("status-a")}/status?v=abc123`)).json()) as { state: string; attached: boolean };
  assert.deepEqual([up.state, up.attached], ["live", true]);
  const other = (await (await page(`${route("status-a")}/status?v=zzz`)).json()) as { attached: boolean };
  assert.equal(other.attached, false);
  a.abort();
  await waitFor("the stream to be seen to go", async () => {
    const s = (await (await page(`${route("status-a")}/status?v=abc123`)).json()) as { attached: boolean };
    return !s.attached || undefined;
  }, { timeout: 5000 });
  // a VM that isn't there: the stream ends, the state says so, and for a moment nothing more is started for it
  const gone = await page(route("gone-a"));
  await gone.arrayBuffer();
  const told = (await (await page(`${route("gone-a")}/status`)).json()) as { state: string };
  assert.equal(told.state, "gone");
  assert.equal((await page(route("gone-a"))).status, 404);
  assert.equal(starts("gone-a"), 1);
  await waitFor("the first capture's linger", () => stops("status-a") === 1 || undefined, { timeout: 7000 });
});

test("a slow client drops frames, doesn't grow HQ's memory, and doesn't hold up a fast one", async () => {
  await show("big");
  const rss = () => Number(fs.readFileSync(`/proc/${hqPid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)![1]) / 1024;
  // a socket that takes nothing: what's written to it fills the kernel's buffers, and then it's on HQ
  const stuck = net.connect({ host: "127.0.0.1", port: sb.port });
  stuck.on("error", () => {});
  await new Promise((r) => stuck.once("connect", r));
  stuck.write(`GET ${route("big")} HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${cookie}\r\n\r\n`);
  stuck.pause();
  const fast = new AbortController();
  const r = await page(route("big"), {}, fast.signal);
  const reader = r.body!.getReader();
  let bytes = 0;
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) return;
      bytes += value!.length;
    }
  })();
  await sleep(2000);
  const start = rss(), startBytes = bytes;
  await sleep(10_000);
  const grew = rss() - start, carried = bytes - startBytes;
  assert.ok(carried > 60 * 1024 * 1024, `the fast viewer kept getting frames: ${carried} bytes in 10 s`);
  assert.ok(grew < 80, `HQ's memory grew by ${grew.toFixed(0)} MB while the stuck viewer was given none of ${(carried / 1048576).toFixed(0)} MB`);
  fast.abort();
  stuck.destroy();
  await reading;
  await waitFor("the capture to stop", () => stops("big") === 1 || undefined, { timeout: 7000 });
});

test("a real socket that stops reading is cut off, and its capture then stops", async () => {
  await show("big-stuck");
  const stuck = net.connect({ host: "127.0.0.1", port: sb.port });
  stuck.on("error", () => {});
  await new Promise((r) => stuck.once("connect", r));
  stuck.write(`GET ${route("big-stuck")} HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${cookie}\r\n\r\n`);
  stuck.pause();
  await waitFor("the stall limit and the linger", () => stops("big-stuck") === 1 || undefined, { timeout: 40_000 });
  stuck.destroy();
});

test("HQ's shutdown stops the capture", async () => {
  await startSeparateHq();
});

// ── the same class alone, with an injected capture, for what's hard to arrange from outside ──

const child = (script: string): ChildProcess => spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
const FRAMES = (size: number, every: number) => `process.stdin.on("end",()=>process.exit(0));process.stdin.resume();const m=(b)=>{const h=Buffer.alloc(4);h.writeUInt32LE(b.length);process.stdout.write(Buffer.concat([h,b]))};setInterval(()=>{const b=Buffer.alloc(${size},1);b[0]=255;b[1]=216;b[2]=255;m(b)},${every})`;
const alive = (c?: ChildProcess) => !!c && c.exitCode === null && c.signalCode === null;

test("a viewer that never reads takes one frame at most, and only the latest frame is held", async () => {
  const kids: ChildProcess[] = [];
  const views = new DesktopViews({ allowed: () => true, spawn: () => (kids.push(child(FRAMES(1024 * 1024, 20))), kids.at(-1)!), timings: { lingerMs: 50 } });
  const opened = views.open("hold");
  assert.ok(opened.ok);
  const reader = opened.stream.getReader();
  await reader.read(); // the opening boundary. It reads nothing more
  await waitFor("many frames to have gone by", () => (views.stats()[0]?.seq ?? 0) >= 30 || undefined, { timeout: 15_000 });
  const s = views.stats()[0];
  assert.ok(s.partBytes <= 1024 * 1024 + 300, `the one held frame: ${s.partBytes}`);
  assert.ok(s.inputBytes <= 2 * 1024 * 1024, `what's waiting to be parsed: ${s.inputBytes}`);
  const { value } = await reader.read();
  const again = await Promise.race([reader.read(), sleep(1500).then(() => "nothing")]);
  assert.ok(value && value.byteLength > 1024 * 1024, "it gets one whole frame when it does read");
  assert.ok(again !== undefined);
  await reader.cancel();
  views.shutdown();
  await waitFor("the capture to exit", () => !alive(kids[0]) || undefined, { timeout: 5000 });
});

test("a viewer stuck in a write is cut off", async () => {
  const kids: ChildProcess[] = [];
  const views = new DesktopViews({ allowed: () => true, spawn: () => (kids.push(child(FRAMES(1000, 50))), kids.at(-1)!), timings: { stallMs: 300, sweepMs: 50, lingerMs: 50 } });
  let killed = false;
  const opened = views.open("stuck", { kill: () => (killed = true) });
  assert.ok(opened.ok);
  const reader = opened.stream.getReader();
  await reader.read();
  await reader.read();
  await waitFor("the viewer to be cut", () => killed || undefined, { timeout: 5000 });
  await waitFor("the capture to stop after the last viewer", () => !alive(kids[0]) || undefined, { timeout: 5000 });
  views.shutdown();
});

test("a crash is retried a limited number of times, then it gives up and ends the viewers", async () => {
  let started = 0;
  const views = new DesktopViews({ allowed: () => true, spawn: () => (started++, child("process.exit(1)")), timings: { retryMs: 10, failedMs: 200, sweepMs: 20 } });
  const opened = views.open("crashes");
  assert.ok(opened.ok);
  const reader = opened.stream.getReader();
  await reader.read();
  const end = await reader.read();
  assert.equal(end.done, true);
  assert.equal(started, 4, "the first try and three retries");
  assert.equal(views.status("crashes").state, "failed");
  const soon = views.open("crashes");
  assert.equal(soon.ok, false, "and for a moment no more are started");
  assert.equal(started, 4);
  await sleep(250);
  assert.equal(views.status("crashes").state, "idle");
  views.shutdown();
});

test("a session that recovers keeps its viewers through a crash", async () => {
  let started = 0;
  const views = new DesktopViews({ allowed: () => true, spawn: () => (++started === 1 ? child("process.exit(1)") : child(FRAMES(100, 20))), timings: { retryMs: 10, lingerMs: 20 } });
  const opened = views.open("recovers");
  assert.ok(opened.ok);
  const reader = opened.stream.getReader();
  await reader.read();
  const { value } = await reader.read();
  assert.ok(value && value.byteLength > 100);
  assert.equal(started, 2);
  await reader.cancel();
  views.shutdown();
});

test("a hung capture is noticed and replaced", async () => {
  const kids: ChildProcess[] = [];
  const views = new DesktopViews({ allowed: () => true, spawn: () => (kids.push(child(kids.length ? FRAMES(100, 20) : "setInterval(()=>{},1000);process.stdin.resume()")), kids.at(-1)!), timings: { silentMs: 200, sweepMs: 50, retryMs: 10, lingerMs: 20 } });
  const opened = views.open("hangs");
  assert.ok(opened.ok);
  const reader = opened.stream.getReader();
  await reader.read();
  await reader.read();
  assert.equal(kids.length, 2);
  assert.ok(!alive(kids[0]));
  await reader.cancel();
  views.shutdown();
});

test("a machine with no capture command fails cleanly, whichever way it fails", async () => {
  const thrown = new DesktopViews({ allowed: () => true, spawn: () => { throw new Error("no powershell.exe on this machine"); } });
  const a = thrown.open("nope");
  assert.ok(a.ok);
  const ra = a.stream.getReader();
  await ra.read();
  assert.equal((await ra.read()).done, true);
  assert.equal(thrown.status("nope").state, "unavailable");
  thrown.shutdown();
  const enoent = new DesktopViews({ allowed: () => true, spawn: () => spawn("/nonexistent/powershell.exe", [], { stdio: ["pipe", "pipe", "pipe"] }) });
  const b = enoent.open("nope");
  assert.ok(b.ok);
  const rb = b.stream.getReader();
  await rb.read();
  assert.equal((await rb.read()).done, true);
  assert.equal(enoent.status("nope").state, "unavailable");
  enoent.shutdown();
});

test("garbage from a capture ends it rather than filling memory", async () => {
  let started = 0;
  const views = new DesktopViews({ allowed: () => true, spawn: () => (started++, child(`process.stdout.write(Buffer.from([255,255,255,127]));setInterval(()=>{},1000)`)), timings: { retryMs: 5, failedMs: 100 } });
  const opened = views.open("garbage");
  assert.ok(opened.ok);
  const reader = opened.stream.getReader();
  await reader.read();
  assert.equal((await reader.read()).done, true);
  assert.equal(started, 4);
  views.shutdown();
});

test("viewers per session are limited, and a window leaving the canvas stops its capture", async () => {
  const kids: ChildProcess[] = [];
  let allowed = true;
  const views = new DesktopViews({ allowed: () => allowed, spawn: () => (kids.push(child(FRAMES(100, 20))), kids.at(-1)!), timings: { sweepMs: 20, lingerMs: 5000 } });
  const readers = [];
  for (let i = 0; i < DESKTOP_MAX_VIEWERS; i++) {
    const o = views.open("limit");
    assert.ok(o.ok);
    readers.push(o.stream.getReader());
  }
  const over = views.open("limit");
  assert.ok(!over.ok && over.status === 429);
  assert.equal(views.open("LIMIT").ok, false, "x and X are one VM");
  assert.equal(kids.length, 1);
  allowed = false;
  await waitFor("the capture to stop at once, without its linger", () => !alive(kids[0]) || undefined, { timeout: 3000 });
  assert.deepEqual(views.stats(), []);
  for (const r of readers) await r.cancel();
  views.shutdown();
});

/** Its own HQ and capture, as this file's stops the shared one otherwise: SIGTERM, then look for the process. */
async function startSeparateHq() {
  const other = new Sandbox();
  const logDir = path.join(other.root, "capture-log");
  fs.mkdirSync(logDir);
  const fake = path.join(other.bin, "fake-capture");
  fs.writeFileSync(fake, FAKE(logDir), { mode: 0o755 });
  const otherCall = installToolBrain(other);
  try {
    const hq = await other.startHq({ HQ_DESKTOP_CAPTURE_CMD: fake });
    const otherCookie = await loginCookie(other);
    const opened = await otherCall("canvas_open", { windows: [{ type: "desktop", session: "ending" }] });
    assert.equal(opened.status, 200);
    const r = await fetch(other.url(route("ending")), { headers: { cookie: otherCookie } });
    assert.equal(r.status, 200);
    await frames(r, 1);
    const pid = Number(fs.readFileSync(path.join(logDir, "ending.log"), "utf8").match(/start (\d+)/)![1]);
    await other.stop(hq);
    await waitFor("the capture to be gone after HQ's SIGTERM", () => {
      try {
        process.kill(pid, 0);
        return undefined;
      } catch {
        return true;
      }
    }, { timeout: 8000 });
  } finally {
    await other.dispose();
  }
}
