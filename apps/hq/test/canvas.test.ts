// The canvas's gates, limits and routes. The tools run in real turns on a throwaway HQ (canvas-rig.ts), or with fakes for
// the kinds of turn a stub can't start. The browser's side of this is test/browser/canvas-frame-security.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { CANVAS_BOUNDS, CANVAS_EMBED_REFERRER, canvasFreeSpot, canvasScatterSpot, type CanvasRect } from "@hq/protocol";
import { CANVAS_MAX_HTML_BYTES, CANVAS_MAX_WINDOWS, CanvasStore, embedRefusal, privateAddress, sniffImage } from "../src/canvas.ts";
import { createToolRunner, INTEGRATION_TOOLS, turnCause } from "../src/garth-tools.ts";
import type { World } from "../src/world.ts";
import { installToolBrain, loginCookie } from "./canvas-rig.ts";
import { Sandbox } from "./helpers.ts";

const sb = new Sandbox();
const TOOLS = ["canvas_open", "canvas_window", "canvas_clear", "canvas_state", "canvas_look"];
const SENTINEL = "CANVAS-CONTENT-SENTINEL";
const html = (body = SENTINEL) => ({ type: "html", title: "h", html: `<p>${body}</p>` });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ATTACHMENT = "00000000-0000-4000-8000-000000000000-a.png";
const NOT_AN_IMAGE = "00000000-0000-4000-8000-000000000001-b.png";
let call: ReturnType<typeof installToolBrain>;
let bridgeKey: string;
let cookie: string;

const page = (p: string, init: RequestInit = {}) => sb.anon(p, { ...init, headers: { cookie, ...(init.headers as object) } });

before(async () => {
  call = installToolBrain(sb);
  await sb.startHq();
  bridgeKey = fs.readFileSync(path.join(sb.secretsDir, "garth-bridge.key"), "utf8");
  cookie = await loginCookie(sb);
  const dir = path.join(sb.dataDir, "attachments");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ATTACHMENT), PNG);
  fs.writeFileSync(path.join(dir, NOT_AN_IMAGE), "<script>alert(1)</script>");
  fs.writeFileSync(path.join(sb.dataDir, "..", ".env"), "HQ_TOKEN=must-not-be-read\n");
});
after(() => sb.dispose());

test("HQ_TOKEN alone, as a task has: the tools aren't listed and can't be called", async () => {
  const names = ((await (await sb.api("/api/garth/tools")).json()) as Array<{ name: string }>).map((t) => t.name);
  for (const name of TOOLS) {
    assert.ok(!names.includes(name), name);
    for (const headers of [{}, { "x-hq-garth-key": "wrong" }] as Array<Record<string, string>>) {
      const r = await sb.api(`/api/garth/tools/${name}`, { json: { preset: "test" }, headers });
      assert.equal(r.status, 400, name);
      assert.deepEqual(await r.json(), { error: `unknown tool ${name}` });
    }
  }
  assert.equal((await sb.state()).canvas, undefined);
});

test("with the bridge key they're listed, but still refuse outside a turn the operator started", async () => {
  const names = ((await (await sb.api("/api/garth/tools", { headers: { "x-hq-garth-key": bridgeKey } })).json()) as Array<{ name: string }>).map((t) => t.name);
  for (const name of TOOLS) {
    assert.ok(names.includes(name), name);
    const r = await sb.api(`/api/garth/tools/${name}`, { json: { preset: "test" }, headers: { "x-hq-garth-key": bridgeKey } });
    assert.equal(r.status, 400, name);
    assert.match(((await r.json()) as { error: string }).error, /only available in a turn the operator started/);
  }
});

test("a car turn and a task's event turn are refused; an operator's turn isn't", async () => {
  const canvas = new CanvasStore(() => {});
  const run = createToolRunner({ canvas } as unknown as World, {} as never, {} as never, {} as never);
  turnCause.set("in-car", { operator: true, car: true, heard: "open the canvas" });
  turnCause.set("event", { operator: false, taskId: "t_x" });
  turnCause.set("operator", { operator: true });
  try {
    for (const name of TOOLS) {
      assert.ok(INTEGRATION_TOOLS.has(name));
      await assert.rejects(run(name, { windows: [] }, { channelId: "in-car", garth: true }), /needs a screen, so it can't run from the car/, name);
      await assert.rejects(run(name, { windows: [] }, { channelId: "event", garth: true }), /only available in a turn the operator started/, name);
      await assert.rejects(run(name, { windows: [] }, { channelId: "operator", garth: false }), new RegExp(`unknown tool ${name}`), name);
    }
    assert.ok(await run("canvas_open", { windows: [] }, { channelId: "operator", garth: true }));
  } finally {
    for (const c of ["in-car", "event", "operator"]) turnCause.delete(c);
  }
});

test("limits: 12 windows and 256 KB of HTML per window, and a refused change alters nothing", async () => {
  const c = new CanvasStore(() => {});
  await assert.rejects(c.open({ windows: Array.from({ length: CANVAS_MAX_WINDOWS + 1 }, () => html()) }), /12 windows at most/);
  await assert.rejects(c.open({ windows: [{ type: "html", html: "x".repeat(CANVAS_MAX_HTML_BYTES + 1) }] }), /256 KB at most/);
  await assert.rejects(c.open({ windows: [{ type: "html", html: "é".repeat(CANVAS_MAX_HTML_BYTES / 2 + 1) }] }), /256 KB at most/, "bytes, not characters");
  await assert.rejects(c.open({ windows: [{ type: "script" }] }), /image, html, embed, mermaid, desktop or pilotlog/);
  assert.equal(c.manifest(), null);

  await c.open({ windows: Array.from({ length: CANVAS_MAX_WINDOWS }, (_, i) => ({ ...html(), id: `w${i}` })) });
  const before = c.manifest();
  await assert.rejects(c.changeWindows({ add: [html()] }), /12 windows at most/);
  await assert.rejects(c.changeWindows({ update: [{ id: "w0", html: "x".repeat(CANVAS_MAX_HTML_BYTES + 1) }] }), /256 KB at most/);
  await assert.rejects(c.changeWindows({ update: [{ id: "w0", type: "image" }] }), /can't change type/);
  await assert.rejects(c.changeWindows({ update: [{ id: "nope", html: "x" }] }), /no window nope/);
  await assert.rejects(c.changeWindows({ remove: ["nope"] }), /no window nope/);
  await assert.rejects(c.changeWindows({ remove: ["w0"], add: [{ type: "script" }] }), /image, html, embed, mermaid, desktop or pilotlog/);
  assert.equal(c.manifest(), before);
  await c.changeWindows({ remove: ["w0"], add: [{ ...html(), id: "new" }], update: [{ id: "w1", title: "t" }] });
  assert.equal(c.manifest()!.windows.length, CANVAS_MAX_WINDOWS);
  assert.equal(c.manifest()!.windows.find((w) => w.id === "w1")!.title, "t");
  assert.ok(c.manifest()!.windows.find((w) => w.id === "w1")!.type === "html", "an update keeps the rest");
});

test("updates send one small message each, and can't reach world.changed()", async () => {
  const sent: Array<Record<string, unknown>> = [];
  let changed = 0;
  const canvas = new CanvasStore((m) => sent.push(m as never));
  const run = createToolRunner({ canvas, changed: () => changed++ } as unknown as World, {} as never, {} as never, {} as never);
  turnCause.set("op", { operator: true });
  try {
    await run("canvas_open", { windows: [html()] }, { channelId: "op", garth: true });
    await run("canvas_window", { add: [html()] }, { channelId: "op", garth: true });
    await run("canvas_clear", {}, { channelId: "op", garth: true });
  } finally {
    turnCause.delete("op");
  }
  assert.equal(changed, 0);
  assert.equal(sent.length, 3);
  for (const m of sent) {
    assert.deepEqual(Object.keys(m).filter((k) => !["type", "id", "rev", "cleared"].includes(k)), []);
    assert.ok(JSON.stringify(m).length < 100);
    assert.ok(!JSON.stringify(m).includes(SENTINEL));
  }
  assert.equal(sent[2].id, null);
  assert.equal(sent[2].cleared, true);
});

const overlap = (a: { x: number; y: number; width: number; height: number }, b: typeof a) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test("geometry from a tool: numbers only, clamped to the bounds", async () => {
  const c = new CanvasStore(() => {});
  for (const bad of ["10", null, true, {}, [], NaN, Infinity, -Infinity]) {
    for (const key of ["x", "y", "width", "height", "z"]) {
      await assert.rejects(c.open({ windows: [{ ...html(), [key]: bad }] }), new RegExp(`window's ${key} must be a number`), `${key}=${String(bad)}`);
    }
  }
  assert.equal(c.manifest(), null, "refused outright, with nothing opened");
  await c.open({ windows: [
    { ...html(), id: "huge", x: 1e12, y: -1e12, width: 1e9, height: 1e9, z: 1e12 },
    { ...html(), id: "tiny", x: 1.6, y: 2.4, width: 1, height: -50, z: -9 },
  ] });
  const [huge, tiny] = c.manifest()!.windows;
  assert.deepEqual([huge.x, huge.y, huge.width, huge.height, huge.z], [CANVAS_BOUNDS.x[1], CANVAS_BOUNDS.y[0], CANVAS_BOUNDS.width[1], CANVAS_BOUNDS.height[1], CANVAS_BOUNDS.z[1]]);
  assert.deepEqual([tiny.x, tiny.y, tiny.width, tiny.height, tiny.z], [2, 2, CANVAS_BOUNDS.width[0], CANVAS_BOUNDS.height[0], 0]);
  await assert.rejects(c.changeWindows({ update: [{ id: "tiny", x: "0" }] }), /x must be a number/);
  await assert.rejects(c.changeWindows({ add: [{ ...html(), width: "wide" }] }), /width must be a number/);
  await c.changeWindows({ update: [{ id: "tiny", width: 1e9 }] });
  assert.equal(c.manifest()!.windows[1].width, CANVAS_BOUNDS.width[1]);
});

test("default placement: no two windows overlap, each new one is on top, and a given place is kept", async () => {
  const c = new CanvasStore(() => {});
  await c.open({ windows: [{ ...html(), id: "fixed", x: 40, y: 40, width: 800, height: 500, z: 50 }, { ...html(), id: "a" }, { ...html(), id: "b", width: 300, height: 700 }, { ...html(), id: "c" }] });
  await c.changeWindows({ add: [{ ...html(), id: "d" }, { ...html(), id: "e", width: 1500 }] });
  const w = c.manifest()!.windows;
  for (const a of w) for (const b of w) if (a !== b) assert.ok(!overlap(a, b), `${a.id} overlaps ${b.id}: ${JSON.stringify([a.x, a.y, a.width, a.height, b.x, b.y, b.width, b.height])}`);
  assert.deepEqual([w[0].x, w[0].y, w[0].z, w[0].auto], [40, 40, 50, undefined], "given");
  assert.ok(w.slice(1).every((x) => x.auto && x.x >= 0 && x.y >= 0), "placed");
  assert.deepEqual(w.map((x) => x.z), [50, 51, 52, 53, 54, 55]);
  // a phone flows with the same function, into one column
  const spot = canvasFreeSpot([{ x: 0, y: 0, width: 388, height: 380 }], 388, 380, 388);
  assert.deepEqual(spot, { x: 0, y: 396 });
  assert.deepEqual(canvasFreeSpot([], 500, 500), { x: 0, y: 0 });
});

test("a page's move pins the window against G.A.R.T.H.; raising alone doesn't", async () => {
  const sent: Array<Record<string, any>> = [];
  const c = new CanvasStore((m) => sent.push(m as never));
  const { id } = await c.open({ windows: [{ ...html(), id: "w" }, { ...html(), id: "v" }] });
  const get = (i: string) => c.manifest()!.windows.find((w) => w.id === i)!;

  assert.equal(c.setGeometry({ canvas: id, windows: [{ id: "w", z: 9 }] }), true);
  assert.equal(get("w").z, 9);
  assert.ok(!get("w").pinned && get("w").auto, "raising isn't a move");
  await c.changeWindows({ update: [{ id: "w", x: 5, y: 6 }] });
  assert.deepEqual([get("w").x, get("w").y, get("w").auto], [5, 6, undefined], "not pinned: a tool can still place it");

  c.setGeometry({ canvas: id, from: "page-1", windows: [{ id: "w", x: 100, y: 200, width: 300, height: 250 }] });
  assert.ok(get("w").pinned);
  const r = await c.changeWindows({ update: [{ id: "w", x: 1, y: 2, width: 999, height: 999, z: 99, title: "new", html: "<p>new</p>" }, { id: "v", title: "only a title" }] });
  const w = get("w");
  assert.deepEqual([w.x, w.y, w.width, w.height, w.z], [100, 200, 300, 250, 9], "geometry kept");
  assert.ok(w.pinned);
  assert.deepEqual(r.pinnedKept, ["w"], "and G.A.R.T.H. is told");
  assert.equal(w.title, "new");
  assert.ok(w.type === "html" && w.html === "<p>new</p>", "content still changes");
  // a tool can't pin, or unpin
  await c.changeWindows({ update: [{ id: "w", pinned: false, x: 1 } as never, { id: "v", pinned: true, x: 7 } as never] });
  assert.ok(get("w").pinned);
  assert.equal(get("w").x, 100);
  assert.ok(!get("v").pinned);
  assert.equal(get("v").x, 7);

  // out of bounds from a page is clamped too; junk refused; a stale canvas or a gone window is no error
  c.setGeometry({ canvas: id, windows: [{ id: "v", x: -1e12, width: 1 }] });
  assert.deepEqual([get("v").x, get("v").width], [CANVAS_BOUNDS.x[0], CANVAS_BOUNDS.width[0]]);
  const was = c.manifest();
  assert.throws(() => c.setGeometry({ canvas: id, windows: [{ id: "v", x: "1" }] }), /x must be a number/);
  assert.throws(() => c.setGeometry({ canvas: id, windows: "x" }), /must be a list/);
  assert.throws(() => c.setGeometry({ canvas: id, windows: Array.from({ length: CANVAS_MAX_WINDOWS + 1 }, () => ({ id: "v" })) }), /12 windows at most/);
  assert.equal(c.setGeometry({ canvas: "cv_old", windows: [{ id: "v", x: 1 }] }), false);
  assert.equal(c.setGeometry({ canvas: id, windows: [{ id: "nope", x: 1 }] }), true);
  assert.equal(c.manifest(), was, "none of those changed anything");
  const count = sent.length;
  assert.equal(c.setGeometry({ canvas: id, windows: [{ id: "v", x: get("v").x }] }), true);
  assert.equal(sent.length, count, "nothing new, nothing sent");
});

test("geometry changes keep a window's rev, as a new rev restarts its frame; new content doesn't", async () => {
  const c = new CanvasStore(() => {});
  const { id } = await c.open({ windows: [{ ...html(), id: "w" }, { type: "embed", id: "e", url: "https://example.com/" }] });
  const rev = (i: string) => c.manifest()!.windows.find((w) => w.id === i)!.rev;
  const r0 = rev("w"), e0 = rev("e");
  c.setGeometry({ canvas: id, windows: [{ id: "w", x: 10, y: 10, width: 400, height: 400, z: 40 }] });
  await c.changeWindows({ update: [{ id: "w", z: 3 }, { id: "e", x: 900, width: 700 }] });
  await c.changeWindows({ update: [{ id: "w", title: "renamed" }, { id: "e", title: "renamed" }] });
  await c.changeWindows({ update: [{ id: "w", html: `<p>${SENTINEL}</p>` }] });
  assert.equal(rev("w"), r0, "the same html");
  assert.equal(rev("e"), e0);
  const pointer = c.pointer()!.rev;
  await c.changeWindows({ update: [{ id: "w", html: "<p>other</p>" }, { id: "e", url: "https://example.com/other" }] });
  assert.notEqual(rev("w"), r0);
  assert.notEqual(rev("e"), e0);
  assert.ok(c.pointer()!.rev > pointer);
  assert.deepEqual(c.manifest()!.windows.map((w) => w.id), ["w", "e"], "the order holds: moving a frame in the page reloads it");
});

test("geometry goes by one small message, with no content, a rising rev and never world.changed()", async () => {
  const sent: Array<Record<string, any>> = [];
  let changed = 0;
  const canvas = new CanvasStore((m) => sent.push(m as never));
  const run = createToolRunner({ canvas, changed: () => changed++ } as unknown as World, {} as never, {} as never, {} as never);
  turnCause.set("op", { operator: true });
  try {
    const { id } = await run("canvas_open", { windows: Array.from({ length: 12 }, (_, i) => ({ ...html(), id: `w${i}` })) }, { channelId: "op", garth: true }) as { id: string };
    sent.length = 0;
    for (let i = 0; i < 50; i++) canvas.setGeometry({ canvas: id, from: "p1", windows: [{ id: "w1", x: i * 3, y: i, width: 500, height: 400, z: 30 }] });
    canvas.setGeometry({ canvas: id, windows: Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, x: i + 1000, y: i, z: i + 100 })) });
    await run("canvas_state", {}, { channelId: "op", garth: true });
  } finally {
    turnCause.delete("op");
  }
  assert.equal(changed, 0, "no snapshot from any of it");
  assert.equal(sent.length, 51);
  let prev = sent[0].prev;
  for (const m of sent) {
    assert.equal(m.type, "canvas.geometry");
    assert.equal(m.prev, prev, "each applies on top of the one before");
    assert.ok(m.rev > m.prev);
    prev = m.rev;
    assert.ok(!JSON.stringify(m).includes(SENTINEL));
    assert.deepEqual(Object.keys(m).filter((k) => !["type", "id", "rev", "prev", "from", "windows"].includes(k)), []);
    for (const w of m.windows) assert.deepEqual(Object.keys(w).filter((k) => !["id", "x", "y", "width", "height", "z", "pinned", "auto"].includes(k)), []);
  }
  assert.ok(JSON.stringify(sent[0]).length < 200, JSON.stringify(sent[0]));
  assert.ok(JSON.stringify(sent[50]).length < 1300, "even all 12 windows at once");
  assert.equal(sent[0].from, "p1");
  assert.equal(sent[0].windows.length, 1, "only what changed");
  assert.ok(sent[0].windows[0].pinned);
});

test("the Coworking Canvas: a flag set on open, kept through geometry, closing and clearing, and told to every page", async () => {
  const sent: Array<{ type: string; id?: string | null; rev?: number }> = [];
  const c = new CanvasStore((m) => sent.push(m as never));
  await c.open({ windows: [{ ...html(), id: "w" }] });
  assert.equal(c.manifest()!.coworking, undefined, "plain by default");
  assert.equal(c.state().coworking, false);
  await assert.rejects(c.open({ coworking: "yes" }), /coworking must be true or false/);
  assert.equal(c.manifest()!.windows.length, 1, "a refused open changes nothing");

  const { id } = await c.open({ coworking: true, windows: [{ ...html(), id: "w" }, { ...html(), id: "v" }] });
  assert.equal(c.manifest()!.coworking, true);
  assert.equal(c.state().coworking, true);
  assert.ok(!JSON.stringify(c.state()).includes(SENTINEL));
  c.setGeometry({ canvas: id, windows: [{ id: "w", x: 900 }] });
  await c.changeWindows({ update: [{ id: "v", title: "t" }] });
  c.closeWindow(id, "v");
  assert.equal(c.manifest()!.coworking, true, "kept");

  // the operator says which kind, every time: a normal canvas opened over a coworking one is plain, and there's no page-side switch
  assert.equal(typeof (c as unknown as { setCoworking?: unknown }).setCoworking, "undefined");
  c.clear();
  assert.equal(c.undo(), true);
  assert.equal(c.manifest()!.coworking, true, "Undo brings it back as it was");
  await c.open({ coworking: false, windows: [{ ...html(), id: "w" }] });
  assert.equal(c.manifest()!.coworking, undefined, "a normal canvas replaces it");
  assert.equal(c.state().coworking, false);
  assert.ok(sent.length > 0);
});

test("canvas_state: geometry and pins, no content", async () => {
  const c = new CanvasStore(() => {});
  assert.deepEqual(c.state(), { open: false });
  const { id } = await c.open({ title: "t", windows: [{ ...html(), id: "w", title: "a", x: 1, y: 2 }, { ...html(), id: "v" }] });
  c.setGeometry({ canvas: id, windows: [{ id: "v", x: 900 }] });
  const s = c.state();
  assert.equal(s.open, true);
  assert.ok(!JSON.stringify(s).includes(SENTINEL));
  assert.deepEqual(s.windows![0], { id: "w", type: "html", title: "a", x: 1, y: 2, width: 560, height: 380, z: 0, pinned: false, placedByDefault: false });
  assert.equal(s.windows![1].pinned, true);
  assert.equal(s.windows![1].x, 900);
});

test("closing one window: every page is told, Undo brings it back paused with its geometry, newest first and only for a moment", async () => {
  const sent: Array<Record<string, any>> = [];
  let now = 1000;
  const c = new CanvasStore((m) => sent.push(m as never), () => now);
  const { id } = await c.open({ windows: [{ ...html(), id: "a" }, { ...html(), id: "b", x: 500, y: 600 }, { ...html(), id: "c" }] });
  c.setGeometry({ canvas: id, windows: [{ id: "b", x: 700 }] });
  const ids = () => c.manifest()!.windows.map((w) => w.id);
  sent.length = 0;
  assert.equal(c.closeWindow("cv_old", "a"), false, "a stale page");
  assert.equal(c.closeWindow(id, "nope"), false);
  assert.equal(c.closeWindow(id, "b"), true);
  assert.equal(c.closeWindow(id, "b"), false, "once");
  assert.equal(c.closeWindow(id, "a"), true);
  assert.deepEqual(ids(), ["c"]);
  assert.deepEqual(sent.map((m) => Object.keys(m).sort()), [["id", "rev", "type"], ["id", "rev", "type"]], "the same small message");
  assert.equal(c.undoable(), 2);
  assert.equal(c.undo(), true);
  assert.deepEqual(ids(), ["c", "a"]);
  assert.equal(c.undoable(), 1);
  assert.equal(c.undo(), true);
  assert.deepEqual(ids(), ["c", "a", "b"]);
  const b = c.manifest()!.windows[2];
  assert.ok(b.type === "html" && b.tapToRun, "it comes back waiting for a tap");
  assert.ok(b.pinned && b.x === 700 && b.y === 600, "and where it was");
  assert.equal(c.undo(), false, "nothing left");

  c.closeWindow(id, "a");
  now += 16_000;
  assert.equal(c.undoable(), 0);
  assert.equal(c.undo(), false, "its moment has passed");

  // a closed window and a cleared canvas don't confuse Undo: the canvas comes back first, then the window
  c.closeWindow(id, "c");
  c.clear();
  assert.equal(c.undo(), true);
  assert.equal(c.manifest()!.id, id);
  assert.equal(c.undo(), true);
  assert.ok(ids().includes("c"));
  // a new canvas ends it
  c.closeWindow(id, "c");
  await c.open({ windows: [html()] });
  assert.equal(c.undo(), false);
  assert.equal(c.manifest()!.windows.length, 1);
  // no room, or its id taken: it stays closed
  const full = await c.open({ windows: Array.from({ length: CANVAS_MAX_WINDOWS }, (_, i) => ({ ...html(), id: `w${i}` })) });
  c.closeWindow(full.id, "w0");
  await c.changeWindows({ add: [{ ...html(), id: "w0" }] });
  assert.equal(c.undo(), false);
});

test("a window can be closed down to none, and the canvas stays up", async () => {
  const c = new CanvasStore(() => {});
  const { id } = await c.open({ windows: [{ ...html(), id: "a" }] });
  assert.equal(c.closeWindow(id, "a"), true);
  assert.equal(c.manifest()!.windows.length, 0);
  assert.ok(c.pointer());
});

test("the snapshot holds a pointer and no content, in a real turn on a real HQ", async () => {
  const opened = await call("canvas_open", { title: SENTINEL, windows: [html()] });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const state = await sb.state();
  assert.deepEqual(state.canvas, { id: opened.body.result.id, rev: opened.body.result.rev });
  assert.ok(!JSON.stringify(state).replace(/CANVAS_CALL \S+ \S+/g, "").includes(SENTINEL), "no content in any snapshot field");
  const updated = await call("canvas_window", { add: [html("second")] });
  const after = await sb.state();
  assert.deepEqual(after.canvas, { id: opened.body.result.id, rev: updated.body.result.rev });
  assert.ok(updated.body.result.rev > opened.body.result.rev);
});

test("/api/canvas and its actions are for the signed-in page alone", async () => {
  const routes: Array<[string, string]> = [["GET", "/api/canvas"], ["POST", "/api/canvas/clear"], ["POST", "/api/canvas/undo"], ["POST", "/api/canvas/close"], ["POST", "/api/canvas/geometry"], ["POST", "/api/canvas/look"], ["GET", "/api/canvas/image/test-card"]];
  for (const [method, route] of routes) {
    assert.equal((await sb.anon(route, { method })).status, 401, `${route} with nothing`);
    assert.equal((await sb.api(route, { method })).status, 403, `${route} with HQ_TOKEN, as a task or script has`);
    assert.equal((await sb.anon(route, { method, headers: { cookie: "hq_auth=wrong" } })).status, 401, `${route} with a wrong cookie`);
  }
  const body = (await (await page("/api/canvas")).json()) as { canvas: { windows: Array<{ html?: string }> } };
  assert.ok(body.canvas.windows.some((w) => w.html?.includes(SENTINEL)));
});

test("on a real HQ: a page's move and close, through the routes, with no snapshot sent", async () => {
  const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const opened = await call("canvas_open", { windows: [{ ...html(), id: "r1" }, { ...html(), id: "r2" }, { ...html(), id: "r3" }] });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const canvas = opened.body.result.id;
  // a real turn takes its time to finish and sends snapshots of its own: let them pass, then count
  await new Promise((r) => setTimeout(r, 1500));
  const { default: WebSocket } = await import("ws");
  const socket = new WebSocket(`ws://127.0.0.1:${sb.port}/ws/ui`, { headers: { cookie } });
  const got: Array<{ type: string }> = [];
  socket.on("message", (d) => got.push(JSON.parse(d.toString())));
  await new Promise((r) => socket.once("open", r));
  await new Promise((r) => setTimeout(r, 300));
  got.length = 0;

  for (let i = 0; i < 20; i++) assert.equal((await page("/api/canvas/geometry", json({ canvas, from: "p1", windows: [{ id: "r1", x: 2000 + i, y: 50, width: 400, height: 300, z: 7 }] }))).status, 200);
  assert.equal((await page("/api/canvas/geometry", json({ canvas, windows: [{ id: "r1", x: "no" }] }))).status, 400);
  assert.deepEqual(await (await page("/api/canvas/geometry", json({ canvas: "cv_old", windows: [] }))).json(), { ok: true, applied: false });
  assert.equal((await page("/api/canvas/geometry", { method: "POST", body: "not json" })).status, 200, "nothing it can use, and nothing done");
  assert.deepEqual(await (await page("/api/canvas/close", json({ canvas, window: "r2" }))).json(), { ok: true, closed: true });
  assert.deepEqual(await (await page("/api/canvas/close", { method: "POST", body: "not json" })).json(), { ok: true, closed: false });
  await new Promise((r) => setTimeout(r, 400));
  socket.close();

  const kinds = got.map((m) => m.type).filter((t) => t !== "outpost.beat");
  assert.equal(kinds.filter((t) => t === "canvas.geometry").length, 20);
  assert.equal(kinds.filter((t) => t === "canvas").length, 1);
  assert.equal(kinds.filter((t) => t === "snapshot").length, 0, kinds.join());
  const body = (await (await page("/api/canvas")).json()) as { canvas: { rev: number; windows: Array<{ id: string; x: number; pinned?: boolean }> } };
  assert.deepEqual(body.canvas.windows.map((w) => w.id), ["r1", "r3"]);
  assert.deepEqual([body.canvas.windows[0].x, body.canvas.windows[0].pinned], [2019, true], "kept for a reload");
  assert.equal((await sb.state()).canvas.rev, body.canvas.rev, "a page that missed a message sees it from the pointer");

  const state = await call("canvas_state");
  assert.equal(state.status, 200, JSON.stringify(state.body));
  assert.equal(state.body.result.windows[0].pinned, true);
  const kept = await call("canvas_window", { update: [{ id: "r1", x: 1 }] });
  assert.deepEqual(kept.body.result.pinnedKept, ["r1"]);

  const undone = await page("/api/canvas/undo", { method: "POST" });
  assert.deepEqual(await undone.json(), { ok: true, restored: true });
  assert.ok(((await (await page("/api/canvas")).json()) as { canvas: { windows: Array<{ id: string }> } }).canvas.windows.some((w) => w.id === "r2"));
  const frames = await (await page("/api/canvas")).text();
  assert.ok(frames.includes(SENTINEL));
});

test("clearing goes for everyone, and Undo brings it back marked as restored", async () => {
  assert.equal((await page("/api/canvas/clear", { method: "POST" })).status, 200);
  assert.equal((await sb.state()).canvas, undefined);
  assert.equal(((await (await page("/api/canvas")).json()) as { canvas: unknown }).canvas, null);
  assert.deepEqual(await (await page("/api/canvas/undo", { method: "POST" })).json(), { ok: true, restored: true });
  const body = (await (await page("/api/canvas")).json()) as { canvas: { restored: boolean; id: string } };
  assert.equal(body.canvas.restored, true);
  assert.equal((await sb.state()).canvas.id, body.canvas.id);
  assert.deepEqual(await (await page("/api/canvas/undo", { method: "POST" })).json(), { ok: true, restored: false }, "only once, and not over an open canvas");

  let now = 1000;
  const late = new CanvasStore(() => {}, () => now);
  await late.open({ windows: [html()] });
  late.clear();
  now += 16_000;
  assert.equal(late.undo(), false, "not after its moment");
});

test("images: an allowed image a canvas holds, with the safety headers; nothing else", async () => {
  // the test card, then an attachment, each only once on a canvas
  assert.equal((await page(`/api/canvas/image/${ATTACHMENT}`)).status, 404, "an attachment no canvas holds");
  const opened = await call("canvas_open", { windows: [{ type: "image", source: "test-card" }, { type: "image", attachment: `/api/attachments/${ATTACHMENT}` }] });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  for (const ref of ["test-card", ATTACHMENT]) {
    const r = await page(`/api/canvas/image/${ref}`);
    assert.equal(r.status, 200, ref);
    assert.equal(r.headers.get("content-type"), "image/png");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.match(r.headers.get("content-security-policy") ?? "", /(^|[,;\s])sandbox/);
    assert.ok(sniffImage(new Uint8Array(await r.arrayBuffer())));
  }
  const refused = await call("canvas_window", { add: [{ type: "image", attachment: NOT_AN_IMAGE }] });
  assert.match(refused.body.error ?? "", /isn't a PNG, JPEG, GIF or WebP/);
  for (const ref of [NOT_AN_IMAGE, "..%2F..%2F.env", "%2Fetc%2Fpasswd", ".env", "anything"]) assert.equal((await page(`/api/canvas/image/${ref}`)).status, 404, ref);
});

test("a tool argument can't name any file but an attachment", async () => {
  const dir = path.join(sb.dataDir, "attachments");
  const c = new CanvasStore(() => {});
  c.attachmentDir = dir;
  for (const source of ["../.env", "../../.env", path.join(sb.dataDir, "..", ".env"), "/etc/passwd", ".env", `../attachments/${ATTACHMENT}`, `${ATTACHMENT}/../../.env`, "00000000-0000-4000-8000-000000000000-..%2F.env", "file:///etc/passwd", "https://example.com/a.png", path.join(dir, "..", ATTACHMENT)]) {
    await assert.rejects(c.open({ windows: [{ type: "image", source }] }), /test card or one of the operator's attachments/, source);
  }
  await assert.rejects(c.open({ windows: [{ type: "image", source: "00000000-0000-4000-8000-00000000000f-missing.png" }] }), /no such attachment/);
  await assert.rejects(c.open({ windows: [{ type: "image" }] }), /needs source/);
  await assert.rejects(c.open({ windows: [{ type: "image", source: { path: "/etc/passwd" } }] }), /needs source/);
  await c.open({ windows: [{ type: "image", source: path.join(dir, ATTACHMENT) }] });
  assert.ok(await c.image(ATTACHMENT), "an attachment's own path does work");
  await assert.rejects(c.open({ windows: [{ type: "image", source: path.join(dir, NOT_AN_IMAGE) }] }), /isn't a PNG/);
});

test("sniffing goes by the bytes", () => {
  assert.equal(sniffImage(PNG), "image/png");
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImage(Buffer.from("GIF89a")), "image/gif");
  assert.equal(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
  for (const bad of ["<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>", "<html>", "GIF", "", "RIFF\0\0\0\0WAVEfmt "]) assert.equal(sniffImage(Buffer.from(bad)), undefined, bad);
});

test("embed URLs: https and public only, never Headquarters", () => {
  const own = ["hq-pc", "hq-pc.tail1234.example"];
  for (const ok of ["https://www.youtube.com/embed/abc", "https://www.youtube-nocookie.com/embed/abc?rel=0", "https://example.com:8443/x"]) assert.equal(embedRefusal(ok, own), undefined, ok);
  const refused = [
    "http://example.com/", "data:text/html,<script>1</script>", "javascript:alert(1)", "blob:https://example.com/x", "file:///etc/passwd", "ftp://example.com/", "about:blank",
    "//example.com/", "/api/state", "not a url", "", null, 7, {}, undefined, "https://" + "a".repeat(2050) + ".com/",
    "https://user:pw@example.com/", "https://user@example.com/",
    "https://localhost/", "https://localhost:4800/", "https://LOCALHOST./", "https://foo.localhost/", "https://printer.local/", "https://hq.internal/", "https://hq/", "https://nas.lan/",
    "https://machine.tail1234.ts.net/", "https://MACHINE.TAIL1234.TS.NET./",
    "https://127.0.0.1/", "https://127.1/", "https://2130706433/", "https://0x7f.0.0.1/", "https://10.0.0.5/", "https://192.168.1.1/", "https://172.16.0.1/", "https://169.254.169.254/", "https://100.64.0.1/", "https://100.127.1.1/", "https://8.8.8.8/",
    "https://[::1]/", "https://[fd7a:115c:a1e0::1]/", "https://[::ffff:127.0.0.1]/",
    "https://hq-pc/", "https://hq-pc.tail1234.example/", "https://HQ-PC.tail1234.example:4800/",
  ];
  for (const bad of refused) assert.ok(embedRefusal(bad, own), `should refuse ${String(bad).slice(0, 60)}`);
});

test("addresses a public name mustn't point at", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "172.31.255.1", "169.254.1.1", "100.64.0.1", "100.100.100.100", "0.0.0.0", "::1", "::", "fd7a:115c:a1e0::5", "fe80::1", "fc00::1", "::ffff:10.0.0.1"]) assert.ok(privateAddress(ip), ip);
  for (const ip of ["8.8.8.8", "142.250.1.1", "100.128.0.1", "100.63.0.1", "172.32.0.1", "2607:f8b0::1"]) assert.ok(!privateAddress(ip), ip);
});

test("an embed window keeps its URL and host; the tool refuses a bad one", async () => {
  const c = new CanvasStore(() => {});
  await assert.rejects(c.open({ windows: [{ type: "embed", url: "http://example.com/" }] }), /only https/);
  await assert.rejects(c.open({ windows: [{ type: "embed" }] }), /needs an https URL/);
  c.noteOwnHost("hq.example.org:4800");
  await assert.rejects(c.open({ windows: [{ type: "embed", url: "https://hq.example.org/" }] }), /can't load Headquarters/, "a name a page reached HQ by");
  await c.open({ windows: [{ type: "embed", id: "e", url: "https://Example.com/a b" }] });
  const w = c.manifest()!.windows[0];
  assert.ok(w.type === "embed");
  assert.equal(w.url, "https://example.com/a%20b");
  assert.equal(w.host, "example.com");
  await assert.rejects(c.changeWindows({ update: [{ id: "e", url: "javascript:alert(1)" }] }), /only https/);
});

test("the test canvas has an image, an animation, a tap-to-run loop and a YouTube embed", async () => {
  const c = new CanvasStore(() => {});
  await c.open({ preset: "test" });
  const w = c.manifest()!.windows;
  assert.deepEqual(w.map((x) => x.type), ["image", "html", "html", "embed"]);
  assert.ok(w[1].type === "html" && !w[1].tapToRun);
  assert.ok(w[2].type === "html" && w[2].tapToRun && /while\(true\)/.test(w[2].html));
  assert.ok(w[3].type === "embed" && /youtube/.test(w[3].host));
  await assert.rejects(c.open({ preset: "other" }), /only preset/);
});

test("HQ refuses to be framed, whatever the credential", async () => {
  for (const dest of ["iframe", "frame", "embed", "object"]) {
    for (const route of ["/", "/api/state", "/login", "/api/canvas"]) {
      const r = await page(route, { headers: { "sec-fetch-dest": dest } });
      assert.equal(r.status, 403, `${dest} ${route}`);
    }
  }
  const r = await page("/api/auth");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match((await sb.anon("/login")).headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

test("HQ's pages ask for their site to be isolated: without it, a phone keeps a canvas frame in the app's process", async () => {
  for (const r of [await page("/"), await page("/api/auth"), await sb.anon("/login")]) assert.equal(r.headers.get("cross-origin-opener-policy"), "same-origin", r.url);
  // COEP would stop the embeds loading, and isn't what isolation needs
  assert.equal((await page("/")).headers.get("cross-origin-embedder-policy"), null);
});

test("an embed tells the site HQ's origin, as YouTube refuses to play with no referrer, and never a path", () => {
  assert.equal(CANVAS_EMBED_REFERRER, "strict-origin-when-cross-origin");
});

test("scattering: first at the origin, on the screen with a clear border while it fits, spread corner to corner, then off the screen around the rest", () => {
  const screen = { width: 1600, height: 900 }, gap = 40;
  const place = (count: number, seed: string, w = 320, h = 240) => {
    const placed: CanvasRect[] = [];
    for (let i = 0; i < count; i++) placed.push({ ...canvasScatterSpot(placed, w, h, screen, `${seed}/${i}`, gap), width: w, height: h });
    return placed;
  };
  const a = place(12, "one");
  assert.deepEqual([a[0].x, a[0].y], [0, 0]);
  for (let i = 0; i < a.length; i++) for (let j = i + 1; j < a.length; j++) {
    const p = a[i], q = a[j];
    assert.ok(p.x + p.width + gap <= q.x || q.x + q.width + gap <= p.x || p.y + p.height + gap <= q.y || q.y + q.height + gap <= p.y, `${i} and ${j} are too close`);
  }
  const whole = (r: CanvasRect) => r.x >= 0 && r.y >= 0 && r.x + r.width <= screen.width && r.y + r.height <= screen.height;
  const clipped = (r: CanvasRect) => !whole(r) && r.x < screen.width && r.x + r.width > 0 && r.y < screen.height && r.y + r.height > 0;
  assert.ok(a.every((r) => !clipped(r)), "none cut off by the screen's edge");
  const first6 = a.slice(0, 6);
  assert.ok(first6.every(whole), "the first few all fit");
  const across = Math.max(...first6.map((r) => r.x + r.width)) - Math.min(...first6.map((r) => r.x)), down = Math.max(...first6.map((r) => r.y + r.height)) - Math.min(...first6.map((r) => r.y));
  assert.ok(across > screen.width * 0.9 && down > screen.height * 0.9, `spread ${across} by ${down}`);
  assert.deepEqual(place(12, "one"), a, "the same seed, the same places");
  assert.notDeepEqual(place(12, "two"), a, "another canvas, other places");
  const tight = { width: 388, height: 500 };
  const col: CanvasRect[] = [];
  for (let i = 0; i < 6; i++) col.push({ ...canvasScatterSpot(col, 388, 400, tight, `p/${i}`, 24), width: 388, height: 400 });
  assert.deepEqual([col[0].x, col[0].y], [0, 0]);
  assert.ok(col.slice(1).every((r) => r.x >= 388 || r.x + 388 <= 0 || r.y >= 500 || r.y + 400 <= 0), "the rest of a phone's stay wholly off screen");
  assert.deepEqual(canvasScatterSpot([], 300, 300, { ...screen, avoid: { x: 0, y: 0, width: 50, height: 50 } }, "x"), { x: 0, y: 0 }, "the first always goes at the origin");
});

test("a canvas comes back after a restart, as the operator left it, and a cleared one doesn't", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-keep-"));
  const file = path.join(dir, "canvas.json");
  const first = new CanvasStore(() => {}, Date.now, file);
  const { id, rev } = await first.open({ title: "Kept", windows: [{ type: "mermaid", id: "m", code: "flowchart LR\n  A --> B" }, { type: "html", id: "h", html: "<p>x</p>" }] });
  assert.ok(first.setGeometry({ canvas: id, windows: [{ id: "m", x: 70, y: 80 }] }));
  first.flush();
  const second = new CanvasStore(() => {}, Date.now, file);
  const back = second.manifest()!;
  assert.equal(back.id, id);
  assert.equal(back.title, "Kept");
  assert.deepEqual([back.windows[0].x, back.windows[0].y, back.windows[0].pinned], [70, 80, true]);
  assert.ok(second.pointer()!.rev > rev, "the move's rev came back too");
  const added = await second.changeWindows({ add: [{ type: "html", id: "n", html: "<p>y</p>" }] });
  assert.ok(added.rev > back.rev, "revs keep rising, so pages don't take the new for the old");
  second.clear();
  second.flush();
  assert.equal(new CanvasStore(() => {}, Date.now, file).manifest(), null);
  fs.writeFileSync(file, "not json");
  assert.equal(new CanvasStore(() => {}, Date.now, file).manifest(), null, "a bad file is no canvas, not a crash");
  fs.rmSync(dir, { recursive: true, force: true });
});
