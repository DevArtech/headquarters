/**
 * The real proof for a "desktop" canvas window: a real session VM, the real capture script, real Windows Edge and a throwaway HQ.
 * Never the live HQ. Not part of `pnpm test`. Uses a VM someone has already made, and doesn't remove it:
 *   New-Session.ps1 -Name viewtest
 *   node --import tsx test/browser/desktop-live.ts viewtest /tmp/desktop-canvas.png
 *   Remove-Session.ps1 -Name viewtest
 *
 * It measures frames, bytes and the capture process's CPU, and checks that the capture stops each way it should.
 * Exit 0: every check passed. Exit 1: one failed, and it is listed.
 */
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
const session = process.argv[2] ?? "viewtest";
const shot = process.argv[3] ?? "/tmp/desktop-canvas.png";
const IMG = `document.querySelector('[data-window="d"] img')`;

let failures = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
};
const section = (s: string) => console.log(`\n${s}`);

const ps = (command: string) => spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", timeout: 60_000 }).stdout?.replace(/\r/g, "").trim() ?? "";
/** The capture's Windows processes, as "pid cpuSeconds workingSetMB" lines. Not this query's own process, whose command line has the same words. */
const captures = () => ps(`Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*desktop-capture.ps1*' } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, (($_.KernelModeTime + $_.UserModeTime) / 1e7), [int]($_.WorkingSetSize / 1MB) }`).split("\n").filter(Boolean).map((l) => {
  const [pid, cpu, mb] = l.split(" ").map(Number);
  return { pid, cpu, mb };
});
/** What Hyper-V itself spends on this, in CPU seconds so far: the capture asks it for every frame. */
const hyperV = () => Number(ps(`(Get-CimInstance Win32_Process -Filter "Name='vmms.exe' OR Name='vmwp.exe'" | ForEach-Object { ($_.KernelModeTime + $_.UserModeTime) / 1e7 } | Measure-Object -Sum).Sum`));
/**
 * The screen moving, as a pilot's would: this rig toggles the Start menu through the VMs' own control script, a separate
 * process from anything of HQ's. HQ has no way to do this. Ends itself after the given seconds.
 */
const motion = (seconds: number) => spawn(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `. 'D:\\HQ-VMs\\scripts\\Session-Control.ps1'; $name='${session}'; $end=[DateTime]::UtcNow.AddSeconds(${seconds}); while ([DateTime]::UtcNow -lt $end) { $null = Invoke-HQControl -Op key -VMName $name -Arguments @{Combo='win'}; Start-Sleep -Milliseconds 300 }; $null = Invoke-HQControl -Op key -VMName $name -Arguments @{Combo='esc'}`], { stdio: "ignore", cwd: "/mnt/c" });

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
    const r = await this.send("Runtime.evaluate", { expression: `((v) => (v instanceof Node ? true : v))(${expr})`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`${expr.slice(0, 80)}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }
  until = async (expr: string, ms = 10_000): Promise<boolean> => {
    const end = Date.now() + ms;
    for (;;) {
      if (await this.eval(`!!(${expr})`)) return true;
      if (Date.now() > end) return false;
      await sleep(100);
    }
  };
  /** The picture the page is really showing, as a hash and its size: an <img> gives script no other way to see a new frame. */
  shotOf = async (clip: { x: number; y: number; width: number; height: number }) => {
    const { data } = await this.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 1 } });
    return crypto.createHash("sha1").update(data).digest("hex").slice(0, 12);
  };
  screenshot = async (file: string) => fs.writeFileSync(file, Buffer.from((await this.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
}

async function startVite(root: string) {
  process.env.HQ_ORIGIN = "http://127.0.0.1:1"; // keeps Vite's own proxy from defaulting to the live HQ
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

async function main() {
  if (!fs.existsSync(EDGE)) return void console.log("SKIP: Windows Edge isn't here");
  if (captures().length) return void check(`no capture was running before this began (other runs would skew it)`, false, captures());
  const sb = new Sandbox();
  const profile = `hq-desktop-live-${crypto.randomBytes(6).toString("hex")}`;
  let vite: Awaited<ReturnType<typeof startVite>> | undefined;
  let relay: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  try {
    const call = installToolBrain(sb);
    vite = await startVite(sb.root);
    const hq = await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port) });
    const base = `http://127.0.0.1:${sb.port}`;
    const cookie = await loginCookie(sb);
    const route = `/api/canvas/desktop/${session}`;
    const status = async (v = "") => (await sb.anon(`${route}/status?v=${v}`, { headers: { cookie } })).json() as Promise<{ state: string; attached: boolean; frames: number }>;
    const ui = { snapshots: 0 };
    const socket = new WebSocket(`ws://127.0.0.1:${sb.port}/ws/ui`, { headers: { cookie } });
    socket.on("error", () => {});
    socket.on("message", (d) => {
      if ((JSON.parse(d.toString()) as { type: string }).type === "snapshot") ui.snapshots++;
    });

    spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--remote-debugging-port=0", "--window-size=1400,900", `--user-data-dir=${WIN_TEMP}\\${profile}`, `${base}/login?token=${sb.token}`], { cwd: WSL_TEMP, stdio: "ignore" });
    const c = await connect(profile);
    relay = c.relay;
    ws = c.ws;
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const { sessionId } = await c.cdp.send("Target.attachToTarget", { targetId: targetInfos.find((t: { type: string }) => t.type === "page").targetId, flatten: true });
    const tab = new Tab(c.cdp, sessionId);
    await tab.send("Page.enable");
    await tab.send("Runtime.enable");
    await tab.send("Network.enable");
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__errors = []; addEventListener("error", (e) => window.__errors.push(e.message)); addEventListener("unhandledrejection", (e) => window.__errors.push(String(e.reason)));` });
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await tab.send("Page.navigate", { url: `${base}/login?token=${sb.token}` });
    if (!(await tab.until(`document.querySelector(".stage")`, 60_000))) throw new Error("the page never came up");
    await sleep(9000); // a Vite that has just found a new dependency reloads once
    await tab.until(`document.querySelector(".stage")`, 30_000);

    section("OPENING");
    const opened = await call("canvas_open", { title: "Pilot view", windows: [{ type: "desktop", id: "d", title: "Pilot", session, x: 40, y: 60, width: 960, height: 634 }] });
    check("canvas_open takes a desktop window, in a real turn", opened.status === 200, opened.body.error);
    const t0 = Date.now();
    check("the window is up", await tab.until(`document.querySelector('[data-window="d"]')`));
    check('it says "Waiting for the session..." until the first frame, or the frame came first', await tab.eval(`(document.querySelector('[data-window="d"] .canvas-note')?.textContent === "Waiting for the session...") || ${IMG}?.naturalWidth > 0`));
    check("the first frame shows", await tab.until(`${IMG}?.naturalWidth > 0`, 30_000), `${Date.now() - t0} ms, ${await tab.eval(`${IMG}.naturalWidth + "x" + ${IMG}.naturalHeight`)}`);
    check("LIVE appears in the strip", await tab.until(`document.querySelector('[data-window="d"] .canvas-live')?.textContent === "LIVE"`, 8000));
    check("the strip has the session's name", await tab.eval(`document.querySelector('[data-window="d"] .canvas-strip').textContent.includes(${JSON.stringify(session)})`));
    check("object-fit is contain", (await tab.eval(`getComputedStyle(${IMG}).objectFit`)) === "contain");
    check("the image takes no pointer, so a press pans", (await tab.eval(`getComputedStyle(${IMG}).pointerEvents`)) === "none");
    const running = captures();
    check("one capture process on Windows", running.length === 1, running);

    section("MEASURING");
    const box = await tab.eval<{ x: number; y: number; width: number; height: number }>(`(() => { const r = ${IMG}.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
    const hashes: string[] = [];
    const measure = async (seconds: number) => {
      const before = (await status()).frames, cpu0 = captures()[0], hv0 = hyperV(), at = Date.now();
      await sleep(seconds * 1000);
      const after = (await status()).frames, cpu1 = captures()[0], hv1 = hyperV(), s = (Date.now() - at) / 1000;
      return { frames: after - before, fps: +((after - before) / s).toFixed(2), capturePercentOfOneCore: cpu0 && cpu1 ? +(((cpu1.cpu - cpu0.cpu) / s) * 100).toFixed(1) : null, hyperVPercentOfOneCore: +(((hv1 - hv0) / s) * 100).toFixed(1), workingSetMB: cpu1?.mb, seconds: +s.toFixed(1) };
    };
    const typing = motion(28);
    typing.on("error", () => {});
    await sleep(4000);
    let bytes = 0;
    const counted = await fetch(sb.url(route), { headers: { cookie } });
    const reader = counted.body!.getReader();
    const counting = (async () => {
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done) return;
        bytes += value!.length;
      }
    })();
    const start = Date.now();
    const sampler = (async () => {
      while (Date.now() - start < 15_000) {
        hashes.push(await tab.shotOf(box));
        await sleep(1000);
      }
    })();
    const first = await measure(20);
    const b1 = bytes, s1 = (Date.now() - start) / 1000;
    await sampler;
    check("several distinct pictures reached the browser's screen", new Set(hashes).size >= 3, `${new Set(hashes).size} distinct of ${hashes.length} samples`);
    console.log(`  while the screen is changing, 20 s: ${JSON.stringify(first)}; ${(b1 / s1 / 1024).toFixed(0)} KB/s to one viewer`);
    await tab.screenshot(shot);
    check("a screenshot of the canvas was saved", fs.statSync(shot).size > 1000, shot);
    await new Promise((r) => (typing.exitCode !== null ? r(0) : typing.once("close", r)));
    await sleep(3000);
    const b2 = bytes, t2 = Date.now();
    const second = await measure(30);
    console.log(`  with the typing over, 30 s: ${JSON.stringify(second)}; ${((bytes - b2) / ((Date.now() - t2) / 1000) / 1024).toFixed(0)} KB/s to one viewer`);
    check("an unchanging screen sends fewer frames", second.fps < first.fps, [first.fps, second.fps]);
    check("never above about 3 frames a second", first.fps <= 3.3 && second.fps <= 3.3, [first.fps, second.fps]);
    check("still one process with two viewers (this page and a counting reader)", captures().length === 1, captures());
    await reader.cancel();
    await counting;
    const snapshotsAt = ui.snapshots;
    const f0 = (await status()).frames;
    await waitFor("more frames", async () => (await status()).frames > f0 || undefined, { timeout: 60_000 }).catch(() => undefined);
    check("frames bring no snapshots", ui.snapshots === snapshotsAt, ui.snapshots - snapshotsAt);

    section("A SANDBOXED FRAME");
    // a token shows which requests really got a stream: the page's own, as a control, and then a frame's with no CSP in its way
    const attached = async (token: string) => (await status(token)).attached;
    await tab.eval(`(() => { window.__probe = new Image(); window.__probe.src = ${JSON.stringify(`${route}?v=fromthepage`)}; })()`);
    check("control: an image in the page itself gets a stream", await waitFor("the control", async () => (await attached("fromthepage")) || undefined, { timeout: 8000 }).catch(() => false));
    await tab.eval(`window.__probe.removeAttribute("src")`);
    check("control: taking its source away ends that stream", await waitFor("the control to end", async () => !(await attached("fromthepage")) || undefined, { timeout: 8000 }).catch(() => false));
    await tab.eval(`(() => { const f = document.createElement("iframe"); f.id = "probe"; f.sandbox = "allow-scripts"; f.srcdoc = ${JSON.stringify(`<img src="${base}${route}?v=sandboxedimg"><script>fetch(${JSON.stringify(`${base}${route}?v=sandboxedfetch`)}, { credentials: "include", mode: "no-cors" }).catch(() => {})</script>`)}; document.body.append(f); })()`);
    await sleep(3000);
    check("a sandboxed frame's image and fetch get nothing", !(await attached("sandboxedimg")) && !(await attached("sandboxedfetch")));
    await tab.eval(`document.getElementById("probe").remove()`);

    section("A PAN");
    const v0 = await tab.eval<string>(`document.querySelector(".canvas-space").style.transform`);
    const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y });
    await tab.send("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 8; i++) {
      await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x + i * 5, y: from.y + i * 3, button: "left", buttons: 1 });
      await sleep(16);
    }
    await tab.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: from.x + 40, y: from.y + 24, button: "left", clickCount: 1 });
    const v1 = await tab.eval<string>(`document.querySelector(".canvas-space").style.transform`);
    check("a drag on the picture pans the canvas", v0 !== v1, [v0, v1]);

    section("OFF SCREEN AND BACK");
    const att0 = (await status()).state;
    await tab.eval(`(() => { const s = document.querySelector(".canvas-space"); s.dataset.t = s.style.transform; s.style.transform = "translate(-100000px, 0px) scale(1)"; })()`);
    check("off screen, the stream is dropped", await tab.until(`!${IMG}.hasAttribute("src")`, 6000), att0);
    const goneAt = Date.now();
    const offStopped = await waitFor("the capture to stop", () => (captures().length === 0 ? true : undefined), { timeout: 15_000 }).catch(() => false);
    check("and the capture process stops by itself", offStopped, `${Date.now() - goneAt} ms after the page let go, including this check's own powershell`);
    await tab.eval(`(() => { const s = document.querySelector(".canvas-space"); s.style.transform = s.dataset.t; })()`);
    check("back on screen, the stream restarts and frames show", await tab.until(`${IMG}.hasAttribute("src") && ${IMG}.naturalWidth > 0`, 30_000));
    check("LIVE again", await tab.until(`document.querySelector('[data-window="d"] .canvas-live')`, 8000));

    section("A HIDDEN PAGE (headless Edge can't really hide a tab, so this sets the flag and sends the event a real one gets)");
    await tab.eval(`(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); })()`);
    check("hidden, the stream is dropped at once", await tab.until(`!${IMG}.hasAttribute("src")`, 2000));
    const hiddenStopped = await waitFor("the capture to stop", () => (captures().length === 0 ? true : undefined), { timeout: 15_000 }).catch(() => false);
    check("and the capture stops", hiddenStopped);
    await tab.eval(`(() => { delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); })()`);
    check("shown again, it restarts", await tab.until(`${IMG}.hasAttribute("src") && ${IMG}.naturalWidth > 0`, 30_000));

    section("PHONE-SIZED (DevTools' emulation on a desktop browser, not a phone)");
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
    await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await tab.send("Page.reload");
    await sleep(3000);
    check("the frame shows at phone size", await tab.until(`${IMG}?.naturalWidth > 0`, 40_000));
    await tab.screenshot(shot.replace(/\.png$/, "-phone.png"));
    await tab.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await tab.send("Page.reload");
    await sleep(3000);
    check("and again at desktop size", await tab.until(`${IMG}?.naturalWidth > 0`, 40_000));
    check("still one capture", captures().length === 1, captures());

    section("A CRASHED CAPTURE");
    const victim = captures()[0];
    check("there's a capture to kill", victim);
    if (victim) ps(`Stop-Process -Id ${victim.pid} -Force`);
    await sleep(500);
    const replaced = await waitFor("a new capture", () => {
      const now = captures();
      return now.length === 1 && now[0].pid !== victim?.pid ? now[0] : undefined;
    }, { timeout: 20_000 }).catch(() => undefined);
    check("a capture killed on Windows is replaced by a retry", replaced, replaced);
    const fr = (await status()).frames;
    check("and frames resume on the same stream, or the page reconnects", await waitFor("frames", async () => (await status()).frames > fr || (await tab.eval(`${IMG}.naturalWidth > 0`)) || undefined, { timeout: 30_000 }).catch(() => false));

    section("A CLOSED WINDOW");
    await tab.eval(`document.querySelector('[data-window="d"] .canvas-close').click()`);
    check("closed, the image's request is released", await tab.until(`!document.querySelector('[data-window="d"]')`, 5000));
    const closedAt = Date.now();
    check("the capture stops within a few seconds", await waitFor("no capture", () => (captures().length === 0 ? true : undefined), { timeout: 15_000 }).catch(() => false), `${Date.now() - closedAt} ms`);

    section("HQ GOING DOWN");
    await sb.anon("/api/canvas/undo", { method: "POST", headers: { cookie } });
    check("Undo brings the window back and it streams again", await tab.until(`${IMG}?.naturalWidth > 0`, 30_000));
    check("a capture is running", captures().length === 1);
    await sb.stop(hq);
    const downAt = Date.now();
    check("SIGTERM: no capture left", await waitFor("no capture", () => (captures().length === 0 ? true : undefined), { timeout: 15_000 }).catch(() => false), `${Date.now() - downAt} ms`);
    check("with HQ down, the page goes back to waiting", await tab.until(`!document.querySelector('[data-window="d"] .canvas-live')`, 15_000));

    const hq2 = await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port) });
    check("the canvas's saved file brought the window back, and the page reconnects by itself", await tab.until(`${IMG}?.naturalWidth > 0`, 60_000));
    check("a capture is running again", captures().length === 1, captures());
    process.kill(hq2.pid, "SIGKILL");
    const killedAt = Date.now();
    check("SIGKILL to HQ: no capture left, by its lease or its stdin", await waitFor("no capture", () => (captures().length === 0 ? true : undefined), { timeout: 25_000 }).catch(() => false), `${Date.now() - killedAt} ms`);

    const hq3 = await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port) });
    await tab.until(`${IMG}?.naturalWidth > 0`, 60_000);
    section("A SESSION THAT ENDS");
    check("streaming once more", captures().length === 1, captures());
    console.log("  (the VM's removal is left to whoever ran this, as is the check that it ended, via --ended)");
    if (process.argv.includes("--ended")) {
      const r = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "D:\\HQ-VMs\\scripts\\Remove-Session.ps1", "-Name", session], { encoding: "utf8", timeout: 120_000 });
      check("Remove-Session ran", r.status === 0, r.stderr?.slice(0, 300));
      const removedAt = Date.now();
      check('the page says "The session has ended."', await tab.until(`document.querySelector('[data-window="d"] .canvas-note')?.textContent === "The session has ended."`, 20_000), `${Date.now() - removedAt} ms`);
      check("no LIVE any more", !(await tab.eval(`!!document.querySelector('[data-window="d"] .canvas-live')`)));
      await tab.screenshot(shot.replace(/\.png$/, "-ended.png"));
      check("no capture left once the VM has gone", await waitFor("no capture", () => (captures().length === 0 ? true : undefined), { timeout: 15_000 }).catch(() => false));
    }
    const errors = await tab.eval<string[]>(`window.__errors ?? []`);
    check("no uncaught errors in the page", errors.length === 0, errors.slice(0, 5));
    await sb.stop(hq3);
  } catch (e) {
    check("the run itself", false, (e as Error).message);
  }
  console.log(failures ? `\nFAILED: ${failures} check(s)` : "\nALL PASSED");
  if (failures) process.exitCode = 1;
  ws?.terminate();
  relay?.kill();
  await vite?.close().catch(() => {});
  ps(`Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
  sb.disposeNow();
  await sleep(1500);
  try {
    fs.rmSync(`${WSL_TEMP}/${profile}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    console.log(`left a throwaway profile behind: ${WSL_TEMP}/${profile}`);
  }
  const left = captures();
  console.log(`capture processes left on Windows at the very end: ${left.length}`, left);
}

await main();
process.exit();
