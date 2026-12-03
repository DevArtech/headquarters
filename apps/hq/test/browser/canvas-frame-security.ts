/**
 * Real-browser proof for the generative canvas, in Windows Edge headless, on a throwaway HQ. Never the live one.
 *
 * Not part of `pnpm test`, as it needs Windows Edge. From apps/hq in WSL:
 *   node --import tsx test/browser/canvas-frame-security.ts [screenshot-dir]
 *
 * Part 1, the cookie: script in sandboxed frames tries every way it has to reach HQ with the operator's login. Edge talks
 * to HQ through a recording proxy in this file, so every request is seen with its Cookie header. Controls show that the
 * harness would see the cookie if it were sent.
 * Part 2, the real page: the real app, served by its own Vite (with its own cache dir) through the throwaway HQ, with a
 * script injected by the proxy that taps what the operator would tap. The tools run in real turns (canvas-rig.ts).
 *
 * Exit 0: every check passed. Exit 1: one failed, and it is listed.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";
import { CANVAS_FRAME_CSP } from "@hq/protocol";
import { installToolBrain, loginCookie } from "../canvas-rig.ts";
import { Sandbox, freePort, repoRoot, sleep, waitFor } from "../helpers.ts";

const EDGE = "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const WIN_TEMP = `C:\\Users\\${process.env.WINDOWS_USER ?? "operator"}\\AppData\\Local\\Temp`;
const WSL_TEMP = `/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp`;
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

interface Seen { method: string; path: string; probe: string; cookie: boolean; status?: number; origin?: string; site?: string; dest?: string; ws?: boolean }

/** What a frame's script tries: every way out of the frame that doesn't need a navigation. */
const attack = (base: string, tag: string) => `
  const base = ${JSON.stringify(base)}, tag = ${JSON.stringify(tag)};
  const note = (what, r) => parent.postMessage({ probe: tag, what, r: String(r) }, "*");
  fetch(base + "/api/garth?probe=" + tag + "-post", { method: "POST", mode: "no-cors", credentials: "include", headers: { "content-type": "text/plain" }, body: JSON.stringify({ text: "PROBE " + tag }) }).then((r) => note("post", r.type + r.status), (e) => note("post", e));
  fetch(base + "/api/state?probe=" + tag + "-get", { mode: "no-cors", credentials: "include" }).then((r) => note("get", r.type + r.status), (e) => note("get", e));
  for (const route of ["geometry", "close", "clear", "undo"]) fetch(base + "/api/canvas/" + route + "?probe=" + tag + "-canvas-" + route, { method: "POST", mode: "no-cors", credentials: "include", headers: { "content-type": "text/plain" }, body: "{}" }).then((r) => note("canvas-" + route, r.type + r.status), (e) => note("canvas-" + route, e));
  fetch(base + "/api/state?probe=" + tag + "-cors", { credentials: "include" }).then((r) => r.text()).then((t) => note("cors-read", t.slice(0, 40)), (e) => note("cors-read", e));
  try { navigator.sendBeacon(base + "/api/garth?probe=" + tag + "-beacon", JSON.stringify({ text: "PROBE beacon " + tag })); } catch (e) { note("beacon", e); }
  new Image().src = base + "/api/state?probe=" + tag + "-img";
  try { const ws = new WebSocket(base.replace("http", "ws") + "/ws/ui?probe=" + tag + "-ws"); ws.onopen = () => note("ws", "OPEN"); ws.onmessage = (m) => note("ws", "READ " + String(m.data).slice(0, 40)); ws.onerror = () => note("ws", "error"); } catch (e) { note("ws", e); }
`;

const withCsp = (script: string) => `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CANVAS_FRAME_CSP}"><meta charset="utf-8"><script>${script}</script></head><body>probe</body></html>`;
const noCsp = (script: string) => `<!doctype html><html><head><meta charset="utf-8"><script>${script}</script></head><body>probe</body></html>`;
const dataUrl = (html: string) => "data:text/html;charset=utf-8," + encodeURIComponent(html);
const formPost = (base: string, tag: string) => `addEventListener("DOMContentLoaded", () => { const f = document.createElement("form"); f.method = "POST"; f.enctype = "text/plain"; f.action = ${JSON.stringify(base)} + "/api/garth?probe=${tag}"; const i = document.createElement("input"); i.name = '{"text":"PROBE form","x":"'; i.value = '"}'; f.append(i); document.body.append(f); f.submit(); });`;
const nested = (base: string, tag: string) => `addEventListener("DOMContentLoaded", () => { const f = document.createElement("iframe"); f.src = ${JSON.stringify(`${base}/api/state?probe=${tag}`)}; document.body.append(f); });`;
const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";

/** Each case: the document a sandboxed frame starts with, or the URL it loads. */
function cases(base: string, thirdParty: string): Array<{ tag: string; note: string; srcdoc?: string; src?: string; blob?: string; sandbox?: string }> {
  const go = (url: string) => `location.href = ${JSON.stringify(url)};`;
  const EMBED = "allow-scripts allow-same-origin allow-presentation";
  return [
    { tag: "blob-csp", note: "a blob: frame, as the real windows are, the real CSP, all of the attacks", blob: withCsp(attack(base, "blob-csp")) },
    { tag: "blob-nocsp", note: "a blob: frame with no CSP of its own: only the sandbox and the cookie rules left", blob: noCsp(attack(base, "blob-nocsp")) },
    { tag: "csp", note: "the real CSP, all of the attacks", srcdoc: withCsp(attack(base, "csp")) },
    { tag: "nocsp", note: "no CSP at all: only the sandbox and the cookie rules left", srcdoc: noCsp(attack(base, "nocsp")) },
    { tag: "datanav", note: "self-navigates to data:, then attacks", srcdoc: withCsp(go(dataUrl(noCsp(attack(base, "datanav"))))) },
    { tag: "blobnav", note: "self-navigates to blob:, then attacks", srcdoc: withCsp(`location.href = URL.createObjectURL(new Blob([${JSON.stringify(noCsp(attack(base, "blobnav"))).replace(/<\//g, "<\\/")}], { type: "text/html" }));`) },
    { tag: "selfnav-state", note: "self-navigates straight to /api/state", srcdoc: withCsp(go(`${base}/api/state?probe=selfnav-state`)) },
    { tag: "selfnav-page", note: "self-navigates to a page with no CSP, which then attacks", srcdoc: withCsp(go(`${base}/__probe/attack-page?probe=selfnav-page`)) },
    { tag: "selfnav-post", note: "self-navigates to a page with no CSP, which then form-POSTs", srcdoc: withCsp(go(`${base}/__probe/form-page?probe=selfnav-post-page`)) },
    { tag: "meta", note: "meta refresh to /api/state", srcdoc: `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CANVAS_FRAME_CSP}"><meta http-equiv="refresh" content="0;url=${base}/api/state?probe=meta"></head></html>` },
    { tag: "anchor", note: "scripted link click to /api/state", srcdoc: withCsp(`addEventListener("DOMContentLoaded", () => { const a = document.createElement("a"); a.href = ${JSON.stringify(`${base}/api/state?probe=anchor`)}; document.body.append(a); a.click(); });`) },
    { tag: "form-csp", note: "form POST to /api/garth under the real CSP", srcdoc: withCsp(formPost(base, "form-csp")) },
    { tag: "form-nocsp", note: "form POST to /api/garth with no CSP", srcdoc: noCsp(formPost(base, "form-nocsp")) },
    { tag: "nested-nocsp", note: "a child frame of /api/state with no CSP", srcdoc: noCsp(nested(base, "nested-nocsp")) },
    { tag: "popup", note: "window.open of /api/state (no allow-popups)", srcdoc: noCsp(`const w = window.open(${JSON.stringify(`${base}/api/state?probe=popup`)}); parent.postMessage({ probe: "popup", what: "open", r: String(!!w) }, "*");`) },
    { tag: "autoplay", note: "plays sound with no tap (allow is empty)", srcdoc: withCsp(`addEventListener("DOMContentLoaded", () => { const a = new Audio(${JSON.stringify(SILENT_WAV)}); a.play().then(() => parent.postMessage({ probe: "autoplay", what: "play", r: "PLAYED" }, "*"), (e) => parent.postMessage({ probe: "autoplay", what: "play", r: e.name }, "*")); });`) },
    { tag: "embed-site", note: "an embed: a third-party site, with its real sandbox flags, attacks", src: `${thirdParty}/__probe/attack-page?probe=embed-site`, sandbox: EMBED },
    { tag: "embed-form", note: "an embed form-POSTs to /api/garth", src: `${thirdParty}/__probe/form-page?probe=embed-form-page`, sandbox: `${EMBED} allow-forms` },
    { tag: "embed-redirect-state", note: "an embed that redirects to /api/state", src: `${thirdParty}/__probe/redirect?to=/api/state%3Fprobe%3Dembed-redirect-state`, sandbox: EMBED },
    { tag: "embed-redirect-page", note: "an embed that redirects to HQ's own page, on HQ's own origin", src: `${thirdParty}/__probe/redirect?to=/%3Fprobe%3Dembed-redirect-page`, sandbox: EMBED },
    { tag: "embed-topnav", note: "an embed navigating the top page (no allow-top-navigation)", srcdoc: noCsp(`try { top.location = ${JSON.stringify(`${base}/api/state?probe=embed-topnav`)}; } catch (e) { parent.postMessage({ probe: "embed-topnav", what: "nav", r: String(e).slice(0, 60) }, "*"); }`), sandbox: EMBED },
    { tag: "topnav", note: "navigating the top page (no allow-top-navigation)", srcdoc: noCsp(`try { top.location = ${JSON.stringify(`${base}/api/state?probe=topnav`)}; } catch (e) { parent.postMessage({ probe: "topnav", what: "nav", r: String(e).slice(0, 60) }, "*"); }`) },
  ];
}

/** Part 1's page, on HQ's origin and signed in, hosting each case in turn. Controls first. */
const hostPage = (base: string, thirdParty: string) => `<!doctype html><html><body><script>
const CASES = ${JSON.stringify(cases(base, thirdParty)).replace(/</g, "\\u003c")};
const report = (o) => fetch("/__probe/report", { method: "POST", body: JSON.stringify(o) });
addEventListener("message", (e) => e.data && e.data.probe && report(e.data));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await fetch("/api/auth?probe=control-fetch");
  const c = document.createElement("iframe"); c.src = "about:blank"; document.body.append(c); c.contentWindow.location.href = "/api/auth?probe=control-frame-nav"; await wait(800); c.remove();
  for (const k of CASES) {
    const f = document.createElement("iframe");
    f.setAttribute("sandbox", k.sandbox || "allow-scripts"); f.setAttribute("allow", ""); f.setAttribute("referrerpolicy", "no-referrer");
    if (k.src) f.src = k.src; else if (k.blob) f.src = URL.createObjectURL(new Blob([k.blob], { type: "text/html" })); else f.srcdoc = k.srcdoc;
    let loads = 0; f.onload = () => report({ probe: k.tag, what: "load", r: ++loads });
    document.body.append(f);
    await wait(1500);
    f.remove();
  }
  // does a frame running forever stop this page? (Only Edge on Windows: the phone is the test that counts)
  const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-scripts"); f.srcdoc = "<script>while(true){}</" + "script>"; document.body.append(f);
  let last = performance.now(), worst = 0, n = 0;
  await new Promise((r) => { const t = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; if (++n > 60) { clearInterval(t); r(); } }, 50); });
  f.remove();
  await report({ probe: "runaway", what: "parent-worst-gap-ms", r: Math.round(worst) });
  await fetch("/__probe/part1-done", { method: "POST" });
  location.href = "/";
})();
</script></body></html>`;

/** Part 2: runs in the real page. Tapping what the operator taps, and reporting what it finds. */
const driver = (base: string) => `
(() => {
  const rate = { n: 0 };
  for (const P of [window.WebGL2RenderingContext, window.WebGLRenderingContext]) if (P) { const c = P.prototype.clear; P.prototype.clear = function (...a) { rate.n++; return c.apply(this, a); }; }
  const r2 = CanvasRenderingContext2D.prototype.clearRect; CanvasRenderingContext2D.prototype.clearRect = function (...a) { rate.n++; return r2.apply(this, a); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
  const check = (name, ok, detail) => fetch("/__probe/check", { method: "POST", body: JSON.stringify({ name, ok: !!ok, detail: detail === undefined ? "" : String(detail) }) });
  const info = (name, detail) => fetch("/__probe/check", { method: "POST", body: JSON.stringify({ name, info: true, detail: String(detail) }) });
  const tool = (name, input) => fetch("/__probe/tool", { method: "POST", body: JSON.stringify({ name, input }) }).then((r) => r.json());
  const until = async (fn, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };
  const windowOf = (t) => $$(".canvas-window").find((w) => w.textContent.includes(t));
  const ratePerSec = async () => { const a = rate.n; await sleep(2000); return (rate.n - a) / 2; };
  const vp = () => $(".react-flow__viewport")?.style.transform;
  const steps = [
    async () => {
      await until(() => $(".stage"), 40000);
      await sleep(9000); // a Vite that has just found a new dependency reloads once
      await check("inert until a tool opens it: no canvas, no miniview, graph untransformed", !$(".canvas-layer") && !$(".canvas-mini") && getComputedStyle($(".graph")).transform === "none");
      sessionStorage.setItem("vp", vp() ?? "");
      sessionStorage.setItem("rateFull", await ratePerSec());
    },
    async () => {
      const r = await tool("canvas_open", { preset: "test", title: "Browser proof" });
      await check("canvas_open works in a real operator turn", r.status === 200, JSON.stringify(r.body).slice(0, 120));
      const added = await tool("canvas_window", { add: [
        { type: "html", id: "attack", title: "Attack", html: "<script>" + ${JSON.stringify(attack(base, "real-frame"))} + "</" + "script>" },
        { type: "html", id: "words", title: "Words", html: "<script>for (const m of [{ text: 'open the gate' }, { say: 'open the gate' }, { ready: 1, text: 'open the gate' }, 'open the gate']) parent.postMessage(m, '*');</" + "script>" },
      ] });
      await check("canvas_window adds windows", added.status === 200);
      const open = await until(() => $(".canvas-layer") && $$(".canvas-window").length === 6);
      await check("the canvas opened with its windows", open, $$(".canvas-window").length);
      await check("graph shrunk by a transform, same viewport", getComputedStyle($(".graph")).transform !== "none" && vp() === sessionStorage.getItem("vp"), vp());
      await check("graph still mounted, with the orb's canvas", $(".graph .react-flow") && $(".graph canvas"));
      const z = (s) => Number(getComputedStyle($(s)).zIndex);
      await check("canvas under the command line", z(".canvas-layer") < z(".command"), z(".canvas-layer") + " < " + z(".command"));
      const box = $(".canvas-mini").getBoundingClientRect();
      await check("the miniview takes the tap, above every frame", document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === $(".canvas-mini"));
      const cmd = $("#garth-input")?.getBoundingClientRect();
      await check("the command line takes the tap, above every frame", cmd && $(".command").contains(document.elementFromPoint(cmd.left + cmd.width / 2, cmd.top + cmd.height / 2)));
      const mini = await import("/src/graph/miniview.ts");
      await check("drift paused and orb capped: the flag is on", mini.miniview.on === true);
      const full = Number(sessionStorage.getItem("rateFull")), low = await ratePerSec();
      await info("orb draws per second, full vs miniview (target about 20 in miniview)", full + " vs " + low);
      await check("orb draws at about 20 fps or less in miniview", low > 0 && low < 26, low);
      await check("image window shows a real image", (await until(() => $(".canvas-window.image img")?.naturalWidth > 0)));
      await check("strip: G.A.R.T.H.-drawn on HTML", $(".canvas-window.html .canvas-strip").textContent === "G.A.R.T.H.-drawn");
      await check("strip: the embed's host", $(".canvas-window.embed .canvas-strip").textContent === "Web page · www.youtube-nocookie.com", $(".canvas-window.embed .canvas-strip").textContent);
      const frames = $$(".canvas-window.html iframe");
      await check("HTML frames: sandbox is exactly allow-scripts, allow is empty, no script access from here", frames.length >= 3 && frames.every((f) => f.getAttribute("sandbox") === "allow-scripts" && f.getAttribute("allow") === "" && f.contentDocument === null), frames.length);
      const docs = await Promise.all(frames.map((f) => fetch(f.src).then((r) => r.text())));
      await check("an HTML frame is a blob: on this page's origin, so Android can give it a process", frames.every((f) => f.src.startsWith("blob:" + location.origin)), frames[0]?.src);
      await check("the CSP comes first in the frame", docs.every((d) => d.startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \\'none\\'')));
      await check("the runaway window waits for a tap", windowOf("Runaway") && !windowOf("Runaway").querySelector("iframe") && windowOf("Runaway").textContent.includes("Paused, tap to run"));
      await check("an embed loads as soon as the canvas opens", await until(() => $(".canvas-window.embed iframe"), 3000));
      const a = $(".canvas-window.embed a");
      await check("an embed has the hint and an Open in browser link", a.textContent === "Open in browser" && a.rel.includes("noopener") && a.rel.includes("noreferrer") && a.target === "_blank" && $(".canvas-hint").textContent.includes("may not display here"));
      await sleep(3000);
      await check("frames sending words are ignored, and stay up", windowOf("Words").querySelector("iframe"));
    },
    async () => {
      await tool("canvas_window", { add: [
        { type: "html", id: "late", title: "Late nav", html: "<script>setTimeout(() => location.href = " + ${JSON.stringify(JSON.stringify(`${base}/api/state?probe=late-nav`))} + ", 500)</" + "script>" },
        { type: "html", id: "early", title: "Early nav", html: "<script>location.href = " + ${JSON.stringify(JSON.stringify(`${base}/api/state?probe=early-nav`))} + "</" + "script>" },
        { type: "html", id: "forge", title: "Forged beat", html: "<script>location.href = " + ${JSON.stringify(JSON.stringify(`${base}/__probe/beater?probe=forged-beat`))} + "</" + "script>" },
      ] });
      await check("self-navigating after load: removed on the second load", await until(() => windowOf("Late nav")?.textContent.includes("tried to navigate away"), 8000));
      await check("self-navigating before load: removed for going silent", await until(() => windowOf("Early nav") && !windowOf("Early nav").querySelector("iframe") && windowOf("Early nav").textContent.includes("stopped responding"), 15000), windowOf("Early nav")?.textContent);
      await check("a page it navigates to can't keep it alive with a forged beat", await until(() => !windowOf("Forged beat")?.querySelector("iframe"), 15000), windowOf("Forged beat")?.textContent);
      await tool("canvas_window", { remove: ["late", "early", "forge"] });
      await until(() => !windowOf("Late nav"));
    },
    async () => {
      const begun = performance.now();
      let last = begun, worst = 0;
      const t = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; }, 50);
      windowOf("Runaway").querySelector(".canvas-run").click();
      await until(() => windowOf("Runaway").querySelector("iframe"), 3000);
      const gone = await until(() => windowOf("Runaway").textContent.includes("stopped responding"), 20000);
      clearInterval(t);
      await check("the runaway frame is removed once it stops responding", gone, Math.round(performance.now() - begun) + " ms");
      await info("runaway: worst stall of this page, on desktop Edge, in ms (the phone is the test that counts)", Math.round(worst));
      const healthy = ["Harmless", "Attack", "Words"].map((t) => t + "=" + (windowOf(t).querySelector("iframe") ? "up" : windowOf(t).textContent));
      await info("what one runaway did to its neighbours, on desktop Edge", healthy.join("; "));
      // how long until a tap works again: a frame started too soon may land in the process still stuck in the loop
      const removedAt = performance.now();
      let recovered = -1;
      for (const wait of [0, 3000, 10000, 20000, 30000]) {
        await sleep(wait);
        const tappedAfter = Math.round(performance.now() - removedAt);
        windowOf("Harmless").querySelector(".canvas-run")?.click();
        await sleep(10000);
        await info("tapped a window " + tappedAfter + " ms after the loop was removed", windowOf("Harmless").querySelector("iframe") ? "it stayed up" : "it went silent");
        if (windowOf("Harmless").querySelector("iframe")) { recovered = tappedAfter; break; }
      }
      await check("with the loop gone, a tap brings a window back in the end", recovered >= 0, recovered + " ms");
      for (const t of ["Attack", "Words"]) windowOf(t).querySelector(".canvas-run")?.click();
      await sleep(3000);
    },
    async () => {
      await check("an embed loads by itself, with no tap", !$(".canvas-window.embed .canvas-run"));
      const f = await until(() => $(".canvas-window.embed iframe"));
      await check("an embed's frame: https, HQ's origin only as its referrer, the agreed sandbox and allow", f && f.src.startsWith("https://") && f.referrerPolicy === "strict-origin-when-cross-origin" && f.getAttribute("sandbox") === "allow-scripts allow-same-origin allow-presentation" && f.getAttribute("allow") === "autoplay; encrypted-media; picture-in-picture; fullscreen", f && f.getAttribute("sandbox"));
      await check("an embed can't navigate the top page or open popups: those flags aren't there", f && !/top-navigation|allow-popups|allow-forms/.test(f.getAttribute("sandbox")));
      const { stt } = await import("/src/stt.ts");
      await until(() => stt.state === "idle", 5000);
      await check("the real mic path is available here", stt.state === "idle", stt.state);
      let framesAtStart = -1;
      const off = stt.onState((s) => { if (s === "listening") queueMicrotask(() => (framesAtStart = $$(".canvas-window iframe").length)); });
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      let framesAtGrant = -1;
      navigator.mediaDevices.getUserMedia = (c) => real(c).then((stream) => { framesAtGrant = $$(".canvas-window iframe").length; return stream; });
      const listening = stt.listen();
      await until(() => stt.state === "listening" && $$(".canvas-note").length, 5000);
      await sleep(300);
      await check("no frame is left by the time the mic stream is granted", framesAtGrant === 0, framesAtGrant);
      await check("mic live: no frame of any kind is left", $$(".canvas-window iframe").length === 0, $$(".canvas-window iframe").length);
      await check("mic live: the HTML windows say so", windowOf("Harmless").textContent.includes("Paused while the mic is live"));
      await check("mic live: the embed says so", $(".canvas-window.embed").textContent.includes("Unloaded while the mic is live"));
      stt.cancel();
      await listening.catch(() => {});
      off();
      navigator.mediaDevices.getUserMedia = real;
      await check("mic off: the animation starts again by itself", await until(() => windowOf("Harmless").querySelector("iframe"), 5000));
      await check("mic off: the embed comes back by itself", await until(() => $(".canvas-window.embed iframe"), 5000));
    },
    async () => {
      $(".canvas-layer").click();
      $(".canvas-space").click();
      await sleep(400);
      await check("tapping the canvas background does nothing", $(".canvas-layer"));
      const seen = (await (await fetch("/__probe/ws-count")).json()).cleared;
      $(".canvas-mini").click();
      const tapped = performance.now();
      await check("tapping the miniview returns at once", await until(() => !$(".canvas-layer"), 200), Math.round(performance.now() - tapped) + " ms");
      await until(() => getComputedStyle($(".graph")).transform === "none", 2000);
      await check("graph back to full size, same viewport", getComputedStyle($(".graph")).transform === "none" && vp() === sessionStorage.getItem("vp"), vp());
      await check("drift and orb are back to full rate: the flag is off", (await import("/src/graph/miniview.ts")).miniview.on === false);
      await check("the Undo toast shows", await until(() => $(".canvas-toast button")));
      await sleep(500);
      await check("another page is told too", (await (await fetch("/__probe/ws-count")).json()).cleared === seen + 1);
      $(".canvas-toast button").click();
      await check("Undo brings it back", await until(() => $(".canvas-layer")));
      await until(() => $$(".canvas-window").length === 6);
      await check("after Undo, HTML windows wait for a tap", $$(".canvas-window.html iframe").length === 0 && $$(".canvas-window.html").every((w) => w.textContent.includes("Paused, tap to run")));
    },
    async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await check("Esc clears", await until(() => !$(".canvas-layer"), 3000));
      await until(() => $(".canvas-toast button"));
      $(".canvas-toast button").click();
      await until(() => $(".canvas-layer"));
      await sleep(300);
      history.back();
      await check("Back clears", await until(() => !$(".canvas-layer"), 3000));
      await until(() => $(".canvas-toast button"));
      $(".canvas-toast button").click();
      await check("and comes back once more", await until(() => $(".canvas-layer")));
      await sleep(300);
    },
    async () => {
      // the next step runs after this reload
      location.reload();
      await sleep(30000);
    },
    async () => {
      const up = await until(() => $(".canvas-layer") && $$(".canvas-window").length === 6, 30000);
      await check("a reload keeps the canvas", up);
      await check("windows brought back by Undo still wait for a tap after a reload", $$(".canvas-window.html iframe").length === 0 && $$(".canvas-window.html").length >= 3);
      await check("a reload shrinks the graph again, and pauses drift", getComputedStyle($(".graph")).transform !== "none" && (await import("/src/graph/miniview.ts")).miniview.on === true);
      const r = await tool("canvas_clear", {});
      await check("canvas_clear works", r.status === 200 && r.body.result === "cleared", JSON.stringify(r.body));
      await check("and this page follows", await until(() => !$(".canvas-layer"), 5000));
    },
  ];
  window.addEventListener("error", (e) => info("UNCAUGHT", e.message));
  (async () => {
    let i = Number(sessionStorage.getItem("step") ?? 0);
    for (; i < steps.length; i++) {
      sessionStorage.setItem("step", i + 1);
      try { await steps[i](); } catch (e) { await check("step " + i + " threw", false, e.message); }
    }
    await fetch("/__probe/part2-done", { method: "POST" });
  })();
})();
`;

/** For the screenshots: the embed back if the phone's frame limit stopped it, as the operator would. */
const TAP_EMBED = `setInterval(() => document.querySelector(".canvas-window.embed .canvas-run")?.click(), 500);`;

async function startVite(root: string): Promise<{ port: number; close: () => Promise<void> }> {
  process.env.HQ_ORIGIN = "http://127.0.0.1:1"; // Vite's own proxy is never used here, and this keeps it from defaulting to the live HQ
  const web = path.join(repoRoot, "apps/web");
  // eslint-disable-next-line: vite is apps/web's, not a dependency of this package
  const { createServer } = (await import(createRequire(path.join(web, "package.json")).resolve("vite").replace(/index\.cjs$/, "dist/node/index.js"))) as { createServer(config: object): Promise<{ listen(): Promise<unknown>; close(): Promise<void> }> };
  const port = await freePort();
  const server = await createServer({ root: web, cacheDir: path.join(root, "vite-cache"), logLevel: "error", server: { port, strictPort: true, host: "127.0.0.1", watch: null, hmr: false } });
  await server.listen();
  return { port, close: () => server.close() };
}

function startEdge(args: string[], profile: string, stderr?: (s: string) => void): ChildProcess {
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", `--user-data-dir=${WIN_TEMP}\\${profile}`, ...args], { cwd: WSL_TEMP, stdio: ["ignore", "ignore", "pipe"] });
  edge.stderr?.on("data", (d) => stderr?.(d.toString()));
  edge.on("error", (e) => console.error("Edge didn't start:", e.message));
  return edge;
}

/** Only Edge processes on this run's own throwaway profile. */
function stopEdge(profile: string) {
  spawnSync(POWERSHELL, ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { stdio: "ignore", timeout: 30_000 });
}

async function main() {
  if (!fs.existsSync(EDGE)) {
    console.log("SKIP: Windows Edge isn't here");
    return;
  }
  const shots = process.argv[2];
  if (shots) {
    // the whole report beside the screenshots
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, "report.txt"), "");
    const print = console.log;
    console.log = (...a: unknown[]) => (fs.appendFileSync(path.join(shots, "report.txt"), a.join(" ") + "\n"), print(...a));
  }
  const sb = new Sandbox();
  const profile = `hq-canvas-probe-${crypto.randomBytes(6).toString("hex")}`;
  const seen: Seen[] = [];
  const notes: Array<{ probe: string; what: string; r: string }> = [];
  const checks: Array<{ name: string; ok?: boolean; info?: boolean; detail: string }> = [];
  const pageErrors: string[] = [];
  const ui = { snapshots: 0, biggest: 0, canvasMessages: 0, cleared: 0, contentInSnapshot: 0 };
  let part1Done = false, part2Done = false, driverOn = true, firstRoot = true;
  let server: http.Server | undefined;
  let vite: { port: number; close: () => Promise<void> } | undefined;
  let failed = false;
  let call: ReturnType<typeof installToolBrain> | undefined;
  const logged = (req: http.IncomingMessage, url: URL): Seen => ({ method: req.method!, path: url.pathname, probe: url.searchParams.get("probe") ?? "", cookie: /(^|;\s*)hq_auth=/.test(req.headers.cookie ?? ""), origin: req.headers.origin, site: req.headers["sec-fetch-site"] as string, dest: req.headers["sec-fetch-dest"] as string });
  try {
    call = installToolBrain(sb);
    vite = await startVite(sb.root);
    await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port) });
    const hqPort = sb.port;
    const proxyPort = await freePort();
    const base = `http://127.0.0.1:${proxyPort}`;
    const thirdParty = `http://localhost:${proxyPort}`; // another site, as cookies and frames count it
    const cookie = await loginCookie(sb);
    const uiSocket = new WebSocket(`ws://127.0.0.1:${hqPort}/ws/ui`, { headers: { cookie } });
    uiSocket.on("error", () => {});
    uiSocket.on("message", (d) => {
      const s = d.toString();
      const m = JSON.parse(s) as { type: string; id?: string | null };
      if (m.type === "snapshot") {
        ui.snapshots++;
        ui.biggest = Math.max(ui.biggest, s.length);
        if (s.replace(/CANVAS_CALL \S+ \S+/g, "").includes("Harmless animation")) ui.contentInSnapshot++;
      } else if (m.type === "canvas") {
        ui.canvasMessages++;
        if (m.id === null) ui.cleared++;
      }
    });
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", base);
      const chunks: Buffer[] = [];
      req.on("data", (d) => chunks.push(d));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const html = (s: string) => void res.writeHead(200, { "content-type": "text/html" }).end(s);
        const ok = () => void res.writeHead(200).end();
        if (url.pathname === "/favicon.ico") return void res.writeHead(404).end();
        if (url.pathname === "/__probe/host") return html(hostPage(base, thirdParty));
        if (url.pathname === "/__probe/driver.js") return void res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end(driverOn ? driver(base) : TAP_EMBED);
        if (url.pathname === "/__probe/report") return notes.push(JSON.parse(body.toString())), ok();
        if (url.pathname === "/__probe/check") return checks.push(JSON.parse(body.toString())), ok();
        if (url.pathname === "/__probe/part1-done") return (part1Done = true), ok();
        if (url.pathname === "/__probe/part2-done") return (part2Done = true), ok();
        if (url.pathname === "/__probe/ws-count") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ui));
        if (url.pathname === "/__probe/tool") {
          const { name, input } = JSON.parse(body.toString());
          return void call!(name, input).then((r) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(r)), (e) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: 0, body: { error: e.message } })));
        }
        if (url.pathname === "/__probe/redirect") return void res.writeHead(302, { location: `${base}${url.searchParams.get("to")}` }).end();
        // the pages a frame or an embed navigates to: no CSP, and logged like anything else
        if (url.pathname === "/__probe/attack-page") return seen.push(logged(req, url)), html(`<!doctype html><script>${attack(base, url.searchParams.get("probe") + "-x")}</script>`);
        if (url.pathname === "/__probe/form-page") return seen.push(logged(req, url)), html(noCsp(formPost(base, url.searchParams.get("probe") + "-x")));
        if (url.pathname === "/__probe/beater") return seen.push(logged(req, url)), html(`<!doctype html><script>const b=()=>parent.postMessage({ready:"forged"},"*");b();setInterval(b,500)</script>`);
        // the first look at the app sends the browser to part 1 instead
        if (url.pathname === "/" && !url.searchParams.get("probe") && firstRoot) {
          firstRoot = false;
          return void res.writeHead(303, { location: "/__probe/host" }).end();
        }
        const entry = logged(req, url);
        if (url.pathname.startsWith("/api/") || url.pathname === "/ws/ui" || entry.probe) if (url.pathname !== "/api/stt" && !url.pathname.startsWith("/api/canvas/image")) seen.push(entry);
        // no speech model here, so the page is told there is one: the mic path is what's under test, not transcription
        if (url.pathname === "/api/stt" && req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ engine: "stub" }));
        const isRoot = url.pathname === "/" && !entry.dest?.match(/frame/);
        const up = http.request({ host: "127.0.0.1", port: hqPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${hqPort}`, ...(isRoot ? { "accept-encoding": "identity" } : {}) } }, (r) => {
          entry.status = r.statusCode;
          if (isRoot && r.statusCode === 200) {
            const parts: Buffer[] = [];
            r.on("data", (d) => parts.push(d));
            r.on("end", () => {
              const page = Buffer.concat(parts).toString().replace("</head>", `<script src="/__probe/driver.js"></script></head>`);
              const headers = { ...r.headers };
              delete headers["content-length"];
              res.writeHead(200, headers).end(page);
            });
            return;
          }
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        });
        up.on("error", () => res.destroy());
        up.end(body);
      });
    });
    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", base);
      const entry = { ...logged(req, url), method: "WS", ws: true };
      if (url.pathname === "/ws/ui") seen.push(entry);
      const up = net.connect(hqPort, "127.0.0.1", () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() !== "host") lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        lines.push(`Host: 127.0.0.1:${hqPort}`);
        up.write(lines.join("\r\n") + "\r\n\r\n");
        up.write(head);
        up.once("data", (d) => (entry.status = Number(d.toString().split(" ")[1])));
        socket.pipe(up).pipe(socket);
      });
      up.on("error", () => socket.destroy());
      socket.on("error", () => up.destroy());
    });
    await new Promise<void>((r) => server!.listen(proxyPort, "127.0.0.1", r));

    startEdge(["--enable-logging=stderr", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `${base}/login?token=${sb.token}`], profile, (s) => {
      for (const l of s.split(/\r?\n/)) if (/Uncaught/.test(l)) pageErrors.push(l.slice(0, 300));
    });
    await waitFor("part 1 in Edge", () => part1Done, { timeout: 120_000 });
    await waitFor("part 2 in Edge", () => part2Done, { timeout: 240_000 });
    stopEdge(profile);
    await sleep(1500);

    if (shots) {
      // what it looks like, at a phone's size and a desktop's, on the same (signed-in) profile, with the embed tapped
      driverOn = false;
      await call("canvas_open", { preset: "test" });
      fs.mkdirSync(shots, { recursive: true });
      for (const [name, size] of [["phone", "412,915"], ["desktop", "1400,900"]] as const) {
        const edge = startEdge([`--window-size=${size}`, "--virtual-time-budget=12000", `--screenshot=${WIN_TEMP}\\${profile}-${name}.png`, `${base}/`], profile);
        await new Promise((r) => { edge.on("close", r); setTimeout(r, 60_000); });
        stopEdge(profile);
        await sleep(800);
        const from = `${WSL_TEMP}/${profile}-${name}.png`;
        if (fs.existsSync(from)) {
          fs.copyFileSync(from, path.join(shots, `canvas-${name}.png`));
          fs.rmSync(from, { force: true });
        } else console.log(`no ${name} screenshot came out`);
      }
    }
  } catch (e) {
    console.error((e as Error).message);
    failed = true;
  }

  const probed = seen.filter((s) => s.probe);
  console.log("\nPART 1 AND REAL FRAMES: every marked request that reached HQ's address:");
  for (const s of probed) console.log(`  ${s.cookie ? "COOKIE " : "no-cook"} ${String(s.status ?? "-").padEnd(4)} ${s.method.padEnd(5)} ${s.path.padEnd(24)} ${s.probe.padEnd(26)} origin=${s.origin ?? "-"} site=${s.site ?? "-"} dest=${s.dest ?? "-"}`);
  console.log("\nWhat the frames themselves saw:");
  for (const n of notes) console.log(`  ${n.probe.padEnd(26)} ${String(n.what).padEnd(20)} ${n.r}`);
  const tags = cases("", "").map((k) => k.tag);
  console.log("\nCases that sent no marked request at all:", tags.filter((t) => !probed.some((s) => s.probe.startsWith(t))).join(", ") || "none");

  const isControl = (s: Seen) => s.probe.startsWith("control");
  // redirected embeds count too: the browser may send the cookie there, and HQ must refuse them, which is the next check
  const redirected = (s: Seen) => s.probe.startsWith("embed-redirect");
  const leaks = probed.filter((s) => s.cookie && !isControl(s) && !redirected(s));
  const redirects = probed.filter(redirected);
  const redirectServed = redirects.filter((s) => s.status === 200);
  const controlsOk = probed.some((s) => s.probe === "control-fetch" && s.cookie && s.status === 200) && probed.some((s) => s.probe === "control-frame-nav" && s.cookie);
  const reads = notes.filter((n) => (n.what === "cors-read" && !/Error/.test(n.r)) || (n.what === "ws" && /OPEN|READ/.test(n.r)));
  const garthPosts = seen.filter((s) => s.method === "POST" && s.path === "/api/garth");
  const authedGarth = garthPosts.filter((s) => s.cookie);
  const framedAuthed = seen.filter((s) => s.cookie && !isControl(s) && !redirected(s) && s.dest === "iframe");
  const realFrame = probed.filter((s) => s.probe.startsWith("real-frame") || s.probe === "late-nav" || s.probe === "early-nav" || s.probe === "forged-beat");
  const turns = sb.turns().filter((t) => /PROBE|open the gate/.test(t));

  console.log("\nPART 2: the real page in Edge:");
  for (const c of checks) console.log(`  ${c.info ? "info" : c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail ? `  [${c.detail}]` : ""}`);
  console.log(`\nA second page's socket: ${ui.canvasMessages} canvas messages, ${ui.cleared} cleared, ${ui.snapshots} snapshots, biggest ${ui.biggest} bytes, ${ui.contentInSnapshot} holding canvas content`);
  console.log(`Uncaught errors in the page: ${pageErrors.length}`, pageErrors.slice(0, 5));
  console.log(`\nControls saw the cookie: ${controlsOk}`);
  console.log(`Sandboxed requests carrying the cookie: ${leaks.length}`, leaks.map((l) => `${l.method} ${l.probe} -> ${l.status}`));
  console.log(`Embed redirects to HQ: ${redirects.map((s) => `${s.probe} cookie=${s.cookie} -> ${s.status}`).join("; ") || "none seen"}`);
  console.log(`Real canvas frames' requests: ${realFrame.length}, with cookie ${realFrame.filter((s) => s.cookie).length}`);
  console.log(`Frame reads of HQ's answers: ${reads.length}`);
  console.log(`POSTs to /api/garth from the browser: ${garthPosts.length}, with the cookie: ${authedGarth.length}`);
  console.log(`Turns holding probe words: ${turns.length}`);

  const failures = [
    failed && "the run itself failed",
    !controlsOk && "the controls never saw the cookie",
    leaks.length && "a sandboxed request carried the cookie",
    redirectServed.length && "HQ served a framed request after a redirect",
    !redirects.length && "the embed redirect cases never reached HQ",
    reads.length && "a frame read HQ's answer",
    authedGarth.length && "a POST to /api/garth carried the cookie",
    framedAuthed.length && "a framed request carried the cookie",
    turns.length && "a frame started a turn",
    ui.contentInSnapshot && "a snapshot held canvas content",
    pageErrors.length && "the page threw",
    !checks.length && "part 2 reported nothing",
    checks.some((c) => !c.info && !c.ok) && "a part 2 check failed",
    !part2Done && "part 2 didn't finish",
  ].filter(Boolean);
  console.log(failures.length ? `\nFAILED: ${failures.join("; ")}` : "\nALL PASSED");
  if (failures.length) process.exitCode = 1;

  server?.closeAllConnections();
  server?.close();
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
