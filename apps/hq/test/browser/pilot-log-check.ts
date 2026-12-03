/**
 * A pilot's log window in a real browser, with fake events, on a throwaway HQ. No VM and no pilot: a stand-in capture and a file written here.
 * Windows Edge headless, real input through DevTools, as canvas-gestures.ts. Not part of `pnpm test`. From apps/hq in WSL:
 *   node --import tsx test/browser/pilot-log-check.ts [screenshot-dir]
 *
 * Touch here is DevTools' emulation on a desktop browser, so it isn't the phone itself.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";
import type { PilotLogEvent } from "@hq/protocol";
import { installToolBrain } from "../canvas-rig.ts";
import { Sandbox, freePort, repoRoot, sleep, waitFor } from "../helpers.ts";

const EDGE = "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const WIN_TEMP = `C:\\Users\\${process.env.WINDOWS_USER ?? "operator"}\\AppData\\Local\\Temp`;
const WSL_TEMP = `/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp`;
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const WATCH = `window.__errors = []; addEventListener("error", (e) => window.__errors.push(e.message)); addEventListener("unhandledrejection", (e) => window.__errors.push(String(e.reason)));`;
/** Stays up and says nothing but heartbeats, so the screen beside the log waits for its first frame. */
const FAKE_CAPTURE = `#!${process.execPath}
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
setInterval(() => process.stdout.write(Buffer.alloc(4)), 500);
`;

let failures = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
};
const section = (s: string) => console.log(`\n${s}`);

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
      await sleep(50);
    }
  };
  rect = (sel: string) => this.eval<{ x: number; y: number; width: number; height: number; cx: number; cy: number } | null>(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  view = () => this.eval<{ x: number; y: number; zoom: number }>(`(() => { const m = document.querySelector(".canvas-space").style.transform.match(/translate\\((-?[\\d.e-]+)px, (-?[\\d.e-]+)px\\) scale\\(([\\d.e-]+)\\)/); return { x: +m[1], y: +m[2], zoom: +m[3] }; })()`);
  mouse = (type: string, x: number, y: number, pressed = false) => this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !pressed ? "none" : "left", buttons: pressed ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 });
  async drag(from: { x: number; y: number }, to: { x: number; y: number }, steps = 12) {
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
  wheel = async (x: number, y: number, deltaX: number, deltaY: number) => {
    await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
    await sleep(120);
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
    await sleep(200);
  }
  screenshot = async (file: string) => fs.writeFileSync(file, Buffer.from((await this.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
}

async function startVite(root: string) {
  process.env.HQ_ORIGIN = "http://127.0.0.1:1";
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

const LOG = `[data-window="log"]`, SCROLL = `${LOG} .pilotlog-scroll`;
const NASTY = `<img src=x onerror="window.__owned=1"><a href="https://evil.example">click me</a><script>window.__owned=2</script>`;
const now = Date.now();
let tick = 0;
const at = () => now + 2000 * tick++;
const realistic: PilotLogEvent[] = [
  { at: at(), kind: "start", goal: "Open the delivery page in Edge, find the menu, and put one large coffee in the cart. Stop before paying." },
  { at: at(), kind: "thinking", text: "The desktop should be up. I'll check it before typing anything, since a lost Win+R would send the address to the desktop." },
  { at: at(), kind: "action", tool: "screenshot", text: "Took a screenshot" },
  { at: at(), kind: "said", text: "The desktop is up with nothing open. I'll start Edge." },
  { at: at(), kind: "action", tool: "key", text: "Pressed win+r" },
  { at: at(), kind: "action", tool: "wait", text: "Waited 1 s" },
  { at: at(), kind: "action", tool: "screenshot", text: "Took a screenshot" },
  { at: at(), kind: "action", tool: "type", text: 'Typed "msedge https://delivery.zipthruordering.com/cmp/?storeid=nvdnthcf"' },
  { at: at(), kind: "action", tool: "key", text: "Pressed enter" },
  { at: at(), kind: "action", tool: "wait", text: "Waited 5 s" },
  { at: at(), kind: "action", tool: "wait", text: "Waited 5 s" },
  { at: at(), kind: "action", tool: "screenshot", text: "Took a screenshot" },
  { at: at(), kind: "action", tool: "click", text: "Clicked at 634, 438" },
  { at: at(), kind: "action", tool: "screenshot", text: "Took a screenshot" },
  { at: at(), kind: "action", tool: "scroll", text: "Scrolled down" },
  { at: at(), kind: "action", tool: "screenshot", text: "Took a screenshot" },
  { at: at(), kind: "said", text: "It's a login page, so the site needs an account before ordering. I'll use the stored login." },
  { at: at(), kind: "action", tool: "fill_credential", text: 'Filling "Zip Thru"' },
  { at: at(), kind: "result", tool: "fill_credential", tone: "refused", text: "This page's site, login.example.net, isn't one this credential is allowed on." },
  { at: at(), kind: "said", text: `The page text said: ${NASTY}` },
  { at: at(), kind: "action", tool: "fill_credential", text: 'Filling "Visa 4242"' },
  { at: at(), kind: "result", tool: "fill_credential", tone: "waiting", text: 'Waiting for your approval of "Visa 4242"' },
];
const more = (n: number, from = 0): PilotLogEvent[] => Array.from({ length: n }, (_, i): PilotLogEvent => (i % 3 === 2
  ? { at: at(), kind: "said", text: `Step ${from + i}: the page changed, and I'm carrying on with the next part of the goal as planned.` }
  : { at: at(), kind: "action", tool: "click", text: `Clicked at ${100 + from + i}, ${200 + i}` }));

async function main() {
  if (!fs.existsSync(EDGE)) return void console.log("SKIP: Windows Edge isn't here");
  const shots = process.argv[2];
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = async (tab: Tab, name: string) => {
    if (shots) await tab.screenshot(path.join(shots, name));
  };
  const sb = new Sandbox();
  const profile = `hq-pilot-log-${crypto.randomBytes(6).toString("hex")}`;
  let vite: Awaited<ReturnType<typeof startVite>> | undefined;
  let relay: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  try {
    const call = installToolBrain(sb);
    const capture = path.join(sb.bin, "fake-capture");
    fs.writeFileSync(capture, FAKE_CAPTURE, { mode: 0o755 });
    vite = await startVite(sb.root);
    await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port), HQ_DESKTOP_CAPTURE_CMD: capture });
    const base = `http://127.0.0.1:${sb.port}`;
    const dir = path.join(sb.dataDir, "pilot-logs");
    fs.mkdirSync(dir, { recursive: true });
    const write = (session: string, list: PilotLogEvent[]) => fs.appendFileSync(path.join(dir, `${session}.jsonl`), list.map((e) => `${JSON.stringify(e)}\n`).join(""));
    const alive = (session: string, yes: boolean) => (yes ? fs.writeFileSync(path.join(dir, `${session}.pid`), `${process.pid}\n`) : fs.rmSync(path.join(dir, `${session}.pid`), { force: true }));

    spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--remote-debugging-port=0", "--window-size=1920,1080", `--user-data-dir=${WIN_TEMP}\\${profile}`, `${base}/login?token=${sb.token}`], { cwd: WSL_TEMP, stdio: "ignore" });
    const c = await connect(profile);
    relay = c.relay;
    ws = c.ws;
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const { sessionId } = await c.cdp.send("Target.attachToTarget", { targetId: targetInfos.find((t: { type: string }) => t.type === "page").targetId, flatten: true });
    const tab = new Tab(c.cdp, sessionId);
    await tab.send("Page.enable");
    await tab.send("Runtime.enable");
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: WATCH });
    await tab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    await tab.send("Page.navigate", { url: `${base}/login?token=${sb.token}` });
    if (!(await tab.until(`document.querySelector(".stage")`, 60_000))) throw new Error("the page never came up");
    await sleep(9000); // a Vite that has just found a new dependency reloads once
    await tab.until(`document.querySelector(".stage")`, 30_000);

    section("PAIR AND EMPTY STATE, 1920 by 1080");
    const opened = await call("canvas_open", { title: "Pilot on demo", windows: [{ type: "pilotlog", id: "log", title: "What it's doing", session: "demo" }, { type: "desktop", id: "screen", title: "Demo", session: "demo", width: 1280, height: 800 }] });
    check("canvas_open takes both, the log listed first", opened.status === 200, opened.body.error);
    check("both windows show", await tab.until(`document.querySelectorAll(".canvas-window").length === 2`));
    check("empty: says it's waiting", await tab.until(`document.querySelector(${JSON.stringify(LOG)}).innerText.includes("Waiting for the pilot...")`));
    const screen = (await tab.rect(`[data-window="screen"]`))!, log = (await tab.rect(LOG))!;
    const { zoom } = await tab.view();
    check("the log is directly to the right of the screen", Math.abs(log.x - (screen.x + screen.width) - 16 * zoom) <= 2, { screen, log, zoom });
    check("it's narrow and tall, whole on screen, and clear of the graph", Math.round(log.width / zoom) === 420 && log.y + log.height <= 1080 && log.height / zoom >= 360, log);
    const mini = (await tab.rect(".canvas-mini"))!;
    check("no overlap with the graph's corner", log.x + log.width <= mini.x || log.y >= mini.y + mini.height, { log, mini });
    await shot(tab, "1-empty-pair.png");

    section("LIVE EVENTS");
    alive("demo", true);
    write("demo", realistic);
    check("events arrive without a reload", await tab.until(`document.querySelector(${JSON.stringify(LOG)}).innerText.includes("Waiting for your approval")`));
    check("LIVE shows while the runner lives", await tab.until(`document.querySelector(${JSON.stringify(`${LOG} .canvas-live`)})`));
    const text = await tab.eval<string>(`document.querySelector(${JSON.stringify(SCROLL)}).innerText`);
    check("hostile words show as words", text.includes(`<img src=x onerror=`) && text.includes("<script>window.__owned=2</script>"));
    const injected = await tab.eval<number>(`document.querySelectorAll(${JSON.stringify(`${SCROLL} img, ${SCROLL} a, ${SCROLL} script, ${SCROLL} iframe`)}).length`);
    check("and made no elements", injected === 0, injected);
    check("nothing ran", (await tab.eval(`window.__owned === undefined`)) === true);
    check("a refusal is highlighted", await tab.until(`document.querySelector(".pilotlog-row.result.refused")`));
    check("an open wait is highlighted", await tab.until(`document.querySelector(".pilotlog-row.result.waiting.open")`));
    check("thinking is italic", (await tab.eval(`getComputedStyle(document.querySelector(".pilotlog-row.thinking p")).fontStyle`)) === "italic");
    check("screenshots are only counted", !text.includes("Took a screenshot") && /\b\d screenshots?\b/.test(text));
    await shot(tab, "2-live.png");

    section("SCROLLING");
    write("demo", more(60));
    await tab.until(`document.querySelector(${JSON.stringify(SCROLL)}).innerText.includes("Step 59")`);
    const metric = () => tab.eval<{ top: number; max: number }>(`(() => { const e = document.querySelector(${JSON.stringify(SCROLL)}); return { top: e.scrollTop, max: e.scrollHeight - e.clientHeight }; })()`);
    let m = await metric();
    check("it overflows, and follows to the end", m.max > 0 && m.max - m.top < 2, m);
    const body = (await tab.rect(SCROLL))!;
    const v0 = await tab.view();
    await tab.wheel(body.cx, body.cy, 0, -200);
    const v1 = await tab.view(), m1 = await metric();
    check("unfocused: the wheel pans the canvas and leaves the log", v1.y - v0.y === 200 * 1 && m1.top === m.top, { pan: v1.y - v0.y, top: [m.top, m1.top] });
    await tab.wheel(body.cx, body.cy, 0, 200);
    const place = (await tab.rect(SCROLL))!;
    check("unfocused: 'Tap to scroll' says how", await tab.until(`document.querySelector(".pilotlog-tap")`));
    await tab.click(place.cx, place.cy);
    check("a tap focuses it", await tab.until(`document.querySelector(${JSON.stringify(`${LOG}.focused`)})`));
    const v2 = await tab.view();
    await tab.wheel(place.cx, place.cy, 0, -400);
    m = await metric();
    check("focused: the wheel scrolls the log", m.max - m.top > 300, m);
    check("focused: and the canvas stays", (await tab.view()).y === v2.y);
    check("it offers the way back", await tab.until(`document.querySelector(".pilotlog-jump")`));
    const held = m.top;
    write("demo", more(9, 100));
    check("new lines arrive", await tab.until(`document.querySelector(${JSON.stringify(SCROLL)}).innerText.includes("Step 108")`));
    check("and don't move someone who scrolled up", Math.abs((await metric()).top - held) < 2, [(await metric()).top, held]);
    check("the way back counts them", await tab.until(`/\\(\\d+ new\\)/.test(document.querySelector(".pilotlog-jump").innerText)`));
    await tab.drag({ x: place.cx, y: place.cy }, { x: place.cx + 60, y: place.cy - 60 });
    check("focused: a drag inside doesn't move the canvas", (await tab.view()).y === v2.y && (await tab.view()).x === v2.x);
    check("still focused after pressing inside", await tab.eval(`!!document.querySelector(${JSON.stringify(`${LOG}.focused`)})`));
    await shot(tab, "3-scrolled-up.png");
    const jump = (await tab.rect(".pilotlog-jump"))!;
    await tab.click(jump.cx, jump.cy);
    await sleep(150);
    m = await metric();
    check("the jump goes to the end", m.max - m.top < 2, m);
    check("and goes away", !(await tab.eval(`!!document.querySelector(".pilotlog-jump")`)));
    write("demo", more(6, 200));
    await tab.until(`document.querySelector(${JSON.stringify(SCROLL)}).innerText.includes("Step 205")`);
    await sleep(100);
    m = await metric();
    check("and following has resumed", m.max - m.top < 2, m);
    const strip = (await tab.rect(`${LOG} header`))!;
    await tab.click(strip.x + 60, strip.cy);
    check("the strip gives the pointer back", await tab.until(`!document.querySelector(${JSON.stringify(`${LOG}.focused`)})`));
    const before = (await tab.rect(LOG))!;
    await tab.drag({ x: strip.x + 60, y: strip.cy }, { x: strip.x + 20, y: strip.cy + 30 });
    const after = (await tab.rect(LOG))!;
    check("and the window moves by its strip, keeping its size", Math.abs(after.x - before.x + 40) < 3 && Math.abs(after.y - before.y - 30) < 3 && after.height === before.height, { before, after });
    await sleep(800); // told to HQ by now, so it's pinned at that size
    check("still that size once HQ has it", (await tab.rect(LOG))!.height === before.height);

    section("THE END");
    write("demo", [
      { at: at(), kind: "result", tool: "fill_credential", tone: "ok", text: "Filled number, expiry, code" },
      { at: at(), kind: "said", text: "All done: one large coffee is in the cart, and I stopped before paying." },
      { at: at(), kind: "end", outcome: "success", report: "All done: one large coffee is in the cart, and I stopped before paying.\n\n**On the page**\n- The cart shows 1 item, $4.50.\n- I didn't press Pay.", turns: 34, ms: 188_000, tokens: { input: 40, output: 3210, cacheRead: 212_000, cacheWrite: 18_400 } },
    ]);
    alive("demo", false);
    check("the final report shows", await tab.until(`document.querySelector(".pilotlog-report")?.innerText.includes("one large coffee")`));
    check("once: the same last words aren't repeated above it", (await tab.eval<number>(`[...document.querySelectorAll(".pilotlog-row.said p")].filter((p) => p.textContent.startsWith("All done")).length`)) === 0);
    check("'Session ended' shows, and the log stays", await tab.until(`document.querySelector(".pilotlog-ended")?.innerText.includes("Session ended") && document.querySelector(${JSON.stringify(SCROLL)}).innerText.includes("Step 2:")`));
    check("the wait is no longer marked open", !(await tab.eval(`!!document.querySelector(".pilotlog-row.result.waiting.open")`)));
    check("LIVE goes", await tab.until(`!document.querySelector(${JSON.stringify(`${LOG} .canvas-live`)})`));
    await sleep(100);
    m = await metric();
    check("the report is in view", m.max - m.top < 2, m);
    await shot(tab, "4-ended.png");

    section("PHONE, emulated touch, 390 by 844");
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
    await tab.send("Page.navigate", { url: `${base}/` });
    await tab.until(`document.querySelector(".stage")`, 30_000);
    write("phone", [...realistic, ...more(40, 300)]);
    alive("phone", true);
    const onPhone = await call("canvas_open", { windows: [{ type: "pilotlog", id: "log", title: "What it's doing", session: "phone" }] });
    check("opens", onPhone.status === 200, onPhone.body.error);
    check("shows the log", await tab.until(`document.querySelector(${JSON.stringify(SCROLL)})?.innerText.includes("Step 338")`, 15_000));
    const p = (await tab.rect(LOG))!;
    check("fits the phone's width", p.x >= 0 && p.x + p.width <= 390, p);
    await shot(tab, "5-phone.png");
    const pBody = (await tab.rect(SCROLL))!;
    const pv = await tab.view();
    await tab.swipe({ x: pBody.cx, y: pBody.y + 40 }, { x: pBody.cx, y: pBody.y + 200 });
    const pTop = await metric();
    const pv1 = await tab.view();
    check("unfocused: a swipe moves the canvas", pv1.y !== pv.y, [pv.y, pv1.y]);
    const pAfter = (await tab.rect(SCROLL))!;
    await tab.tap(pAfter.cx, Math.min(pAfter.cy, 700));
    check("a tap focuses it", await tab.until(`document.querySelector(${JSON.stringify(`${LOG}.focused`)})`));
    const pv2 = await tab.view();
    const here = (await tab.rect(SCROLL))!;
    const y0 = Math.max(here.y + 20, 240), y1 = Math.min(y0 + 200, here.y + here.height - 10, 800);
    await tab.swipe({ x: here.cx, y: y0 }, { x: here.cx, y: y1 });
    const scrolled = await metric();
    check("focused: a swipe scrolls the log", scrolled.top < pTop.top, [pTop.top, scrolled.top]);
    check("focused: and not the canvas", (await tab.view()).y === pv2.y);
    check("the way back is there", await tab.until(`document.querySelector(".pilotlog-jump")`));
    const pj = (await tab.rect(".pilotlog-jump"))!;
    await tab.tap(pj.cx, pj.cy);
    await sleep(150);
    const atEnd = await metric();
    check("and a tap on it works", atEnd.max - atEnd.top < 2, atEnd);
    await shot(tab, "6-phone-focused.png");

    section("OVERALL");
    const errors = await tab.eval<string[]>(`window.__errors`);
    check("no uncaught errors in the page", errors.length === 0, errors.slice(0, 5));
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
