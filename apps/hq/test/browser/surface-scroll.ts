import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";
import { installToolBrain, loginCookie } from "../canvas-rig.ts";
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

/** (unused here) An HTML window that counts for itself and says so. Its id is new each time its script starts, so a reload shows. */
const counter = (name: string) => `<body style="background:#123;height:100vh"><p>${name}</p><script>const id=Math.random();let n=0,touched=0;const say=()=>parent.postMessage({counter:${JSON.stringify(name)},id,n,touched},"*");setInterval(()=>{n++;say()},100);for(const t of ["pointerdown","touchstart","click"])addEventListener(t,(e)=>{if(t==="pointerdown"||!window.seen)touched++;window.seen=t==="pointerdown";say()},{passive:true});</script></body>`;
const WATCH = `window.__c = {}; addEventListener("message", (e) => { if (e.data && e.data.counter) window.__c[e.data.counter] = e.data; });
window.__errors = []; addEventListener("error", (e) => window.__errors.push(e.message)); addEventListener("unhandledrejection", (e) => window.__errors.push(String(e.reason)));`;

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
    // an element can't come back by value: it counts as true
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
  win = (id: string) => this.rect(`[data-window="${id}"]`);
  strip = (id: string) => this.rect(`[data-window="${id}"] header`);
  frameIds = () => this.eval<Record<string, { id: number; n: number; touched: number }>>(`window.__c`);
  view = () => this.eval<{ x: number; y: number; zoom: number }>(`(() => { const m = document.querySelector(".canvas-space").style.transform.match(/translate\\((-?[\\d.e-]+)px, (-?[\\d.e-]+)px\\) scale\\(([\\d.e-]+)\\)/); return { x: +m[1], y: +m[2], zoom: +m[3] }; })()`);
  mouse = (type: string, x: number, y: number, pressed = false) => this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !pressed ? "none" : "left", buttons: pressed ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 });
  async drag(from: { x: number; y: number }, to: { x: number; y: number }, steps = 12, gapMs = 16) {
    await this.mouse("mouseMoved", from.x, from.y);
    await this.mouse("mousePressed", from.x, from.y, true);
    for (let i = 1; i <= steps; i++) {
      await this.mouse("mouseMoved", from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, true);
      await sleep(gapMs);
    }
    await this.mouse("mouseReleased", to.x, to.y);
  }
  async click(x: number, y: number) {
    await this.mouse("mouseMoved", x, y);
    await this.mouse("mousePressed", x, y, true);
    await this.mouse("mouseReleased", x, y);
    await sleep(60);
  }
  wheel = async (x: number, y: number, deltaX: number, deltaY: number, modifiers = 0) => {
    await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY, modifiers });
    await sleep(80);
  };
  touch = (type: string, points: Array<{ x: number; y: number; id: number }>) => this.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  async tap(x: number, y: number) {
    await this.touch("touchStart", [{ x, y, id: 1 }]);
    await sleep(50); // a finger stays down for a while
    await this.touch("touchEnd", []);
    await sleep(120);
  }
  async swipe(from: { x: number; y: number }, to: { x: number; y: number }, steps = 10) {
    await this.touch("touchStart", [{ ...from, id: 1 }]);
    for (let i = 1; i <= steps; i++) {
      await this.touch("touchMove", [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps, id: 1 }]);
      await sleep(16);
    }
    await this.touch("touchEnd", []);
    await sleep(60);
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

/** A DevTools connection to an Edge on Windows: PowerShell dials this process and Edge, and joins them. */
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
  await tab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }); // windows opening one by one would move what these checks measure
  return tab;
}

const near = (a: number, b: number, by = 2) => Math.abs(a - b) <= by;


/**
 * Real-input proof that G.A.R.T.H.'s panels (show_ui) scroll with a wheel or trackpad, in Windows Edge headless, on a throwaway HQ.
 *   node --import tsx test/browser/surface-scroll.ts [screenshot-dir]
 */
async function main() {
  if (!fs.existsSync(EDGE)) return void console.log("SKIP: Windows Edge isn't here");
  const shots = process.argv[2];
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const sb = new Sandbox();
  const profile = `hq-surface-scroll-${crypto.randomBytes(6).toString("hex")}`;
  let vite: Awaited<ReturnType<typeof startVite>> | undefined;
  let relay: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  try {
    const call = installToolBrain(sb);
    vite = await startVite(sb.root);
    await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port) });
    const base = `http://127.0.0.1:${sb.port}`;
    spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--remote-debugging-port=0", "--window-size=1400,900", `--user-data-dir=${WIN_TEMP}\\${profile}`, "about:blank"], { stdio: "ignore" });
    const c = await connect(profile);
    relay = c.relay;
    ws = c.ws;
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const tab = await attach(c.cdp, targetInfos.find((t: { type: string }) => t.type === "page").targetId);
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await tab.send("Page.navigate", { url: `${base}/login?token=${sb.token}` });
    if (!(await tab.until(`document.querySelector(".stage")`, 60_000))) throw new Error("the page never came up");
    await sleep(9000);
    await tab.until(`document.querySelector(".stage")`, 30_000);

    const many = Array.from({ length: 40 }, (_, i) => ({ type: "text", text: `Line ${i + 1} of a long panel, long enough to need scrolling.` }));
    const shown = await call("show_ui", { title: "Long panel", blocks: many });
    check("a long panel went up", shown.status === 200, shown.body.error);
    check("the panel is on the page", await tab.until(`document.querySelector(".surface .surface-body")`, 10_000));
    await sleep(500);
    const box = await tab.rect(".surface .surface-body");
    const sizes = await tab.eval(`(() => { const b = document.querySelector(".surface .surface-body"), s = document.querySelector(".surfaces"); return { body: [b.scrollHeight, b.clientHeight, b.scrollTop], column: [s.scrollHeight, s.clientHeight, s.scrollTop] }; })()`);
    console.log("  before:", JSON.stringify(sizes), "box", JSON.stringify(box));
    const hit = await tab.eval(`(() => { const e = document.elementFromPoint(${box!.cx}, ${box!.cy}); return e ? e.tagName + "." + e.className : "nothing"; })()`);
    console.log("  under the pointer:", hit);
    await tab.mouse("mouseMoved", box!.cx, box!.cy);
    for (let i = 0; i < 5; i++) await tab.wheel(box!.cx, box!.cy, 0, 120);
    await sleep(400);
    const after = await tab.eval(`(() => { const b = document.querySelector(".surface .surface-body"), s = document.querySelector(".surfaces"); return { body: b.scrollTop, column: s.scrollTop }; })()`);
    console.log("  after:", JSON.stringify(after));
    check("a wheel over the panel scrolls it", after.body > 0 || after.column > 0, after);
    if (shots) await tab.screenshot(path.join(shots, "surface-scroll.png"));

    section("PHONE");
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
    await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await tab.send("Page.reload");
    await sleep(6000);
    await tab.until(`document.querySelector(".surface .surface-body")`, 20_000);
    await sleep(800);
    const pbox = await tab.rect(".surface .surface-body");
    const psizes = await tab.eval(`(() => { const b = document.querySelector(".surface .surface-body"), s = document.querySelector(".surfaces"); return { body: [b.scrollHeight, b.clientHeight, b.scrollTop], column: [s.scrollHeight, s.clientHeight, s.scrollTop], ta: getComputedStyle(b).touchAction, pe: getComputedStyle(b).pointerEvents }; })()`);
    console.log("  phone before:", JSON.stringify(psizes), "box", JSON.stringify(pbox));
    console.log("  under the finger:", await tab.eval(`(() => { const e = document.elementFromPoint(${pbox!.cx}, ${pbox!.cy}); return e ? e.tagName + "." + e.className : "nothing"; })()`));
    const py = Math.min(pbox!.cy, 450); // the middle of what shows: a tall panel runs off the screen
    await tab.swipe({ x: pbox!.cx, y: py + 150 }, { x: pbox!.cx, y: py - 150 });
    await sleep(600);
    const pafter = await tab.eval(`(() => { const b = document.querySelector(".surface .surface-body"), s = document.querySelector(".surfaces"); return { body: b.scrollTop, column: s.scrollTop }; })()`);
    console.log("  phone after:", JSON.stringify(pafter));
    check("a finger swipe over the panel scrolls it", pafter.body > 0 || pafter.column > 0, pafter);
    if (shots) await tab.screenshot(path.join(shots, "surface-scroll-phone.png"));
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
