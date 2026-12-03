#!/usr/bin/env tsx
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { HqToOutpost, Ops as OpSchemas, type OutpostToHq, type Outpost as OutpostInfo } from "@hq/protocol";
import { adapters } from "./harness/index.js";
import { Ops } from "./ops.js";
import { codeHash, codeManifest, codeRoot } from "./code.js";
import { startUsage } from "./usage/index.js";
import { AgentLedger, sweepSurvivors } from "./survivors.js";
import { ensureGuard } from "./pnpm-guard.js";
import { isolationEnabled } from "./worktree.js";
export { cleanEnv, which } from "./harness/proc.js";
export { codeHash, codeManifest, isWatchedPath } from "./code.js";
export { noteClaudeRateLimit, onClaudeReading } from "./usage/index.js";

type AgentEventMsg = Extract<OutpostToHq, { type: "event" }>;
/** Agent events kept while HQ is unreachable. */
const MAX_BACKLOG = 2000;
/** Events that end a task, or that HQ needs to end it (a held result): never dropped from the backlog, and re-sent if HQ may have missed them. */
const TERMINAL = new Set(["result", "error", "finishing"]);
/** How long a ping to HQ may go unanswered before the socket is treated as dead. */
const PONG_LIMIT = 30_000;
/** Retries after HQ refuses the token: 5 s, 15 s, 45 s, 135 s, then every 5 minutes. */
const AUTH_BACKOFF_START = 5_000;
const AUTH_BACKOFF_MAX = 5 * 60_000;

/** Retry delay while HQ refuses us because another live process already holds our id (409). */
const DUPLICATE_RETRY = 30_000;

export interface OutpostOptions {
  url: string; // ws://host:port/ws/outpost
  token: string;
  name?: string;
  /**
   * The HQ machine's own outpost (id "hq-local"), whether it runs inside HQ's process (HQ_EMBED_OUTPOST) or as its
   * own process next to HQ (OUTPOST_LOCAL=1). HQ hangs its work off the hub and never deploys to it.
   */
  embedded?: boolean;
  idFile?: string; // where to persist this outpost's stable id
  /** Called whenever this outpost's agents change (the standalone process reports busy to its supervisor). */
  onAgents?: (agents: ReturnType<Ops["agents"]>) => void;
}

/** Start an Outpost that dials HQ and keeps reconnecting. Returns a stop() function. */
export function startOutpost(opts: OutpostOptions) {
  const id = stableId(opts.idFile ?? path.join(os.homedir(), ".hq-outpost-id"), opts.embedded);
  const name = opts.name ?? os.hostname();
  // this process, as opposed to the id it shares with whatever ran here before: lets HQ tell a reconnect of the
  // same process (replace its stale socket) from a second live process claiming the same id (refused, 409)
  const instance = crypto.randomUUID();
  let ws: WebSocket | null = null;
  let stopped = false;
  let backoff = 1000;
  /** Retry delay after HQ refuses our token: grows faster than `backoff`, to a higher ceiling. */
  let authBackoff = AUTH_BACKOFF_START;
  /** Whether hello has gone out on the current socket: until then agent events wait in the backlog. */
  let ready = false;
  /** This outpost's agent processes, per its id: nothing else on the machine (and no test's temp $HOME) shares them. */
  const agentsDir = path.join(os.homedir(), ".hq-outpost-agents", encodeURIComponent(id));

  // Agent events that couldn't be sent (no socket, or before hello), oldest first; flushed in order after the next
  // hello. Capped: past the cap the oldest events that aren't a result or error go, counted per task.
  const backlog: AgentEventMsg[] = [];
  const dropped = new Map<string, { agentId: string; count: number }>();
  // Results and errors sent but not yet confirmed: HQ hasn't answered a ping sent after them. A half-open link
  // swallows what is written to it, so these go out again after the next hello (HQ ignores a repeat).
  const unconfirmed: Array<{ m: AgentEventMsg; at: number }> = [];
  const pings: number[] = []; // when each unanswered ping went out

  const send = (m: OutpostToHq) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
  const queue = (m: AgentEventMsg) => {
    backlog.push(m);
    if (backlog.length <= MAX_BACKLOG) return;
    const i = backlog.findIndex((x) => !TERMINAL.has(x.event.type));
    const [gone] = backlog.splice(i < 0 ? 0 : i, 1);
    const d = dropped.get(gone.taskId) ?? { agentId: gone.agentId, count: 0 };
    d.count++;
    dropped.set(gone.taskId, d);
  };
  const sendEvent = (m: AgentEventMsg) => {
    if (!ready || !ws || ws.readyState !== WebSocket.OPEN) return queue(m);
    ws.send(JSON.stringify(m));
    if (!TERMINAL.has(m.event.type)) return;
    unconfirmed.push({ m, at: Date.now() });
    if (unconfirmed.length > 200) unconfirmed.shift();
  };
  const ops = new Ops({
    outpostId: id,
    emitEvent: (taskId, agentId, event) => sendEvent({ type: "event", taskId, agentId, event }),
    agentsChanged: (agents) => {
      send({ type: "agents", agents });
      opts.onAgents?.(agents);
    },
    ledger: new AgentLedger(agentsDir),
  });
  // an agent's output comes to this process and no other: going without it would leave an orphan (see survivors.ts)
  const stopAgents = () => ops.stopAll();
  process.on("exit", stopAgents);

  // subscription usage: probed here, and only figures go to HQ. Only ever sent after hello; an older HQ ignores it.
  const usage = startUsage((report) => {
    if (ready) send({ type: "usage", ...report });
  });

  async function describe(): Promise<Omit<OutpostInfo, "status" | "lastSeen">> {
    const harnesses = await Promise.all(Object.values(adapters).map((a) => a.detect()));
    // what update_outpost needs to compare this checkout with HQ's; never holds up the hello
    const hash = await codeManifest().then(codeHash, () => undefined);
    return { id, name, platform: `${os.platform()} ${os.arch()}`, hostname: os.hostname(), home: os.homedir(), harnesses, embedded: !!opts.embedded, root: codeRoot, codeHash: hash };
  }

  async function connect() {
    if (stopped) return;
    const url = new URL(opts.url);
    url.searchParams.set("token", opts.token);
    // who is calling, so HQ can say which outpost it refused (URI-encoded: header values must be plain ASCII).
    // The id is this outpost's own stable one, as in its hello. Never the token. Older HQs ignore these.
    const headers = { "X-Outpost-Name": encodeURIComponent(name), "X-Outpost-Id": encodeURIComponent(id), "X-Outpost-Instance": instance };
    const sock = (ws = new WebSocket(url, { headers }));
    ready = false;
    let refused = false; // HQ answered the upgrade with 401: our HQ_TOKEN isn't HQ's
    let duplicate = false; // HQ answered 409: another live process is connected under our id
    const log = (m: string) => console.log(`[outpost:${name}] ${m}`);

    sock.on("open", async () => {
      backoff = 1000;
      authBackoff = AUTH_BACKOFF_START;
      const outpost = await describe();
      if (ws !== sock || sock.readyState !== WebSocket.OPEN) return;
      send({ type: "hello", outpost });
      send({ type: "agents", agents: ops.agents() });
      // then what happened while HQ couldn't hear us, in order (all synchronous, so nothing new slips in between)
      for (const [taskId, d] of dropped) {
        send({ type: "event", taskId, agentId: d.agentId, event: { ts: Date.now(), type: "status", payload: `outpost dropped ${d.count} earlier event(s) while HQ was unreachable` } });
        log(`dropped ${d.count} event(s) for task ${taskId} while disconnected`);
      }
      dropped.clear();
      const flushed = backlog.splice(0);
      ready = true;
      for (const m of flushed) sendEvent(m);
      usage.connected();
      log(`connected to ${opts.url}${flushed.length ? `; sent ${flushed.length} buffered event(s)` : ""}`);
    });
    sock.on("pong", () => {
      const sentAt = pings.shift();
      if (sentAt === undefined) return;
      // HQ has read everything sent before that ping
      while (unconfirmed.length && unconfirmed[0].at <= sentAt) unconfirmed.shift();
    });
    sock.on("message", async (raw) => {
      let m;
      try {
        m = HqToOutpost.parse(JSON.parse(raw.toString()));
      } catch (e) {
        return log(`bad frame: ${(e as Error).message}`);
      }
      if (m.type !== "req") return;
      try {
        const args = OpSchemas[m.op].args.parse(m.args);
        const data = await ops.handle(m.op, args as never);
        send({ type: "res", id: m.id, ok: true, data });
      } catch (e) {
        send({ type: "res", id: m.id, ok: false, error: (e as Error).message });
      }
    });
    sock.on("close", () => {
      if (ws === sock) {
        ready = false;
        pings.length = 0;
        // results and errors HQ may never have read go out again, ahead of anything newer
        backlog.unshift(...unconfirmed.splice(0).map((u) => u.m));
      }
      if (stopped) return;
      if (duplicate) {
        // the other process keeps the id; take over only once it is gone (HQ stops hearing from it)
        log(`retrying in ${DUPLICATE_RETRY / 1000}s`);
        setTimeout(connect, DUPLICATE_RETRY);
        return;
      }
      if (refused) {
        // keep trying, so fixing HQ_TOKEN (here or on HQ) takes effect without a restart, but gently
        log(`retrying in ${Math.round(authBackoff / 1000)}s`);
        setTimeout(connect, authBackoff);
        authBackoff = Math.min(authBackoff * 3, AUTH_BACKOFF_MAX);
        return;
      }
      log(`disconnected; retrying in ${backoff}ms`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    });
    sock.on("error", (e) => {
      // ws reports a refused upgrade as "Unexpected server response: <status>"
      if (/Unexpected server response: 401\b/.test(e.message)) {
        refused = true;
        log("HQ refused this outpost's token (401): check HQ_TOKEN matches HQ's .env");
      } else if (/Unexpected server response: 409\b/.test(e.message)) {
        duplicate = true;
        log(
          `HQ refused this outpost (409): another live process is already connected as "${id}". Run only one` +
            (id === "hq-local" ? ` local outpost: either HQ's embedded one (HQ_EMBED_OUTPOST unset, e.g. \`pnpm hq\`) or the standalone one (OUTPOST_LOCAL=1, \`pnpm dev\` / \`pnpm start\`, which set HQ_EMBED_OUTPOST=0).` : " outpost per id (~/.hq-outpost-id)."),
        );
      } else log(`socket error: ${e.message}`);
    });
  }

  const hb = setInterval(() => {
    send({ type: "heartbeat", load: os.loadavg()[0] / os.cpus().length });
    // HQ answers pings on its own (any version): no answer for a while means the link is dead though still open
    if (!ws || !ready || ws.readyState !== WebSocket.OPEN) return;
    if (pings.length && Date.now() - pings[0] > PONG_LIMIT) {
      console.log(`[outpost:${name}] no answer from HQ for ${PONG_LIMIT / 1000}s; reconnecting`);
      ws.terminate();
      return;
    }
    pings.push(Date.now());
    ws.ping();
  }, 10_000);
  // what an outpost killed outright left behind goes first, so no follow-up can start on a session a survivor still holds
  if (isolationEnabled()) ensureGuard(); // the pnpm guard for task worktrees, written once per start (docs/isolation.md)
  sweepSurvivors(agentsDir)
    .then((found) => {
      for (const { rec, outcome, why } of found) {
        const line =
          outcome === "stopped" ? `stopped a surviving agent process: pid ${rec.pid} (agent ${rec.agentId}${rec.taskId ? `, task ${rec.taskId}` : ""}), left by an outpost that died without stopping it`
          : outcome === "left" ? `left pid ${rec.pid} alone (recorded for agent ${rec.agentId}): ${why}`
          : undefined;
        if (!line) continue;
        console.log(`[outpost:${name}] ${line}`);
        if (outcome === "stopped" && rec.taskId) sendEvent({ type: "event", taskId: rec.taskId, agentId: rec.agentId, event: { ts: Date.now(), type: "status", payload: line } });
      }
    })
    .catch((e) => console.warn(`[outpost:${name}] could not check for surviving agent processes: ${(e as Error).message}`))
    .finally(connect);
  return () => {
    stopped = true;
    clearInterval(hb);
    usage.stop();
    process.off("exit", stopAgents);
    ws?.close();
  };
}

function stableId(file: string, embedded?: boolean) {
  if (embedded) return "hq-local";
  try {
    return fs.readFileSync(file, "utf8").trim() || crypto.randomUUID();
  } catch {
    const id = "op_" + crypto.randomBytes(5).toString("hex");
    fs.writeFileSync(file, id);
    return id;
  }
}

// CLI entry: `pnpm outpost` / `tsx src/index.ts`
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // HQ_NO_DOTENV=1: the environment alone decides (the test suite must never pick up this machine's real settings)
  if (process.env.HQ_NO_DOTENV !== "1") for (const f of [path.resolve(here, "../../../.env"), path.resolve(here, "../.env")]) if (fs.existsSync(f)) process.loadEnvFile(f);
  // OUTPOST_LOCAL=1: the HQ machine's own outpost ("hq-local") as a process of its own next to HQ (`pnpm dev`,
  // `pnpm start`), so its agents outlive HQ restarts. It dials HQ the way HQ's embedded outpost did, from HQ's
  // own settings (HQ_PORT, HQ_HOST, HQ_TOKEN in the repo .env); HQ_URL is a remote outpost's setting and ignored.
  const local = process.env.OUTPOST_LOCAL === "1";
  // not for the agents started here: an outpost one of them starts is not hq-local, an HQ one starts embeds its own
  delete process.env.OUTPOST_LOCAL;
  delete process.env.HQ_EMBED_OUTPOST;
  let url = process.env.HQ_URL ?? "ws://127.0.0.1:4800/ws/outpost";
  let token = process.env.HQ_TOKEN ?? "dev-token";
  if (local) {
    const host = process.env.HQ_HOST;
    const selfHost = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
    url = `ws://${selfHost}:${Number(process.env.HQ_PORT ?? 4800)}/ws/outpost`;
    token = process.env.HQ_TOKEN || "dev-token"; // as HQ reads it
  }
  // Under scripts/supervise.mjs: say we're up, and report busy while agents are alive (running, starting, or
  // waiting on the operator, whose follow-up needs this process's record of them), so a code change waits.
  const supervised = typeof process.send === "function";
  let lastBusy: boolean | null = null;
  const onAgents = (agents: Array<{ status: string }>) => {
    const busy = agents.some((a) => a.status === "starting" || a.status === "running" || a.status === "waiting");
    if (supervised && busy !== lastBusy) process.send!({ type: "busy", busy, garth: false });
    lastBusy = busy;
  };
  startOutpost({ url, token, name: process.env.OUTPOST_NAME ?? (local ? `${os.hostname()} (HQ)` : undefined), embedded: local, idFile: process.env.OUTPOST_ID_FILE || undefined, onAgents });
  // without these a signal ends the process with no "exit" event, and so without stopping its agents
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => process.exit(0));
  if (supervised) {
    // our supervisor is gone (it never disconnects on purpose): a next one would start a second outpost beside this one, which HQ refuses
    process.on("disconnect", () => process.exit(0));
    process.send!({ type: "ready" });
    onAgents([]);
  }
}
