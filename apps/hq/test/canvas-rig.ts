// A stub brain that calls G.A.R.T.H.'s tools the way a real one does: through the HTTP route with the bridge key, inside
// a real turn the operator started, so the tools' real gate applies. The test sends it a call as the operator's words.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { waitFor, type Sandbox } from "./helpers.ts";

const BRAIN = (targetFile: string, resultsFile: string) => `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
const say = (o) => console.log(JSON.stringify({ session_id: "stub-session", ...o }));
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return; // an interrupt: the stub has nothing to cancel
  const text = JSON.stringify(msg.message.content);
  const m = text.match(/CANVAS_CALL ([\\w-]+) ([A-Za-z0-9+/=]+)/);
  say({ type: "system", subtype: "init" });
  if (m) {
    const { port, key } = JSON.parse(fs.readFileSync(${JSON.stringify(targetFile)}, "utf8"));
    const call = JSON.parse(Buffer.from(m[2], "base64").toString());
    const r = await fetch("http://127.0.0.1:" + port + "/api/garth/tools/" + call.name, { method: "POST", headers: { authorization: "Bearer " + key.token, "x-hq-garth-key": key.bridge, "x-hq-channel": "general", "content-type": "application/json" }, body: JSON.stringify(call.input) });
    fs.appendFileSync(${JSON.stringify(resultsFile)}, JSON.stringify({ id: m[1], status: r.status, body: await r.json() }) + "\\n");
  }
  say({ type: "assistant", message: { content: [{ type: "text", text: "stub reply" }] } });
  say({ type: "result", subtype: "success", is_error: false, result: "stub reply" });
}).on("close", () => process.exit(0));
`;

/** Call before startHq. The returned function runs one tool call inside a real operator turn, once HQ is up. */
export function installToolBrain(sb: Sandbox) {
  const target = path.join(sb.root, "brain-target.json");
  const results = path.join(sb.root, "brain-results.jsonl");
  fs.writeFileSync(path.join(sb.bin, "claude"), BRAIN(target, results), { mode: 0o755 });
  return async (name: string, input: unknown = {}): Promise<{ status: number; body: { result?: any; error?: string } }> => {
    fs.writeFileSync(target, JSON.stringify({ port: sb.port, key: { token: sb.token, bridge: fs.readFileSync(path.join(sb.secretsDir, "garth-bridge.key"), "utf8") } }));
    const id = crypto.randomBytes(6).toString("hex");
    const b64 = Buffer.from(JSON.stringify({ name, input })).toString("base64");
    const sent = await sb.api("/api/garth", { json: { text: `CANVAS_CALL ${id} ${b64}` } });
    if (!sent.ok) throw new Error(`/api/garth answered ${sent.status}`);
    return waitFor(`the brain to call ${name}`, () => {
      if (!fs.existsSync(results)) return undefined;
      return fs.readFileSync(results, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.id === id);
    }, { timeout: 30_000 });
  };
}

/** A browser's login cookie for this sandbox's HQ, got the way a browser gets it. */
export async function loginCookie(sb: Sandbox): Promise<string> {
  const r = await sb.anon(`/login?token=${sb.token}`);
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("no login cookie");
  return cookie;
}
