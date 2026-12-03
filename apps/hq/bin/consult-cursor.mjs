#!/usr/bin/env node
/**
 * One read-only Cursor consultation (apps/hq/src/consult-runners.ts runs this).
 *
 * stdin: one JSON object {model, cwd, text}. stdout: one JSON line {ok: true, text} or {ok: false, error}.
 * The agent is local, in an empty scratch directory, with the SDK's sandbox on, no MCP servers and none of the user's or
 * project's Cursor settings. It signs in with the key `Cursor.auth.login()` stored (~/.cursor/sdk/auth.json) or CURSOR_API_KEY.
 */
import { Agent } from "@cursor/sdk";

process.on("unhandledRejection", (reason) => process.stderr.write(`[consult-cursor] unhandled rejection: ${reason?.stack ?? reason}\n`));

const done = (msg) => {
  process.stdout.write(JSON.stringify(msg) + "\n", () => process.exit(0));
};

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let agent;
try {
  const { model, cwd, text } = JSON.parse(raw);
  agent = await Agent.create({
    model: { id: model },
    local: { cwd },
    settingSources: [],
    sandboxOptions: { enabled: true },
  });
  let said = "";
  const run = await agent.send(text, {
    onDelta: ({ update: u }) => {
      if (u.type === "text-delta") said += u.text;
    },
  });
  const result = await run.wait();
  if (result.status !== "finished") done({ ok: false, error: result.error?.message ?? `Cursor run ${result.status}` });
  else done({ ok: true, text: said });
} catch (e) {
  done({ ok: false, error: String(e?.message ?? e).slice(0, 500) });
} finally {
  try {
    agent?.close?.();
  } catch {
    /* gone */
  }
}
