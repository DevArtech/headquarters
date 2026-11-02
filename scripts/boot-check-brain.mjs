#!/usr/bin/env node
/**
 * The brain of a boot check's throwaway HQ (scripts/supervise.mjs, --boot-check): stands in for `claude` and `codex`.
 * It has no credentials, makes no network call, runs no tool and writes no file. It speaks just enough of Claude Code's
 * stream-json for a queued turn to finish, so replaying the saved queue exercises HQ's turn handling and nothing else.
 */
import readline from "node:readline";

const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  console.log("0.0.0 (boot check stub)");
  process.exit(0);
}
// the Codex brain's JSON-RPC isn't spoken here: its turns fail at once, which HQ reports like any failed turn
if (argv[0] === "app-server") process.exit(1);

const say = (o) => console.log(JSON.stringify({ session_id: "boot-check-stub", ...o }));
const finish = () => {
  say({ type: "system", subtype: "init" });
  say({ type: "assistant", message: { content: [{ type: "text", text: "boot check stub reply" }] } });
  say({ type: "result", subtype: "success", is_error: false, result: "boot check stub reply" });
};
if (!argv.includes("--input-format")) {
  finish();
  process.exit(0);
}
// one result per line of input, until HQ closes stdin (or dies, which closes it too)
readline.createInterface({ input: process.stdin }).on("line", finish).on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
