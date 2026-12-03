import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";
import { installToolBrain } from "../canvas-rig.ts";
import { makeExpert } from "../experts-fixture.ts";
import { Sandbox, freePort, repoRoot, sleep, waitFor } from "../helpers.ts";

const EDGE = "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const WIN_TEMP = `C:\\Users\\${process.env.WINDOWS_USER ?? "operator"}\\AppData\\Local\\Temp`;
const WSL_TEMP = `/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp`;
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

let failures = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
};
const section = (s: string) => console.log(`\n${s}`);
const WATCH = `window.__errors = []; addEventListener("error", (e) => window.__errors.push(e.message)); addEventListener("unhandledrejection", (e) => window.__errors.push(String(e.reason)));
window.__console = []; const ce = console.error.bind(console); console.error = (...a) => (window.__console.push(a.map(String).join(" ").slice(0, 400)), ce(...a));
const cw = console.warn.bind(console); console.warn = (...a) => (window.__console.push("warn: " + a.map(String).join(" ").slice(0, 400)), cw(...a));`;

class Cdp {
  private next = 1;
  private calls = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  constructor(private ws: WebSocket) {
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      const c = m.id && this.calls.get(m.id);
      if (!c) return;
      this.calls.delete(m.id);
      if (m.error) c.reject(new Error(JSON.stringify(m.error)));
      else c.resolve(m.result);
    });
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

class Tab {
  constructor(private cdp: Cdp, private session: string) {}
  send(method: string, params: object = {}) {
    return this.cdp.send(method, params, this.session);
  }
  async eval<T = any>(expr: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: `((v) => (v instanceof Node ? true : v))(${expr})`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`${expr.slice(0, 80)}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }
  until = async (expr: string, ms = 10_000): Promise<boolean> => {
    const end = Date.now() + ms;
    for (;;) {
      if (await this.eval(`!!(${expr})`)) return true;
      if (Date.now() > end) return false;
      await sleep(80);
    }
  };
  mouse = (type: string, x: number, y: number, pressed = false) => this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !pressed ? "none" : "left", buttons: pressed ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 });
  async drag(from: { x: number; y: number }, to: { x: number; y: number }, steps = 14) {
    await this.mouse("mouseMoved", from.x, from.y);
    await this.mouse("mousePressed", from.x, from.y, true);
    for (let i = 1; i <= steps; i++) {
      await this.mouse("mouseMoved", from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, true);
      await sleep(16);
    }
    await this.mouse("mouseReleased", to.x, to.y);
  }
  async click(x: number, y: number) {
    await this.mouse("mouseMoved", x, y);
    await this.mouse("mousePressed", x, y, true);
    await this.mouse("mouseReleased", x, y);
    await sleep(80);
  }
  wheel = async (x: number, y: number, deltaY: number) => {
    await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
    await sleep(80);
  };
  touch = (type: string, points: Array<{ x: number; y: number; id: number }>) => this.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  async tap(x: number, y: number) {
    await this.touch("touchStart", [{ x, y, id: 1 }]);
    await sleep(50);
    await this.touch("touchEnd", []);
    await sleep(150);
  }
  async swipe(from: { x: number; y: number }, to: { x: number; y: number }, steps = 12) {
    await this.touch("touchStart", [{ ...from, id: 1 }]);
    for (let i = 1; i <= steps; i++) {
      await this.touch("touchMove", [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps, id: 1 }]);
      await sleep(16);
    }
    await this.touch("touchEnd", []);
    await sleep(80);
  }
  async rightDrag(from: { x: number; y: number }, to: { x: number; y: number }, steps = 14) {
    const ev = (type: string, x: number, y: number, down: boolean) => this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !down ? "none" : "right", buttons: down ? 2 : 0, clickCount: type === "mouseMoved" ? 0 : 1 });
    await ev("mouseMoved", from.x, from.y, false);
    await ev("mousePressed", from.x, from.y, true);
    for (let i = 1; i <= steps; i++) {
      await ev("mouseMoved", from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, true);
      await sleep(16);
    }
    await ev("mouseReleased", to.x, to.y, false);
    await sleep(80);
  }
  /** Two fingers a fixed distance apart, moved together. */
  async twoFingerDrag(c: { x: number; y: number }, gap: number, dx: number, dy: number, steps = 12) {
    const at = (k: number) => [{ x: c.x - gap / 2 + dx * k, y: c.y + dy * k, id: 1 }, { x: c.x + gap / 2 + dx * k, y: c.y + dy * k, id: 2 }];
    await this.touch("touchStart", at(0));
    for (let i = 1; i <= steps; i++) {
      await this.touch("touchMove", at(i / steps));
      await sleep(16);
    }
    await this.touch("touchEnd", []);
    await sleep(80);
  }
  async pinch(c: { x: number; y: number }, fromGap: number, toGap: number, steps = 12) {
    const at = (g: number) => [{ x: c.x - g / 2, y: c.y, id: 1 }, { x: c.x + g / 2, y: c.y, id: 2 }];
    await this.touch("touchStart", at(fromGap));
    for (let i = 1; i <= steps; i++) {
      await this.touch("touchMove", at(fromGap + ((toGap - fromGap) * i) / steps));
      await sleep(16);
    }
    await this.touch("touchEnd", []);
    await sleep(80);
  }
  screenshot = async (file: string) => fs.writeFileSync(file, Buffer.from((await this.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
}

async function startVite(root: string) {
  process.env.HQ_ORIGIN = "http://127.0.0.1:1"; // Vite's own proxy is never used here, and this keeps it from defaulting to the live HQ
  const web = path.join(repoRoot, "apps/web");
  const { createServer } = (await import(createRequire(path.join(web, "package.json")).resolve("vite").replace(/index\.cjs$/, "dist/node/index.js"))) as { createServer(config: object): Promise<{ listen(): Promise<unknown>; close(): Promise<void> }> };
  const port = await freePort();
  const server = await createServer({ root: web, cacheDir: path.join(root, "vite-cache"), logLevel: "error", server: { port, strictPort: true, host: "127.0.0.1", watch: null, hmr: false } });
  await server.listen();
  return { port, close: () => server.close() };
}

function stopEdge(profile: string) {
  spawnSync(POWERSHELL, ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { stdio: "ignore", timeout: 30_000 });
}

async function connect(profile: string): Promise<{ cdp: Cdp; relay: ChildProcess; ws: WebSocket }> {
  const file = `${WSL_TEMP}/${profile}/DevToolsActivePort`;
  const [port, wsPath] = await waitFor("Edge's DevTools port", () => {
    try {
      const l = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
      return l.length === 2 ? l : undefined;
    } catch {
      return undefined;
    }
  }, { timeout: 30_000 });
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const local = (srv.address() as net.AddressInfo).port;
  const relay = spawn(POWERSHELL, ["-NoProfile", "-Command", `$a=New-Object Net.Sockets.TcpClient('127.0.0.1',${local});$b=New-Object Net.Sockets.TcpClient('127.0.0.1',${port});$x=$a.GetStream();$y=$b.GetStream();$t=$x.CopyToAsync($y);$u=$y.CopyToAsync($x);[Threading.Tasks.Task]::WaitAny(@($t,$u))|Out-Null`], { stdio: "ignore" });
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    srv.once("connection", resolve);
    setTimeout(() => reject(new Error("the tunnel to Edge never came up")), 20_000);
  });
  srv.close();
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, { createConnection: () => sock, perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 } as never);
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  return { cdp: new Cdp(ws), relay, ws };
}

async function attach(cdp: Cdp, targetId: string): Promise<Tab> {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const tab = new Tab(cdp, sessionId);
  await tab.send("Page.enable");
  await tab.send("Runtime.enable");
  await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: WATCH });
  return tab;
}

/** The real graph's shape (graph-shape.json), as saved tasks a throwaway HQ boots with, on two remembered outposts. */
/**
 * A run as a Claude Code task saves it, so HQ's own code builds each task's run memory from it: files read, an edit or
 * two, commands, now and then a page fetched or an error, and a result. Task `i` gets `i % 5 + 2` files read.
 */
function runOf(i: number, now: number) {
  let ts = now - 3_000_000 + i * 10_000;
  const e = (type: string, payload: unknown) => ({ ts: ts++, type, payload });
  const tool = (name: string, input: unknown) => e("tool_use", { name, input });
  return [
    e("status", "running"),
    ...Array.from({ length: (i % 5) + 2 }, (_, k) => tool("Read", { file_path: `/repo/src/part${i}/file${k}.ts` })),
    tool("Edit", { file_path: `/repo/src/part${i}/file0.ts`, old_string: "a", new_string: "b" }),
    tool("Bash", { command: `pnpm test part${i}\n# then typecheck` }),
    ...(i % 3 === 0 ? [tool("WebFetch", { url: `https://example.com/docs/${i}`, prompt: "?" })] : []),
    ...(i % 7 === 0 ? [e("error", `step ${i} failed: no such file`)] : []),
    e("result", `Finished part ${i}.\nAll checks pass.`),
  ];
}

/** The seeded task left waiting on the operator, and two finished ones to compare against. */
const WAITING = "t20", RUNNING = "t21", FINISHED = "t22";
const EXPERT_TASKS = new Set(["t3", "t9", WAITING]);

function seed(sb: Sandbox) {
  const f = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/hq/test/fixtures/graph-shape.json"), "utf8")) as { outposts: string[]; tasks: Array<Record<string, unknown>> };
  const now = Date.now();
  const words = ["Research", "Build", "Check", "Fix", "Plan", "Review", "Measure", "Write"];
  const tasks = f.tasks.map((t, i) => ({
    instruction: "seeded", harness: "claude", createdBy: "garth", channelId: "general", updatedAt: now, events: runOf(i, now), fromOperator: !(t.parentIds as string[] | undefined)?.length,
    ...t,
    title: `${words[i % words.length]} the ${String(t.topic).split(" ")[1]} part ${i}`,
    // a few dispatched with the seeded Expert, the waiting one among them (so its orb shows a task using it)
    ...(EXPERT_TASKS.has(String(t.id)) ? { expert: "robo" } : {}),
    topic: `Topic ${String(t.topic).split(" ")[1]}`,
    // HQ turns a saved running task into a failed one on boot, but one waiting on the operator stays waiting
    status: t.id === WAITING ? "needs_input" : t.status === "running" ? "done" : t.status,
    createdAt: now - 3_600_000 + Number(t.createdAt ?? i),
  }));
  const outposts = f.outposts.map((id) => ({ id, name: `Machine ${id}`, hostname: `${id}-host`, platform: "linux", harnesses: [], status: "offline", lastSeen: now }));
  // one Claude Code account with a 5-hour window, so the orb's usage gauge has an arc to hover and click
  const usage = {
    accounts: [{
      key: "claude:seeded", service: "claude", account: "a".repeat(64), plan: "Max", readAt: now, source: "seeded",
      windows: [{ id: "five_hour", label: "5h", usedPercent: 42, resetsAt: now + 3 * 3_600_000, readAt: now }],
      outposts: { "hq-local": now }, notes: {},
    }],
    problems: [],
  };
  fs.writeFileSync(path.join(sb.dataDir, "hq.json"), JSON.stringify({ tasks, outposts, usage }));
  return tasks.length;
}

const G = `window.__graph3d`;

/**
 * Real-input proof of the 3D graph preview, in Windows Edge headless, on a throwaway HQ seeded with the real graph's
 * shape: with the toggle off the page is the flat graph and none of the 3D code loads; with it on, the 3D view draws in
 * one WebGL context, a drag orbits, a wheel or pinch zooms, a click focuses a cloud and names it, empty space goes back.
 *   node --import tsx test/browser/graph3d.ts [screenshot-dir]
 */
async function main() {
  if (!fs.existsSync(EDGE)) return void console.log("SKIP: Windows Edge isn't here");
  const shots = process.argv[2] ?? "/tmp/graph3d";
  fs.mkdirSync(shots, { recursive: true });
  const sb = new Sandbox();
  const profile = `hq-graph3d-${crypto.randomBytes(6).toString("hex")}`;
  let vite: Awaited<ReturnType<typeof startVite>> | undefined;
  let relay: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  try {
    installToolBrain(sb);
    const seeded = seed(sb);
    vite = await startVite(sb.root);
    makeExpert(path.join(sb.root, "experts"), "robo");
    await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port), HQ_EXPERTS_DIR: path.join(sb.root, "experts"), HQ_EXPERTS_MODELS: "fake" });
    const base = `http://127.0.0.1:${sb.port}`;
    spawn(EDGE, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--enable-unsafe-swiftshader", "--disable-gpu-watchdog", "--disable-domain-blocking-for-3d-apis", "--remote-debugging-port=0", "--window-size=1400,900", `--user-data-dir=${WIN_TEMP}\\${profile}`, "about:blank"], { stdio: "ignore" });
    const c = await connect(profile);
    relay = c.relay;
    ws = c.ws;
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const tab = await attach(c.cdp, targetInfos.find((t: { type: string }) => t.type === "page").targetId);
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await tab.send("Page.navigate", { url: `${base}/login?token=${sb.token}` });
    if (!(await tab.until(`document.querySelector(".stage")`, 60_000))) throw new Error("the page never came up");
    await tab.until(`document.querySelectorAll(".react-flow__node-task").length > 0`, 60_000);
    await sleep(2500);

    section("DESKTOP, TOGGLE OFF (a fresh browser)");
    const off = await tab.eval(`({
      flow: !!document.querySelector(".react-flow"), tasks: document.querySelectorAll(".react-flow__node-task").length,
      g3: !!document.querySelector(".graph3d"), hook: typeof ${G}, saved: localStorage.getItem("garth.graph3d"),
      loaded: performance.getEntriesByType("resource").map((r) => r.name).filter((n) => /Graph3D|graph3d-view|space-worker|\\/space\\.ts/.test(n)),
    })`);
    check("the flat graph is there, with every task", off.flow && off.tasks === seeded, off);
    check("nothing of the 3D graph is on the page or loaded", !off.g3 && off.hook === "undefined" && off.loaded.length === 0, off.loaded);
    check("off by default", off.saved === null);
    await tab.screenshot(path.join(shots, "desktop-off.png"));

    section("FLAT GRAPH: AN EXPERT'S ORB");
    const xp = await tab.eval(`(() => { const n = document.querySelector(".react-flow__node-expert .xp"); if (!n) return null; const r = n.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, live: n.classList.contains("live"), lines: document.querySelectorAll(".conduit.expert").length }; })()`);
    check("an Expert shows as a small orb near G.A.R.T.H., breathing while a task uses it", xp && xp.live, xp);
    check("its lines to its tasks are hidden until it's picked", xp && xp.lines === 0, xp?.lines);
    if (xp) {
      await tab.click(xp.x, xp.y);
      const card = await tab.until(`document.querySelector(".expert-pop")`, 3000);
      const cardText = await tab.eval(`({ text: document.querySelector(".expert-pop")?.innerText ?? "", lines: document.querySelectorAll(".conduit.expert").length })`);
      check("clicking it opens its card: name, counts, recent tasks", card && /Robo Expert/.test(cardText.text) && /notes?/.test(cardText.text) && /Recent tasks/i.test(cardText.text), cardText.text.slice(0, 160));
      await tab.until(`/When to use/i.test(document.querySelector(".expert-pop")?.innerText ?? "")`, 3000);
      check("with its soul's when-to-use lines, from HQ", await tab.eval(`/When to use/i.test(document.querySelector(".expert-pop")?.innerText ?? "")`));
      check("and its lines to its tasks show", cardText.lines === EXPERT_TASKS.size, cardText.lines);
      await tab.screenshot(path.join(shots, "desktop-flat-expert.png"));
      await tab.eval(`document.querySelector(".expert-pop button.close").click()`);
      await sleep(200);
    }

    section("TURN IT ON IN SETTINGS");
    const gear = await tab.eval(`(() => { const r = document.querySelector("button.gear").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await tab.click(gear.x, gear.y);
    check("settings open, with a Display section", await tab.until(`[...document.querySelectorAll(".settings .sec")].some((e) => e.textContent === "Display")`, 5000));
    const box = await tab.eval(`(() => { const sec = [...document.querySelectorAll(".settings section")].find((s) => s.querySelector(".sec")?.textContent === "Display"); sec.scrollIntoView({ block: "center" }); const r = sec.querySelector("input[type=checkbox]").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, checked: sec.querySelector("input").checked }; })()`);
    check("its 3D graph box starts unticked", box.checked === false);
    await sleep(200);
    const box2 = await tab.eval(`(() => { const sec = [...document.querySelectorAll(".settings section")].find((s) => s.querySelector(".sec")?.textContent === "Display"); const r = sec.querySelector("input[type=checkbox]").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await tab.click(box2.x, box2.y);
    if (!(await tab.until(`localStorage.getItem("garth.graph3d") === "on"`, 3000))) await tab.click(box2.x, box2.y); // the drawer may still have been settling
    check("ticking it turns the 3D view on", await tab.until(`localStorage.getItem("garth.graph3d") === "on"`, 3000));
    let up = await tab.until(`document.querySelector(".graph3d canvas") && ${G} && ${G}.layouts > 0`, 90_000);
    if (!up && (await tab.eval(`window.__console.some((m) => m.includes("caused context loss and was blocked"))`))) {
      // headless Edge's software renderer sometimes loses its GPU process and blocks WebGL for the page (before any 3D
      // code has run; the view falls back to the flat graph, as it should). A reload gets a fresh go.
      console.log("   (Edge blocked WebGL for the page: reloading once)");
      await tab.send("Page.reload");
      up = await tab.until(`document.querySelector(".graph3d canvas") && ${G} && ${G}.layouts > 0`, 90_000);
    }
    check("the 3D view comes up", up, up ? undefined : await tab.eval(`({ errors: window.__errors, console: window.__console, g3: !!document.querySelector(".graph3d"), canvas: !!document.querySelector(".graph3d canvas"), hook: typeof ${G}, layouts: ${G}?.layouts, body: document.body.innerText.slice(0, 200) })`));
    if (!up) throw new Error("no 3D view");
    await tab.click(gear.x, gear.y); // close settings
    await sleep(1800);
    const on = await tab.eval(`({
      saved: localStorage.getItem("garth.graph3d"), flow: !!document.querySelector(".react-flow"), canvases: document.querySelectorAll("canvas").length,
      points: ${G}.points(), lines: ${G}.lines, hidden: ${G}.hidden, layoutMs: ${G}.layoutMs, untangle: ${G}.untangle, orb: ${G}.orbAt, labels: document.querySelectorAll(".g3-label").length,
      gl: (() => { const c = document.querySelector(".graph3d canvas"); const g = c.getContext("webgl2") || c.getContext("webgl"); return g ? g.getParameter(g.VERSION) : null; })(),
    })`);
    console.log("  ", JSON.stringify(on));
    check("remembered by this browser", on.saved === "on");
    check("the flat graph is gone", !on.flow);
    check("one canvas, so one WebGL context (the orb draws into it)", on.canvases === 1, on.canvases);
    check("every task, its memory and the outposts are drawn", on.points >= seeded * 4 && on.lines > seeded, { points: on.points, lines: on.lines });
    check("G.A.R.T.H.'s orb is drawn at the centre", on.orb && Math.abs(on.orb.x - 700) < 5 && Math.abs(on.orb.y - 450) < 5, on.orb);
    check("no text by default", on.labels === 0);
    await tab.screenshot(path.join(shots, "desktop-default.png"));

    section("ALIVE");
    const a0 = await tab.eval(`${G}.at("t1")`);
    await sleep(1200);
    const a1 = await tab.eval(`${G}.at("t1")`);
    const drifted = Math.hypot(a1[0] - a0[0], a1[1] - a0[1], a1[2] - a0[2]);
    check("a task drifts round its place, within its small budget", drifted > 1e-4 && drifted < 2 * 0.5 * 0.28 + 1e-6, drifted);
    check("pulses run along the lines", await tab.until(`${G}.pulses > 0`, 5000), await tab.eval(`${G}.pulses`));
    const hops = await tab.eval(`${G}.reach("t30")`);
    check("G.A.R.T.H. reaching for a task sends a pulse out along the lines to it", hops >= 1, hops);
    await sleep(250);
    await tab.screenshot(path.join(shots, "desktop-alive.png"));
    // like a brain: bowed fibres, and spikes that fire on from node to node
    const fibres = await tab.eval(`({ bowed: ${G}.bowed, lines: ${G}.lines })`);
    check("links are drawn as gently bowed fibres", fibres.bowed > fibres.lines * 0.15, fibres);
    const c0 = await tab.eval(`${G}.cascades ?? 0`);
    check("a node a spike reaches fires on in turn (cascades run by themselves, even idle)", await tab.until(`(${G}.cascades ?? 0) > ${c0}`, 12_000), await tab.eval(`${G}.cascades`));
    const p0 = await tab.eval(`${G}.pulses`);
    await tab.eval(`${G}.setGarth(true)`); // a turn starting, as the orb's state shows it
    await sleep(150);
    const p1 = await tab.eval(`${G}.pulses`);
    check("a G.A.R.T.H. turn fires a burst out from the centre", p1 >= p0 + 2, { before: p0, after: p1 });
    await tab.screenshot(path.join(shots, "desktop-firing.png"));
    await tab.eval(`${G}.setGarth(false)`);
    const f0 = await tab.eval(`${G}.taskFires ?? 0`);
    await tab.eval(`${G}.taskEvent("t30")`); // a task's new event, as the socket delivers it
    check("a task's new event fires a spike out to it", (await tab.eval(`${G}.taskFires ?? 0`)) === f0 + 1);
    // nobody touching it: it starts turning on its own; a touch stops it at once
    const s0 = await tab.eval(`${G}.camera().theta`);
    check("left alone, the scene turns slowly by itself", await tab.until(`${G}.spinning`, 12_000));
    await sleep(1500);
    const s1 = await tab.eval(`${G}.camera().theta`);
    check("(it really moved)", s1 > s0 + 0.01, { s0, s1 });
    await tab.mouse("mouseMoved", 60, 200);
    await tab.mouse("mousePressed", 60, 200, true);
    const stopped = await tab.eval(`(async () => { await new Promise((r) => setTimeout(r, 120)); return ${G}.spinning; })()`);
    await tab.mouse("mouseReleased", 60, 200);
    check("a touch stops the turn", stopped === false);
    await sleep(300);
    // reduced motion: still there, barely moving, no ambient pulses or turning
    await tab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await sleep(3000);
    const calm = await tab.eval(`({ motion: ${G}.motion, pulses: ${G}.pulses, spinning: ${G}.spinning })`);
    check("with reduced motion it all tones right down", calm.motion < 0.2 && calm.pulses === 0 && !calm.spinning, calm);
    await tab.send("Emulation.setEmulatedMedia", { features: [] });
    await tab.eval(`${G}.overview()`);
    await sleep(1200);

    section("RUN MEMORY: SPECKS THAT DO SOMETHING");
    // seeded task i read i % 5 + 2 files: t22 is the 22nd (i = 21): 3 read, 1 changed, 1 command, a page (21 % 3 = 0), an error (21 % 7 = 0), its result
    const gotMemory = await tab.until(`${G}.memory().t22`, 15_000);
    const mem22 = await tab.eval(`${G}.memory().t22`);
    check("each task's run memory comes from HQ, built from its saved events", gotMemory && JSON.stringify(mem22) === JSON.stringify([
      { kind: "read", count: 3 }, { kind: "changed", count: 1 }, { kind: "command", count: 1 }, { kind: "web", count: 1 }, { kind: "result", count: 1 }, { kind: "error", count: 1 },
    ]), mem22);
    check("and its specks are drawn round it", await tab.until(`${G}.speck("t22", "read")`, 15_000));
    await tab.eval(`${G}.overview()`);
    await sleep(1300);
    // a speck in clear space: on the canvas, no task or outpost within reach of it
    const KINDS = ["read", "changed", "command", "web", "subtask", "result", "error"];
    const clearSpeck = await tab.eval(`(() => {
      const ids = [...Array(${seeded}).keys()].map((i) => "t" + (i + 1));
      for (const id of ids) for (const k of ${JSON.stringify(KINDS)}) {
        const p = ${G}.speck(id, k); if (!p) continue;
        if (p.x < 60 || p.y < 120 || p.x > innerWidth - 60 || p.y > innerHeight - 200) continue;
        const el = document.elementFromPoint(p.x, p.y); if (!el || el.tagName !== "CANVAS") continue;
        const o = ${G}.orbAt; if (o && Math.hypot(p.x - o.x, p.y - o.y) < o.s * 0.3) continue;
        if (${G}.usageHit(p.x, p.y, 14)) continue;
        if (ids.some((t) => { const q = ${G}.project(t); return q && Math.hypot(q.x - p.x, q.y - p.y) < 30; })) continue;
        const others = ids.flatMap((t) => ${JSON.stringify(KINDS)}.map((k2) => (t === id && k2 === k ? null : ${G}.speck(t, k2)))).filter(Boolean);
        if (others.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 14)) continue;
        return { id, kind: k, ...p };
      }
      return null;
    })()`);
    check("a speck sits in clear space to point at", !!clearSpeck, clearSpeck);
    if (clearSpeck) {
      const at = async () => (await tab.eval(`${G}.speck(${JSON.stringify(clearSpeck.id)}, ${JSON.stringify(clearSpeck.kind)})`)) as { x: number; y: number };
      const h = await at();
      await tab.mouse("mouseMoved", h.x, h.y);
      const tipped = await tab.until(`document.querySelector(".g3-tip")`, 3000);
      const tipText = await tab.eval(`document.querySelector(".g3-tip")?.textContent ?? null`);
      check("hovering a speck shows a few words for it", tipped && /^(\d+ (files? read|files? changed|commands? run|pages? fetched|sub-tasks?|errors?)|its result)$/.test(tipText ?? ""), tipText);
      const c = await at();
      await tab.click(c.x, c.y);
      const opened = await tab.until(`document.querySelector(".speck-pop .speck-line")`, 5000);
      const lines = await tab.eval(`[...document.querySelectorAll(".speck-pop .speck-line")].map((e) => e.textContent)`);
      const expect: Record<string, RegExp> = {
        read: /^\/repo\/src\/part\d+\/file\d\.ts$/, changed: /^\/repo\/src\/part\d+\/file0\.ts$/, command: /^pnpm test part\d+$/,
        web: /^https:\/\/example\.com\/docs\/\d+$/, result: /^(Finished part \d+\.|All checks pass\.)$/, error: /^step \d+ failed: no such file$/,
      };
      check("clicking it opens the list behind it", opened && lines.length > 0 && lines.every((l: string) => expect[clearSpeck.kind]?.test(l)), { kind: clearSpeck.kind, lines });
      check("(and picks nothing else: no inspector yet, no flight)", !(await tab.eval(`!!document.querySelector("aside.drawer")`)));
      await tab.screenshot(path.join(shots, "desktop-speck.png"));
      const line = await tab.eval(`(() => { const r = document.querySelector(".speck-pop .speck-line").getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; })()`);
      await tab.click(line.x, line.y);
      const jumped = await tab.until(`document.querySelector("aside.drawer .inspector .ev.jump")`, 5000);
      const marked = await tab.eval(`document.querySelector("aside.drawer .inspector .ev.jump")?.textContent ?? null`);
      check("a line opens the task's inspector at the event it came from", jumped && !!marked && marked.includes(lines[0].slice(0, 20)), marked);
      check("(and the list closes)", await tab.until(`!document.querySelector(".speck-pop")`, 2000));
      await tab.eval(`document.querySelector("aside.drawer button.close")?.click()`);
      await sleep(300);
    }
    await tab.eval(`${G}.overview()`); // the jump flew to that task's cloud
    await sleep(1300);

    section("LIVE WORK STANDS OUT");
    // one task is really waiting on the operator (seeded, through HQ's own snapshot); the throwaway HQ can't keep one
    // running, so a finished task is shown as running through the view's test hook
    await tab.eval(`${G}.pretend(${JSON.stringify(RUNNING)}, "running")`);
    await sleep(400);
    const looks = await tab.eval(`(async () => {
      const out = { run: [], wait: [], done: [], most: 0 };
      for (let k = 0; k < 24; k++) {
        out.run.push(${G}.look(${JSON.stringify(RUNNING)}));
        out.wait.push(${G}.look(${JSON.stringify(WAITING)}));
        out.done.push(${G}.look(${JSON.stringify(FINISHED)}));
        out.most = Math.max(out.most, ${G}.pulses); // spikes are quick: the most seen at once over the sampling
        await new Promise((r) => setTimeout(r, 100));
      }
      return { ...out, halos: ${G}.halos, pulses: out.most };
    })()`);
    type Look = { size: number; bright: number };
    const avg = (xs: Look[], k: keyof Look) => xs.reduce((a, x) => a + x[k], 0) / xs.length;
    const span = (xs: Look[], k: keyof Look) => Math.max(...xs.map((x) => x[k])) - Math.min(...xs.map((x) => x[k]));
    const summary = (xs: Look[]) => ({ size: +avg(xs, "size").toFixed(3), bright: +avg(xs, "bright").toFixed(2), brightSwing: +span(xs, "bright").toFixed(2), sizeSwing: +span(xs, "size").toFixed(3) });
    const run = summary(looks.run), wait = summary(looks.wait), done = summary(looks.done);
    console.log("   running", JSON.stringify(run), " waiting", JSON.stringify(wait), " finished", JSON.stringify(done));
    check("a running task is drawn far bigger and brighter than a finished one", run.size >= 2.2 * done.size && run.bright >= 2.2 * done.bright, { run, done });
    check("and it visibly beats: its size and light swing", run.sizeSwing > 0.2 * run.size && run.brightSwing > 0.3 * run.bright, run);
    check("a task waiting on the operator is big too, and blinks slowly and strongly", wait.size >= 2 * done.size && wait.brightSwing > 1.2 * wait.bright, wait);
    check("live tasks get halos, and pulses run from the running one", looks.halos >= 2 && looks.pulses > 0, { halos: looks.halos, pulses: looks.pulses });
    await tab.screenshot(path.join(shots, "desktop-live.png"));
    await tab.eval(`${G}.pretend(${JSON.stringify(RUNNING)}, null)`);

    section("G.A.R.T.H. UP CLOSE");
    const far = await tab.eval(`${G}.camera().dist`);
    const btn = await tab.eval(`(() => { const r = document.querySelector("button.home").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await tab.click(btn.x, btn.y);
    await sleep(1300);
    const near = await tab.eval(`({ dist: ${G}.camera().dist, orb: ${G}.orbAt, focus: ${G}.focus, w: innerWidth, h: innerHeight })`);
    // the operator's choice: the orb across about three-quarters of the narrower side, a little short of filling it
    check("the G.A.R.T.H. button flies right in: the orb's rings span most of the screen's narrower side", near.dist < far * 0.8 && near.orb && near.orb.s > 0.65 * Math.min(near.w, near.h), { far, near: near.dist, orb: near.orb?.s, screen: Math.min(near.w, near.h) });
    await tab.screenshot(path.join(shots, "desktop-garth.png"));

    section("USAGE ARCS ROUND THE ORB");
    // find a pixel on an arc of the gauge, with the orb up close (as the flat graph's hit test does it, through the 3D camera)
    const findArc = (slop: number) => tab.eval(`(() => {
      const o = ${G}.orbAt;
      for (let r = o.s * 0.3; r < o.s * 0.62; r += 1.5) for (let a = 0; a < 6.283; a += 0.02) {
        const x = o.x + Math.cos(a) * r, y = o.y + Math.sin(a) * r;
        if (x < 20 || y < 90 || x > innerWidth - 20 || y > innerHeight - 140) continue;
        const el = document.elementFromPoint(x, y); if (!el || el.tagName !== "CANVAS") continue;
        const hit = ${G}.usageHit(x, y, ${slop}); if (!hit) continue;
        // a task or outpost within reach takes the click, by design: aim where only the arc is
        if ([...Array(${seeded}).keys()].some((i) => { const p = ${G}.project("t" + (i + 1)); return p && Math.hypot(p.x - x, p.y - y) < 22; })) continue;
        return { x, y, window: hit.windowId };
      }
      return null;
    })()`);
    const pop = () => tab.eval(`(() => { const p = document.querySelector(".usage-pop"); return p ? p.textContent.slice(0, 90) : null; })()`);
    // the orb drifts gently, so its arcs move a few pixels: find one again just before each click, as a person aims
    const onArc = async () => (await findArc(0.5)) ?? (await findArc(1));
    const arc = await onArc();
    check("the 3D orb's usage gauge has an arc under the pointer somewhere", !!arc, arc);
    if (arc) {
      await tab.mouse("mouseMoved", arc.x, arc.y);
      check("hovering an arc shows its details, as on the flat graph", await tab.until(`document.querySelector(".usage-pop")`, 3000), await pop());
      await tab.mouse("mouseMoved", 60, 200);
      check("and moving off it hides them again", await tab.until(`!document.querySelector(".usage-pop")`, 3000));
      const camBefore = await tab.eval(`${G}.camera()`);
      const a1 = (await onArc())!;
      await tab.click(a1.x, a1.y);
      await sleep(300);
      const pinned = await pop();
      check("clicking an arc pins its details open: 5h, 42% used", !!pinned && /42% used/.test(pinned), pinned);
      await tab.mouse("mouseMoved", 60, 200);
      await sleep(400);
      const after = await tab.eval(`({ pop: !!document.querySelector(".usage-pop"), drawer: !!document.querySelector("aside.drawer"), focus: ${G}.focus, dist: ${G}.camera().dist })`);
      check("pinned, it stays when the pointer leaves, and the click picked nothing and flew nowhere", after.pop && !after.drawer && after.focus === null && Math.abs(after.dist - camBefore.dist) < 1e-6, after);
      const a2 = (await onArc())!;
      await tab.click(a2.x, a2.y);
      check("clicking the same arc again closes it", await tab.until(`!document.querySelector(".usage-pop")`, 3000));
      const a3 = (await onArc())!;
      await tab.click(a3.x, a3.y);
      check("(and it opens again)", await tab.until(`document.querySelector(".usage-pop")`, 3000));
      await tab.click(40, 160); // empty space
      check("and a click elsewhere in the view closes a pinned one", await tab.until(`!document.querySelector(".usage-pop")`, 3000));
    }
    await tab.eval(`${G}.overview()`);
    await sleep(1200);
    const o = await tab.eval(`${G}.orbAt`);
    // somewhere on the orb's core with no point drawn near it (points in front of the core are clickable, as they should be)
    const spot = await tab.eval(`(() => {
      const r = (${JSON.stringify(o)}.s / 2) * (0.5 / 2.42) * 0.8;
      const ids = [...Array(${seeded}).keys()].map((i) => "t" + (i + 1));
      for (let k = 0; k < 40; k++) {
        const a = k * 2.4, q = r * Math.sqrt(k / 40), x = ${o.x} + Math.cos(a) * q, y = ${o.y} + Math.sin(a) * q;
        if (!ids.some((id) => { const p = ${G}.project(id); return p && Math.hypot(p.x - x, p.y - y) < 22; })) return { x, y };
      }
      return { x: ${o.x}, y: ${o.y} };
    })()`);
    await tab.click(spot.x, spot.y);
    await sleep(1300);
    const near2 = await tab.eval(`({ dist: ${G}.camera().dist, active: document.activeElement?.id })`);
    check("clicking the orb flies in close too, ready to talk to it", Math.abs(near2.dist - near.dist) < 1e-6 && near2.active === "garth-input", near2);
    await tab.eval(`document.activeElement?.blur()`);
    await tab.eval(`${G}.overview()`);
    await sleep(1200);

    section("ORBIT, ZOOM");
    const cam0 = await tab.eval(`${G}.camera()`);
    await tab.drag({ x: 980, y: 300 }, { x: 760, y: 380 });
    await sleep(200);
    const cam1 = await tab.eval(`${G}.camera()`);
    check("a drag orbits", Math.abs(cam1.theta - cam0.theta) > 0.5 && Math.abs(cam1.phi - cam0.phi) > 0.1, { cam0, cam1 });
    check("and selects nothing", (await tab.eval(`!document.querySelector("aside.drawer")`)) && (await tab.eval(`${G}.focus`)) === null);
    for (let i = 0; i < 4; i++) await tab.wheel(700, 450, -240);
    const cam2 = await tab.eval(`${G}.camera()`);
    check("the wheel zooms in", cam2.dist < cam1.dist * 0.6, { before: cam1.dist, after: cam2.dist });
    for (let i = 0; i < 4; i++) await tab.wheel(700, 450, 240);
    await sleep(300);
    const cam3 = await tab.eval(`${G}.camera()`);
    await tab.rightDrag({ x: 900, y: 300 }, { x: 760, y: 380 });
    await sleep(200);
    const cam4 = await tab.eval(`${G}.camera()`);
    const moved = Math.hypot(cam4.target[0] - cam3.target[0], cam4.target[1] - cam3.target[1], cam4.target[2] - cam3.target[2]);
    check("a right-drag pans: the view's centre moves, the angle stays", moved > cam3.dist * 0.1 && Math.abs(cam4.theta - cam3.theta) < 1e-6, { moved, dist: cam3.dist });
    check("and leaves no menu or selection behind", (await tab.eval(`!document.querySelector("aside.drawer")`)) && (await tab.eval(`${G}.focus`)) === null);
    await tab.eval(`${G}.overview()`);
    await sleep(1200);

    section("CLICK A TASK: FOCUS ITS CLOUD");
    const target = await tab.eval(`(() => {
      const ids = [...document.querySelectorAll(".graph3d")].length ? JSON.parse(${JSON.stringify(JSON.stringify(Array.from({ length: seeded }, (_, i) => `t${i + 1}`)))}) : [];
      let best = null;
      for (const id of ids) {
        const p = ${G}.project(id); if (!p) continue;
        if (p.x < 120 || p.x > innerWidth - 120 || p.y < 140 || p.y > innerHeight - 240) continue;
        const el = document.elementFromPoint(p.x, p.y); if (!el || el.tagName !== "CANVAS") continue;
        const d = Math.hypot(p.x - innerWidth / 2, p.y - innerHeight / 2);
        if (d < 150) continue; // well clear of the orb
        if (!best || d < best.d) best = { id, ...p, d };
      }
      return best;
    })()`);
    check("a task is in plain view to click", !!target, target);
    if (target) {
      await tab.click(target.x, target.y);
      await sleep(1400);
      const f = await tab.eval(`({ focus: ${G}.focus, labels: [...document.querySelectorAll(".g3-label")].filter((e) => e.style.visibility !== "hidden").map((e) => e.textContent), drawer: !!document.querySelector("aside.drawer"), inspector: document.querySelector("aside.drawer")?.textContent?.slice(0, 80) })`);
      console.log("  ", JSON.stringify(f));
      check("the click focuses a cloud", !!f.focus, f.focus);
      check("and names its points in a few words", f.labels.length >= 2 && f.labels.every((t: string) => t.split(" ").length <= 4), f.labels.slice(0, 6));
      check("and opens the task's inspector, as the flat graph does", f.drawer, f.inspector);
      await tab.screenshot(path.join(shots, "desktop-focused.png"));
      // empty space: canvas with no point anywhere near it
      const clear = await tab.eval(`(() => {
        const ids = ${JSON.stringify(Array.from({ length: seeded }, (_, i) => `t${i + 1}`))};
        for (let y = 160; y < innerHeight - 260; y += 24) for (let x = 40; x < innerWidth - 480; x += 24) {
          const el = document.elementFromPoint(x, y); if (!el || el.tagName !== "CANVAS") continue;
          const o = ${G}.orbAt; if (o && Math.hypot(x - o.x, y - o.y) < o.s * 0.3) continue;
          const near = ids.some((id) => { const p = ${G}.project(id); if (!p) return false; return Math.hypot(p.x - x, p.y - y) < 60 || ["read","changed","command","web","subtask","result","error"].some((k) => { const q = ${G}.speck(id, k); return q && Math.hypot(q.x - x, q.y - y) < 40; }); });
          if (!near) return { x, y };
        }
        return null;
      })()`);
      check("there's empty space to click", !!clear, clear);
      if (clear) {
        await tab.click(clear.x, clear.y);
        await sleep(1200);
        const back = await tab.eval(`({ focus: ${G}.focus, labels: document.querySelectorAll(".g3-label").length, drawer: !!document.querySelector("aside.drawer") })`);
        check("clicking empty space goes back: no focus, no labels, inspector closed", back.focus === null && back.labels === 0 && !back.drawer, back);
      }
    }
    section("3D: AN EXPERT'S ORB");
    await tab.eval(`${G}.overview()`);
    await sleep(1400);
    const xo = await tab.eval(`({ orbs: ${G}.expertOrbs, at: ${G}.project("expert:robo"), orb: ${G}.orbAt })`);
    check("the Expert has its own small orb, near G.A.R.T.H.", xo.orbs === 1 && xo.at && xo.orb && Math.hypot(xo.at.x - xo.orb.x, xo.at.y - xo.orb.y) < xo.orb.s * 0.6, xo);
    await tab.screenshot(path.join(shots, "desktop-expert.png"));
    if (xo.at) {
      await tab.click(xo.at.x, xo.at.y);
      await sleep(1400);
      const xf = await tab.eval(`({ focus: ${G}.focus, labels: [...document.querySelectorAll(".g3-label")].filter((e) => e.style.visibility !== "hidden").map((e) => e.textContent), card: document.querySelector(".expert-pop")?.innerText ?? "" })`);
      check("clicking it focuses it: its name and a line of counts and live tasks", xf.focus === "expert:robo" && xf.labels.includes("Robo Expert") && xf.labels.some((t: string) => /notes? · .*sources? · 1 task now/.test(t)), xf.labels.slice(0, 6));
      check("its tasks are named with it", xf.labels.length >= 3, xf.labels.length);
      check("and its card opens", /Robo Expert/.test(xf.card), xf.card.slice(0, 100));
      await tab.screenshot(path.join(shots, "desktop-expert-focused.png"));
      await tab.eval(`document.querySelector(".expert-pop button.close")?.click()`);
      await tab.eval(`${G}.overview()`);
      await sleep(1200);
    }

    const fps = await tab.eval(`${G}.fps`);
    console.log(`   frame rate on this headless software renderer: ${fps} fps`);
    const errs = await tab.eval(`window.__errors`);
    check("no uncaught errors on the desktop", errs.length === 0, errs);

    section("PHONE (emulated, touch)");
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
    await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await tab.send("Page.reload");
    check("after a reload the 3D view is still on", await tab.until(`document.querySelector(".graph3d canvas") && ${G} && ${G}.layouts > 0`, 60_000));
    await sleep(2500);
    const ph = await tab.eval(`({ canvases: document.querySelectorAll("canvas").length, orb: ${G}.orbAt, fps: ${G}.fps, layoutMs: ${G}.layoutMs })`);
    console.log("  ", JSON.stringify(ph));
    check("one canvas on the phone too", ph.canvases === 1, ph.canvases);
    await tab.screenshot(path.join(shots, "phone-default.png"));
    const pc0 = await tab.eval(`${G}.camera()`);
    await tab.swipe({ x: 300, y: 300 }, { x: 140, y: 380 });
    await sleep(200);
    const pc1 = await tab.eval(`${G}.camera()`);
    check("a finger drag orbits", Math.abs(pc1.theta - pc0.theta) > 0.4, { pc0, pc1 });
    await tab.pinch({ x: 206, y: 420 }, 80, 260);
    const pc2 = await tab.eval(`${G}.camera()`);
    const pinchShift = Math.hypot(pc2.target[0] - pc1.target[0], pc2.target[1] - pc1.target[1], pc2.target[2] - pc1.target[2]);
    check("spreading two fingers zooms in, without panning", pc2.dist < pc1.dist * 0.6 && pinchShift < pc1.dist * 0.02, { before: pc1.dist, after: pc2.dist, shift: pinchShift });
    await tab.pinch({ x: 206, y: 420 }, 260, 80);
    await sleep(300);
    const pc3 = await tab.eval(`${G}.camera()`);
    await tab.twoFingerDrag({ x: 206, y: 420 }, 120, -110, 90);
    await sleep(200);
    const pc4 = await tab.eval(`${G}.camera()`);
    const panned = Math.hypot(pc4.target[0] - pc3.target[0], pc4.target[1] - pc3.target[1], pc4.target[2] - pc3.target[2]);
    check("two fingers moving the same way pan, without zooming or orbiting", panned > pc3.dist * 0.1 && Math.abs(pc4.dist / pc3.dist - 1) < 0.02 && Math.abs(pc4.theta - pc3.theta) < 1e-6, { panned, before: pc3.dist, after: pc4.dist });
    // a finger on a usage arc, somewhere no task is in reach of it: the details open as a sheet
    await tab.eval(`document.querySelector("button.home").click()`);
    await sleep(1300);
    const phoneArc = await tab.eval(`(() => {
      const o = ${G}.orbAt, ids = [...Array(${seeded}).keys()].map((i) => "t" + (i + 1));
      for (let r = o.s * 0.3; r < o.s * 0.62; r += 1.5) for (let a = 0; a < 6.283; a += 0.02) {
        const x = o.x + Math.cos(a) * r, y = o.y + Math.sin(a) * r;
        if (x < 20 || y < 160 || x > innerWidth - 20 || y > innerHeight - 200) continue;
        const el = document.elementFromPoint(x, y); if (!el || el.tagName !== "CANVAS") continue;
        if (!${G}.usageHit(x, y, 0.5)) continue;
        if (ids.some((id) => { const p = ${G}.project(id); return p && Math.hypot(p.x - x, p.y - y) < 34; })) continue;
        return { x, y };
      }
      return null;
    })()`);
    check("(an arc is in reach of a finger, clear of tasks)", !!phoneArc, phoneArc);
    if (phoneArc) {
      await tab.tap(phoneArc.x, phoneArc.y);
      const sheet = await tab.until(`document.querySelector(".usage-pop")`, 3000);
      check("tapping a usage arc on the phone opens its details", sheet, await tab.eval(`({ pop: document.querySelector(".usage-pop")?.textContent.slice(0, 60), focus: ${G}.focus, drawer: !!document.querySelector("aside.drawer") })`));
      if (sheet) await tab.screenshot(path.join(shots, "phone-usage.png"));
      await tab.tap(30, 300);
      await tab.until(`!document.querySelector(".usage-pop")`, 3000);
    }
    await tab.eval(`${G}.overview()`);
    await sleep(1300);
    await tab.eval(`${G}.overview()`);
    await sleep(1200);
    const ptarget = await tab.eval(`(() => {
      const ids = ${JSON.stringify(Array.from({ length: seeded }, (_, i) => `t${i + 1}`))};
      let best = null;
      for (const id of ids) {
        const p = ${G}.project(id); if (!p) continue;
        if (p.x < 50 || p.x > innerWidth - 50 || p.y < 150 || p.y > innerHeight - 260) continue;
        const el = document.elementFromPoint(p.x, p.y); if (!el || el.tagName !== "CANVAS") continue;
        const o = ${G}.orbAt; if (o && Math.hypot(p.x - o.x, p.y - o.y) < Math.max(40, o.s * 0.25)) continue; // clear of the core (tasks sit among its rings now)
        const d = Math.hypot(p.x - innerWidth / 2, p.y - innerHeight / 2);
        if (!best || d < best.d) best = { id, ...p, d };
      }
      return best;
    })()`);
    check("a task is in plain view to tap", !!ptarget, ptarget);
    if (ptarget) {
      await tab.tap(ptarget.x, ptarget.y);
      await sleep(1400);
      const pf = await tab.eval(`({ focus: ${G}.focus, labels: [...document.querySelectorAll(".g3-label")].filter((e) => e.style.visibility !== "hidden").map((e) => e.textContent) })`);
      check("a tap focuses its cloud and names it", !!pf.focus && pf.labels.length >= 2, pf);
      // the inspector drawer covers a phone's screen: close it to see the focused cloud
      await tab.eval(`document.querySelector("aside.drawer button.close")?.click()`);
      await sleep(400);
      await tab.screenshot(path.join(shots, "phone-focused.png"));
    }
    await tab.eval(`${G}.overview()`);
    await sleep(1400);
    const pxo = await tab.eval(`${G}.project("expert:robo")`);
    if (pxo) {
      await tab.tap(pxo.x, pxo.y);
      await sleep(1400);
      const pxf = await tab.eval(`({ focus: ${G}.focus, card: !!document.querySelector(".expert-pop") })`);
      check("on the phone, a tap on the Expert's orb focuses it and opens its card", pxf.focus === "expert:robo" && pxf.card, pxf);
      await tab.screenshot(path.join(shots, "phone-expert.png"));
      await tab.eval(`document.querySelector(".expert-pop button.close")?.click()`);
    }
    const perrs = await tab.eval(`window.__errors`);
    check("no uncaught errors on the phone", perrs.length === 0, perrs);

    section("TURN IT OFF AGAIN");
    await tab.eval(`localStorage.setItem("garth.graph3d", "off")`);
    await tab.send("Page.reload");
    await tab.until(`document.querySelectorAll(".react-flow__node-task").length > 0`, 60_000);
    await sleep(1500);
    const back = await tab.eval(`({ flow: !!document.querySelector(".react-flow"), g3: !!document.querySelector(".graph3d"), hook: typeof ${G}, errors: window.__errors })`);
    check("the flat graph is back and the 3D one gone", back.flow && !back.g3 && back.hook === "undefined", back);
    await tab.screenshot(path.join(shots, "phone-off.png"));
  } catch (e) {
    check("the run itself", false, (e as Error).message);
  }
  console.log(failures ? `\nFAILED: ${failures} check(s)` : "\nALL PASSED");
  if (failures) process.exitCode = 1;
  ws?.terminate();
  relay?.kill();
  await vite?.close().catch(() => {});
  stopEdge(profile);
  sb.disposeNow();
  await sleep(1500);
  try {
    fs.rmSync(`${WSL_TEMP}/${profile}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    console.log(`left a throwaway profile behind: ${WSL_TEMP}/${profile}`);
  }
}

await main();
process.exit();
