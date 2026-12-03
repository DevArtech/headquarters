/**
 * The real proof for the censor: a real session, the real daemon, relay and capture, the pilot's real tool server, real Windows Edge
 * looking at a throwaway HQ. Never the live HQ, and only ever the session it's given. Not part of `pnpm test`.
 *   New-Session.ps1 -Name censortest
 *   censor-test-pages.ps1, beside this file, which serves the test pages in the guest on http://localhost:8801/
 *   tsx src/censor-daemon.ts --session censortest --url http://localhost:8801/, then stop it: this starts its own, leaving Edge up
 *   node --import tsx test/browser/censor-live.ts censortest <dir for screenshots>
 * Only ever uses the test number 4111111111111111. Exit 0: every check passed. Exit 1: one failed, and it's listed.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import WebSocket from "ws";
import { CensorClient, type CensorFieldInfo } from "../../src/censor-client.ts";
import { installToolBrain, loginCookie } from "../canvas-rig.ts";
import { Sandbox, freePort, repoRoot, sleep, waitFor } from "../helpers.ts";

const EDGE = "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const WIN_TEMP = `C:\\Users\\${process.env.WINDOWS_USER ?? "operator"}\\AppData\\Local\\Temp`;
const WSL_TEMP = `/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp`;
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const session = process.argv[2] ?? "censortest";
const proof = process.argv[3] ?? path.join(os.homedir(), "cua-win/run/censor-proof");
const TEST_CARD = "4111111111111111";
const IMG = `document.querySelector('[data-window="d"] img')`;
const HQ_DIR = path.join(repoRoot, "apps/hq");
fs.mkdirSync(proof, { recursive: true });

let failures = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
};
const section = (s: string) => console.log(`\n${s}`);

const ctl = (...args: string[]) => spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "D:\\HQ-VMs\\scripts\\Session-Control.ps1", "-VMName", session, ...args], { encoding: "utf8", cwd: "/mnt/c", timeout: 60_000 }).stdout?.trim() ?? "";
const scrollAt = (delta: number) => ctl("-Op", "scroll", "-Delta", String(delta), "-X", "1100", "-Y", "600");

// ── the daemon ──
let daemon: ChildProcess | undefined;
const socketPath = path.join(os.homedir(), ".hq-censor", `${session.toLowerCase()}.sock`);
async function startDaemon(extra: string[] = []) {
  const tsx = path.join(HQ_DIR, "node_modules/.bin/tsx");
  daemon = spawn(tsx, ["src/censor-daemon.ts", "--session", session, ...extra], { cwd: HQ_DIR, stdio: ["ignore", "pipe", "pipe"], detached: true });
  daemon.stdout!.on("data", (d) => process.stdout.write(`    ${d}`));
  daemon.stderr!.on("data", (d) => process.stdout.write(`    ${d}`));
  await waitFor("the daemon's socket", () => fs.existsSync(socketPath) || undefined, { timeout: 120_000 });
  await waitFor("a good sample", async () => (await sampleOnce())?.ok || undefined, { timeout: 120_000 });
}
function killDaemon() {
  if (daemon?.pid) {
    try {
      process.kill(-daemon.pid, "SIGTERM");
    } catch { /* gone */ }
  }
  daemon = undefined;
}
async function client<T>(ask: (c: CensorClient) => Promise<T>): Promise<T | undefined> {
  const c = new CensorClient(session);
  try {
    await c.connect();
    return await ask(c);
  } catch {
    return undefined;
  } finally {
    c.close();
  }
}
const sampleOnce = () => client((c) => c.sample());
const fields = async () => (await client((c) => c.fields())) ?? ([] as CensorFieldInfo[]);

// ── the guest's page, through a relay of its own: this is the test's hand, separate from the censor ──
class GuestPage {
  private child!: ChildProcess;
  private next = 1;
  private calls = new Map<number, (v: any) => void>();
  private sessionId?: string;
  async start() {
    const port = fs.readFileSync(path.join(os.homedir(), ".hq-censor", `${session.toLowerCase()}.port`), "utf8").trim();
    const script = spawnSync("wslpath", ["-w", path.join(HQ_DIR, "src/censor-relay.ps1")], { encoding: "utf8" }).stdout.trim();
    this.child = spawn(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Session", session, "-Port", port], { cwd: "/mnt/c", stdio: ["pipe", "pipe", "ignore"] });
    await new Promise<void>((resolve) => {
      readline.createInterface({ input: this.child.stdout! }).on("line", (l) => {
        const m = JSON.parse(l);
        if (m.bridge === "up") this.child.stdin!.write('{"bridge":"connect"}\n');
        if (m.bridge === "connected") resolve();
        if (m.id && this.calls.has(m.id)) {
          this.calls.get(m.id)!(m.result ?? m);
          this.calls.delete(m.id);
        }
      });
    });
    const { targetInfos } = await this.send("Target.getTargets");
    const page = targetInfos.find((t: { type: string; url: string }) => t.type === "page" && t.url.includes(":8801")) ?? targetInfos.find((t: { type: string }) => t.type === "page");
    this.sessionId = (await this.send("Target.attachToTarget", { targetId: page.targetId, flatten: true })).sessionId;
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.calls.set(id, resolve);
      this.child.stdin!.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\n");
    });
  }
  async eval(expression: string) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, this.sessionId);
    return r.result?.value;
  }
  navigate(url: string) {
    return this.send("Page.navigate", { url }, this.sessionId);
  }
  stop() {
    this.child?.stdin?.end();
  }
}

// ── the pilot's real tool server ──
class Pilot {
  private child = spawn("/usr/bin/node", ["--no-warnings", path.join(os.homedir(), "cua-win/mcp.mjs"), session], { stdio: ["pipe", "pipe", "ignore"] });
  private next = 1;
  private calls = new Map<number, (v: any) => void>();
  constructor() {
    readline.createInterface({ input: this.child.stdout! }).on("line", (l) => {
      const m = JSON.parse(l);
      this.calls.get(m.id)?.(m.result);
      this.calls.delete(m.id);
    });
  }
  private rpc(method: string, params: object): Promise<any> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.calls.set(id, resolve);
      this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async init() {
    await this.rpc("initialize", { protocolVersion: "2024-11-05" });
    return ((await this.rpc("tools/list", {})).tools as Array<{ name: string }>).map((t) => t.name);
  }
  /** A screenshot saved under this name, or the words of its refusal. */
  async shot(name?: string): Promise<{ ok: true; ms: number; b64: string } | { ok: false; ms: number; error: string }> {
    const t = Date.now();
    const r = await this.rpc("tools/call", { name: "screenshot", arguments: {} });
    const ms = Date.now() - t;
    if (r.isError || r.content[0].type !== "image") return { ok: false, ms, error: r.content[0].text };
    if (name) fs.writeFileSync(path.join(proof, `${name}.png`), Buffer.from(r.content[0].data, "base64"));
    return { ok: true, ms, b64: r.content[0].data };
  }
  stop() {
    this.child.stdin!.end();
  }
}

// ── Edge on the host, looking at the throwaway HQ ──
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
  constructor(private cdp: Cdp, private id: string) {}
  send(method: string, params: object = {}) {
    return this.cdp.send(method, params, this.id);
  }
  async eval<T = any>(expr: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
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
  screenshot = async (name: string) => fs.writeFileSync(path.join(proof, `${name}.png`), Buffer.from((await this.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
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

/** Added to the canvas page: reads pixels of the live picture or of a pilot's PNG, so a leak can be counted, not just looked at. */
const PIXELS = `
window.__pix = (source, x, y) => { const c = document.createElement("canvas"); c.width = 1280; c.height = 800; const g = c.getContext("2d"); g.drawImage(source, 0, 0, 1280, 800); return [...g.getImageData(x, y, 1, 1).data].slice(0, 3); };
window.__magenta = (source) => { const c = document.createElement("canvas"); c.width = 1280; c.height = 800; const g = c.getContext("2d"); g.drawImage(source, 0, 0, 1280, 800); const d = g.getImageData(0, 0, 1280, 800).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 190 && d[i+1] < 90 && d[i+2] > 190) n++; return n; };
window.__png = async (b64) => createImageBitmap(await (await fetch("data:image/png;base64," + b64)).blob());
`;

async function main() {
  const sb = new Sandbox();
  const profile = `hq-censor-live-${crypto.randomBytes(6).toString("hex")}`;
  let vite: Awaited<ReturnType<typeof startVite>> | undefined;
  let relay: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  let guest: GuestPage | undefined;
  let pilot: Pilot | undefined;
  try {
    section("SETTING UP");
    await startDaemon(["--no-setup", "--no-switch"]);
    guest = new GuestPage();
    await guest.start();
    await guest.navigate("http://localhost:8801/");
    await sleep(2500);
    pilot = new Pilot();
    check("the pilot has only its seven tools and the two for credentials", (await pilot.init()).join() === "screenshot,click,drag,scroll,type,key,wait,list_credentials,fill_credential");

    const call = installToolBrain(sb);
    vite = await startVite(sb.root);
    await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port), HQ_CENSOR_DIR: path.join(os.homedir(), ".hq-censor") });
    const base = `http://127.0.0.1:${sb.port}`;
    const cookie = await loginCookie(sb);
    const route = `/api/canvas/desktop/${session}`;
    spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--remote-debugging-port=0", "--window-size=1400,1000", `--user-data-dir=${WIN_TEMP}\\${profile}`, `${base}/login?token=${sb.token}`], { cwd: WSL_TEMP, stdio: "ignore" });
    const c = await connect(profile);
    relay = c.relay;
    ws = c.ws;
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const { sessionId } = await c.cdp.send("Target.attachToTarget", { targetId: targetInfos.find((t: { type: string }) => t.type === "page").targetId, flatten: true });
    const tab = new Tab(c.cdp, sessionId);
    await tab.send("Page.enable");
    await tab.send("Runtime.enable");
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: PIXELS });
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
    await tab.send("Page.navigate", { url: `${base}/login?token=${sb.token}` });
    if (!(await tab.until(`document.querySelector(".stage")`, 60_000))) throw new Error("the page never came up");
    await sleep(9000);
    await tab.until(`document.querySelector(".stage")`, 30_000);
    const opened = await call("canvas_open", { title: "Pilot view", windows: [{ type: "desktop", id: "d", title: "Pilot", session, x: 20, y: 20, width: 1280, height: 830 }] });
    check("the desktop window opens", opened.status === 200, opened.body.error);
    check("the first frame shows", await tab.until(`${IMG}?.naturalWidth > 0`, 40_000));
    const TOGGLE = `document.querySelector('[data-window="d"] .canvas-censor')`;
    check("the strip says Censor: on", await tab.until(`${TOGGLE}?.textContent === "Censor: on"`, 5000));
    const status = () => fetch(sb.url(`${route}/censor`), { headers: { cookie } }).then((r) => r.json()) as Promise<{ on: boolean; state: string; fields: number; reason?: string }>;
    const setToggle = (on: boolean) => tab.eval(`(${TOGGLE}.textContent === "Censor: ${on ? "on" : "off"}") || ${TOGGLE}.click()`);

    section("FILLING, FROM THE ROUTE AND NOT THE PILOT");
    const fill = async (field: object, value: string) => (await (await fetch(sb.url(`${route}/fill`), { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ field, value }) })).json()) as { ok: boolean; holds?: string; method?: string; error?: string };
    for (const [name, value] of [["cardNumber", TEST_CARD], ["pw", "hunter2-test"], ["PostalCode", "90210"], ["CardNumber", TEST_CARD], ["ExpirationDate", "12/30"], ["SecurityCode", "123"], ["NoKeys", TEST_CARD], ["Masked", "1230"]]) {
      const r = await fill({ name }, value);
      check(`fill ${name}`, r.ok, { holds: r.holds, method: r.method, error: r.error });
    }
    await guest.eval(`window.scrollTo(0, 0)`);
    await sleep(1500);
    const list = await fields();
    check("the host-filled field with no sensitive name now counts", list.some((f) => f.name === "PostalCode" && f.kind === "filled"), list.map((f) => `${f.name}:${f.kind}`));
    check("fields come back with no value in them", !JSON.stringify(list).includes(TEST_CARD));
    check("the plain field isn't listed", !list.some((f) => f.name === "nickname"));

    const cardRect = (await fields()).find((f) => f.name === "cardNumber")!.rect!;
    const inner = (await fields()).find((f) => f.name === "CardNumber")!.rect!;
    const centre = (r: { x: number; y: number; w: number; h: number }) => [Math.round(r.x + r.w / 2), Math.round(r.y + r.h / 2)];
    const livePixel = ([x, y]: number[]) => tab.eval<number[]>(`window.__pix(${IMG}, ${x}, ${y})`);
    const black = (p: number[]) => p.every((v) => v < 30);
    const proveAt = async (tag: string) => {
      await setToggle(true);
      await sleep(1600);
      await tab.screenshot(`${tag}-live-toggle-on`);
      await pilot!.shot(`${tag}-pilot-toggle-on`);
      await setToggle(false);
      await sleep(1600);
      await tab.screenshot(`${tag}-live-toggle-off`);
      const shot = await pilot!.shot(`${tag}-pilot-toggle-off`);
      check(`${tag}: the pilot still gets a frame with the toggle off`, shot.ok);
      await setToggle(true);
      await sleep(1600);
    };

    section("AT THE TOP OF THE PAGE");
    await sleep(1000);
    check("toggle on: the card field is black in the live view", black(await livePixel(centre(cardRect))), await livePixel(centre(cardRect)));
    check("toggle on: the field in the cross-site iframe is black in the live view", black(await livePixel(centre(inner))));
    await proveAt("10-top");

    section("THE TOGGLE: REACH AND SPEED");
    const clicked = Date.now();
    await setToggle(false);
    const shown = await tab.until(`!window.__pix(${IMG}, ${centre(cardRect)[0]}, ${centre(cardRect)[1]}).every((v) => v < 30)`, 5000);
    const offMs = Date.now() - clicked;
    check("off: the live view shows the field", shown, `${offMs} ms from the click to the picture`);
    check("within a second", offMs <= 1000, `${offMs} ms`);
    check("off shows plainly: a banner and a red toggle", await tab.until(`document.querySelector('[data-window="d"] .canvas-censor-note.off')?.textContent.includes("OFF") && ${TOGGLE}.classList.contains("off")`, 3000));
    const pilotWhileOff = await pilot.shot("20-pilot-while-off");
    if (pilotWhileOff.ok) {
      const bits = await tab.eval<number[]>(`(async () => { const b = await window.__png(${JSON.stringify(pilotWhileOff.b64)}); return window.__pix(b, ${centre(cardRect)[0]}, ${centre(cardRect)[1]}); })()`);
      check("the pilot's screenshot in that same moment is black there", black(bits), bits);
    } else check("the pilot's screenshot in that same moment", false, pilotWhileOff.error);
    await tab.send("Page.reload");
    await tab.until(`document.querySelector(".stage")`, 30_000);
    check("off survives a reload", await tab.until(`${TOGGLE}?.textContent === "Censor: off"`, 15_000));
    await tab.until(`${IMG}?.naturalWidth > 0`, 30_000);
    const clickedOn = Date.now();
    await setToggle(true);
    const hidden = await tab.until(`window.__pix(${IMG}, ${centre(cardRect)[0]}, ${centre(cardRect)[1]}).every((v) => v < 30)`, 5000);
    const onMs = Date.now() - clickedOn;
    check("on again: the field goes black", hidden, `${onMs} ms from the click to the picture`);
    check("within a second", onMs <= 1000, `${onMs} ms`);
    await tab.send("Page.reload");
    await tab.until(`document.querySelector(".stage")`, 30_000);
    check("on survives a reload", await tab.until(`${TOGGLE}?.textContent === "Censor: on"`, 15_000));
    await tab.until(`${IMG}?.naturalWidth > 0`, 30_000);

    section("AFTER SCROLLING, WITH THE REAL MOUSE WHEEL");
    scrollAt(-360);
    await sleep(2000);
    const scrolledY = await guest.eval("scrollY");
    check("the page really scrolled", scrolledY > 0, scrolledY);
    const after = await fields();
    const movedCard = after.find((f) => f.name === "cardNumber")?.rect;
    check("rectangles followed", !movedCard || movedCard.y !== cardRect.y, movedCard);
    await proveAt("30-scrolled");
    await guest.eval(`document.getElementById("card2").scrollIntoView({ block: "center" })`);
    await fill({ name: "card2" }, TEST_CARD);
    await guest.eval(`document.getElementById("card2").scrollIntoView({ block: "center" })`);
    await sleep(1500);
    check("the far-down field now has a rectangle", (await fields()).find((f) => f.name === "card2")?.rect);
    await proveAt("31-far-down");

    section("MEASURING THE RECTANGLES");
    await guest.eval(`window.scrollTo(0, 0)`);
    const seen: number[] = [];
    const counter = new CensorClient(session);
    await counter.connect({ sample: (s) => seen.push(s.at) });
    await sleep(15_000);
    counter.close();
    const gaps = seen.slice(1).map((v, i) => v - seen[i]).sort((a, b) => a - b);
    console.log(`  samples: ${(seen.length / 15).toFixed(1)} a second; gap median ${gaps[gaps.length >> 1]} ms, p95 ${gaps[Math.floor(gaps.length * 0.95)]} ms, max ${gaps.at(-1)} ms`);
    check("at least one a second", gaps.at(-1)! <= 1000, gaps.at(-1));

    section("A FIELD THAT MOVES: COUNTING MAGENTA PIXELS, THE COLOUR OF ONLY THE CARD FIELDS");
    const magentaLive = () => tab.eval<number>(`window.__magenta(${IMG})`);
    const magentaPilot = async (b64: string) => tab.eval<number>(`(async () => window.__magenta(await window.__png(${JSON.stringify(b64)})))()`);
    const motion = async (label: string, script: string, seconds: number) => {
      await guest!.eval(`clearInterval(window.__mover); window.__mover = setInterval(${script}, 16)`);
      await sleep(800);
      let frames = 0, leaks = 0, worst = 0, last = -1;
      await setToggle(true);
      await sleep(1500);
      const framesAt = async () => ((await fetch(sb.url(`${route}/status`), { headers: { cookie } }).then((r) => r.json())) as { frames: number }).frames;
      const end = Date.now() + seconds * 1000;
      while (Date.now() < end) {
        const f = await framesAt();
        if (f !== last) {
          last = f;
          frames++;
          const n = await magentaLive();
          if (n > 20) {
            leaks++;
            worst = Math.max(worst, n);
            if (leaks === 1) await tab.screenshot(`40-leak-live-${label}`);
          }
        }
        await sleep(40);
      }
      let shots = 0, shotLeaks = 0, shotWorst = 0;
      const shotEnd = Date.now() + seconds * 1000;
      while (Date.now() < shotEnd) {
        const s = await pilot!.shot();
        if (!s.ok) continue;
        shots++;
        const n = await magentaPilot(s.b64);
        if (n > 20) {
          shotLeaks++;
          shotWorst = Math.max(shotWorst, n);
          if (shotLeaks === 1) fs.writeFileSync(path.join(proof, `40-leak-pilot-${label}.png`), Buffer.from(s.b64, "base64"));
        }
      }
      // the control, with the page stopped where the card field shows
      await guest!.eval(`clearInterval(window.__mover); scrollTo(0, 0)`);
      await setToggle(false);
      await sleep(2000);
      const control = await magentaLive();
      await setToggle(true);
      await sleep(1000);
      console.log(`  ${label}: live ${leaks} frames of ${frames} show field pixels (worst ${worst} px); pilot ${shotLeaks} of ${shots} (worst ${shotWorst} px); detector control with the toggle off: ${control} px`);
      check(`${label}: the detector works, as magenta shows with the toggle off`, control > 20, control);
      return { leaks, shotLeaks };
    };
    const smooth = await motion("slow-scroll", `() => { window.__y = (window.__y || 0) + 2; if (window.__y > 1800) window.__y = 0; scrollTo(0, window.__y); }`, 25);
    const fast = await motion("fast-scroll", `() => { window.__y = (window.__y || 0) + 40; if (window.__y > 1800) window.__y = 0; scrollTo(0, window.__y); }`, 25);
    const jump = await motion("random-jumps", `() => { if (Math.random() < 0.15) scrollTo(0, Math.random() * 1800); }`, 25);
    check("slow scroll: no frame leaked", smooth.leaks + smooth.shotLeaks === 0, smooth);
    check("fast scroll that wraps: no frame leaked", fast.leaks + fast.shotLeaks === 0, fast);
    check("random jumps: no frame leaked", jump.leaks + jump.shotLeaks === 0, jump);
    await guest.eval("scrollTo(0,0)");
    await sleep(1000);

    section("FAIL-SAFE: THE REAL DAEMON KILLED");
    check("a sensitive field has been seen", (await sampleOnce())?.seen);
    await setToggle(true);
    killDaemon();
    await sleep(2500);
    const refused = await pilot.shot();
    check("the pilot gets no frame, and a plain reason", !refused.ok && /withheld/.test(refused.error), refused.ok ? "got a frame" : refused.error);
    if (!refused.ok) console.log(`  the pilot read: "${refused.error}"`);
    const held = await status();
    check("the operator's view holds", held.state === "held", held);
    await guest.eval(`document.getElementById("plain").value = "CHANGED-WHILE-DOWN"; window.scrollTo(0, 120);`);
    const framesBefore = ((await fetch(sb.url(`${route}/status`), { headers: { cookie } }).then((r) => r.json())) as { frames: number }).frames;
    await sleep(4000);
    const framesAfter = ((await fetch(sb.url(`${route}/status`), { headers: { cookie } }).then((r) => r.json())) as { frames: number }).frames;
    check("no frame left in that time, though the screen changed", framesAfter === framesBefore, [framesBefore, framesAfter]);
    check("the page says why", await tab.until(`document.querySelector('[data-window="d"] .canvas-censor-note')?.textContent.includes("Picture held")`, 3000));
    await tab.screenshot("50-live-held");
    await setToggle(false);
    const resumed = await waitFor("frames with the toggle off", async () => ((await fetch(sb.url(`${route}/status`), { headers: { cookie } }).then((r) => r.json())) as { frames: number }).frames > framesAfter || undefined, { timeout: 5000 }).catch(() => false);
    check("toggle off with the finder down: the operator can still watch", resumed);
    await sleep(1000);
    await tab.screenshot("51-live-off-finder-down");
    const stillRefused = await pilot.shot();
    check("and the pilot still gets nothing", !stillRefused.ok);
    await setToggle(true);
    await startDaemon(["--no-setup", "--no-switch"]);
    check("the finder back: the pilot gets frames again", (await pilot.shot("52-pilot-recovered")).ok);
    check("and the live view masks again", await waitFor("masking", async () => (await status()).state === "masking" || undefined, { timeout: 8000 }).catch(() => false));

    section("FAIL-SAFE: AN EDGE WITHOUT THE PORT");
    console.log("  (left to the separate run, as it means closing this Edge)");
  } catch (e) {
    check("the run itself", false, (e as Error).stack);
  }
  console.log(failures ? `\nFAILED: ${failures} check(s)` : "\nALL PASSED");
  if (failures) process.exitCode = 1;
  pilot?.stop();
  guest?.stop();
  killDaemon();
  ws?.terminate();
  relay?.kill();
  await vite?.close().catch(() => {});
  spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { timeout: 30_000 });
  sb.disposeNow();
  await sleep(1500);
  fs.rmSync(`${WSL_TEMP}/${profile}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

await main();
process.exit();
