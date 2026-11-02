// Records the real 3D orb (apps/web/src/components/Orb3D.tsx) as seamless slow loops of WebP frames for the car app.
// Needs the web dev server on 127.0.0.1:5180, and playwright-core. Usage: node orb-frames.mjs <out-dir> [state ...]
// Each web state gets LOOP frames; the last OVERLAP recorded frames are cross-faded into the first so it loops without a jump.
import { chromium } from "playwright-core";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";

const [out, ...want] = process.argv.slice(2);
const SIZE = 512, LOOP = 80, OVERLAP = 16, WARM = 200, STEP_MS = 40; // 40 ms of orb time per frame: at 10 fps, 0.4x speed
const STATES = want.length ? want : ["idle", "thinking", "speaking", "alert"];
// a page of Vite's own, so React and the orb come through its transforms; removed at the end
const ENTRY = (process.env.HQ_WEB_SRC ?? new URL("../../web/src", import.meta.url).pathname) + "/__orb-entry.tsx";
writeFileSync(ENTRY, `import { createElement } from "react"; import { createRoot } from "react-dom/client"; import { Orb3D } from "./components/Orb3D";
const w = window as any; createRoot(document.getElementById("r")!).render(createElement(Orb3D, { state: w.__state, size: w.__size })); w.__ready = true;\n`);
process.on("exit", () => rmSync(ENTRY, { force: true }));
const b = await chromium.launch({
  executablePath: homedir() + "/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell",
  args: ["--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"],
});
for (const state of STATES) {
  const p = await b.newPage({ viewport: { width: 700, height: 700 }, deviceScaleFactor: 1 });
  p.on("pageerror", (e) => console.log("pageerror", e.message)); p.on("console", (m) => m.type() === "error" && console.log("console", m.text().slice(0, 160)));
  await p.addInitScript(() => {
    // a virtual clock, advanced only by __step
    let now = 1000; let queued = [];
    performance.now = () => now;
    const realDate = Date.now.bind(Date); const start = realDate(); Date.now = () => start + now;
    window.requestAnimationFrame = (f) => (queued.push(f), queued.length);
    window.cancelAnimationFrame = () => {};
    window.__step = (ms) => { now += ms; const q = queued; queued = []; for (const f of q) f(now); };
  });
  await p.route("**/__orb.html", (r) => r.fulfill({ contentType: "text/html", body: `<!doctype html><body style="margin:0;background:transparent"><div id=r></div>
<script type=module>import RefreshRuntime from "/@react-refresh"; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>(t)=>t; window.__vite_plugin_react_preamble_installed__=true; window.__state=${JSON.stringify(state)}; window.__size=${SIZE};</script>
<script type=module src="/src/__orb-entry.tsx"></script>` }));
  await p.route("**/api/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await p.goto("http://127.0.0.1:5180/__orb.html");
  await p.waitForFunction(() => window.__ready && document.querySelector("canvas"), null, { timeout: 60000, polling: 200 });
  const frames = await p.evaluate(async ({ SIZE, LOOP, OVERLAP, WARM, STEP_MS }) => {
    const gl = document.querySelector("canvas");
    for (let i = 0; i < WARM; i++) window.__step(STEP_MS);
    const grab = () => { const c = new OffscreenCanvas(SIZE, SIZE); c.getContext("2d").drawImage(gl, 0, 0, SIZE, SIZE); return c; };
    const raw = [];
    for (let i = 0; i < LOOP + OVERLAP; i++) { window.__step(STEP_MS); raw.push(grab()); }
    const encode = async (c) => { const blob = await c.convertToBlob({ type: "image/webp", quality: 0.82 }); const a = new Uint8Array(await blob.arrayBuffer()); let s = ""; for (let i = 0; i < a.length; i += 8192) s += String.fromCharCode(...a.subarray(i, i + 8192)); return btoa(s); };
    const out = [];
    for (let i = 0; i < LOOP; i++) {
      let c = raw[i];
      if (i < OVERLAP) { // fade the frames recorded past the end in over the start
        const m = new OffscreenCanvas(SIZE, SIZE), g = m.getContext("2d");
        g.drawImage(raw[LOOP + i], 0, 0); g.globalAlpha = (i + 1) / (OVERLAP + 1); g.drawImage(raw[i], 0, 0); c = m;
      }
      out.push(await encode(c));
    }
    return out;
  }, { SIZE, LOOP, OVERLAP, WARM, STEP_MS });
  const dir = `${out}/${state}`; mkdirSync(dir, { recursive: true });
  let total = 0;
  frames.forEach((f, i) => { const buf = Buffer.from(f, "base64"); total += buf.length; writeFileSync(`${dir}/${String(i).padStart(3, "0")}.webp`, buf); });
  console.log(state, frames.length, "frames", Math.round(total / 1024), "KB");
  await p.close();
}
await b.close();
