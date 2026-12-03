// The censor: what's refused when rectangles can't be trusted, how far the operator's toggle reaches, who may use its routes and the
// fill, and how a page's pixels become screen pixels. Fakes stand in for Hyper-V and Edge; the real run is proved with screenshots.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { after, before, test } from "node:test";
import vm from "node:vm";
import { CensorClient, mergeRects, pilotScreenshot, pilotVerdict, rectsToWire, type CensorRect, type CensorSample, type PilotFrames } from "../src/censor-client.ts";
import { CensorEngine, FINDER, screenRects, CENSOR_PAD, type FrameFound, type FrameMetrics } from "../src/censor-finder.ts";
import { censorCommand, commandLine } from "../src/desktop-censor.ts";
import { DesktopViews } from "../src/desktop-view.ts";
import { installToolBrain, loginCookie } from "./canvas-rig.ts";
import { Sandbox, sleep, waitFor } from "./helpers.ts";

const NOW = 1_000_000;
const rect = (id: string, x = 10, y = 20, w = 100, h = 30): CensorRect => ({ id, x, y, w, h });
const sample = (over: Partial<CensorSample> = {}): CensorSample => ({ seq: 1, at: NOW, ok: true, rects: [], seen: false, browser: "up", ...over });

class FakeFrames implements PilotFrames {
  captured = 0;
  emitted: CensorRect[][] = [];
  discarded = 0;
  failEmit = false;
  async capture() {
    this.captured++;
  }
  async emit(rects: CensorRect[]) {
    if (this.failEmit) throw new Error("encoding failed");
    this.emitted.push(rects);
    return Buffer.from("png");
  }
  async discard() {
    this.discarded++;
  }
}

// ── the pilot's fail-safe ──

test("the pilot gets no frame when the censor is down, whatever was seen, and is told why", async () => {
  for (const samples of [[undefined], [sample({ ok: false, reason: "the way into the session is down", seen: true })], [sample({ ok: false, reason: "an Edge without the debugging port is running, so its fields can't be found" })]]) {
    const frames = new FakeFrames();
    const r = await pilotScreenshot({ sample: async () => samples[0], frames, now: () => NOW });
    assert.equal(r.ok, false);
    assert.equal(frames.captured, 0, "nothing is even captured");
    assert.equal(frames.emitted.length, 0);
    assert.match((r as { error: string }).error, /^Screenshot withheld: /);
  }
});

test("a daemon that's gone, or throws, means no frame", async () => {
  const frames = new FakeFrames();
  const r = await pilotScreenshot({ sample: async () => { throw new Error("connection refused"); }, frames, now: () => NOW });
  assert.equal(r.ok, false);
  assert.equal(frames.captured, 0);
});

test("a censor that fails or goes stale after the frame was taken: the held frame is thrown away", async () => {
  for (const after of [undefined, sample({ ok: false, reason: "lost it", seen: true }), sample({ at: NOW - 5000, seen: true })]) {
    const frames = new FakeFrames();
    const answers = [sample(), after];
    const r = await pilotScreenshot({ sample: async () => answers.shift(), frames, now: () => NOW });
    assert.equal(r.ok, false);
    assert.equal(frames.captured, 1);
    assert.equal(frames.discarded, 1);
    assert.equal(frames.emitted.length, 0);
  }
});

test("a stale sample names that a sensitive field was seen", () => {
  const v = pilotVerdict(sample({ seen: true }), sample({ at: NOW - 2000, seen: true }), NOW);
  assert.ok(!v.ok && /out of date/.test(v.reason) && /sensitive field has been seen/.test(v.reason));
});

test("a field that moves between the samples is covered all the way along", async () => {
  const frames = new FakeFrames();
  const answers = [sample({ rects: [rect("a", 10, 100, 100, 30)] }), sample({ rects: [rect("a", 10, 400, 100, 30), rect("b", 500, 500, 50, 20)] })];
  const r = await pilotScreenshot({ sample: async () => answers.shift(), frames, now: () => NOW });
  assert.ok(r.ok);
  assert.deepEqual(frames.emitted[0], [rect("a", 10, 100, 100, 330), rect("b", 500, 500, 50, 20)]);
  assert.equal(r.rects, 2);
});

test("an encoder that fails lets nothing out", async () => {
  const frames = new FakeFrames();
  frames.failEmit = true;
  const r = await pilotScreenshot({ sample: async () => sample(), frames, now: () => NOW });
  assert.equal(r.ok, false);
  assert.equal(frames.discarded, 1);
});

test("rectangles are only ever rounded outwards", () => {
  assert.equal(rectsToWire([rect("a", 10.6, 20.4, 5.1, 5.2)]), "10,20,6,6");
  assert.equal(rectsToWire([]), "");
  assert.deepEqual(mergeRects([rect("a", 1, 1, 2, 2)], [rect("a", 5, 5, 2, 2)]), [rect("a", 1, 1, 6, 6)]);
});

// ── the toggle's scope ──

test("the pilot's path can't know about the toggle: not in its module, its capture script or the daemon's protocol", () => {
  const src = (f: string) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const client = src("censor-client.ts");
  // what the file imports, and any way of naming the toggle
  assert.doesNotMatch(client.replace(/\/\*\*[\s\S]*?\*\//g, ""), /desktop-view|desktop-censor|censorOn|setCensor|censorOff|toggle/i);
  assert.deepEqual([...client.matchAll(/from "(\.[^"]+)"/g)], [], "no relative imports at all");
  assert.equal(pilotScreenshot.length, 1, "it takes its dependencies and nothing else");
  const script = src("pilot-frames.ps1").replace(/<#[\s\S]*?#>/, "");
  const branches = [...script.matchAll(/\$line(?: -eq |\.StartsWith\()'(\w+)'/g)].map((m) => m[1]);
  assert.deepEqual(branches, ["capture", "emit", "discard"], "there's no command that sends a frame without blacking it out");
  assert.match(script, /Invoke-Mask[\s\S]*Get-Png/, "the mask comes before the encoding");
  const daemon = src("censor-daemon.ts") + src("censor-finder.ts");
  assert.doesNotMatch(daemon, /censorOn|setCensor|censorOff|toggle/i);
});

test("the toggle off changes what the operator's capture is told, and the pilot's masking in the same moment doesn't change", async () => {
  const lines: string[] = [];
  const kids: ChildProcess[] = [];
  const samples = [sample({ at: Date.now(), rects: [rect("a")] })];
  const views = new DesktopViews({
    allowed: () => true,
    spawn: () => {
      const c = spawn(process.execPath, ["-e", "process.stdin.on('data',d=>process.stderr.write(d));process.stdin.on('end',()=>process.exit(0))"], { stdio: ["pipe", "pipe", "pipe"] });
      kids.push(c);
      readline.createInterface({ input: c.stderr! }).on("line", (l) => lines.push(l));
      return c;
    },
    timings: { lingerMs: 20, censorCheckMs: 20, silentMs: 60_000 },
    watchCensor: () => ({ samples: () => samples, seen: () => true, stop() {} }),
  });
  const opened = views.open("scope");
  assert.ok(opened.ok);
  await waitFor("the mask line", () => lines.some((l) => /^M \d+ \d+ 10,20,100,30$/.test(l)) || undefined);
  assert.equal(views.censorOn("scope"), true, "on by default");
  assert.equal(views.censorStatus("scope").state, "masking");

  const t = Date.now();
  views.setCensor("scope", false);
  await waitFor("the pass line", () => lines.some((l) => l.startsWith("P ")) || undefined);
  assert.ok(Date.now() - t < 1000, "within a second");
  assert.equal(views.censorStatus("scope").state, "off");

  // The very samples the operator's view has just stopped using
  const frames = new FakeFrames();
  const shot = await pilotScreenshot({ sample: async () => ({ ...samples[0], at: Date.now() }), frames });
  assert.ok(shot.ok);
  assert.deepEqual(frames.emitted[0], [rect("a")], "still blacked out");

  assert.equal(views.censorOn("SCOPE"), false, "x and X are one session");
  await (opened.stream.getReader()).cancel();
  views.setCensor("scope", true);
  assert.equal(views.censorOn("scope"), true);
  views.shutdown();
  for (const k of kids) k.kill();
});

test("what the operator's capture is told, in each state", () => {
  const fresh = sample({ at: NOW, rects: [rect("a")] });
  const stale = sample({ at: NOW - 5000, rects: [rect("a")] });
  const c = (on: boolean, samples: CensorSample[], seen: boolean) => censorCommand({ on, samples, seen, now: NOW });
  assert.equal(c(true, [fresh], false).mode, "mask");
  assert.deepEqual(c(true, [fresh], false).rects, [rect("a")]);
  assert.equal(c(true, [stale], true).mode, "hold", "stale after something was seen");
  assert.equal(c(true, [], true).mode, "hold", "finder down after something was seen");
  assert.equal(c(true, [sample({ ok: false, reason: "lost", seen: true })], false).mode, "hold");
  assert.equal(c(true, [sample({ ok: false, reason: "lost it" })], true).reason, "lost it");
  assert.equal(c(true, [], false).mode, "pass", "a session with no finder and nothing seen, as today");
  assert.equal(c(true, [], false).state, "unwatched", "and the page is told");
  assert.equal(c(false, [stale], true).mode, "pass", "off is off");
  assert.equal(c(false, [fresh], true).state, "off");
  // a recent position stays covered while a frame waits for the next two samples
  const moved = c(true, [sample({ at: NOW - 200, rects: [rect("a", 10, 100, 100, 30)] }), sample({ at: NOW, rects: [rect("a", 10, 200, 100, 30)] })], false);
  assert.deepEqual(moved.rects, [rect("a", 10, 100, 100, 130)]);
  assert.equal(commandLine(c(true, [fresh], false), 3, 9), "M 3 9 10,20,100,30\n");
  assert.equal(commandLine(c(true, [stale], true), 4, 9), "H 4 9\n");
  assert.equal(commandLine(c(false, [fresh], false), 5, 9), "P 5 9\n");
});

test("turning it back on: frames made before the script heard are dropped, and so is the frame kept for new viewers", async () => {
  const samples = [sample({ at: Date.now(), rects: [rect("a")] })];
  const held: ChildProcess[] = [];
  const views = new DesktopViews({
    allowed: () => true,
    timings: { lingerMs: 20, censorCheckMs: 10 },
    watchCensor: () => ({ samples: () => { samples[0].at = Date.now(); return samples; }, seen: () => true, stop() {} }),
    // sends a frame that's marked with whatever generation it was told last, but only says so when it's asked
    spawn: () => {
      const c = spawn(process.execPath, ["-e", `
        const m=(b)=>{const h=Buffer.alloc(4);h.writeUInt32LE(b.length);process.stdout.write(Buffer.concat([h,b]))};
        const mark=(g)=>{const h=Buffer.alloc(8);h.writeUInt32LE(0xffffffff,0);h.writeUInt32LE(g,4);process.stdout.write(h)};
        const frame=()=>{const b=Buffer.alloc(32,7);b[0]=255;b[1]=216;b[2]=255;m(b)};
        let gen=0,acked=false;
        process.stdin.on('data',d=>{for(const l of d.toString().split('\\n')){const p=l.split(' ');if(['M','P','H'].includes(p[0])&&Number(p[1])!==gen){gen=Number(p[1]);acked=false}}});
        process.stdin.on('end',()=>process.exit(0));
        setInterval(()=>{if(!acked){mark(gen);acked=true}frame()},10);
      `], { stdio: ["pipe", "pipe", "pipe"] });
      held.push(c);
      c.stderr!.resume();
      return c;
    },
  });
  const opened = views.open("back");
  assert.ok(opened.ok);
  const reader = opened.stream.getReader();
  await reader.read();
  await reader.read();
  views.setCensor("back", false);
  await waitFor("frames under the toggle off", () => (views.stats()[0]?.seq ?? 0) > 3 || undefined);
  const before = views.stats()[0].seq;
  views.setCensor("back", true);
  assert.equal(views.stats()[0].partBytes, 0, "the frame kept for new viewers is gone at once");
  await waitFor("frames again, once the script has heard", () => views.stats()[0].seq > before || undefined);
  await reader.cancel();
  views.shutdown();
});

// ── the routes ──

const sb = new Sandbox();
const censorDir = path.join(sb.root, "censor");
const session = "routes";
const FAKE_VALUE = "4111111111111111";
let cookie: string;
let call: ReturnType<typeof installToolBrain>;
let hq: { logs(): string };
let daemon: net.Server;
const fills: unknown[] = [];
const route = (p = "", s = session) => `/api/canvas/desktop/${s}${p}`;
const asPage = (p: string, init: RequestInit = {}, headers: Record<string, string> = {}) => fetch(sb.url(p), { redirect: "manual", ...init, headers: { cookie, ...headers } });

before(async () => {
  fs.mkdirSync(censorDir, { recursive: true, mode: 0o700 });
  const fake = path.join(sb.bin, "fake-capture");
  fs.writeFileSync(fake, `#!${process.execPath}\nprocess.stdin.on("end",()=>process.exit(0));process.stdin.resume();setInterval(()=>{const h=Buffer.alloc(4);process.stdout.write(h)},500);\n`, { mode: 0o755 });
  daemon = net.createServer((s) => {
    readline.createInterface({ input: s }).on("line", (l) => {
      const m = JSON.parse(l);
      if (m.op === "fields") s.write(JSON.stringify({ id: m.id, result: [{ id: "f:1", kind: "password", name: "card", origin: "http://x", rect: rect("f:1"), switched: true, filled: false }] }) + "\n");
      if (m.op === "fill") {
        fills.push(m);
        s.write(JSON.stringify({ id: m.id, result: { ok: true, holds: "exact", method: "insertText", length: String(m.value).length } }) + "\n");
      }
    });
    s.on("error", () => {});
  });
  await new Promise<void>((r) => daemon.listen(path.join(censorDir, `${session}.sock`), r));
  call = installToolBrain(sb);
  hq = await sb.startHq({ HQ_DESKTOP_CAPTURE_CMD: fake, HQ_CENSOR_DIR: censorDir, HQ_CAR_URL: "https://hq.example-tailnet.ts.net" });
  cookie = await loginCookie(sb);
  const r = await call("canvas_open", { windows: [{ type: "desktop", id: "d", session }] });
  assert.equal(r.status, 200, r.body.error);
});
after(async () => {
  daemon.close();
  await sb.dispose();
});

test("every censor route: refused without the cookie, to a bearer token, to the car, and to a frame", async () => {
  const routes: Array<[string, RequestInit]> = [
    [route("/censor"), {}],
    [route("/censor"), { method: "POST", body: JSON.stringify({ on: false }) }],
    [route("/fields"), {}],
    [route("/fill"), { method: "POST", body: JSON.stringify({ field: { id: "f:1" }, value: FAKE_VALUE }) }],
  ];
  const paired = await call("car_pair", {});
  assert.equal(paired.status, 200, paired.body.error);
  const panel = (await sb.state()).garth.channels.find((c: { id: string }) => c.id === "general").surfaces.find((s: { id: string }) => s.id === paired.body.result.panelId);
  const code = /garth-car:\/\/pair\?url=[^&<\s]+&(?:amp;)?code=([A-Z0-9]{10})/.exec(panel.blocks.filter((b: { type: string }) => b.type === "html").map((b: { html: string }) => b.html).join("\n"))![1];
  const { credential } = (await (await sb.anon("/car/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) })).json()) as { credential: string };
  for (const [p, init] of routes) {
    const anon = await sb.anon(p, init);
    assert.ok([401, 403].includes(anon.status) || (anon.status >= 300 && anon.status < 400), `no cookie on ${p}: ${anon.status}`);
    assert.equal((await sb.api(p, { method: init.method, body: init.body as string })).status, 403, `bearer on ${p}`);
    assert.ok([401, 403].includes((await fetch(sb.url(p), { ...init, redirect: "manual", headers: { authorization: `Bearer ${credential}` } })).status), `the car's credential on ${p}`);
    for (const h of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-dest": "iframe" }, { origin: "null" }]) {
      assert.equal((await asPage(p, init, h)).status, 403, `${JSON.stringify(h)} on ${p}`);
    }
  }
  assert.equal(fills.length, 0, "none of that reached the daemon");
  const status = (await (await asPage(route("/censor"))).json()) as { on: boolean };
  assert.equal(status.on, true, "and none of it turned the censor off");
});

test("the toggle's route: defaults to on, stays as it's left for a reloaded window, and refuses nonsense", async () => {
  const read = async () => (await (await asPage(route("/censor"))).json()) as { on: boolean; state: string };
  assert.equal((await read()).on, true);
  for (const body of ["{}", '{"on":"false"}', '{"on":0}', "nonsense"]) assert.equal((await asPage(route("/censor"), { method: "POST", body })).status, 400, body);
  assert.equal((await read()).on, true);
  const off = await asPage(route("/censor"), { method: "POST", body: JSON.stringify({ on: false }) });
  assert.equal(off.status, 200);
  assert.equal(((await off.json()) as { on: boolean }).on, false);
  assert.equal((await read()).on, false, "a window reloading asks again and is told the same");
  assert.equal((await asPage(route("/censor"), { method: "POST", body: JSON.stringify({ on: true }) })).status, 200);
  assert.equal((await read()).on, true);
  assert.equal((await asPage(route("/censor", "not-on-the-canvas"))).status, 404);
  assert.equal((await asPage(route("/censor", "HQ-Master"))).status, 404);
});

test("the fill: goes to the daemon, and its value is in no reply and no log", async () => {
  const r = await asPage(route("/fill"), { method: "POST", body: JSON.stringify({ field: { id: "f:1" }, value: FAKE_VALUE }) });
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.deepEqual(JSON.parse(text), { ok: true, holds: "exact", method: "insertText", length: 16 });
  assert.ok(!text.includes(FAKE_VALUE));
  assert.equal((fills[0] as { value: string }).value, FAKE_VALUE);
  await sleep(100);
  assert.ok(!hq.logs().includes(FAKE_VALUE), "not in HQ's output");
  const fields = await asPage(route("/fields"));
  assert.equal(fields.status, 200);
  assert.deepEqual(((await fields.json()) as { fields: Array<{ id: string }> }).fields.map((f) => f.id), ["f:1"]);
  for (const body of [{ value: "x" }, { field: { id: "f:1" } }, { field: {}, value: "x" }, { field: { id: 3 }, value: "x" }, { field: { id: "f:1" }, value: 3 }]) {
    assert.equal((await asPage(route("/fill"), { method: "POST", body: JSON.stringify(body) })).status, 400, JSON.stringify(body));
  }
  assert.equal((await asPage(route("/fill", "no-daemon"), { method: "POST", body: JSON.stringify({ field: { id: "x" }, value: "x" }) })).status, 503);
  assert.equal((await asPage(route("/fill", "HQ-Master"), { method: "POST", body: JSON.stringify({ field: { id: "x" }, value: "x" }) })).status, 404);
});

test("the pilot's tools hold nothing that reads values, and can only ask Headquarters for a named fill", () => {
  const file = path.join(process.env.HOME ?? "", "cua-win", "mcp.mjs");
  if (!fs.existsSync(file)) return;
  const src = fs.readFileSync(file, "utf8");
  const tools = /const TOOLS = \[([\s\S]*?)\]\.map/.exec(src)![1];
  assert.deepEqual([...tools.matchAll(/^\s*\["(\w+)"/gm)].map((m) => m[1]), ["screenshot", "click", "drag", "scroll", "type", "key", "wait", "list_credentials", "fill_credential"]);
  assert.doesNotMatch(src, /\.fill\(|\.fields\(|CensorClient/);
});

// ── pixels ──

const METRICS: FrameMetrics = { iw: 1264, ih: 670, vis: "visible", dpr: 1, sx: -8, sy: -8, ow: 1296, oh: 776, sw: 1280, vl: 0, vt: 0, vs: 1 };
const field = (x: number, y: number, w = 100, h = 20, n = 1) => ({ n, kind: "name", name: "c", sig: "s", x, y, w, h, sw: false });
const frame = (over: Partial<FrameFound>): FrameFound => ({ key: "root", fields: [], m: METRICS, ...over });
const ids = (f: FrameFound, g: { n: number }) => `${f.key}:${g.n}`;
const P = CENSOR_PAD;

test("a maximized window: its frame hangs off the screen, and the page starts below the toolbar", () => {
  const [r] = screenRects([frame({ fields: [field(10, 50)] })], ids);
  // border (1296-1264)/2 = 16; left -8+16 = 8; top -8+776-670-16 = 82
  assert.deepEqual(r, { id: "root:1", x: 18 - P, y: 132 - P, w: 100 + 2 * P, h: 20 + 2 * P });
});

test("scroll moves the rectangle with the page, and a field scrolled out of the viewport has none", () => {
  assert.equal(screenRects([frame({ fields: [field(10, 300)] })], ids)[0].y, 82 + 300 - P);
  assert.deepEqual(screenRects([frame({ fields: [field(10, -40)] })], ids), []);
  assert.deepEqual(screenRects([frame({ fields: [field(10, 800)] })], ids), []);
  const half = screenRects([frame({ fields: [field(10, -10)] })], ids)[0];
  assert.equal(half.y, 82 - P, "cut at the top of the viewport");
  assert.equal(half.h, 10 + 2 * P);
});

test("page zoom scales the field and keeps the viewport's corner", () => {
  // at 150% innerWidth shrinks in CSS pixels, and everything else is in screen pixels
  const m = { ...METRICS, dpr: 1.5, iw: 1264 / 1.5, ih: 670 / 1.5 };
  const [r] = screenRects([frame({ m, fields: [field(10, 50)] })], ids);
  assert.ok(Math.abs(r.x - (8 + 15 - P)) < 0.001, `x ${r.x}`);
  assert.ok(Math.abs(r.y - (82 + 75 - P)) < 0.001, `y ${r.y}`);
  assert.ok(Math.abs(r.w - (150 + 2 * P)) < 0.001);
});

test("a display scale: 125% with the page at 100%", () => {
  const m = { ...METRICS, dpr: 1.25, sw: 1024, sx: 100, sy: 100, ow: 800, oh: 600, iw: 784, ih: 500 };
  const [r] = screenRects([frame({ m, fields: [field(0, 0, 100, 20)] })], ids);
  // edge 8, top 100+600-500-8 = 192, all times 1.25
  assert.ok(Math.abs(r.x - (108 * 1.25 - P)) < 0.001, `x ${r.x}`);
  assert.ok(Math.abs(r.y - (192 * 1.25 - P)) < 0.001, `y ${r.y}`);
  assert.ok(Math.abs(r.w - (125 + 2 * P)) < 0.001);
});

test("nested iframes add up, a CSS scale on one counts, and it clips what's scrolled out of it", () => {
  const inner = { ...METRICS, iw: 200, ih: 100 };
  const frames = [
    frame({}),
    frame({ key: "a", parent: "root", owner: { x: 100, y: 50, w: 400, h: 200 }, m: { ...METRICS, iw: 400, ih: 200 } }),
    frame({ key: "b", parent: "a", owner: { x: 10, y: 10, w: 100, h: 50 }, m: inner, fields: [field(20, 20, 20, 10), field(20, 500, 20, 10, 2)] }),
  ];
  const r = screenRects(frames, ids);
  assert.equal(r.length, 1, "the second field is below b's box");
  // b scaled by a half: 110+10, 60+10 in the root, 10 by 5
  assert.deepEqual(r[0], { id: "b:1", x: 8 + 120 - P, y: 82 + 70 - P, w: 10 + 2 * P, h: 5 + 2 * P });
});

test("something beside the page: the left edge is unknown, so the whole row goes", () => {
  const m = { ...METRICS, iw: 900 };
  const [r] = screenRects([frame({ m, fields: [field(10, 50)] })], ids);
  assert.equal(r.x, -8);
  assert.equal(r.w, 1296);
});

test("an iframe that can't be measured or a missing parent gives nothing rather than a wrong place, and no root gives nothing", () => {
  assert.deepEqual(screenRects([frame({}), frame({ key: "a", parent: "root", fields: [field(1, 1)] })], ids), []);
  assert.deepEqual(screenRects([frame({ key: "a", parent: "gone", fields: [field(1, 1)] })], ids), []);
});

// ── what runs in the page ──

function fakeDocument(inputs: Array<Partial<{ tag: string; type: string; name: string; id: string; autocomplete: string; placeholder: string; aria: string; value: string; refuseSwitch: boolean; losesValue: boolean }>>) {
  const els = inputs.map((i) => {
    let type = i.type ?? "text";
    const el = {
      tagName: i.tag ?? "INPUT",
      id: i.id ?? "",
      value: i.value ?? "",
      shadowRoot: null,
      getAttribute: (n: string) => ({ name: i.name, autocomplete: i.autocomplete, placeholder: i.placeholder, "aria-label": i.aria })[n] ?? null,
      getBoundingClientRect: () => ({ left: 1, top: 2, width: 3, height: 4 }),
      listeners: {} as Record<string, (e: { preventDefault(): void; stopPropagation(): void }) => void>,
      addEventListener(type: string, fn: (e: { preventDefault(): void; stopPropagation(): void }) => void) {
        el.listeners[type] = fn;
      },
      get type() { return type; },
      set type(t: string) {
        if (i.refuseSwitch) return;
        type = t;
        if (i.losesValue) el.value = "";
      },
    };
    return el;
  });
  return { els, document: { querySelectorAll: (q: string) => (q === "*" ? [] : els), visibilityState: "visible" } };
}

function runFinder(doc: ReturnType<typeof fakeDocument>, sigs: string[] = [], doSwitch = true) {
  const sandbox: Record<string, unknown> = { document: doc.document, location: { origin: "https://x" }, innerWidth: 100, innerHeight: 100, devicePixelRatio: 1, screenX: 0, screenY: 0, outerWidth: 100, outerHeight: 100, screen: { width: 100 }, WeakRef, WeakMap, WeakSet, Map };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.frames = [];
  // through JSON, as it comes from a real page, and so its arrays are this realm's
  return JSON.parse(vm.runInNewContext(`JSON.stringify(${FINDER}(${JSON.stringify(sigs)}, ${doSwitch}))`, sandbox)) as { f: Array<{ name: string; kind: string; sw: boolean }> };
}

test("what counts as sensitive", () => {
  const yes = [{ name: "CardNumber" }, { name: "ExpirationDate" }, { name: "SecurityCode" }, { id: "cvv" }, { name: "card_cvc" }, { name: "exp-month" }, { id: "x", autocomplete: "cc-number" }, { autocomplete: "billing cc-exp" }, { type: "password", name: "x" }, { aria: "Card number" }, { placeholder: "Security code" }];
  const no = [{ name: "discard" }, { name: "dashboard" }, { name: "PostalCode" }, { name: "email" }, { name: "expert" }, { type: "hidden", name: "cardNumber" }, { type: "submit", name: "card" }, { type: "checkbox", name: "card" }];
  assert.equal(runFinder(fakeDocument(yes), [], false).f.length, yes.length, "every one of these");
  assert.deepEqual(runFinder(fakeDocument(no), [], false).f.map((f) => f.name), [], "none of these");
});

test("a field the host filled counts, whatever it's called", () => {
  const r = runFinder(fakeDocument([{ name: "PostalCode", id: "pc" }]), ["https://x|PostalCode|pc"], false);
  assert.deepEqual(r.f.map((f) => f.kind), ["filled"]);
});

test("the finder returns no values", () => {
  const doc = fakeDocument([{ name: "CardNumber", value: FAKE_VALUE }]);
  assert.ok(!JSON.stringify(runFinder(doc)).includes(FAKE_VALUE));
});

test("a sensitive field refuses copy, cut and drag, as they'd carry its value to a field nobody censors", () => {
  const doc = fakeDocument([{ name: "CardNumber", value: FAKE_VALUE }, { name: "nickname" }]);
  runFinder(doc, [], false);
  for (const type of ["copy", "cut", "dragstart"]) {
    let stopped = 0;
    doc.els[0].listeners[type]({ preventDefault: () => void stopped++, stopPropagation: () => {} });
    assert.equal(stopped, 1, type);
  }
  assert.deepEqual(Object.keys(doc.els[1].listeners), [], "and an ordinary field is left alone");
});

test("the switch to password: keeps the value, or is undone", () => {
  const kept = fakeDocument([{ name: "CardNumber", value: FAKE_VALUE }]);
  assert.equal(runFinder(kept).f[0].sw, true);
  assert.equal(kept.els[0].type, "password");
  assert.equal(kept.els[0].value, FAKE_VALUE);

  const refused = fakeDocument([{ name: "CardNumber", value: FAKE_VALUE, refuseSwitch: true }]);
  assert.equal(runFinder(refused).f[0].sw, false);

  const losing = fakeDocument([{ name: "CardNumber", value: FAKE_VALUE, losesValue: true }]);
  assert.equal(runFinder(losing).f[0].sw, false);
  assert.equal(losing.els[0].type, "text");
  assert.equal(losing.els[0].value, FAKE_VALUE);

  const off = fakeDocument([{ name: "CardNumber", value: FAKE_VALUE }]);
  assert.equal(runFinder(off, [], false).f[0].sw, false);
  assert.equal(off.els[0].type, "text");
});

// ── the engine, against a fake browser ──

/** Speaks enough of the protocol: one tab with one out-of-process iframe. Answers what the page's frames contain from a table. */
class FakeBrowser {
  engine!: CensorEngine;
  sent: Array<{ id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; bridge?: string }> = [];
  hang = false;
  frameResult: Record<string, unknown> = {};
  inserted: string[] = [];
  focusAnswer = "ok";
  compareAnswer = "exact";
  attachIframe = true;
  private reply(id: number, result: object) {
    queueMicrotask(() => this.engine.heard(JSON.stringify({ id, result })));
  }
  private event(method: string, params: object, sessionId?: string) {
    queueMicrotask(() => this.engine.heard(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) })));
  }
  line(line: string) {
    const m = JSON.parse(line);
    this.sent.push(m);
    if (m.bridge === "connect") return queueMicrotask(() => this.engine.heard('{"bridge":"connected"}'));
    if (m.bridge) return;
    if (this.hang) return;
    const id = m.id as number;
    switch (m.method) {
      case "Target.setDiscoverTargets":
        this.reply(id, {});
        this.event("Target.targetCreated", { targetInfo: { targetId: "TAB", type: "page" } });
        break;
      case "Target.attachToTarget":
        this.reply(id, { sessionId: "S-TAB" });
        this.event("Target.attachedToTarget", { sessionId: "S-TAB", targetInfo: { targetId: "TAB", type: "page" } });
        break;
      case "Target.setAutoAttach":
        this.reply(id, {});
        if (m.sessionId === "S-TAB" && this.attachIframe) this.event("Target.attachedToTarget", { sessionId: "S-OOPIF", targetInfo: { targetId: "OOPIF", type: "iframe" } }, "S-TAB");
        break;
      case "Page.getFrameTree":
        this.reply(id, { frameTree: m.sessionId === "S-TAB" ? { frame: { id: "MAIN", loaderId: "L1" } } : { frame: { id: "OOPIF", loaderId: "L2", parentId: "MAIN" } } });
        break;
      case "Page.createIsolatedWorld":
        this.reply(id, { executionContextId: m.params.frameId === "MAIN" ? 1 : 2 });
        break;
      case "Runtime.evaluate":
        this.reply(id, { result: { value: this.frameResult[m.params.contextId === 1 ? "MAIN" : "OOPIF"] } });
        break;
      case "DOM.getFrameOwner":
        this.reply(id, { backendNodeId: 7 });
        break;
      case "DOM.resolveNode":
        this.reply(id, { object: { objectId: "owner" } });
        break;
      case "Runtime.callFunctionOn": {
        const fn = String(m.params.functionDeclaration);
        const value = m.params.objectId === "owner" ? { x: 100, y: 200, w: 400, h: 100 }
          : fn.includes("el.focus()") ? this.focusAnswer
          : fn.includes("digits") ? this.compareAnswer
          : "https://pay|CardNumber|";
        this.reply(id, { result: { value } });
        break;
      }
      case "Input.insertText":
        this.inserted.push(m.params.text);
        this.reply(id, {});
        break;
      default:
        this.reply(id, {});
    }
  }
}

const quiet = { iw: 1264, ih: 670, vis: "visible", dpr: 1, sx: -8, sy: -8, ow: 1296, oh: 776, sw: 1280, vl: 0, vt: 0, vs: 1 };
function rig(over: { commandMs?: number } = {}) {
  const browser = new FakeBrowser();
  const samples: CensorSample[] = [];
  let seenCalls = 0;
  const engine = new CensorEngine({ send: (l) => browser.line(l), intervalMs: 10, commandMs: over.commandMs ?? 200, onSample: (s) => samples.push(s), onSeen: () => seenCalls++ });
  browser.engine = engine;
  browser.frameResult = {
    MAIN: { f: [], m: quiet, origin: "http://shop" },
    OOPIF: { f: [{ n: 1, kind: "name", name: "CardNumber", sig: "https://pay|CardNumber|", x: 5, y: 6, w: 50, h: 10, sw: true }], m: { ...quiet, iw: 400, ih: 100 }, origin: "https://pay" },
  };
  const up = () => {
    engine.link(true);
    engine.heard('{"bridge":"procs","own":1,"foreign":0}');
    engine.heard('{"bridge":"up"}');
  };
  return { browser, samples, engine, up, seen: () => seenCalls };
}

test("the engine attaches with flatten, to pages and their out-of-process iframes, and finds a field through the frame's offset", async () => {
  const { browser, samples, engine, up, seen } = rig();
  up();
  engine.start();
  const s = await waitFor("a sample with a field", () => samples.find((x) => x.ok && x.rects.length));
  engine.stop();
  const auto = browser.sent.filter((m) => m.method === "Target.setAutoAttach");
  assert.ok(auto.some((m) => m.sessionId === "S-TAB" && m.params!.flatten === true && m.params!.autoAttach === true), "on the page");
  assert.ok(auto.some((m) => m.sessionId === "S-OOPIF" && m.params!.flatten === true), "and on the iframe, for what's inside it");
  assert.ok(browser.sent.some((m) => m.method === "Target.attachToTarget" && m.params!.flatten === true));
  assert.ok(browser.sent.filter((m) => m.method === "Runtime.evaluate").every((m) => typeof m.params!.contextId === "number"), "always in the isolated world");
  assert.deepEqual(s.rects, [{ id: "OOPIF:1", x: 8 + 105 - P, y: 82 + 206 - P, w: 50 + 2 * P, h: 10 + 2 * P }]);
  assert.equal(s.seen, true);
  assert.equal(seen(), 1, "told once");
  assert.equal(browser.sent.filter((m) => m.method === "DOM.getFrameOwner").length, 1, "the iframe's element is remembered");
});

test("the engine: the browser going away, a hang, a foreign Edge and a silent guest all stop it answering ok", async () => {
  const closed = rig();
  closed.up();
  closed.engine.start();
  await waitFor("ok", () => closed.samples.find((x) => x.ok && x.browser === "up"));
  closed.samples.length = 0;
  closed.engine.heard('{"bridge":"procs","own":1,"foreign":0}');
  closed.engine.heard('{"bridge":"closed"}');
  await waitFor("not ok", () => closed.samples.find((x) => !x.ok));
  assert.match(closed.samples.find((x) => !x.ok)!.reason!, /port isn't answering/);
  closed.engine.stop();

  const hung = rig({ commandMs: 30 });
  hung.up();
  hung.engine.start();
  await waitFor("ok", () => hung.samples.find((x) => x.ok && x.browser === "up"));
  hung.browser.hang = true;
  hung.samples.length = 0;
  hung.engine.heard('{"bridge":"procs","own":1,"foreign":0}');
  const bad = await waitFor("not ok", () => hung.samples.find((x) => !x.ok));
  assert.match(bad.reason!, /timed out/);
  hung.engine.stop();

  const foreign = rig();
  foreign.up();
  foreign.engine.start();
  await waitFor("ok", () => foreign.samples.find((x) => x.ok && x.browser === "up"));
  foreign.samples.length = 0;
  foreign.engine.heard('{"bridge":"procs","own":1,"foreign":1}');
  await sleep(40);
  assert.ok(foreign.samples.every((x) => x.ok), "one sighting: a launch joining the running browser looks like this for a moment");
  foreign.engine.heard('{"bridge":"procs","own":1,"foreign":1}');
  const f = await waitFor("not ok", () => foreign.samples.find((x) => !x.ok));
  assert.match(f.reason!, /without the debugging port/);
  foreign.engine.stop();

  let t = NOW;
  const silent = new CensorEngine({ send: () => {}, now: () => t, intervalMs: 5 });
  const silentSamples: CensorSample[] = [];
  silent.link(true);
  silent.heard('{"bridge":"procs","own":0,"foreign":0}');
  const first = silent.nextSample();
  silent.start();
  assert.equal((await first).ok, true);
  assert.equal((await first).browser, "absent", "no Edge at all is a fine answer");
  t += 5000;
  const late = await silent.nextSample();
  silent.stop();
  silentSamples.push(late);
  assert.equal(late.ok, false);
  assert.match(late.reason!, /stopped reporting/);
});

test("a field on the move, even off screen: the page's whole area goes, until it stops", async () => {
  const { browser, engine, samples, up } = rig();
  const main = (y: number) => ({ f: [{ n: 1, kind: "name", name: "c", sig: "s", x: 10, y, w: 100, h: 20, sw: false }], m: quiet, origin: "http://shop" });
  browser.attachIframe = false;
  browser.frameResult.MAIN = main(100);
  up();
  engine.start();
  await waitFor("a still field", () => samples.find((x) => x.ok && x.rects.length === 1));
  // from below the viewport to further below: no rectangle for the field itself, and still it moved
  browser.frameResult.MAIN = main(2000);
  const moving = await waitFor("the whole page", () => samples.find((x) => x.rects.some((r) => r.id.startsWith("viewport:"))));
  const whole = moving.rects.find((r) => r.id.startsWith("viewport:"))!;
  assert.ok(whole.w >= 1280 && whole.h >= 670, JSON.stringify(whole));
  browser.frameResult.MAIN = main(2100);
  samples.length = 0;
  browser.frameResult.MAIN = main(2100);
  await waitFor("it stopped", () => samples.slice(-1).find((x) => x.ok && !x.rects.length));
  engine.stop();
});

test("a page with an iframe that isn't attached gives no clean sample: it could hold anything", async () => {
  const { browser, engine, samples, up } = rig();
  browser.attachIframe = false;
  browser.frameResult.MAIN = { f: [], k: 1, m: quiet, origin: "http://shop" };
  up();
  engine.start();
  const bad = await waitFor("not ok", () => samples.find((x) => !x.ok && /iframe/.test(x.reason ?? "")));
  assert.match(bad.reason!, /hasn't been attached/);
  await sleep(50);
  assert.ok(!samples.some((x) => x.ok && x.browser === "up"), "and never a clean one");
  engine.stop();
});

test("a way in that's down is not ok, and once Edge is closed it's started again with the port", async () => {
  const { engine, browser, samples, up } = rig();
  engine.start();
  await waitFor("a sample", () => samples[0]);
  assert.equal(samples[0].ok, false);
  assert.match(samples[0].reason!, /way into the session is down/);
  up();
  await waitFor("ok", () => samples.find((x) => x.ok));
  engine.heard('{"bridge":"closed"}');
  engine.heard('{"bridge":"procs","own":0,"foreign":0}');
  await waitFor("a relaunch", () => browser.sent.find((m) => m.bridge === "relaunch"));
  engine.stop();
});

test("a fill: inserted once, compared in the page, marked as sensitive, and its value isn't in the result", async () => {
  const { browser, engine, samples, up } = rig();
  up();
  engine.start();
  await waitFor("a field", () => samples.find((x) => x.rects.length));
  const logged: string[] = [];
  const realLog = console.log, realWarn = console.warn, realError = console.error;
  console.log = console.warn = console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    const r = await engine.fill({ id: "OOPIF:1" }, FAKE_VALUE);
    assert.deepEqual(r, { ok: true, holds: "exact", method: "insertText", length: 16 });
    assert.deepEqual(browser.inserted, [FAKE_VALUE]);
    assert.ok(!JSON.stringify(r).includes(FAKE_VALUE));
    assert.ok(browser.sent.some((m) => m.method === "Input.insertText" && m.sessionId === "S-OOPIF"), "into the iframe's own session");
    browser.focusAnswer = "unfocused";
    const refused = await engine.fill({ id: "OOPIF:1" }, FAKE_VALUE);
    assert.deepEqual(refused, { ok: false, error: "that field wouldn't take the focus" });
    browser.focusAnswer = "ok";
    browser.compareAnswer = "no";
    const notHeld = await engine.fill({ id: "OOPIF:1" }, FAKE_VALUE);
    assert.equal(notHeld.ok, false);
    assert.ok(browser.sent.some((m) => m.method === "Input.dispatchKeyEvent"), "it tried keys before giving up");
    assert.ok(!JSON.stringify(notHeld).includes(FAKE_VALUE));
    assert.deepEqual(await engine.fill({ id: "nope" }, FAKE_VALUE), { ok: false, error: "no such field" });
    assert.equal((await engine.fill({ id: "OOPIF:1" }, "")).ok, false);
    browser.hang = true;
    const hung = await engine.fill({ id: "OOPIF:1" }, FAKE_VALUE);
    assert.deepEqual(hung, { ok: false, error: "the browser didn't complete the fill" });
  } finally {
    console.log = realLog;
    console.warn = realWarn;
    console.error = realError;
    engine.stop();
  }
  assert.deepEqual(logged, [], "nothing printed at all");
  assert.ok(!engine.fieldList().some((f) => JSON.stringify(f).includes(FAKE_VALUE)));
});

test("the client gets a sample through a real socket, and an absent daemon is an error rather than a hang", async () => {
  const dir = fs.mkdtempSync(path.join(sb.root, "sock-"));
  const old = process.env.HQ_CENSOR_DIR;
  process.env.HQ_CENSOR_DIR = dir;
  try {
    const missing = new CensorClient("nobody");
    await assert.rejects(missing.connect());
    const server = net.createServer((s) => {
      readline.createInterface({ input: s }).on("line", (l) => {
        const m = JSON.parse(l);
        if (m.op === "sample") s.write(JSON.stringify({ id: m.id, result: sample({ rects: [rect("a")] }) }) + "\n");
      });
      s.on("error", () => {});
    });
    await new Promise<void>((r) => server.listen(path.join(dir, "there.sock"), r));
    const client = new CensorClient("there");
    await client.connect();
    assert.deepEqual((await client.sample()).rects, [rect("a")]);
    const pendingLong = client.sample(5000);
    // the server answers everything, so this one comes back too; then going away rejects what's left
    await pendingLong;
    client.close();
    await assert.rejects(client.sample());
    server.close();
  } finally {
    if (old === undefined) delete process.env.HQ_CENSOR_DIR;
    else process.env.HQ_CENSOR_DIR = old;
  }
});
