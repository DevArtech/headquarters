// The live printer panel (printer.ts, printer-camera.ts, printer-mqtt.ts, printer-page.ts): status parsing, the control
// commands, the stop-confirm rule, the shared ffmpeg's lifecycle, the MQTT link against a fake broker, and the routes and
// framing rules on a throwaway HQ. Nothing here reaches the real printer or reads the real secrets.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Duplex, PassThrough } from "node:stream";
import vm from "node:vm";
import { after, before, test } from "node:test";
import type { ChildProcess } from "node:child_process";
import { SAME_ORIGIN_EMBEDS, sameOriginEmbedPath } from "@hq/protocol";
import { ownEmbedPath } from "../src/canvas.ts";
import { CameraHub, JpegSplitter, cameraArgs } from "../src/printer-camera.ts";
import { connectPacket, MqttParser, publishPacket, subscribePacket } from "../src/printer-mqtt.ts";
import { PRINTER_VIEW_PATHS, PRINTER_VIEWS, STOP_GUARD_JS, printerPage } from "../src/printer-page.ts";
import { JobPictures, PrinterLink, controlCommand, controlRefusal, errorCode, jobPictureSources, printerStatus } from "../src/printer.ts";
import { loginCookie } from "./canvas-rig.ts";
import { Sandbox, sleep } from "./helpers.ts";

const NOW = Date.parse("2026-11-19T12:00:00Z");
const SERIAL = "01P00TESTSERIAL9";
const CODE = "code-SECRET-1234";

// ───────── status ─────────

test("idle: no job, said plainly, and only the light can be used", () => {
  const s = printerStatus({ gcode_state: "IDLE", subtask_name: "old_job", mc_percent: 0, nozzle_temper: 24.56, bed_temper: 23, lights_report: [{ node: "chamber_light", mode: "off" }], print_error: 0 }, NOW, { connected: true, updatedAt: NOW });
  assert.equal(s.state, "IDLE");
  assert.equal(s.printing, false);
  assert.equal(s.job, null);
  assert.equal(s.summary, "Idle: not printing");
  assert.equal(s.light, "off");
  assert.equal(s.error, null);
  assert.equal(s.temps.nozzle, 24.6);
  assert.deepEqual(s.can, { pause: false, resume: false, stop: false, light: true });
});

test("running: percent, layers, elapsed from the start time, remaining and finish time", () => {
  const start = (NOW - 90 * 60_000) / 1000;
  const s = printerStatus({ gcode_state: "RUNNING", subtask_name: "table_brace_pair.petg", gcode_file: "table_brace_pair.petg.gcode.3mf", mc_percent: 40, mc_remaining_time: 135, layer_num: 52, total_layer_num: 130, gcode_start_time: String(start), nozzle_temper: 250, nozzle_target_temper: 250, bed_temper: 70, bed_target_temper: 70, lights_report: [{ node: "chamber_light", mode: "on" }] }, NOW, { connected: true });
  assert.equal(s.printing, true);
  assert.equal(s.summary, "Printing");
  assert.deepEqual(s.job, { name: "table_brace_pair.petg", file: "table_brace_pair.petg.gcode.3mf", percent: 40, layer: 52, totalLayers: 130, elapsedMin: 90, elapsedSource: "start", remainingMin: 135, finishAt: new Date(NOW + 135 * 60_000).toISOString() });
  assert.equal(s.light, "on");
  assert.deepEqual(s.can, { pause: true, resume: false, stop: true, light: true });
});

test("elapsed is estimated from percent and remaining time when there's no start time; a pause has no finish time", () => {
  const s = printerStatus({ gcode_state: "PAUSE", subtask_name: "cube", mc_percent: 25, mc_remaining_time: 60 }, NOW, { connected: true });
  assert.equal(s.job?.elapsedMin, 20);
  assert.equal(s.job?.elapsedSource, "estimate");
  assert.equal(s.job?.finishAt, undefined);
  assert.deepEqual(s.can, { pause: false, resume: true, stop: true, light: true });
});

test("finished and failed jobs show, not printing; errors in Bambu's form; disconnected allows nothing", () => {
  const done = printerStatus({ gcode_state: "FINISH", subtask_name: "cube", mc_percent: 100, mc_remaining_time: 0 }, NOW, { connected: true });
  assert.equal(done.printing, false);
  assert.equal(done.job?.finished, true);
  assert.equal(done.job?.remainingMin, undefined);
  const failed = printerStatus({ gcode_state: "FAILED", subtask_name: "cube", print_error: 0x05004002 }, NOW, { connected: false, problem: "the printer went quiet" });
  assert.deepEqual(failed.error, { code: "0500_4002" });
  assert.equal(errorCode(0x0300400c), "0300_400C");
  assert.deepEqual(failed.can, { pause: false, resume: false, stop: false, light: false });
  const none = printerStatus(undefined, NOW, { connected: false, problem: "x" });
  assert.equal(none.summary, "Can't reach the printer");
  assert.equal(none.job, null);
});

// ───────── controls ─────────

test("control commands have the shapes the printer takes", () => {
  assert.deepEqual(controlCommand("pause", "7"), { print: { command: "pause", sequence_id: "7" } });
  assert.deepEqual(controlCommand("resume", "8"), { print: { command: "resume", sequence_id: "8" } });
  assert.deepEqual(controlCommand("stop", "9"), { print: { command: "stop", sequence_id: "9" } });
  assert.deepEqual(controlCommand("light_on", "10"), { system: { sequence_id: "10", command: "ledctrl", led_node: "chamber_light", led_mode: "on", led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 } });
  assert.equal((controlCommand("light_off", "11").system as { led_mode: string }).led_mode, "off");
});

test("controls that don't apply are refused", () => {
  const idle = printerStatus({ gcode_state: "IDLE" }, NOW, { connected: true });
  assert.match(controlRefusal("stop", idle)!, /nothing to stop/);
  assert.match(controlRefusal("pause", idle)!, /nothing to pause/);
  assert.match(controlRefusal("resume", idle)!, /nothing to resume/);
  assert.equal(controlRefusal("light_on", idle), undefined);
  const paused = printerStatus({ gcode_state: "PAUSE", subtask_name: "j" }, NOW, { connected: true });
  assert.equal(controlRefusal("resume", paused), undefined);
  assert.equal(controlRefusal("stop", paused), undefined);
  assert.match(controlRefusal("pause", paused)!, /nothing to pause/);
  assert.match(controlRefusal("light_on", printerStatus(undefined, NOW, { connected: false }))!, /isn't connected/);
});

test("each view has only its own piece; the combined page has all three", () => {
  const has = (html: string, id: string) => html.includes(`id="${id}"`);
  const cam = printerPage("camera"), job = printerPage("job"), ctl = printerPage("controls"), all = printerPage("all");
  assert.ok(has(cam, "cam") && !has(cam, "jobname") && !has(cam, "stop") && !has(cam, "state"));
  assert.ok(has(job, "jobname") && has(job, "nojob") && has(job, "nozzle") && !has(job, "cam") && !has(job, "stop"));
  assert.ok(has(ctl, "stop") && has(ctl, "pauseresume") && has(ctl, "light") && has(ctl, "readout") && !has(ctl, "cam") && !has(ctl, "jobname"));
  assert.ok(["cam", "jobname", "stop", "state"].every((id) => has(all, id)));
  for (const v of ["camera", "job", "controls"] as const) assert.match(printerPage(v), /<body class="solo /);
  assert.ok(!cam.includes("<header>") && all.includes("<header>"));
});

test("stop asks twice: a second tap within 5 s confirms, a late one only re-arms", () => {
  const ctx: { makeStopGuard?: (ms: number) => { tap(now: number): string; armed(now: number): boolean; reset(): void } } = {};
  vm.runInNewContext(`${STOP_GUARD_JS}; this.makeStopGuard = makeStopGuard;`, ctx);
  const g = ctx.makeStopGuard!(5000);
  assert.equal(g.tap(1000), "arm");
  assert.equal(g.armed(5999), true);
  assert.equal(g.tap(5999), "confirm");
  assert.equal(g.armed(6000), false, "a confirm disarms it");
  assert.equal(g.tap(10_000), "arm");
  assert.equal(g.tap(15_001), "arm", "too late: arms again, doesn't stop");
  assert.equal(g.tap(15_500), "confirm");
  g.tap(20_000);
  g.reset();
  assert.equal(g.tap(20_100), "arm", "a reset (the print ended) needs two taps again");
  // the page uses it, and sends confirm: true only from the confirm branch
  const page = printerPage();
  assert.ok(page.includes("makeStopGuard(5000)"));
  assert.ok(page.includes('guard.tap(Date.now()) === "confirm"'));
});

// ───────── MQTT ─────────

test("MQTT packets: connect, subscribe and publish bytes; the parser joins split packets", () => {
  const c = connectPacket({ clientId: "a", username: "bblp", password: "pw", keepAlive: 30 });
  assert.deepEqual([...c], [0x10, 23, 0, 4, 77, 81, 84, 84, 4, 0xc2, 0, 30, 0, 1, 97, 0, 4, 98, 98, 108, 112, 0, 2, 112, 119]);
  assert.deepEqual([...subscribePacket(1, "t")], [0x82, 6, 0, 1, 0, 1, 116, 0]);
  const big = publishPacket("device/x/report", JSON.stringify({ print: { pad: "y".repeat(300) } }));
  assert.equal(big[1] & 0x80, 0x80, "a two-byte remaining length");
  const p = new MqttParser();
  const connack = Buffer.from([0x20, 2, 0, 0]);
  const both = Buffer.concat([connack, big]);
  const first = p.push(both.subarray(0, 10));
  assert.deepEqual(first, [{ type: "connack", rc: 0 }]);
  const rest = p.push(both.subarray(10));
  assert.equal(rest.length, 1);
  assert.equal(rest[0].type, "publish");
  if (rest[0].type === "publish") {
    assert.equal(rest[0].topic, "device/x/report");
    assert.equal(JSON.parse(rest[0].payload.toString()).print.pad.length, 300);
  }
});

/** A pretend printer: answers CONNECT, records requests, and lets the test push reports. */
class FakeBroker extends Duplex {
  requests: Array<{ topic: string; msg: Record<string, unknown> }> = [];
  connects: Buffer[] = [];
  private parser = new MqttIn();
  constructor() {
    super();
  }
  getPeerCertificate() {
    return { subject: { CN: SERIAL } };
  }
  _read() {}
  _write(chunk: Buffer, _enc: string, cb: () => void) {
    for (const pkt of this.parser.push(chunk)) {
      if (pkt.code === 1) {
        this.connects.push(pkt.raw);
        this.push(Buffer.from([0x20, 2, 0, 0]));
      } else if (pkt.code === 3) {
        const tlen = pkt.body.readUInt16BE(0);
        this.requests.push({ topic: pkt.body.subarray(2, 2 + tlen).toString(), msg: JSON.parse(pkt.body.subarray(2 + tlen).toString()) });
      }
    }
    cb();
  }
  report(o: unknown) {
    this.push(publishPacket(`device/${SERIAL}/report`, JSON.stringify(o)));
  }
}
/** Splits outgoing packets for the fake broker (client → server direction, which MqttParser doesn't decode). */
class MqttIn {
  private buf = Buffer.alloc(0);
  push(c: Buffer) {
    this.buf = Buffer.concat([this.buf, c]);
    const out: Array<{ code: number; body: Buffer; raw: Buffer }> = [];
    for (;;) {
      if (this.buf.length < 2) break;
      let len = 0, mult = 1, i = 1;
      for (; ; i++) {
        len += (this.buf[i] & 0x7f) * mult;
        mult *= 128;
        if (!(this.buf[i] & 0x80)) break;
      }
      i++;
      if (this.buf.length < i + len) break;
      out.push({ code: this.buf[0] >> 4, body: this.buf.subarray(i, i + len), raw: this.buf.subarray(0, i + len) });
      this.buf = this.buf.subarray(i + len);
    }
    return out;
  }
}

test("the link connects with the code, subscribes, asks for a full report, merges updates and sends controls", async () => {
  const broker = new FakeBroker();
  const link = new PrinterLink({ config: () => ({ host: "192.0.2.5", accessCode: CODE }), open: () => broker, timings: { replyMs: 500 } });
  const pending = link.status();
  await sleep(20);
  assert.equal(broker.connects.length, 1);
  assert.ok(broker.connects[0].includes(Buffer.from(CODE)), "the code goes in CONNECT, to the printer alone");
  const pushall = broker.requests.find((r) => (r.msg.pushing as { command?: string })?.command === "pushall");
  assert.ok(pushall);
  assert.equal(pushall.topic, `device/${SERIAL}/request`);
  broker.report({ print: { command: "push_status", gcode_state: "RUNNING", subtask_name: "cube", mc_percent: 10, mc_remaining_time: 50, lights_report: [{ node: "chamber_light", mode: "off" }] } });
  const s = await pending;
  assert.equal(s.state, "RUNNING");
  broker.report({ print: { command: "push_status", mc_percent: 11 } });
  await sleep(10);
  const s2 = await link.status();
  assert.equal(s2.job?.percent, 11);
  assert.equal(s2.job?.name, "cube", "a partial report keeps what came before");
  const out = JSON.stringify(s2);
  assert.ok(!out.includes(SERIAL) && !out.includes(CODE), "neither the serial nor the code reaches a page");

  // pause: the printer echoes the sequence id with its result
  const paused = link.control("pause");
  await sleep(20);
  const req = broker.requests.at(-1)!;
  assert.equal(req.topic, `device/${SERIAL}/request`);
  assert.equal((req.msg.print as { command: string }).command, "pause");
  broker.report({ print: { command: "pause", sequence_id: (req.msg.print as { sequence_id: string }).sequence_id, result: "success" } });
  assert.deepEqual(await paused, { ok: true, sent: true, reply: { command: "pause", result: "success" } });

  // the light, with no reply in time: sent, but not confirmed
  const lit = await link.control("light_on");
  assert.equal(lit.ok, true);
  assert.match(lit.error!, /didn't confirm/);
  assert.equal(((broker.requests.at(-1)!.msg.system) as { led_mode: string }).led_mode, "on");

  // resume isn't applicable while running: refused, nothing sent
  const before = broker.requests.length;
  const refused = await link.control("resume");
  assert.equal(refused.ok, false);
  assert.equal(broker.requests.length, before);
  link.close();
  assert.equal(link.isOpen, false);
});

test("the link says why when there are no settings, without waiting", async () => {
  const link = new PrinterLink({ config: () => undefined });
  const t0 = Date.now();
  const s = await link.status();
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(s.connected, false);
  assert.match(s.problem!, /no printer settings/);
  link.close();
});

test("the link reconnects after a loss and closes when nobody has looked for a while", async () => {
  const brokers: FakeBroker[] = [];
  const link = new PrinterLink({ config: () => ({ host: "h", accessCode: CODE }), open: () => (brokers.push(new FakeBroker()), brokers.at(-1)!), timings: { retryMinMs: 30, idleMs: 300, firstReportMs: 50 } });
  link.touch();
  await sleep(20);
  brokers[0].destroy();
  await sleep(100);
  assert.equal(brokers.length, 2, "reconnected");
  assert.equal(link.isOpen, true);
  await sleep(600);
  assert.equal(link.isOpen, false, "idle: closed");
  link.close();
});

// ───────── job picture ─────────

test("the job picture: local copy first, then the printer's USB; unsafe names refused; cached per job", async () => {
  assert.deepEqual(jobPictureSources({ subtask_name: "brace", gcode_file: "brace.gcode.3mf" }), { local: ["brace.gcode.3mf"], remote: ["/brace.gcode.3mf", "/cache/brace.gcode.3mf"] });
  assert.equal(jobPictureSources({ subtask_name: "../x" }), undefined);
  assert.equal(jobPictureSources({ subtask_name: "a\r\nDELE x" }), undefined);
  assert.equal(jobPictureSources({}), undefined);
  let calls = 0;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const pics = new JobPictures(async () => (calls++, png));
  assert.equal(await pics.get({ subtask_name: "a" }), png);
  assert.equal(await pics.get({ subtask_name: "a" }), png);
  assert.equal(calls, 1);
  await pics.get({ subtask_name: "b" });
  assert.equal(calls, 2);
});

// ───────── camera ─────────

class FakeFfmpeg extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed: string[] = [];
  pid = 4242;
  kill(sig: string) {
    this.killed.push(sig);
    queueMicrotask(() => this.emit("close", null, sig));
    return true;
  }
}
const jpeg = (n: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, n, n, 0xff, 0xd9]);

test("the camera splitter finds whole JPEGs across chunks", () => {
  const s = new JpegSplitter();
  const all = Buffer.concat([jpeg(1), jpeg(2)]);
  assert.deepEqual(s.push(all.subarray(0, 5)), []);
  const got = s.push(all.subarray(5));
  assert.deepEqual(got.map((b) => b[4]), [1, 2]);
  assert.ok(cameraArgs("rtsps://x").includes("tcp"));
});

test("one ffmpeg for many viewers, stopped after the last leaves and the idle time passes", async () => {
  const children: FakeFfmpeg[] = [];
  const hub = new CameraHub({ spawn: () => { const c = new FakeFfmpeg(); children.push(c); return c as unknown as ChildProcess; }, timings: { idleMs: 80 } });
  const a = hub.open(), b = hub.open(), c = hub.open();
  assert.ok(a.ok && b.ok && c.ok);
  assert.equal(hub.spawned, 1, "spawned once for three viewers");
  const ra = a.stream.getReader(), rb = b.stream.getReader();
  await ra.read(); // the first part head
  await rb.read();
  children[0].stdout.write(jpeg(7));
  const fa = Buffer.from((await ra.read()).value!);
  const fb = Buffer.from((await rb.read()).value!);
  assert.equal(fa[4], 7);
  assert.equal(fb[4], 7);
  assert.ok(fa.includes(Buffer.from(`--${a.boundary}`)), "the frame comes with the next part's head");
  // a single frame shares the same ffmpeg
  assert.equal((await hub.frame())[4], 7);
  assert.equal(hub.spawned, 1);
  await ra.cancel();
  b.leave();
  await sleep(120);
  assert.equal(hub.running, true, "one viewer is still watching");
  c.leave();
  await sleep(40);
  assert.equal(hub.running, true, "not before the idle time");
  await sleep(80);
  assert.equal(hub.running, false, "stopped after the idle time");
  assert.deepEqual(children[0].killed, ["SIGTERM"]);
  // a single frame starts it again, once, and it idles out
  const shot = hub.frame();
  await sleep(5);
  assert.equal(hub.spawned, 2);
  children[1].stdout.write(jpeg(9));
  assert.equal((await shot)[4], 9);
  await sleep(150);
  assert.equal(hub.running, false);
});

test("a viewer coming back inside the idle time keeps the same ffmpeg; no settings is an error, not a spawn", async () => {
  const children: FakeFfmpeg[] = [];
  const hub = new CameraHub({ spawn: () => { const c = new FakeFfmpeg(); children.push(c); return c as unknown as ChildProcess; }, timings: { idleMs: 80 } });
  const a = hub.open();
  assert.ok(a.ok);
  a.leave();
  await sleep(40);
  const b = hub.open();
  assert.ok(b.ok);
  await sleep(80);
  assert.equal(hub.running, true);
  assert.equal(hub.spawned, 1);
  b.leave();
  hub.stop();
  const none = new CameraHub({ spawn: () => ({ error: "no printer settings" }) });
  assert.deepEqual(none.open(), { ok: false, error: "no printer settings" });
  await assert.rejects(none.frame(), /no printer settings/);
});

// ───────── canvas embed ─────────

test("an embed may name HQ's printer panel by path, or by a full URL on HQ's own name, and nothing else of HQ's", () => {
  const own = ["hq.example.ts.net", "localhost"];
  assert.equal(sameOriginEmbedPath("/printer"), "/printer");
  assert.equal(ownEmbedPath("/printer", own), "/printer");
  assert.equal(ownEmbedPath("https://hq.example.ts.net/printer", own), "/printer");
  assert.equal(ownEmbedPath("https://hq.example.ts.net/", own), undefined);
  assert.equal(ownEmbedPath("https://hq.example.ts.net/printer?x=1", own), undefined);
  assert.equal(ownEmbedPath("/api/state", own), undefined);
  assert.equal(ownEmbedPath("//evil.example/printer", own), undefined);
  assert.deepEqual([...SAME_ORIGIN_EMBEDS].sort(), Object.values(PRINTER_VIEW_PATHS).sort(), "every printer view is embeddable, and nothing else");
  assert.equal(ownEmbedPath("/printer/job", own), "/printer/job");
  assert.equal(ownEmbedPath("https://hq.example.ts.net/printer/controls", own), "/printer/controls");
  assert.equal(ownEmbedPath("/printer/../api/state", own), undefined);
  assert.equal(ownEmbedPath("https://evil.example/printer", own), undefined);
});

// ───────── routes on a throwaway HQ ─────────

const sb = new Sandbox();
let cookie = "";
before(async () => {
  await sb.startHq();
  cookie = await loginCookie(sb);
});
after(() => sb.dispose());

test("routes: behind auth; the page frames only for HQ itself; status says when there are no settings; stop needs confirm", async () => {
  assert.equal((await sb.anon("/api/printer/status")).status, 401);
  assert.equal((await sb.anon("/api/printer/control", { method: "POST", body: "{}" })).status, 401);
  const signedOut = await sb.anon("/printer", { redirect: "manual" });
  assert.equal(signedOut.status, 303);

  const page = await sb.anon("/printer", { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /P2S Printer/);
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'self'/);

  for (const v of PRINTER_VIEWS) {
    const r = await sb.anon(PRINTER_VIEW_PATHS[v], { headers: { cookie, "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" } });
    assert.equal(r.status, 200, `${v} frames for HQ's own page`);
    assert.match(r.headers.get("content-security-policy")!, /frame-ancestors 'self'/);
    assert.equal((await sb.anon(PRINTER_VIEW_PATHS[v], { headers: { cookie, "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" } })).status, 403);
  }
  const framed = await sb.anon("/printer", { headers: { cookie, "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" } });
  assert.equal(framed.status, 200, "HQ's own page may frame the panel");
  const crossSite = await sb.anon("/printer", { headers: { cookie, "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" } });
  assert.equal(crossSite.status, 403, "another site's frame may not");
  const other = await sb.anon("/", { headers: { cookie, "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" } });
  assert.equal(other.status, 403, "nothing else of HQ's frames");
  const api = await sb.anon("/api/state", { headers: { cookie } });
  assert.match(api.headers.get("content-security-policy")!, /frame-ancestors 'none'/);

  const status = await sb.api("/api/printer/status");
  assert.equal(status.status, 200);
  const s = (await status.json()) as { connected: boolean; problem: string; job: unknown };
  assert.equal(s.connected, false);
  assert.match(s.problem, /no printer settings/);
  assert.equal(s.job, null);
  assert.equal((await sb.api("/api/printer/job.png")).status, 404);
  assert.equal((await sb.api("/api/printer/camera.jpg")).status, 503);

  assert.equal((await sb.api("/api/printer/control", { method: "POST", json: { action: "explode" } })).status, 400);
  const stop = await sb.api("/api/printer/control", { method: "POST", json: { action: "stop" } });
  assert.equal(stop.status, 400);
  assert.match(((await stop.json()) as { error: string }).error, /confirm/);
  const pause = await sb.api("/api/printer/control", { method: "POST", json: { action: "pause" } });
  assert.equal(pause.status, 409, "nothing is connected, so nothing is sent");
  assert.ok(!fs.existsSync(path.join(sb.secretsDir, "bambu-printer.json")));
});

test("the filament in use: AMS slot (1-based), type and colour; external spool; none", async () => {
  const { currentFilament } = await import("../src/printer.ts");
  const ams = { tray_now: "1", ams: [{ id: "0", tray: [{ id: "0", tray_type: "PLA", tray_color: "161616FF" }, { id: "1", tray_type: "PETG", tray_color: "898989FF" }] }] };
  assert.deepEqual(currentFilament({ ams }), { slot: 2, type: "PETG", colour: "#898989" });
  assert.deepEqual(currentFilament({ ams: { ...ams, tray_now: "254" }, vt_tray: { tray_type: "TPU", tray_color: "FF0000FF" } }), { slot: "external", type: "TPU", colour: "#FF0000" });
  assert.equal(currentFilament({ ams: { ...ams, tray_now: "255" } }), null);
  assert.equal(currentFilament({}), null);
});
