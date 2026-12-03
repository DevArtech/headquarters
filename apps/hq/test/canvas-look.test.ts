// "G.A.R.T.H. looks at the coworking canvas" (canvas_look): the page's pure parts (which window a fingertip is over, sizes, metadata,
// whether a page answers), HQ's request/response rules (one at a time, 3 s apart, 30 s timeout), what HQ accepts back, the turn-cause refusal and
// the upload route's auth. A real look on a real device, with a real camera, is not covered: docs/canvas.md says so.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { CanvasLookMeta, HqToUi } from "@hq/protocol";
import { LOOK_TIMEOUT_MS, LOOK_GAP_MS, LookBroker, cleanLookMeta, cleanLookNote, receiveLook, type LookRefused, type LookResult } from "../src/canvas-look.ts";
import { CanvasStore } from "../src/canvas.ts";
import { LOOK_REFUSAL, TOOLS, createToolRunner, turnCause } from "../src/garth-tools.ts";
import type { World } from "../src/world.ts";
import { buildLookMeta, containRect, coverRect, lookHand, lookSize, lookVerdict, pinchState, windowAt } from "../../web/src/canvas-look.ts";
import { Sandbox } from "./helpers.ts";
import { loginCookie } from "./canvas-rig.ts";

type P = { x: number; y: number };
const VIDEO = { width: 640, height: 480 };

/** A hand with the wrist at the bottom: every finger folded (tip level with its middle joint, near the palm) unless it is listed as out. */
function hand(out: Array<"index" | "middle" | "ring" | "pinky">, thumbTip?: P): P[] {
  const lm: P[] = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.9 }));
  const finger = (base: number, x: number, extended: boolean) => {
    lm[base] = { x, y: 0.62 }; // knuckle
    lm[base + 1] = { x, y: 0.5 }; // middle joint
    lm[base + 2] = { x, y: extended ? 0.4 : 0.55 }; // distal joint
    lm[base + 3] = { x, y: extended ? 0.3 : 0.58 }; // tip: out past the middle joint, or curled back toward the palm
  };
  finger(5, 0.45, out.includes("index"));
  finger(9, 0.5, out.includes("middle"));
  finger(13, 0.55, out.includes("ring"));
  finger(17, 0.6, out.includes("pinky"));
  lm[0] = { x: 0.5, y: 0.9 };
  lm[2] = { x: 0.4, y: 0.8 };
  lm[3] = { x: 0.37, y: 0.72 };
  lm[4] = thumbTip ?? { x: 0.35, y: 0.66 };
  return lm;
}

test("the snapshot is at most 1280 px on its long side, never scaled up", () => {
  assert.deepEqual(lookSize({ width: 2560, height: 1440 }), { width: 1280, height: 720, scale: 0.5 });
  assert.deepEqual(lookSize({ width: 800, height: 1600 }), { width: 640, height: 1280, scale: 0.8 });
  assert.deepEqual(lookSize({ width: 1000, height: 700 }), { width: 1000, height: 700, scale: 1 });
  assert.deepEqual(lookSize({ width: 0, height: 0 }), { width: 1, height: 1, scale: 1 });
});

test("the camera fills the layer (cover) and an image fits inside its window (contain)", () => {
  // a 4:3 picture in a wide box overflows top and bottom evenly
  assert.deepEqual(coverRect(VIDEO, { width: 1280, height: 720 }), { x: 0, y: -120, width: 1280, height: 960 });
  // and in a tall box, left and right
  const tall = coverRect(VIDEO, { width: 480, height: 960 });
  assert.equal(tall.height, 960);
  assert.equal(tall.width, 1280);
  assert.equal(tall.x, -400);
  assert.deepEqual(containRect({ width: 100, height: 50 }, { x: 10, y: 20, width: 200, height: 200 }), { x: 10, y: 70, width: 200, height: 100 });
});

test("pinch state follows the thumb-to-index ratio pinch control uses", () => {
  const open = hand(["index"]);
  assert.equal(pinchState(open, VIDEO), "open");
  const lm = hand(["index"]);
  lm[4] = { ...lm[8] }; // thumb tip on the index tip
  assert.equal(pinchState(lm, VIDEO), "pinched");
});

test("which window is under a point: the topmost, else the background", () => {
  const windows = [
    { id: "back", x: 0, y: 0, width: 500, height: 400, z: 1 },
    { id: "front", x: 200, y: 100, width: 400, height: 300, z: 5 },
    { id: "tie", x: 220, y: 120, width: 50, height: 50, z: 5 },
  ];
  assert.equal(windowAt({ x: 10, y: 10 }, windows), "back");
  assert.equal(windowAt({ x: 300, y: 200 }, windows), "front", "overlap: the higher z");
  assert.equal(windowAt({ x: 230, y: 130 }, windows), "tie", "equal z: the later one");
  assert.equal(windowAt({ x: 590, y: 390 }, windows), "front");
  assert.equal(windowAt({ x: 900, y: 900 }, windows), null);
  assert.equal(windowAt({ x: 700, y: 10 }, []), null);
  assert.equal(windowAt({ x: 200, y: 100 }, windows), "front", "an edge counts");
});

test("metadata: windows in stacking order with whole pixels, hands with side, fingertip, window hint and pinch", () => {
  const windows = [
    { id: "b", title: "Top", type: "image", x: 100.4, y: 50.6, width: 300.2, height: 200.7, z: 3, contents: "picture" as const },
    { id: "a", type: "embed", x: 0, y: 0, width: 640, height: 360, z: 1, contents: "placeholder" as const },
  ];
  const lm = hand(["index"]);
  const h = lookHand("right", lm, VIDEO, { x: 150.4, y: 80.2 }, windows);
  assert.deepEqual(h, { side: "right", indexTip: { x: 150, y: 80 }, over: "b", pinch: "open", flat: false });
  const meta = buildLookMeta({ canvasId: "cv_1", takenAt: 1234, size: { width: 1280, height: 720 }, mirrored: true, windows, hands: [h] });
  assert.deepEqual(meta.windows.map((w) => w.id), ["a", "b"]);
  assert.deepEqual(meta.windows[1], { id: "b", title: "Top", type: "image", x: 100, y: 51, width: 300, height: 201, z: 3, contents: "picture" });
  assert.equal(meta.width, 1280);
  assert.equal(meta.mirrored, true);
  assert.equal(meta.takenAt, 1234);
  assert.equal(lookHand("left", lm, VIDEO, { x: 900, y: 700 }, windows).over, null, "background");
});

test("which page answers: only the one showing that coworking canvas, visible and in focus", () => {
  const base = { canvasId: "cv_1", requestCanvasId: "cv_1", coworking: true, visible: true, focused: true, camera: "on" as const };
  assert.deepEqual(lookVerdict(base), { act: "look" });
  for (const off of [{ visible: false }, { focused: false }, { coworking: false }, { requestCanvasId: "cv_2" }]) assert.deepEqual(lookVerdict({ ...base, ...off }), { act: "ignore" }, JSON.stringify(off));
  assert.deepEqual(lookVerdict({ ...base, camera: "off" }), { act: "decline", reason: "the camera is off on this device" });
  assert.deepEqual(lookVerdict({ ...base, camera: "starting" }), { act: "decline", reason: "the camera is off on this device" });
  const refused = lookVerdict({ ...base, camera: "error", cameraProblem: "denied" });
  assert.equal(refused.act, "decline");
  assert.match((refused as { reason: string }).reason, /refused camera permission/);
});

// ── HQ: the broker ──

function rig(over: { timeoutMs?: number; gapMs?: number } = {}) {
  const sent: HqToUi[] = [];
  let now = 1_000_000;
  const timers: Array<{ fn: () => void; at: number; cancelled: boolean }> = [];
  const broker = new LookBroker({
    send: (m) => sent.push(m),
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms, cancelled: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => void ((t as { cancelled: boolean }).cancelled = true),
    ...over,
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers) if (!t.cancelled && t.at <= now) ((t.cancelled = true), t.fn());
  };
  return { broker, sent, advance };
}

const META: CanvasLookMeta = { canvasId: "cv_1", takenAt: 5, width: 1280, height: 720, mirrored: true, windows: [], hands: [], pen: { on: true, ink: true } };
const ok = (): LookResult => ({ looked: true, picture: { path: "/p.jpg", url: "/u" }, meta: META });

test("a look asks the pages once, with a request id and the canvas, and resolves with the page's answer", async () => {
  const { broker, sent } = rig();
  const p = broker.request("cv_1", "  see\n this  ");
  assert.equal(sent.length, 1);
  const msg = sent[0] as Extract<HqToUi, { type: "canvas.look" }>;
  assert.equal(msg.type, "canvas.look");
  assert.equal(msg.canvasId, "cv_1");
  assert.match(msg.requestId, /^lk_/);
  assert.equal(msg.note, "see this");
  assert.deepEqual(broker.waiting(msg.requestId), { requestId: msg.requestId, canvasId: "cv_1" });
  assert.equal(broker.answer("some other id", ok()), false);
  assert.equal(broker.answer(msg.requestId, ok()), true);
  assert.equal(((await p) as LookResult).looked, true);
  assert.equal(broker.answer(msg.requestId, ok()), false, "a second answer finds nothing waiting");
  assert.equal(broker.waiting(msg.requestId), undefined);
});

test("no page answers: after the timeout it says so, plainly", async () => {
  const { broker, advance } = rig();
  const p = broker.request("cv_1");
  advance(LOOK_TIMEOUT_MS - 1);
  let settled = false;
  void p.then(() => (settled = true));
  await Promise.resolve();
  assert.equal(settled, false);
  advance(1);
  const r = (await p) as LookRefused;
  assert.equal(r.looked, false);
  assert.match(r.reason, /no page answered in time/);
  assert.match(r.reason, /visible and in focus/);
});

test("one look at a time, and at most one every 3 seconds", async () => {
  const { broker, sent, advance } = rig();
  const first = broker.request("cv_1");
  const second = (await broker.request("cv_1")) as LookRefused;
  assert.equal(second.looked, false);
  assert.match(second.reason, /already under way/);
  assert.equal(sent.length, 1, "the refused one sent nothing to any page");
  const id = (sent[0] as { requestId: string }).requestId;
  advance(500);
  broker.answer(id, ok());
  await first;
  const soon = (await broker.request("cv_1")) as LookRefused;
  assert.equal(soon.looked, false);
  assert.match(soon.reason, /wait \d more second/);
  assert.equal(sent.length, 1);
  advance(LOOK_GAP_MS);
  const later = broker.request("cv_1");
  assert.equal(sent.length, 2, "after 3 seconds a new look goes out");
  broker.answer((sent[1] as { requestId: string }).requestId, ok());
  assert.equal(((await later) as LookResult).looked, true);
});

test("a timed-out look cannot be answered late", async () => {
  const { broker, sent, advance } = rig();
  const p = broker.request("cv_1");
  const id = (sent[0] as { requestId: string }).requestId;
  advance(LOOK_TIMEOUT_MS);
  await p;
  assert.equal(broker.waiting(id), undefined);
  assert.equal(broker.answer(id, ok()), false);
});

test("a note is plain, one line and short", () => {
  assert.equal(cleanLookNote("a\u0000b\nc   d"), "a b c d");
  assert.equal(cleanLookNote("x".repeat(500))!.length, 80);
  assert.equal(cleanLookNote("   "), undefined);
  assert.equal(cleanLookNote(42), undefined);
});

test("metadata from a page is checked: well-formed, bounded, for this canvas, and nothing extra passes", () => {
  const good = { ...META, windows: [{ id: "w1", title: "T\nx", type: "image", x: 1, y: 2, width: 3, height: 4, z: 0, contents: "picture", evil: "<script>" }], hands: [{ side: "left", indexTip: { x: 5, y: 6 }, over: "w1", pinch: "pinched", extra: 1 }] };
  const cleaned = cleanLookMeta(good, "cv_1")!;
  assert.equal(cleaned.windows[0].title, "T x");
  assert.deepEqual(Object.keys(cleaned.windows[0]).sort(), ["contents", "height", "id", "title", "type", "width", "x", "y", "z"]);
  assert.deepEqual(Object.keys(cleaned.hands[0]).sort(), ["flat", "indexTip", "over", "pinch", "side"]);
  assert.equal(cleanLookMeta(good, "cv_2"), undefined, "another canvas");
  assert.equal(cleanLookMeta({ ...good, width: 99999 }, "cv_1"), undefined);
  assert.equal(cleanLookMeta({ ...good, windows: Array(13).fill(good.windows[0]) }, "cv_1"), undefined);
  assert.equal(cleanLookMeta({ ...good, hands: [{ ...good.hands[0], over: "nope" }] }, "cv_1"), undefined, "over must name a listed window");
  assert.equal(cleanLookMeta(null, "cv_1"), undefined);
  assert.deepEqual(cleaned.pen, { on: true, ink: true });
  assert.deepEqual(cleanLookMeta({ ...good, pen: { on: "yes", ink: 1, extra: 1 } }, "cv_1")!.pen, { on: false, ink: false }, "only true counts");
  assert.deepEqual(cleanLookMeta({ ...good, pen: undefined }, "cv_1")!.pen, { on: false, ink: false });
  assert.equal(cleanLookMeta({ ...good, hands: [{ ...good.hands[0], over: null, side: "weird" }] }, "cv_1")!.hands[0].side, "unknown");
});

// ── HQ: what comes back ──

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 1, 2, 3, 4]);
let dir: string;
before(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), "look-"))));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function pageForm(requestId: string, extra: Record<string, string | Blob> = {}) {
  const f = new FormData();
  f.set("requestId", requestId);
  for (const [k, v] of Object.entries(extra)) f.set(k, v);
  return f;
}

test("an answer is saved as ordinary attachments and handed to the waiting tool, with the checked metadata", async () => {
  const { broker, sent } = rig();
  const p = broker.request("cv_1");
  const id = (sent[0] as { requestId: string }).requestId;
  const r = await receiveLook(broker, pageForm(id, { image: new Blob([JPEG], { type: "image/jpeg" }), meta: JSON.stringify(META) }), dir);
  assert.equal(r.status, 200);
  const result = (await p) as LookResult;
  assert.equal(result.looked, true);
  assert.equal(path.dirname(result.picture.path), dir, "in the attachments folder");
  assert.match(path.basename(result.picture.path), /^[a-f0-9-]{36}-canvas-look-.*\.jpg$/);
  assert.match(result.picture.url, /^\/api\/attachments\//);
  assert.deepEqual([...fs.readFileSync(result.picture.path)], [...JPEG]);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.metadataFile!.path, "utf8")), META);
  assert.equal(fs.statSync(result.picture.path).mode & 0o777, 0o600);
});

test("a page's refusal reaches the tool as a plain reason", async () => {
  const { broker, sent } = rig();
  const p = broker.request("cv_1");
  const id = (sent[0] as { requestId: string }).requestId;
  assert.equal((await receiveLook(broker, pageForm(id, { declined: "the camera is off on this device" }), dir)).status, 200);
  const r = (await p) as LookRefused;
  assert.equal(r.looked, false);
  assert.match(r.reason, /the camera is off on this device/);
});

test("HQ refuses what isn't the answer to the look under way, and saves nothing for it", async () => {
  const before = fs.readdirSync(dir).length;
  const { broker, sent } = rig();
  assert.equal((await receiveLook(broker, pageForm("lk_none", { image: new Blob([JPEG]), meta: JSON.stringify(META) }), dir)).status, 409, "nothing asked");
  void broker.request("cv_1");
  const id = (sent[0] as { requestId: string }).requestId;
  assert.equal((await receiveLook(broker, pageForm("lk_other", { image: new Blob([JPEG]), meta: JSON.stringify(META) }), dir)).status, 409, "the wrong id");
  assert.equal((await receiveLook(broker, pageForm(id), dir)).status, 400, "no picture");
  assert.equal((await receiveLook(broker, pageForm(id, { image: new Blob([new Uint8Array([1, 2, 3, 4])]), meta: JSON.stringify(META) }), dir)).status, 400, "not a JPEG");
  assert.equal((await receiveLook(broker, pageForm(id, { image: new Blob([JPEG]), meta: "{not json" }), dir)).status, 400);
  assert.equal((await receiveLook(broker, pageForm(id, { image: new Blob([JPEG]), meta: JSON.stringify({ ...META, canvasId: "cv_9" }) }), dir)).status, 400, "another canvas");
  assert.equal(fs.readdirSync(dir).length, before, "no file was written for any of them");
  assert.ok(broker.waiting(id), "the look is still waiting for a proper answer");
});

// ── the tool: whose turn ──

const OPEN = { open: true, id: "cv_1", coworking: true };
function toolRun(state: object, look?: LookBroker) {
  const world = { canvas: { state: () => state } as unknown as CanvasStore, look: look ?? ({ request: async () => ({ looked: true, picture: { path: "/p.jpg", url: "/u" }, meta: META }) } as unknown as LookBroker), changed() {} } as unknown as World;
  return createToolRunner(world, {} as never, {} as never, {} as never);
}

test("canvas_look is a tool, listed with its rules", () => {
  const t = TOOLS.find((x) => x.name === "canvas_look")!;
  assert.ok(t);
  assert.match(t.description, /once, at his request/);
  assert.match(t.description, /microphone is never used/);
  assert.match(t.description, /never claim to see more than the picture shows/);
});

test("canvas_look runs only in a turn the operator started: not a task's, an event's, a schedule's, or none", async () => {
  const run = toolRun(OPEN);
  const ctx = { channelId: "op", garth: true };
  try {
    for (const cause of [undefined, { operator: false }, { operator: false, taskId: "t_1" }, { operator: false, scheduled: true }]) {
      if (cause) turnCause.set("op", cause);
      else turnCause.delete("op");
      await assert.rejects(run("canvas_look", {}, ctx), (e: Error) => e.message === LOOK_REFUSAL, JSON.stringify(cause));
    }
    turnCause.set("op", { operator: true, scheduled: true });
    await assert.rejects(run("canvas_look", {}, ctx), /needs the operator present/, "a scheduled turn even with the operator flag");
    turnCause.set("op", { operator: true, car: true });
    await assert.rejects(run("canvas_look", {}, ctx), /needs a screen/, "not from the car");
    turnCause.set("op", { operator: true });
    const r = (await run("canvas_look", { note: "that wire" }, ctx)) as { looked: boolean; howToRead: string };
    assert.equal(r.looked, true);
    assert.match(r.howToRead, /Describe only what the picture shows/);
    // not for a task's tools (no brain key): the tool doesn't exist for them
    await assert.rejects(run("canvas_look", {}, { channelId: "op" }), /unknown tool/);
  } finally {
    turnCause.delete("op");
  }
});

test("canvas_look with no canvas, or a normal one, says so and asks nobody", async () => {
  let asked = 0;
  const look = { request: async () => (asked++, ok()) } as unknown as LookBroker;
  turnCause.set("op", { operator: true });
  try {
    for (const state of [{ open: false }, { open: true, id: "cv_1", coworking: false }]) {
      const r = (await toolRun(state, look)("canvas_look", {}, { channelId: "op", garth: true })) as LookRefused;
      assert.equal(r.looked, false);
      assert.match(r.reason, /no Coworking Canvas is open/);
    }
    assert.equal(asked, 0);
  } finally {
    turnCause.delete("op");
  }
});

// ── the route ──

const sb = new Sandbox();
let cookie: string;
before(async () => {
  await sb.startHq();
  cookie = await loginCookie(sb);
});
after(() => sb.dispose());

test("POST /api/canvas/look is for the signed-in page alone, and only as the answer to a look under way", async () => {
  const form = () => pageForm("lk_nothing", { declined: "no" });
  assert.equal((await sb.anon("/api/canvas/look", { method: "POST", body: form() })).status, 401, "nothing");
  assert.equal((await sb.api("/api/canvas/look", { method: "POST", body: form() })).status, 403, "HQ_TOKEN, as a task or script has");
  assert.equal((await sb.anon("/api/canvas/look", { method: "POST", body: form(), headers: { cookie: "hq_auth=wrong" } })).status, 401, "a wrong cookie");
  const page = await sb.anon("/api/canvas/look", { method: "POST", body: form(), headers: { cookie } });
  assert.equal(page.status, 409, "the page, with no look waiting");
  assert.match(((await page.json()) as { error: string }).error, /no look is waiting/);
});
