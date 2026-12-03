/**
 * What Chromium really does with a canvas frame, in Windows Edge, against a bare page in this file. No HQ at all.
 *
 * Not part of `pnpm test`, as it needs Windows Edge and, for the embed part, the real YouTube. From apps/hq in WSL:
 *   node --import tsx test/browser/canvas-isolation-probe.ts freeze [screenshot-dir]
 *   node --import tsx test/browser/canvas-isolation-probe.ts youtube [screenshot-dir] [--headed]
 *   node --import tsx test/browser/canvas-isolation-probe.ts recovery [screenshot-dir]
 *
 * freeze: runs while(true) in a sandboxed srcdoc frame under the process models a phone can be in, with and without COOP on
 * the parent page, and reads whether the parent's main thread still runs. The flags only choose which of Chromium's modes
 * this desktop build uses: this shows what those modes do, and isn't a phone.
 * youtube: loads the real embed with each referrer policy and sandbox, and reports what the player was told and what it said.
 * recovery: the real app on a throwaway HQ, at a phone's size in those same modes: tap gates, the loop, and coming back from it.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";
import { CANVAS_EMBED_ALLOW, CANVAS_EMBED_SANDBOX } from "@hq/protocol";
import { installToolBrain, loginCookie } from "../canvas-rig.ts";
import { Sandbox, freePort, repoRoot, sleep, waitFor } from "../helpers.ts";

const EDGE = "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const WIN_TEMP = `C:\\Users\\${process.env.WINDOWS_USER ?? "operator"}\\AppData\\Local\\Temp`;
const WSL_TEMP = `/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp`;
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const YOUTUBE = "https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ";

class Cdp {
  private next = 1;
  private calls = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly events: Array<{ method: string; params: any; sessionId?: string }> = [];
  constructor(private ws: WebSocket) {
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.method) return void this.events.push(m);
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

/** Whichever comes first: a hung renderer never answers. */
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"TIMEOUT">((r) => setTimeout(() => r("TIMEOUT"), ms))]);

/** The YouTube frame's DevTools session. Its target says no URL when it attaches, so each frame is asked; a slow network takes a while. */
async function youtubeFrame(cdp: Cdp, ms = 25_000): Promise<string | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    for (const e of [...cdp.events].reverse()) {
      if (e.method !== "Target.attachedToTarget" || e.params.targetInfo?.type !== "iframe") continue;
      const r = await within(cdp.send("Runtime.evaluate", { expression: "location.hostname", returnByValue: true }, e.params.sessionId).catch(() => null), 1500);
      if (r && r !== "TIMEOUT" && String(r.result?.value).includes("youtube")) return e.params.sessionId as string;
    }
    if (Date.now() > end) return undefined;
    await sleep(500);
  }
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

function stopEdge(profile: string) {
  spawnSync(POWERSHELL, ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { stdio: "ignore", timeout: 30_000 });
}

async function withEdge(flags: string[], url: string, run: (cdp: Cdp, session: string) => Promise<void>, headed = false) {
  const profile = `hq-canvas-probe-${crypto.randomBytes(6).toString("hex")}`;
  spawn(EDGE, [...(headed ? ["--window-position=-2400,0"] : ["--headless=new"]), "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--remote-debugging-port=0", "--window-size=1000,800", `--user-data-dir=${WIN_TEMP}\\${profile}`, ...flags, url], { cwd: WSL_TEMP, stdio: "ignore" });
  const c = await connect(profile);
  try {
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const { sessionId } = await c.cdp.send("Target.attachToTarget", { targetId: targetInfos.find((t: { type: string }) => t.type === "page").targetId, flatten: true });
    await c.cdp.send("Runtime.enable", {}, sessionId);
    await c.cdp.send("Page.enable", {}, sessionId);
    await run(c.cdp, sessionId);
  } finally {
    c.ws.terminate();
    c.relay.kill();
    stopEdge(profile);
    await sleep(1500);
    try {
      fs.rmSync(`${WSL_TEMP}/${profile}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch {
      console.log(`left a throwaway profile behind: ${WSL_TEMP}/${profile}`);
    }
  }
}

const PAGE = `<!doctype html><title>probe</title><body style="background:#123;color:#fff"><p id=t>0</p><div id=slot></div><script>window.n=0;setInterval(()=>{window.n++;t.textContent=window.n},100)</script></body>`;

async function freeze() {
  const port = await freePort();
  const server = http.createServer((req, res) => {
    const coop = req.url?.startsWith("/coop");
    res.writeHead(200, { "content-type": "text/html", ...(coop ? { "cross-origin-opener-policy": "same-origin" } : {}) });
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const PARTIAL = ["--disable-features=SitePerProcess", "--enable-features=SiteIsolationForCrossOriginOpenerPolicy"];
  // a real host name, as an IP may not count as a site that can be isolated. It's plain http, so it's declared secure: COOP needs that
  const named = `http://hq-probe.example:${port}`;
  const NAME = [`--host-resolver-rules=MAP hq-probe.example 127.0.0.1`, `--unsafely-treat-insecure-origin-as-secure=${named}`];
  const LOOP = "<script>while(true){}<\\/script>";
  const SRCDOC = `f.srcdoc = "${LOOP}";`;
  // Chromium only isolates a sandboxed frame if its URL would be isolated anyway, and about:srcdoc isn't on any site. A blob: URL is on its creator's
  const BLOB = `f.src = URL.createObjectURL(new Blob(["${LOOP}"], { type: "text/html" }));`;
  const modes = [
    { name: "strict (desktop's default), no COOP, srcdoc", flags: [], base: `http://127.0.0.1:${port}`, path: "/plain", frame: SRCDOC },
    { name: "strict (desktop's default), no COOP, blob", flags: [], base: `http://127.0.0.1:${port}`, path: "/plain", frame: BLOB },
    { name: "partial (2+ GB Android's mode), no COOP, srcdoc", flags: [...PARTIAL, ...NAME], base: named, path: "/plain", frame: SRCDOC },
    { name: "partial, no COOP, blob", flags: [...PARTIAL, ...NAME], base: named, path: "/plain", frame: BLOB },
    { name: "partial, COOP same-origin, srcdoc", flags: [...PARTIAL, ...NAME], base: named, path: "/coop", frame: SRCDOC },
    { name: "partial, COOP same-origin, blob", flags: [...PARTIAL, ...NAME], base: named, path: "/coop", frame: BLOB },
    { name: "partial, parent's site explicitly isolated (control), srcdoc", flags: [...PARTIAL, ...NAME, `--isolate-origins=${named}`], base: named, path: "/plain", frame: SRCDOC },
    { name: "partial, parent's site explicitly isolated (control), blob", flags: [...PARTIAL, ...NAME, `--isolate-origins=${named}`], base: named, path: "/plain", frame: BLOB },
    { name: "none (under 2 GB Android's mode), COOP same-origin, blob", flags: ["--disable-site-isolation-trials", ...NAME], base: named, path: "/coop", frame: BLOB },
  ];
  for (const mode of modes) {
    await withEdge(mode.flags, `${mode.base}${mode.path}`, async (cdp, s) => {
      const read = async () => {
        const r = await within(cdp.send("Runtime.evaluate", { expression: "window.n", returnByValue: true }, s), 3000);
        return r === "TIMEOUT" ? "TIMEOUT" : (r.result.value as number);
      };
      await sleep(1500);
      await cdp.send("Page.navigate", { url: `${mode.base}${mode.path}?again` }, s);
      await sleep(1500);
      const before = await read();
      await cdp.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, s);
      await within(cdp.send("Runtime.evaluate", { expression: `(() => { const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-scripts"); ${mode.frame} slot.append(f); return 1; })()`, returnByValue: true }, s), 3000);
      await sleep(4000);
      const first = await read();
      await sleep(1500);
      const second = await read();
      const oopif = cdp.events.filter((e) => e.method === "Target.attachedToTarget" && e.params.targetInfo?.type === "iframe").length;
      const alive = typeof first === "number" && typeof second === "number" && second > first;
      console.log(`${alive ? "ALIVE " : "FROZEN"}  ${mode.name}\n        parent's counter before ${before}, then ${first}, then ${second}; out-of-process frames seen: ${oopif}`);
    });
  }
  server.close();
}

async function youtube(shots: string | undefined, headed: boolean) {
  const port = await freePort();
  const server = http.createServer((_req, res) => (res.writeHead(200, { "content-type": "text/html" }), res.end(PAGE)));
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const variants = [
    { name: "as built: sandbox, no-referrer", sandbox: CANVAS_EMBED_SANDBOX, referrer: "no-referrer" },
    { name: "sandbox, strict-origin-when-cross-origin", sandbox: CANVAS_EMBED_SANDBOX, referrer: "strict-origin-when-cross-origin" },
    { name: "sandbox, strict-origin", sandbox: CANVAS_EMBED_SANDBOX, referrer: "strict-origin" },
    { name: "no sandbox, no-referrer", referrer: "no-referrer" },
    { name: "no sandbox, strict-origin-when-cross-origin", referrer: "strict-origin-when-cross-origin" },
  ];
  await withEdge(["--autoplay-policy=no-user-gesture-required"], `http://127.0.0.1:${port}/`, async (cdp, s) => {
    await sleep(1500);
    await cdp.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, s);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 800, deviceScaleFactor: 1, mobile: false }, s);
    let i = 0;
    for (const v of variants) {
      i++;
      cdp.events.length = 0;
      await cdp.send("Runtime.evaluate", { expression: `(() => { slot.innerHTML = ""; const f = document.createElement("iframe"); f.width = 800; f.height = 450; ${v.sandbox ? `f.setAttribute("sandbox", ${JSON.stringify(v.sandbox)});` : ""} f.setAttribute("allow", ${JSON.stringify(CANVAS_EMBED_ALLOW)}); f.referrerPolicy = ${JSON.stringify(v.referrer)}; f.src = ${JSON.stringify(YOUTUBE)}; slot.append(f); return 1; })()`, returnByValue: true }, s);
      const frame = await youtubeFrame(cdp);
      console.log(`\n${v.name}`);
      if (!frame) {
        console.log("  no out-of-process frame attached");
        continue;
      }
      await sleep(8000);
      const read =async (expr: string) => (await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, frame)).result.value;
      console.log("  ", JSON.stringify(await read(`(() => { const v = document.querySelector("video"); const e = document.querySelector(".ytp-error, .ytp-error-content"); return { referrer: document.referrer, origin: location.origin, error: e && e.innerText.slice(0, 200), big: !!document.querySelector(".ytp-large-play-button"), video: v && { ready: v.readyState, err: v.error && v.error.message, src: !!v.src }, h264: MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"'), vp9: MediaSource.isTypeSupported('video/webm; codecs="vp9"'), body: document.body.innerText.slice(0, 160) }; })()`)));
      console.log("   at the player's middle:", JSON.stringify(await read(`(() => { const e = document.elementFromPoint(innerWidth / 2, innerHeight / 2); return { tag: e && e.tagName, cls: e && String(e.className).slice(0, 80), buttons: [...document.querySelectorAll("button")].filter((b) => b.offsetWidth).map((b) => b.getAttribute("aria-label") || b.className).slice(0, 6) }; })()`)));
      // a real click in the middle of the player, through the browser's own input path
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x: 408, y: 270, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 }, s);
      await sleep(9000);
      console.log("   after pressing play:", JSON.stringify(await read(`(() => { const v = document.querySelector("video"); const e = document.querySelector(".ytp-error, .ytp-error-content"); return { error: e && e.innerText.slice(0, 200), t: v && v.currentTime, ready: v && v.readyState, paused: v && v.paused, w: v && v.videoWidth, err: v && v.error && v.error.message }; })()`)));
      if (shots) fs.writeFileSync(path.join(shots, `yt-${i}${headed ? "-headed" : ""}.png`), Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" }, s)).data, "base64"));
    }
  }, headed);
  server.close();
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

/**
 * The real app on a throwaway HQ, at a phone's size, in the two modes a phone can be in. Never the live HQ.
 * Partial isolation is what a phone with 2 GB or more uses: the loop must not stop the page. No isolation is what's under
 * 2 GB, and is the freeze itself: the page must come back from it without running what froze it.
 */
async function recovery(shots: string | undefined) {
  let failures = 0;
  const check = (name: string, ok: unknown, detail?: unknown) => {
    if (!ok) failures++;
    console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
  };
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const sb = new Sandbox();
  const call = installToolBrain(sb);
  const vite = await startVite(sb.root);
  await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port) });
  const base = `http://127.0.0.1:${sb.port}`;
  const login = `${base}/login?token=${sb.token}`;
  await loginCookie(sb);

  const phoneTab = (cdp: Cdp, s: string) => {
    const evalIn = async (expr: string, ms = 4000) => {
      const r = await within(cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, s), ms);
      return r === "TIMEOUT" ? "TIMEOUT" : r.result?.value;
    };
    const until = async (expr: string, ms = 15_000) => {
      const end = Date.now() + ms;
      for (;;) {
        if ((await evalIn(`!!(${expr})`)) === true) return true;
        if (Date.now() > end) return false;
        await sleep(100);
      }
    };
    return {
      evalIn, until,
      emulate: async () => {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: 412, height: 915, deviceScaleFactor: 2, mobile: true }, s);
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 }, s);
      },
      go: (url: string) => cdp.send("Page.navigate", { url }, s),
      shot: async (name: string) => {
        if (shots) fs.writeFileSync(path.join(shots, name), Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" }, s)).data, "base64"));
      },
      tapRun: (win: string) => evalIn(`(() => { document.querySelector(${JSON.stringify(`[data-window="${win}"] .canvas-run`)}).click(); return 1; })()`),
    };
  };
  const text = (id: string) => `document.querySelector('[data-window="${id}"]').textContent`;
  const stage = `document.querySelector(".stage")`;
  const LOOP = "<p>loop</p><script>while(true){}</script>";
  const LATE = "<p>late loop</p><script>setTimeout(()=>{while(true){}},3000)</script>";
  const CALM = `<p>calm</p><script>setInterval(()=>{},500)</script>`;

  console.log("\nPARTIAL ISOLATION (a phone with 2 GB or more): the loop must not stop the page");
  await withEdge(["--disable-features=SitePerProcess", "--enable-features=SiteIsolationForCrossOriginOpenerPolicy"], login, async (cdp, s) => {
    const t = phoneTab(cdp, s);
    await t.emulate();
    await t.go(login);
    check("the real app came up", await t.until(stage, 60_000));
    await sleep(9000); // a Vite that has just found a new dependency reloads once
    await t.until(stage, 30_000);
    await call("canvas_open", { preset: "test" });
    check("the test canvas opened", await t.until(`document.querySelectorAll(".canvas-window").length === 4`));
    const ids = await t.evalIn(`[...document.querySelectorAll(".canvas-window.html")].map((w) => w.dataset.window)`) as string[];
    const runaway = await t.evalIn(`[...document.querySelectorAll(".canvas-window.html")].find((w) => w.textContent.includes("Runaway")).dataset.window`) as string;
    check("no HTML window runs without a tap", (await t.evalIn(`document.querySelectorAll("iframe").length`)) === 0, ids);
    check("and the wording says why", (await t.evalIn(`${text(runaway)}.includes("a runaway window can freeze the whole app")`)) === true);
    await t.shot("phone-waiting.png");
    await t.tapRun(runaway);
    check("the runaway frame started", await t.until(`document.querySelector('[data-window="${runaway}"] iframe')`, 3000));
    await sleep(3000);
    const a = await t.evalIn(`document.querySelector("#garth-input") ? performance.now() : -1`);
    check("the page's main thread still answers with the loop running", typeof a === "number" && a > 0, a);
    const typed = await t.evalIn(`(() => { const i = document.querySelector("#garth-input"); i.focus(); return document.activeElement === i; })()`);
    check("the command line still takes focus", typed === true, typed);
    check("the silent frame is removed by the watchdog", await t.until(`${text(runaway)}.includes("stopped responding")`, 20_000), await t.evalIn(text(runaway)));
    check("and nothing is left marked as running", await t.until(`localStorage.getItem("hq.canvas.running") === null`, 3000));
    await t.shot("phone-runaway-removed.png");

    // the real embed, in the real app, under HQ's real headers. Needs the network
    await cdp.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, s);
    await t.evalIn(`(() => { document.querySelector(".canvas-window.embed .canvas-run")?.click(); return 1; })()`);
    check("the embed's frame is there after a tap", await t.until(`document.querySelector(".canvas-window.embed iframe")`, 3000));
    const frame = await youtubeFrame(cdp);
    await sleep(8000);
    const player = frame && (await cdp.send("Runtime.evaluate", { expression: `({ referrer: document.referrer, error: document.querySelector(".ytp-error")?.innerText ?? null, body: document.body.innerText.slice(0, 80) })`, returnByValue: true }, frame)).result.value;
    check("YouTube was told HQ's origin and nothing more", player?.referrer === `${base}/`, player);
    check("and its player shows no error", player && player.error === null && !/Error 153/.test(player.body), player);
    await t.shot("phone-youtube.png");
    await call("canvas_clear");
  });

  console.log("\nNO ISOLATION (a phone under 2 GB, or if isolation doesn't take): the freeze, and getting out of it");
  const profile = `hq-canvas-probe-${crypto.randomBytes(6).toString("hex")}`;
  const launch = async () => {
    fs.rmSync(`${WSL_TEMP}/${profile}/DevToolsActivePort`, { force: true });
    spawn(EDGE, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-site-isolation-trials", "--remote-debugging-port=0", "--window-size=1000,800", `--user-data-dir=${WIN_TEMP}\\${profile}`, "about:blank"], { cwd: WSL_TEMP, stdio: "ignore" });
    const c = await connect(profile);
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const { sessionId } = await c.cdp.send("Target.attachToTarget", { targetId: targetInfos.find((x: { type: string }) => x.type === "page").targetId, flatten: true });
    await c.cdp.send("Runtime.enable", {}, sessionId);
    await c.cdp.send("Page.enable", {}, sessionId);
    return { ...c, session: sessionId };
  };
  let edge = await launch();
  try {
    const t = phoneTab(edge.cdp, edge.session);
    await t.emulate();
    await t.go(login);
    check("the real app came up", await t.until(stage, 60_000));
    await sleep(9000);
    await t.until(stage, 30_000);

    // a healthy reload isn't a freeze
    await call("canvas_open", { windows: [{ type: "html", id: "calm", title: "Calm", html: CALM, tapToRun: true }, { type: "html", id: "loop", title: "Loop", html: LOOP, tapToRun: true }, { type: "html", id: "late", title: "Late", html: LATE, tapToRun: true }, { type: "embed", id: "yt", url: "https://example.com/" }] });
    check("the canvas opened", await t.until(`document.querySelectorAll(".canvas-window").length === 4`));
    check("nothing has run yet", (await t.evalIn(`document.querySelectorAll("iframe").length`)) === 0);
    await t.tapRun("calm");
    check("a tap runs a calm window", await t.until(`document.querySelector('[data-window="calm"] iframe')`, 3000));
    check("it's on record as running, before anything has gone wrong", (await t.evalIn(`localStorage.getItem("hq.canvas.running")`) as string)?.includes("/calm/"));
    await t.go(`${base}/`);
    await sleep(2500);
    check("a healthy reload keeps the canvas", await t.until(`document.querySelectorAll(".canvas-window").length === 4`, 30_000));
    check("and isn't taken for a freeze: no window called suspect", !(await t.evalIn(`document.body.textContent.includes("last froze")`)));
    check("and runs nothing", (await t.evalIn(`document.querySelectorAll("iframe").length`)) === 0);

    // the freeze, from a loop at once
    await t.tapRun("calm");
    await t.until(`document.querySelector('[data-window="calm"] iframe')`, 3000);
    await t.tapRun("loop");
    await sleep(5000);
    check("the loop has frozen the page: this is the phone's freeze", (await t.evalIn(`1`, 3000)) === "TIMEOUT");
    const restart = async () => {
      // Force stop, then open the app: the whole browser goes at once, on the same profile, so the page never gets to say so.
      // Only closing the tab wasn't enough here: a new tab in the same browser stayed stuck in two tries of three
      edge.ws.terminate();
      edge.relay.kill();
      stopEdge(profile);
      await sleep(2500);
      edge = await launch();
      const n = phoneTab(edge.cdp, edge.session);
      await n.emulate();
      await n.go(login);
      const began = Date.now();
      const back = await n.until(stage, 60_000);
      console.log(`  info reopened: the page ${back ? "answered" : "did NOT answer"} after ${Date.now() - began} ms`);
      await sleep(2000);
      return n;
    };
    let n = await restart();
    check("the app comes back after the freeze", await n.until(`document.querySelectorAll(".canvas-window").length === 4`, 30_000));
    check("nothing is running", (await n.evalIn(`document.querySelectorAll("iframe").length`)) === 0);
    check("the window that froze it says so", (await n.evalIn(`${text("loop")}.includes("was running when the app last froze")`)) === true, await n.evalIn(text("loop")));
    check("so does the one running beside it, as nothing can tell them apart", (await n.evalIn(`${text("calm")}.includes("was running when the app last froze")`)) === true, await n.evalIn(text("calm")));
    check("one that wasn't running doesn't", (await n.evalIn(`${text("late")}.includes("last froze")`)) === false);
    await n.shot("phone-after-freeze.png");
    check("the command line works", (await n.evalIn(`(() => { const i = document.querySelector("#garth-input"); i.focus(); return document.activeElement === i; })()`)) === true);
    await n.tapRun("calm");
    check("a suspect window still runs if tapped", await n.until(`document.querySelector('[data-window="calm"] iframe')`, 3000));

    // a window that was fine for a while, then froze: a first heartbeat would have cleared the record by now
    await n.tapRun("late");
    await sleep(6000);
    check("a window that starts looping later freezes the page too", (await n.evalIn(`1`, 3000)) === "TIMEOUT");
    n = await restart();
    check("and it's caught as well", (await n.evalIn(`${text("late")}.includes("was running when the app last froze")`)) === true, await n.evalIn(text("late")));
    check("while one that's no longer on record isn't called suspect", (await n.evalIn(`${text("loop")}.includes("last froze")`)) === false);
    const closeOut = await n.evalIn(`(() => { document.querySelector(".canvas-mini").click(); return 1; })()`);
    check("the canvas can be cleared after all that", closeOut === 1 && (await n.until(`!document.querySelector(".canvas-layer")`, 3000)));
  } finally {
    edge.ws.terminate();
    edge.relay.kill();
    stopEdge(profile);
    await sleep(1500);
    try {
      fs.rmSync(`${WSL_TEMP}/${profile}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch {
      console.log(`left a throwaway profile behind: ${WSL_TEMP}/${profile}`);
    }
  }

  await vite.close().catch(() => {});
  sb.disposeNow();
  console.log(failures ? `\nFAILED: ${failures} check(s)` : "\nALL PASSED");
  if (failures) process.exitCode = 1;
}

const mode = process.argv[2];
if (!fs.existsSync(EDGE)) console.log("SKIP: Windows Edge isn't here");
else if (mode === "freeze") await freeze();
else if (mode === "recovery") await recovery(process.argv[3]);
else if (mode === "youtube") await youtube(process.argv[3]?.startsWith("--") ? undefined : process.argv[3], process.argv.includes("--headed"));
else console.log("say freeze or youtube");
process.exit();
