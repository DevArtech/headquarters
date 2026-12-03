/**
 * The printer's pages: the live camera, the job and the controls, each a self-contained document HQ serves
 * (printer.ts), all on the same /api/printer/* routes. G.A.R.T.H. shows each as its own canvas embed window
 * ("/printer/camera", "/printer/job", "/printer/controls"); "/printer" has all three together, for a phone or one window.
 * Everything they show goes in through textContent, never as HTML.
 */

export const PRINTER_VIEWS = ["all", "camera", "job", "controls"] as const;
export type PrinterView = (typeof PRINTER_VIEWS)[number];
/** Each view's path, for the routes and the canvas's list of HQ's own embeddable panels. */
export const PRINTER_VIEW_PATHS: Record<PrinterView, string> = { all: "/printer", camera: "/printer/camera", job: "/printer/job", controls: "/printer/controls" };

/**
 * Stop asks twice: the first tap arms it for windowMs, a second tap inside that sends it. Plain JS, as it goes into the
 * page as is; the tests run it in a VM (printer.test.ts).
 */
export const STOP_GUARD_JS = `function makeStopGuard(windowMs) {
  var armedAt = null;
  return {
    tap: function (now) {
      if (armedAt !== null && now - armedAt <= windowMs) { armedAt = null; return "confirm"; }
      armedAt = now; return "arm";
    },
    armed: function (now) { return armedAt !== null && now - armedAt <= windowMs; },
    reset: function () { armedAt = null; }
  };
}`;

// Each view has only some of the elements: $() hands back a detached stand-in for the others, so render() needn't care.
const SCRIPT = `${STOP_GUARD_JS}
var $ = function (id) { return document.getElementById(id) || document.createElement("div"); };
var has = function (id) { return !!document.getElementById(id); };
var guard = makeStopGuard(5000);
var last = null, jobKey = null, busy = false, poller = null, armTimer = null;
var cam = document.getElementById("cam");

function camOn() { if (cam && !cam.getAttribute("src")) cam.src = "/api/printer/camera.mjpeg?t=" + Date.now(); }
function camOff() { if (cam) cam.removeAttribute("src"); }
function camLive() { if (cam && cam.naturalWidth > 0) $("camwrap").classList.add("live"); }
if (cam) {
  cam.onload = camLive;
  cam.onerror = function () {
    $("camwrap").classList.remove("live"); camOff();
    if (!document.hidden) setTimeout(camOn, 5000);
  };
  setInterval(camLive, 1000); // a multipart image may never fire load, so look for its first frame
}

function mins(m) {
  if (m == null) return "—";
  m = Math.max(0, Math.round(m));
  var h = Math.floor(m / 60), r = m % 60;
  return h ? h + " h " + r + " min" : r + " min";
}
function clock(iso) {
  if (!iso) return "—";
  var d = new Date(iso), now = new Date();
  var t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return t;
  return d.toLocaleDateString([], { weekday: "short" }) + " " + t;
}
function temp(v, target) {
  if (v == null) return "—";
  return Math.round(v) + "°" + (target ? " / " + Math.round(target) + "°" : "");
}
function setText(id, v) { $(id).textContent = v; }
function pillClass(s) { return "pill " + (s.state === "RUNNING" ? "run" : s.state === "PAUSE" ? "pause" : s.state === "FAILED" || s.error ? "bad" : ""); }
function headline(s) { return s.connected || s.job ? s.summary : (s.problem ? "Offline: " + s.problem : "Connecting…"); }

function render(s) {
  last = s;
  var line = headline(s);
  setText("state", line); $("state").className = pillClass(s);
  setText("updated", s.updatedAt ? "updated " + new Date(s.updatedAt).toLocaleTimeString() : "");
  $("camnote").hidden = s.light !== "off";
  camLive();
  var j = s.job;
  $("job").hidden = !j; $("nojob").hidden = !!j;
  document.body.classList.toggle("idle", !j);
  if (!j) {
    setText("nojobtext", s.connected ? (s.state === "IDLE" ? "The printer is idle, with no job." : s.summary) : (s.problem ? "Offline: " + s.problem : "No status yet."));
    jobKey = null; $("pic").removeAttribute("src"); $("pic").hidden = true;
  } else {
    setText("jobname", j.name);
    var p = j.percent == null ? 0 : j.percent;
    $("bar").style.width = Math.max(0, Math.min(100, p)) + "%";
    setText("pct", j.percent == null ? "—" : p + "%");
    setText("elapsed", j.elapsedMin == null ? "—" : (j.elapsedSource === "estimate" ? "≈ " : "") + mins(j.elapsedMin));
    setText("remaining", j.finished ? "done" : mins(j.remainingMin));
    setText("finish", j.finished ? "finished" : s.state === "PAUSE" ? "paused" : clock(j.finishAt));
    setText("layer", j.layer != null ? j.layer + (j.totalLayers ? " / " + j.totalLayers : "") : "—");
    var key = j.name + "|" + (j.file || "");
    if (key !== jobKey && has("pic")) { jobKey = key; $("pic").hidden = false; $("pic").src = "/api/printer/job.png?job=" + encodeURIComponent(key); }
  }
  setText("nozzle", temp(s.temps.nozzle, s.temps.nozzleTarget));
  setText("bed", temp(s.temps.bed, s.temps.bedTarget));
  var f = s.filament;
  setText("filament", f ? ((f.type || "Unknown") + " · " + (f.slot === "external" ? "external spool" : "AMS slot " + f.slot)) : "none loaded");
  if (has("filsw")) { $("filsw").style.background = f && f.colour ? f.colour : "transparent"; $("filsw").hidden = !(f && f.colour); }
  setText("statetext", s.state + (s.error ? " · error " + s.error.code : ""));
  setText("jobstate", line + (s.error ? " · error " + s.error.code : ""));
  $("jobstate").className = pillClass(s);
  // the controls' one-line readout
  setText("readout", line + (j && j.percent != null && !j.finished ? " · " + j.percent + "%" : "") + (s.error ? " · error " + s.error.code : "") + (s.light ? " · light " + s.light : ""));
  $("readout").className = "readout " + pillClass(s).slice(5);
  var pr = $("pauseresume");
  pr.textContent = s.can.resume ? "Resume" : "Pause";
  pr.dataset.action = s.can.resume ? "resume" : "pause";
  pr.disabled = busy || !(s.can.pause || s.can.resume);
  $("stop").disabled = busy || !s.can.stop;
  if (!s.can.stop) disarm();
  var light = $("light");
  light.textContent = s.light === "on" ? "Light off" : "Light on";
  light.dataset.action = s.light === "on" ? "light_off" : "light_on";
  light.disabled = busy || !s.can.light;
}

function poll() {
  clearTimeout(poller);
  if (document.hidden) return;
  fetch("/api/printer/status", { cache: "no-store" })
    .then(function (r) { if (r.status === 401) throw new Error("signed out: open Headquarters and sign in"); return r.json(); })
    .then(render)
    .catch(function (e) { setText("state", "Offline: " + e.message); $("state").className = "pill bad"; setText("readout", "Offline: " + e.message); })
    .then(function () { poller = setTimeout(poll, 2500); });
}

function say(msg, bad) { var m = $("msg"); m.textContent = msg; m.className = bad ? "msg bad" : "msg"; }

function send(action) {
  busy = true; if (last) render(last);
  say("Sending " + action.replace("_", " ") + "…");
  fetch("/api/printer/control", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(action === "stop" ? { action: action, confirm: true } : { action: action }) })
    .then(function (r) { return r.json(); })
    .then(function (r) {
      var word = action.replace("_", " ");
      if (r.ok) say(r.error ? word + ": " + r.error : "Done: " + word + (r.reply && r.reply.result ? " (" + String(r.reply.result).toLowerCase() + ")" : ""));
      else say("Not done: " + (r.error || (r.reply && (r.reply.reason || r.reply.result)) || "the printer refused"), true);
    })
    .catch(function (e) { say("Not sent: " + e.message, true); })
    .then(function () { busy = false; poll(); });
}

function disarm() {
  guard.reset(); clearTimeout(armTimer);
  var b = $("stop"); b.classList.remove("armed"); b.textContent = "Stop";
}

$("pauseresume").onclick = function () { send(this.dataset.action); };
$("light").onclick = function () { send(this.dataset.action); };
$("stop").onclick = function () {
  if (guard.tap(Date.now()) === "confirm") { disarm(); send("stop"); return; }
  this.classList.add("armed"); this.textContent = "Tap again";
  say("Stop ends the print for good: tap again within 5 s to confirm.", true);
  clearTimeout(armTimer);
  armTimer = setTimeout(function () { disarm(); say(""); }, 5000);
};
$("pic").onerror = function () { this.hidden = true; };

document.addEventListener("visibilitychange", function () {
  if (document.hidden) { camOff(); clearTimeout(poller); } else { camOn(); poll(); }
});
window.addEventListener("pagehide", camOff);
camOn(); poll();
`;

const STYLE = `
:root{--bg:#03070e;--glass:rgba(6,12,22,.72);--line:rgba(99,179,237,.16);--line-strong:rgba(99,179,237,.42);--text:#dbe7f6;--muted:#6f839e;--cyan:#4fd1ff;--teal:#2ee6c5;--amber:#ffb547;--red:#ff5c7a;--mono:"JetBrains Mono",ui-monospace,"SF Mono",Menlo,monospace;--display:"Chakra Petch","JetBrains Mono",system-ui,sans-serif}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--text);font:14px var(--display)}
[hidden]{display:none!important}
.pill{font:12px var(--mono);padding:3px 9px;border-radius:999px;border:1px solid var(--line-strong);color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.pill.run{border-color:var(--teal);color:var(--teal)}.pill.pause{border-color:var(--amber);color:var(--amber)}.pill.bad{border-color:var(--red);color:var(--red)}
.card{background:var(--glass);border:1px solid var(--line);border-radius:12px;overflow:hidden}
/* camera */
#camwrap{position:relative;background:#000}
#cam{width:100%;height:100%;object-fit:contain;display:block}
#camwrap:not(.live)::before{content:"Camera starting…";position:absolute;inset:0;display:grid;place-items:center;color:var(--muted);font:12px var(--mono)}
#camnote{position:absolute;left:50%;bottom:8px;transform:translateX(-50%);margin:0;padding:4px 10px;border-radius:8px;background:rgba(3,7,14,.82);border:1px solid var(--amber);color:var(--amber);font-size:12px;white-space:nowrap;max-width:calc(100% - 16px);overflow:hidden;text-overflow:ellipsis}
/* job */
.jobtop{display:grid;grid-template-columns:auto 1fr;gap:12px;align-items:center}
#pic{width:96px;height:96px;object-fit:contain;border-radius:8px;background:#0a1220;border:1px solid var(--line)}
#jobname{font-weight:600;font-size:15px;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.prog{display:flex;align-items:center;gap:8px;margin-top:6px}
.bar{flex:1;height:8px;border-radius:4px;background:rgba(99,179,237,.12);overflow:hidden}
#bar{height:100%;width:0;background:linear-gradient(90deg,var(--cyan),var(--teal));transition:width .6s}
#pct{font:600 15px var(--mono);min-width:3.5ch;text-align:right}
#jobstate{display:inline-block;margin-top:6px}
.facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px 12px}
.facts div{display:flex;flex-direction:column;min-width:0}
.facts span{font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}
.facts b{font:600 14px var(--mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#nojob strong{display:block;color:var(--text);font-size:18px;margin-bottom:4px}
#nojob span{color:var(--muted)}
/* controls */
.controls{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
button{font:600 14px var(--display);padding:10px 6px;min-height:44px;border-radius:10px;border:1px solid var(--line-strong);background:#0d1d2e;color:var(--text);cursor:pointer;touch-action:manipulation;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
button:disabled{opacity:.35;cursor:default}
#stop{border-color:rgba(255,92,122,.5);color:var(--red)}
#stop.armed{background:var(--red);color:#12020a;border-color:var(--red)}
.msg{min-height:1.3em;margin:0;font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.msg.bad{color:var(--amber)}
.readout{font:12px var(--mono);color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.readout.run{color:var(--teal)}.readout.pause{color:var(--amber)}.readout.bad{color:var(--red)}

/* all: the combined page, for a phone or one big window */
body.all{background:radial-gradient(900px 600px at 50% 0%,rgba(79,209,255,.07),transparent 70%),var(--bg);min-height:100vh}
.all main{max-width:760px;margin:0 auto;padding:10px;display:grid;gap:10px}
.all header{display:flex;align-items:center;gap:8px}
.all h1{margin:0;font-size:12px;letter-spacing:.22em;text-transform:uppercase;font-weight:600;color:var(--cyan)}
.all #updated{margin-left:auto;font:11px var(--mono);color:var(--muted)}
.all #camwrap{aspect-ratio:16/9}
.all .jobcard{padding:12px;display:grid;gap:12px}
.all .readout{display:none}
.all .ctl{display:grid;gap:8px}

/* each piece alone fills its window: no header, no margins, no scrollbars */
body.solo{height:100vh;overflow:hidden}
.solo main{height:100vh}
.camera main{background:#000}
.camera #camwrap{height:100vh}
.camera .camcard{border:0;border-radius:0}
.idle .jf{display:none!important}
.job.idle .facts{grid-template-columns:repeat(2,auto);justify-content:center;gap:8px 48px;text-align:center}
.job .jobcard{height:100vh;border:0;border-radius:0;padding:12px 14px;display:flex;flex-direction:column;gap:12px;justify-content:center;overflow:hidden}
.job #pic{width:min(132px,26vw);height:min(132px,26vw)}
.job #jobname{font-size:17px}
.job .facts b{font-size:15px}
.job #nojob{text-align:center}
.facts .fil{grid-column:1/-1}
#filsw{display:inline-block;width:11px;height:11px;border-radius:3px;margin-right:6px;vertical-align:-1px;border:1px solid rgba(255,255,255,.35)}
.controls-view .ctl{height:100vh;padding:10px;display:flex;flex-direction:column;gap:8px}
.controls-view .controls{flex:1;min-height:0}
.controls-view button{min-height:0;height:100%;font-size:15px}
@media (max-aspect-ratio:1/1){.controls-view .controls{grid-template-columns:1fr}}
@media (max-width:300px){.controls-view button{font-size:13px;padding:6px 2px}.controls-view .ctl{padding:8px;gap:6px}}
@media (max-width:420px){.all #pic{width:64px;height:64px}.all .controls{grid-template-columns:1fr 1fr}.all #stop{grid-column:span 2;order:3}.facts{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

const CAMERA = `<section class="card camcard"><div id="camwrap"><img id="cam" alt="The printer's camera"><p id="camnote" hidden>Light is off — turn it on to see</p></div></section>`;

const JOB = `<section class="card jobcard">
  <div id="job" hidden>
    <div class="jobtop"><img id="pic" alt="The job's plate" hidden><div style="min-width:0"><div id="jobname"></div><div class="prog"><div class="bar"><div id="bar"></div></div><b id="pct">—</b></div><span id="jobstate" class="pill"></span></div></div>
  </div>
  <div id="nojob"><strong>Not printing</strong><span id="nojobtext">Connecting to the printer…</span></div>
  <div class="facts">
    <div class="jf"><span>Elapsed</span><b id="elapsed">—</b></div>
    <div class="jf"><span>Remaining</span><b id="remaining">—</b></div>
    <div class="jf"><span>Finishes</span><b id="finish">—</b></div>
    <div class="jf"><span>Layer</span><b id="layer">—</b></div>
    <div><span>Nozzle</span><b id="nozzle">—</b></div>
    <div><span>Bed</span><b id="bed">—</b></div>
    <div class="fil"><span>Filament</span><b><i id="filsw"></i><span id="filament">—</span></b></div>
  </div>
</section>`;

const CONTROLS = `<section class="ctl">
  <div id="readout" class="readout" role="status">Connecting…</div>
  <div class="controls">
    <button id="pauseresume" data-action="pause" disabled>Pause</button>
    <button id="stop" disabled>Stop</button>
    <button id="light" data-action="light_on" disabled>Light on</button>
  </div>
  <p id="msg" class="msg" role="status"></p>
</section>`;

const TITLES: Record<PrinterView, string> = { all: "Printer", camera: "Printer camera", job: "Printer job", controls: "Printer controls" };

export function printerPage(view: PrinterView = "all"): string {
  const body =
    view === "camera" ? CAMERA
    : view === "job" ? JOB
    : view === "controls" ? CONTROLS
    : `<header><h1>P2S Printer</h1><span id="state" class="pill">Connecting…</span><span id="updated"></span></header>${CAMERA}${JOB}${CONTROLS}`;
  const cls = view === "all" ? "all" : `solo ${view === "controls" ? "controls-view" : view}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><title>${TITLES[view]} · Headquarters</title><style>${STYLE}</style></head>
<body class="${cls}"><main>${body}</main><script>${SCRIPT}</script></body></html>`;
}
