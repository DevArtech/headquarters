#!/usr/bin/env node
/**
 * Cursor worker: runs one local Cursor agent through @cursor/sdk for G.A.R.T.H.'s Cursor brain.
 *
 * Headquarters spawns this process (see apps/hq/src/garth-cursor.ts) so the SDK, which runs its agent
 * in-process and can leave stray promise rejections behind, never shares a process with HQ. It speaks
 * newline-delimited JSON on stdin/stdout:
 *   → { id, op: "open", agentId?, model, cwd, mcpServers }   ← { id, result: { agentId, resumed } }
 *   → { id, op: "send", text }                               ← { event: "delta" | "tool", ... }…, then { id, result: RunResult }
 * Signs in with the key `Cursor.auth.login()` stored (~/.cursor/sdk/auth.json) or CURSOR_API_KEY.
 */
import readline from "node:readline";
import { Agent, Cursor } from "@cursor/sdk";

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

// The SDK can reject a promise nobody awaits (a shell that failed to spawn, a write to a closed exec
// stream). Log it and keep the agent alive rather than letting Node exit on it.
process.on("unhandledRejection", (reason) => process.stderr.write(`[cursor-worker] unhandled rejection: ${reason?.stack ?? reason}\n`));

let agent = null;
let lastAlive = 0;

async function handle({ id, op, ...p }) {
  switch (op) {
    case "models":
      return send({ id, result: { models: await Cursor.models.list() } });
    case "open": {
      const options = { model: { id: p.model }, local: { cwd: p.cwd }, mcpServers: p.mcpServers };
      let resumed = false;
      if (p.agentId) {
        // a stale/unknown agent id fails to resume; start fresh instead
        agent = await Agent.resume(p.agentId, options).catch(() => null);
        resumed = !!agent;
      }
      agent ??= await Agent.create(options);
      return send({ id, result: { agentId: agent.agentId, resumed } });
    }
    case "send": {
      if (!agent) throw new Error("no agent open");
      const run = await agent.send(p.text, {
        onDelta: ({ update: u }) => {
          // nested Task (sub-agent) updates arrive as tool-call-delta and stay out of G.A.R.T.H.'s voice
          if (u.type === "text-delta") send({ event: "delta", text: u.text });
          else if (u.type === "tool-call-started") send({ event: "tool", tool: u.toolCall });
          // the SDK summarising the conversation to fit its context: HQ says so, as replies pause meanwhile
          else if (u.type === "summary-started") send({ event: "compaction", phase: "start" });
          else if (u.type === "summary-completed") send({ event: "compaction", phase: "end", failed: !!u.failed });
          // tool results, thinking, sub-agents: not spoken, but they show the run is moving (HQ's stall watchdog)
          else if (Date.now() - lastAlive >= 1000) {
            lastAlive = Date.now();
            send({ event: "alive" });
          }
        },
      });
      const result = await run.wait();
      return send({ id, result: { status: result.status, error: result.error?.message } });
    }
    default:
      throw new Error(`unknown op ${op}`);
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  handle(msg).catch((e) => send({ id: msg.id, error: e?.message ?? String(e) }));
});
process.stdin.on("end", () => {
  agent?.close();
  process.exit(0);
});
