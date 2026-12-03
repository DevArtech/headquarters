import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";
import { installToolBrain } from "../canvas-rig.ts";
import { Sandbox, freePort, repoRoot, sleep, waitFor } from "../helpers.ts";

/**
 * Headless smoke test of VR / mixed reality (Settings → Display), in Windows Edge on a throwaway HQ, with Meta's
 * Immersive Web Emulator (IWER, loaded from its CDN into the test browser only; not a dependency of HQ) standing in for
 * a Quest 3: toggle off, nothing of it on the page; toggle on, an Enter VR button; a real click enters an
 * immersive-ar session that draws frames, places the graph, a controller ray picks a task and shows its card, a grip
 * drags the graph, and leaving returns to the page cleanly.
 *   node --import tsx test/browser/xr.ts [screenshot-dir]
 */

const EDGE = "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const WIN_TEMP = `C:\\Users\\${process.env.WINDOWS_USER ?? "operator"}\\AppData\\Local\\Temp`;
const WSL_TEMP = `/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp`;
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const IWER = "https://cdn.jsdelivr.net/npm/iwer@2.8.0/+esm";

let failures = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
};
const section = (s: string) => console.log(`\n${s}`);
const WATCH = `window.__errors = []; addEventListener("error", (e) => window.__errors.push(e.message)); addEventListener("unhandledrejection", (e) => window.__errors.push(String(e.reason)));`;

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
  async click(x: number, y: number) {
    await this.mouse("mouseMoved", x, y);
    await this.mouse("mousePressed", x, y, true);
    await this.mouse("mouseReleased", x, y);
    await sleep(80);
  }
  async clickSel(sel: string) {
    const r = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!r) throw new Error(`nothing to click: ${sel}`);
    await this.click(r.x, r.y);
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

function seed(sb: Sandbox) {
  const now = Date.now();
  const tasks = Array.from({ length: 12 }, (_, i) => ({
    id: `t${i}`, title: `Seeded task number ${i}`, instruction: "seeded", harness: "claude", createdBy: "garth", channelId: "general", fromOperator: true,
    status: i % 4 === 0 ? "failed" : "done", result: `Finished part ${i}. All checks pass.`, ...(i % 4 === 0 ? { error: "no such file" } : {}),
    topic: `Topic ${i % 3}`, createdAt: now - 3_600_000 + i * 1000, updatedAt: now, events: [],
  }));
  fs.writeFileSync(path.join(sb.dataDir, "hq.json"), JSON.stringify({ tasks, outposts: [] }));
  return tasks.length;
}

const X = "window.__xr";
/** Point the emulated right controller from `from` at `to` (world metres): -z along the line. */
const aimJs = (from: number[], to: number[]) => `(() => {
  const d = [${to[0] - from[0]}, ${to[1] - from[1]}, ${to[2] - from[2]}]; const l = Math.hypot(...d); const n = d.map((v) => v / l);
  // the rotation taking (0, 0, -1) to n: axis (0,0,-1) × n, angle acos(-n.z)
  let ax = [n[1], -n[0], 0]; const al = Math.hypot(...ax); const ang = Math.acos(Math.max(-1, Math.min(1, -n[2])));
  ax = al < 1e-6 ? [0, 1, 0] : ax.map((v) => v / al); const s = Math.sin(ang / 2);
  const c = window.__iwer.controllers.right; c.position.set(${from.join(",")}); c.quaternion.set(ax[0] * s, ax[1] * s, ax[2] * s, Math.cos(ang / 2)); return true;
})()`;

async function main() {
  if (!fs.existsSync(EDGE)) return void console.log("SKIP: Windows Edge isn't here");
  const shots = process.argv[2] ?? "/tmp/xr";
  fs.mkdirSync(shots, { recursive: true });
  const sb = new Sandbox();
  const profile = `hq-xr-${crypto.randomBytes(6).toString("hex")}`;
  let vite: Awaited<ReturnType<typeof startVite>> | undefined;
  let relay: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  try {
    installToolBrain(sb);
    const seeded = seed(sb);
    vite = await startVite(sb.root);
    await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port) });
    const base = `http://127.0.0.1:${sb.port}`;
    spawn(EDGE, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--enable-unsafe-swiftshader", "--disable-gpu-watchdog", "--disable-domain-blocking-for-3d-apis", "--remote-debugging-port=0", "--window-size=1280,800", `--user-data-dir=${WIN_TEMP}\\${profile}`, "about:blank"], { stdio: "ignore" });
    const c = await connect(profile);
    relay = c.relay;
    ws = c.ws;
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const { sessionId } = await c.cdp.send("Target.attachToTarget", { targetId: targetInfos.find((t: { type: string }) => t.type === "page").targetId, flatten: true });
    const tab = new Tab(c.cdp, sessionId);
    await tab.send("Page.enable");
    await tab.send("Runtime.enable");
    await tab.send("Page.setBypassCSP", { enabled: true }); // the emulator comes from its CDN, into this test browser only
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: WATCH });
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await tab.send("Page.navigate", { url: `${base}/login?token=${sb.token}` });
    if (!(await tab.until(`document.querySelector(".stage")`, 60_000))) throw new Error("the page never came up");
    await tab.until(`document.querySelectorAll(".react-flow__node-task").length > 0`, 60_000);
    await sleep(1500);

    section("TOGGLE OFF (a fresh browser)");
    const off = await tab.eval(`({
      button: !!document.querySelector(".xr-entry"), saved: localStorage.getItem("garth.xr"), tasks: document.querySelectorAll(".react-flow__node-task").length,
      loaded: performance.getEntriesByType("resource").map((r) => r.name).filter((n) => /\\/xr\\/(XrEntry|xr-scene)/.test(n)),
    })`);
    check("the flat graph as usual, every task there", off.tasks === seeded, off.tasks);
    check("no VR button and none of its code loaded", !off.button && off.loaded.length === 0, off);
    check("off by default", off.saved === null);

    section("EMULATED QUEST 3 (IWER)");
    const iwer = await tab.eval(`import(${JSON.stringify(IWER)}).then((m) => { const d = new m.XRDevice(m.metaQuest3); d.installRuntime({ forceInstall: true }); window.__iwer = d; return d.supportedSessionModes; }, (e) => "failed: " + e.message)`);
    check("the emulator is installed", Array.isArray(iwer), iwer);
    if (!Array.isArray(iwer)) throw new Error("no emulator");

    section("TURN IT ON IN SETTINGS");
    await tab.clickSel("button.gear");
    await tab.until(`[...document.querySelectorAll(".settings .sec")].some((e) => e.textContent === "Display")`, 5000);
    const box = await tab.eval(`(() => { const l = [...document.querySelectorAll(".settings label.row")].find((x) => /VR \\/ mixed reality/.test(x.textContent)); if (!l) return null; l.scrollIntoView({ block: "center" }); const r = l.querySelector("input").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, checked: l.querySelector("input").checked }; })()`);
    check("Settings → Display has the toggle, unticked", box && box.checked === false, box);
    await sleep(300);
    const box2 = await tab.eval(`(() => { const l = [...document.querySelectorAll(".settings label.row")].find((x) => /VR \\/ mixed reality/.test(x.textContent)); const r = l.querySelector("input").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await tab.click(box2.x, box2.y);
    check("ticking it saves it", await tab.until(`localStorage.getItem("garth.xr") === "on"`, 3000));
    await tab.clickSel("button.gear"); // close settings
    const ready = await tab.until(`[...document.querySelectorAll(".xr-entry button")].some((b) => b.textContent === "Enter VR" && !b.disabled)`, 15_000);
    check("an Enter VR button appears", ready, await tab.eval(`document.querySelector(".xr-entry")?.innerText ?? null`));
    if (!ready) throw new Error("no Enter VR button");
    await tab.screenshot(path.join(shots, "page-with-button.png"));

    section("ENTER (a real click)");
    const at = await tab.eval(`(() => { const b = [...document.querySelectorAll(".xr-entry button")].find((b) => b.textContent === "Enter VR"); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await tab.click(at.x, at.y);
    const inXr = await tab.until(`${X} && ${X}.frames > 10 && ${X}.placed()`, 20_000);
    check("a session starts, draws frames and places the graph", inXr, await tab.eval(`({ xr: ${X} ?? null, errors: window.__errors, ui: document.querySelector(".xr-entry")?.innerText })`));
    if (!inXr) throw new Error("no session");
    await tab.until(`${X}.points > 1 && ${X}.orb()`, 10_000);
    const st = await tab.eval(`({ mode: ${X}.mode, points: ${X}.points, lines: ${X}.lines, fitted: ${X}.fitted, graph: ${X}.graph(), orb: ${X}.orb(), boards: ${X}.boards(), inputs: ${X}.inputs() })`);
    console.log("  ", JSON.stringify(st));
    check("mixed reality preferred (immersive-ar)", st.mode === "immersive-ar", st.mode);
    check("every task is in the scene, and G.A.R.T.H.'s orb", st.points >= seeded + 1 && st.orb, st.points);
    // the emulator's head starts at about (0, 1.6, 0) facing -z
    const g = st.graph.at;
    check("the orb is about 1.5 m in front at eye height", Math.abs(Math.hypot(g[0], g[2]) - 1.5) < 0.2 && g[1] > 1 && g[1] < 2, g);
    check("the voice panel is up", st.boards.voice);
    await sleep(1500);
    const fps = await tab.eval(`({ fps: ${X}.fps, ms: ${X}.ms, calls: ${X}.calls, triangles: ${X}.triangles })`);
    check("frame stats are measured", fps.fps > 0 && fps.ms > 0, fps);

    section("POINT AND PICK");
    const target = await tab.eval(`${X}.ids("task")[0]`);
    const where = await tab.eval(`${X}.worldOf(${JSON.stringify(target)})`);
    const hand = [0.2, 1.3, -0.3];
    await tab.eval(aimJs(hand, where));
    await sleep(300);
    const hov = await tab.eval(`${X}.hover`);
    check("the right controller's ray lands on the task it points at", hov === target, { hov, target });
    await tab.eval(`window.__iwer.controllers.right.updateButtonValue("trigger", 1)`);
    await sleep(120);
    await tab.eval(`window.__iwer.controllers.right.updateButtonValue("trigger", 0)`);
    await sleep(300);
    const picked = await tab.eval(`({ focus: ${X}.focus, boards: ${X}.boards() })`);
    check("a quick trigger press picks it and shows its card", picked.focus === target && picked.boards.card, picked);
    // pointing at nothing and pressing clears it
    await tab.eval(aimJs(hand, [hand[0] + 3, hand[1] + 3, hand[2] + 3]));
    await sleep(200);
    await tab.eval(`window.__iwer.controllers.right.updateButtonValue("trigger", 1)`);
    await sleep(120);
    await tab.eval(`window.__iwer.controllers.right.updateButtonValue("trigger", 0)`);
    await sleep(300);
    const cleared = await tab.eval(`({ focus: ${X}.focus, boards: ${X}.boards() })`);
    check("a press on empty space clears the focus", cleared.focus === null && !cleared.boards.card, cleared);

    section("HOLD TO TALK");
    await tab.eval(`window.__iwer.controllers.right.updateButtonValue("trigger", 1)`);
    await sleep(700);
    const holding = await tab.eval(`${X}.inputs()`);
    await tab.eval(`window.__iwer.controllers.right.updateButtonValue("trigger", 0)`);
    await sleep(300);
    const released = await tab.eval(`${X}.inputs()`);
    check("holding the trigger talks, letting go stops", holding.some((h: { talking: boolean }) => h.talking) && !released.some((h: { talking: boolean }) => h.talking), { holding, released });

    section("GRIP DRAG");
    const before = await tab.eval(`${X}.graph()`);
    await tab.eval(`(() => { const c = window.__iwer.controllers.right; c.position.set(0.2, 1.3, -0.3); c.quaternion.set(0, 0, 0, 1); c.updateButtonValue("squeeze", 1); return true; })()`);
    await sleep(200);
    for (let k = 1; k <= 10; k++) {
      await tab.eval(`window.__iwer.controllers.right.position.set(${0.2 + 0.03 * k}, 1.3, -0.3)`);
      await sleep(40);
    }
    await tab.eval(`window.__iwer.controllers.right.updateButtonValue("squeeze", 0)`);
    await sleep(200);
    const after = await tab.eval(`${X}.graph()`);
    check("a grip drags the graph with the hand", Math.abs(after.at[0] - before.at[0] - 0.3) < 0.05 && Math.abs(after.at[2] - before.at[2]) < 0.05, { before: before.at, after: after.at });

    section("LEAVE");
    await tab.eval(`${X}.end()`);
    const left = await tab.until(`[...document.querySelectorAll(".xr-entry button")].some((b) => b.textContent === "Enter VR")`, 10_000);
    const page = await tab.eval(`({ canvases: [...document.querySelectorAll("body > canvas")].length, tasks: document.querySelectorAll(".react-flow__node-task").length, errors: window.__errors })`);
    check("leaving returns to the page, Enter VR ready again", left, page);
    check("the headset's canvas is gone and the graph is as it was", page.canvases === 0 && page.tasks === seeded, page);
    check("no uncaught errors", page.errors.length === 0, page.errors);
    await tab.screenshot(path.join(shots, "page-after.png"));

    section("TURN IT OFF AGAIN");
    await tab.eval(`localStorage.setItem("garth.xr", "off")`);
    await tab.send("Page.reload");
    await tab.until(`document.querySelectorAll(".react-flow__node-task").length > 0`, 60_000);
    await sleep(1000);
    check("no VR button with it off", !(await tab.eval(`!!document.querySelector(".xr-entry")`)));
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
