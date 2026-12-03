import "./env-boot.js";
import { watchGate } from "./gate.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onClaudeReading, startOutpost } from "@hq/outpost";
import { startApi } from "./api.js";
import { stopAllDesktopViews } from "./desktop-view.js";
import { stopPrinter } from "./printer.js";
import { Fleet } from "./fleet.js";
import { stopAllBrains } from "./garth-cc.js";
import { configureBcl, stopBcl, syncBclSummariser } from "./bcl.js";
import { startSummaryService, type SummaryService } from "./bcl-summary.js";
import { server as localServer, stopLocalModel } from "./garth-local.js";
import { Garth } from "./garth.js";
import { Tasks } from "./tasks.js";
import { LOCAL_OUTPOST, World } from "./world.js";
import type { Task } from "@hq/protocol";
import { loadVoice, voiceConfig } from "./voice.js";
import { loadStt, sttConfig } from "./stt.js";
import { applyVoiceSettings } from "./settings.js";
import { startScheduler } from "./schedules.js";
import { UsageWakes } from "./usage-wakes.js";
import { startPush } from "./push.js";
import { startSignal } from "./signal.js";
import { startPhone } from "./phone.js";
import { startCar } from "./car.js";
import { startKaraoke } from "./karaoke.js";
import { callActive, startCalls } from "./twilio-call.js";
import { musicCallCheck } from "./music.js";
import { startLabAlerts } from "./lab-alerts.js";
import { MemoryWatch } from "./memory.js";
import { ExpertRuntime } from "./experts/runtime.js";
import { loadHqEnv } from "./env.js";
import { paperless } from "./paperless.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
// the repository's .env, then apps/hq's; HQ_NO_DOTENV=1 skips both (env.ts, shared with scripts that open HQ's state)
loadHqEnv(repoRoot);

const port = Number(process.env.HQ_PORT ?? 4800);
const token = process.env.HQ_TOKEN || "dev-token";
// With a guessable token, anyone who can reach HQ can run commands on every outpost: stay on this machine
// unless HQ_HOST says otherwise. With a real token, listen everywhere (LAN, tailnet, phones).
const weakToken = token === "dev-token" || token === "change-me";
const hostname = process.env.HQ_HOST || (weakToken ? "127.0.0.1" : undefined);
if (weakToken) {
  console.warn(
    `[hq] WARNING: HQ_TOKEN is unset or still '${token}'. ` +
      (process.env.HQ_HOST ? `HQ_HOST=${hostname} exposes HQ with a guessable token.` : "Listening on 127.0.0.1 only; other devices and outposts can't connect.") +
      " Set a long random HQ_TOKEN in .env (e.g. `openssl rand -hex 32`) to open HQ to the LAN/tailnet.",
  );
}
/** How this process reaches its own server (garth's MCP bridge, the embedded outpost). */
const selfHost = !hostname || hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname.includes(":") ? `[${hostname}]` : hostname;

/** Messages to/from scripts/supervise.mjs when running under it (IPC channel present). */
const supervisor = typeof process.send === "function";
const toSupervisor = (m: object) => supervisor && process.send!(m);

/**
 * Whether the HQ machine's outpost (hq-local) runs inside this process. `pnpm dev` and `pnpm start` set
 * HQ_EMBED_OUTPOST=0 and run it as its own supervised process (OUTPOST_LOCAL=1), so its agents survive HQ restarts.
 * Anything else (`pnpm hq`, `tsx src/index.ts`) embeds it, since nothing else would run one.
 */
const embedOutpost = process.env.HQ_EMBED_OUTPOST !== "0";
delete process.env.OUTPOST_LOCAL; // set for the sibling outpost by `pnpm dev`; nothing started from HQ is hq-local

// Set by the supervisor after it gave up on repeated crashes: boot, but run no G.A.R.T.H. turn until told (below).
// Not passed on to anything HQ starts.
const safeMode = process.env.HQ_SAFE_MODE === "1";
const crashLog = process.env.HQ_CRASH_LOG || path.join(repoRoot, "data", "crash-hq.log");
delete process.env.HQ_SAFE_MODE;
delete process.env.HQ_CRASH_LOG;

const world = new World(process.env.HQ_DATA_DIR || path.join(repoRoot, "data"), { embeddedOutpost: embedOutpost });
// the voice in the operator's settings wins over the .env defaults
applyVoiceSettings(world.settings);
// phone notifications: notify() and task failures push to subscribed browsers (before anything can notify)
startPush(world);
const fleet = new Fleet(world);
// G.A.R.T.H.'s Claude Code brain reports its limits too, on this machine's login, so they count as the local outpost's
onClaudeReading((reading) => {
  if (world.usage.ingest(LOCAL_OUTPOST, { readings: [reading] })) world.changed();
});
const tasks = new Tasks(world, fleet);
// Experts (experts/): what a task with one gets, its scoped access, and the review of what it learned
const experts = new ExpertRuntime(world, fleet, token, `http://${selfHost}:${port}`);
tasks.experts = experts;
// billion-context-lite (bcl.ts): off unless the setting is on; before any brain starts, so the first ones can use it
// (phase 3: fold summaries always come from Claude Haiku, through HQ's own loopback summary service, bcl-summary.ts)
let summaryService: SummaryService | undefined;
configureBcl(repoRoot, process.env.HQ_DATA_DIR || path.join(repoRoot, "data"), !!world.settings.bcl, !!world.settings.bclElide, !!world.settings.bclFold, () => summaryService?.targets);
startSummaryService({ infoFile: path.join(process.env.HQ_DATA_DIR || path.join(repoRoot, "data"), "bcl", "summary-service.json"), log: (l) => console.log(`[bcl] ${l}`) }).then(
  (s) => {
    summaryService = s;
    process.once("exit", () => s.close());
    syncBclSummariser();
  },
  (e) => console.warn("[bcl] summary service not started, nothing will be folded:", (e as Error).message),
);
const garth = new Garth(world, fleet, tasks, { repoRoot, hqApi: `http://${selfHost}:${port}`, hqToken: token, supervised: supervisor, safeMode });
experts.tellGarth = (channelId, text, taskId) => garth.event(channelId, text, { operator: false, taskId });
// G.A.R.T.H.'s Signal: signal-cli's daemon as HQ's child, when installed and linked (signal.ts)
startSignal(world).catch((e) => console.warn("[signal] not started:", (e as Error).message));

// G.A.R.T.H.'s phone: on the graph once paired; it dials in to /ws/phone (phone.ts)
startPhone(world, { port, hostname });

// live calls with G.A.R.T.H. over its Twilio number (twilio-call.ts): nothing happens until Twilio calls a webhook
startCalls(world, garth);

// the homelab's alerts (lab-alerts.ts): a webhook for Alertmanager, Flux and Backrest; a critical one reaches G.A.R.T.H. too
startLabAlerts(world, process.env.HQ_DATA_DIR || path.join(repoRoot, "data"), (text) => garth.event(undefined, text, { operator: false }));

// the Android Auto panel: nothing happens until car_pair, and then only over Tailscale (car.ts)
startCar(world, garth, { port });
// karaoke mode: off until G.A.R.T.H.'s karaoke tool turns it on (karaoke.ts)
startKaraoke(world, process.env.HQ_DATA_DIR || path.join(repoRoot, "data"));

// Paperless uploads not yet confirmed visible to the operator's account: kept in hq.json, resumed here (paperless.ts)
paperless.usePending({ load: () => world.paperlessPending, save: (list) => ((world.paperlessPending = list), world.saveNow()) });
paperless.resume();

// reminders and recurring work: due schedules (and ones missed while HQ was down) wake G.A.R.T.H. in their channel
startScheduler(world, (channelId, text, taskId, noCall) => garth.scheduled(channelId, text, taskId, noCall));
// work a usage limit dropped: one notification per reset, and a minute after it G.A.R.T.H. is woken to resume it (usage-wakes.ts).
// An [event], not a [scheduled] turn: it quotes the tasks' own output, so it gets no more than a task's result would
new UsageWakes(world, (channelId, text) => garth.event(channelId, text, { operator: false })).start();

// a token rotation: outposts (only) may still connect with the old token for now; fleet_status flags them
const previousToken = process.env.HQ_TOKEN_PREVIOUS?.trim() || undefined;
if (previousToken) console.warn("[hq] HQ_TOKEN_PREVIOUS is set: outposts may still connect with the old token. Remove it once fleet_status shows none usingPreviousToken.");
const server = startApi({ world, fleet, tasks, garth, port, hostname, token, previousToken, webDist: path.join(repoRoot, "apps/web/dist"), attachmentDir: path.join(process.env.HQ_DATA_DIR || path.join(repoRoot, "data"), "attachments"), experts });
server.on("listening", () => {
  // drain: we answer the supervisor's prepare_restart; ping: and its pings; safeMode: and its leave_safe_mode (all below)
  toSupervisor({ type: "ready", drain: true, ping: true, safeMode: garth.safeMode });
  reportBusy(); // turns replayed from before the restart already count
  // nothing optional in safe mode (a brain, native model code): any of it may be what kept crashing
  if (!garth.safeMode) warmUp();
});

function warmUp() {
  garth.warm().catch(() => {});
  // not the test suite or a boot check: both are throwaway copies. An emulator that stays offline reaches the phone.
  if (process.env.HQ_NO_DOTENV !== "1") watchGate({ notify: (title, body, level) => world.notify({ level, title, body }, { push: level === "warn" }) });
  // load the voice model in the background so the first spoken reply isn't delayed
  if (voiceConfig.enabled) loadVoice().catch(() => {});
  // and the speech model, so the first thing the operator says is transcribed at once
  if (sttConfig.enabled) loadStt().catch(() => {});
}

// The HQ machine is also a worksite. Embedded mode only: otherwise the standalone outpost process dials in as hq-local.
if (embedOutpost) {
  startOutpost({
    url: `ws://${selfHost}:${port}/ws/outpost`,
    token,
    name: process.env.OUTPOST_NAME ?? `${os.hostname()} (HQ)`,
    embedded: true,
  });
} else console.log("[hq] local outpost runs as its own process (HQ_EMBED_OUTPOST=0): hq-local tasks survive HQ restarts");

// ── self-modification support ──────────────────────────────────────────
// Busy = G.A.R.T.H. mid-turn or with turns queued, or, with the outpost embedded, agent runs on this machine that a
// restart would kill (running, queued, or waiting on the operator in needs_input). Tasks on other outposts,
// including a standalone hq-local, don't count: they survive a restart (reconnecting). The supervisor defers
// code-change restarts until we are idle.
const BUSY_TASK = new Set<Task["status"]>(["running", "queued", "needs_input"]);
// A task working inside this repository holds code restarts even though it would survive one: its edits arrive one at
// a time, and a tree that happens to typecheck halfway through a refactor can still crash HQ on boot (2026-11-01).
const inRepo = (cwd?: string) => !!cwd && !path.relative(repoRoot, path.resolve(cwd)).startsWith("..");
// A live call counts too: a restart would hang up on the operator mid-sentence. It's bounded by the call's maximum length.
musicCallCheck(callActive); // the music tool never wakes the phone's Jellyfin app during a call
const localWork = () => callActive() || [...world.tasks.values()].some((t) => t.outpostId === LOCAL_OUTPOST && BUSY_TASK.has(t.status) && (embedOutpost || inRepo(t.cwd)));

// Memory (memory.ts). For a restart it asks for itself, what holds it back is narrower than localWork: queued turns survive,
// and an agent working in this repo, which only holds code restarts, stops holding this one once the heap is critical.
const dataDir = process.env.HQ_DATA_DIR || path.join(repoRoot, "data");
function memoryBlockedBy(critical: boolean): string | null {
  if (callActive()) return "a live call is on";
  const agent = [...world.tasks.values()].find((t) => t.outpostId === LOCAL_OUTPOST && BUSY_TASK.has(t.status) && (embedOutpost || (!critical && inRepo(t.cwd))));
  return agent ? (embedOutpost ? "an agent is running inside Headquarters" : "an agent is working in this repository") : null;
}
const memory = new MemoryWatch({
  world,
  dataDir,
  supervised: supervisor,
  send: (m) => toSupervisor(m),
  blockedBy: memoryBlockedBy,
  midTurn: () => garth.midTurn,
  holdTurns: () => garth.holdTurns(),
  releaseTurns: () => garth.resume(),
  busyChanged: () => reportBusy(),
  drainAndExit: async () => {
    if ((await garth.drain(DRAIN_MS, () => !!memoryBlockedBy(memory.critical))) !== "drained") return;
    world.flush();
    process.exit(75);
  },
  probes: () => ({
    ...world.uiStats(),
    tasks: world.tasks.size,
    agents: world.agents.size,
    notifications: world.notifications.length,
    channels: world.channels.size,
    transcript: [...world.channels.values()].reduce((n, c) => n + c.transcript.length, 0),
    queuedTurns: garth.heldTurns,
    calls: callActive() ? 1 : 0,
  }),
});
const memoryBlocked = () => !!memoryBlockedBy(memory.critical);

let lastBusy: boolean | null = null;
let lastGarth: boolean | null = null;
function reportBusy() {
  const busy = memory.restartWanted ? garth.midTurn || memoryBlocked() : garth.busy || localWork();
  // garth: mid-turn, so the supervisor can tell G.A.R.T.H.'s edits from the operator's (boot-crash rollback)
  if (busy !== lastBusy || garth.midTurn !== lastGarth) toSupervisor({ type: "busy", busy, garth: garth.midTurn });
  lastBusy = busy;
  lastGarth = garth.midTurn;
}
world.on("change", reportBusy);
world.on("garth.busy", reportBusy);

// Restart handshake: the supervisor asks before stopping us. Hold new G.A.R.T.H. turns (they stay queued and
// saved in hq.json, replayed at boot), let a turn in flight finish (up to 2 minutes), save, and say "drained".
// If a turn is still going at that point or a local agent started, say "not_now" and carry on.
const DRAIN_MS = 2 * 60_000;
let draining = false;
async function prepareRestart() {
  if (draining) return;
  draining = true;
  const blocked = memory.restartWanted ? memoryBlocked : localWork;
  try {
    const r = blocked() ? "busy" : await garth.drain(DRAIN_MS, blocked);
    if (r === "busy") {
      garth.resume();
      lastBusy = null; // re-send our busy state: the supervisor waits on it again
      reportBusy();
      toSupervisor({ type: "not_now" });
    } else {
      world.flush();
      toSupervisor({ type: "drained" });
    }
  } finally {
    draining = false;
  }
}

// Saves are coalesced (up to ~1.5 s behind), so write anything pending before going down: the supervisor stops
// and restarts HQ with SIGTERM (SIGINT on Ctrl-C), and process.exit() paths end in "exit". The save is synchronous.
process.on("exit", () => {
  world.flush();
  stopAllDesktopViews();
  stopPrinter();
  stopAllBrains();
  stopBcl();
  stopLocalModel(); // its process group and anything else from the store; a SIGKILL to HQ reaches it through setpriv's pdeathsig
});
// First in line on purpose: kokoro-js pulls in phonemizer, whose Emscripten build adds a handler that rethrows. That
// prints 65 KB of minified source instead of the error and ends in a native abort, skipping the save above.
process.prependListener("uncaughtException", (e, origin) => {
  console.error(`[hq] fatal (${origin}):`, e);
  process.exit(1);
});
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    world.flush();
    stopAllDesktopViews();
    stopPrinter();
    stopAllBrains();
    stopBcl();
    stopLocalModel();
    process.kill(process.pid, sig); // the handler is gone now: die of the signal as before
  });
}

// Our supervisor is gone (it never disconnects on purpose). Going on would hold the port against the next one, which
// under launchd is already on its way.
if (supervisor) process.on("disconnect", () => process.exit(0));

const SAFE_MODE_TITLE = "Headquarters crashed repeatedly: safe mode";
const SAFE_MODE_LEFT_TITLE = "Headquarters left safe mode";
const SAFE_MODE_RENOTIFY_MS = 6 * 3_600_000;

world.on("garth.safe_mode_left", (reason: "operator" | "stable", held: number) => {
  const body = `${reason === "operator" ? "You sent a message" : "It has stayed up long enough"}, so ${held} held turn${held === 1 ? " was" : "s were"} released.`;
  world.say(world.lastTurnChannel, "system", `Headquarters left safe mode. ${body}`);
  world.notify({ level: "info", title: SAFE_MODE_LEFT_TITLE, body });
  toSupervisor({ type: "safe_mode_left", reason });
  warmUp();
});

/** Say so once per outage: while HQ keeps failing, the supervisor brings it back in safe mode every 30 minutes. */
function announceSafeMode() {
  const held = garth.heldTurns;
  const body = `Headquarters crashed repeatedly and is running in safe mode. Crash log: ${crashLog}. ${held} G.A.R.T.H. turn${held === 1 ? " is" : "s are"} held and saved, and new event turns wait with them. A message from you, or staying up for about a minute, releases them.`;
  console.warn(`[hq] SAFE MODE: ${body}`);
  world.say(world.lastTurnChannel, "system", body);
  const last = (title: string) => world.notifications.reduce((ts, n) => (n.title === title ? Math.max(ts, n.ts) : ts), 0);
  const told = last(SAFE_MODE_TITLE);
  if (told > last(SAFE_MODE_LEFT_TITLE) && Date.now() - told < SAFE_MODE_RENOTIFY_MS) return;
  world.notify({ level: "warn", title: SAFE_MODE_TITLE, body }, { push: true });
  world.saveNow(); // this boot may not last
}

process.on("message", (m: { type: string; output?: string; byGarth?: boolean; minutes?: number; reason?: string; notify?: boolean; crashLog?: string }) => {
  if (m.type === "ping") toSupervisor({ type: "pong" }); // from the event loop: answering is the point
  else if (m.type === "restart_accepted" || m.type === "blocking_ok" || m.type === "restart_refused") memory.onMessage(m);
  else if (m.type === "leave_safe_mode") {
    // always answered, so a supervisor that missed the operator's release still learns of it
    if (!garth.leaveSafeMode("stable")) toSupervisor({ type: "safe_mode_left", reason: "already left" });
  } else if (m.type === "prepare_restart") void prepareRestart();
  else if (m.type === "restart_pending") {
    // the supervisor never restarts a busy HQ; a code change has been waiting behind continuous work. The operator asked (2026-11-30)
    // for no warning about it: the update applies by itself once nothing runs, so this only leaves a line in the log.
    console.log(`[hq] a code change (${m.reason ?? "code changed"}) has waited ${m.minutes ?? "?"} minutes for Headquarters to go idle`);
  }
  else if (m.type === "typecheck_failed") {
    world.notify({ level: "error", title: "Code change not applied: typecheck failed", body: "Headquarters is still running the previous code." });
    if (m.byGarth) garth.event(world.lastTurnChannel, `Typecheck failed after your edits, so Headquarters did not restart and is still running the previous code. Fix these errors, then run the typecheck again:\n${m.output}`);
  }
  else if (m.type === "boot_check_failed") {
    // the code typechecks, but a throwaway copy of Headquarters crashed on it (scripts/supervise.mjs). The output stays out of the notification, which reaches the phone.
    if (m.notify) world.notify({ level: "error", title: "Code change not applied: it failed a trial boot", body: `Headquarters is still running the previous code. The trial copy ${m.reason ?? "failed"}. Crash log: ${m.crashLog ?? "data/crash-hq.log"}.` });
    if (m.byGarth) garth.event(world.lastTurnChannel, `Your edits typecheck, but a throwaway copy of Headquarters failed on them (it ${m.reason ?? "failed"}), so Headquarters did not restart and is still running the previous code. It tries again on your next edit. Fix this, or tell the operator if you can't. Its last output:\n${m.output}`);
  }
});

// a boot check's throwaway lasts seconds and must leave nothing behind
if (process.env.HQ_BOOT_CHECK !== "1") memory.start();

if (safeMode) announceSafeMode();
if (process.env.HQ_ROLLBACK) {
  const info = process.env.HQ_ROLLBACK;
  world.notify({ level: "error", title: "Reverted a change that broke Headquarters", body: info.split("\n")[0] });
  garth.event(world.lastTurnChannel, `Your last code change made Headquarters crash on startup, so it was rolled back and the previous code is running. ${info}\nInspect the saved code named above (a ref under refs/hq/broken/, or a git stash if there was no checkpoint yet), fix the problem, and reapply it.`);
} else if (process.env.HQ_RESTART_REASON) {
  // turns saved before the restart were queued again when Garth was created, so in each channel they run
  // before this report (and before anything new)
  const replayed = garth.replayed ? ` ${garth.replayed} queued G.A.R.T.H. message${garth.replayed === 1 ? "" : "s"} ${safeMode ? "held" : "resumed"}.` : "";
  world.say(world.lastTurnChannel, "system", `Headquarters restarted (${process.env.HQ_RESTART_REASON}).${replayed}`);
  if (process.env.HQ_RESTART_BY_GARTH) {
    garth.event(
      world.lastTurnChannel,
      "Headquarters restarted on your updated code and is healthy." +
        (garth.replayed ? " Messages queued for you before the restart were delivered again, just before this one." : "") +
        " Briefly confirm to the operator what changed.",
    );
  }
}
