import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../bin/mcp-bridge.mjs");
const TOOLS = [
  { name: "fleet_status", description: "Outposts and tasks", input_schema: { type: "object" } },
  { name: "spotify_play", description: "Play music on Spotify", input_schema: { type: "object", properties: { query: { type: "string" } } } },
  { name: "cancel_schedule", description: "Cancel a schedule by id", input_schema: { type: "object" } },
  { name: "signal_send", description: "Send a Signal message", input_schema: { type: "object" } },
];

/** A stand-in Headquarters: lists TOOLS and answers any call with its name and arguments. */
async function fakeHq() {
  const calls: Array<{ name: string; body: unknown }> = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/garth/tools") return res.end(JSON.stringify(TOOLS));
      const name = decodeURIComponent(req.url!.split("/").pop()!);
      calls.push({ name, body: JSON.parse(body || "{}") });
      res.end(JSON.stringify({ result: `called ${name}` }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, calls, close: () => srv.close() };
}

async function bridge(api: string, search: boolean) {
  const p = spawn(process.execPath, [BRIDGE], { env: { ...process.env, HQ_API: api, HQ_TOKEN: "t", ...(search ? { HQ_TOOL_SEARCH: "1", HQ_CORE_TOOLS: "fleet_status" } : {}) }, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map<number, (v: any) => void>();
  readline.createInterface({ input: p.stdout! }).on("line", (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m.result);
  });
  let next = 1;
  const ask = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return { ask, stop: () => p.kill() };
}

test("with search on, the bridge lists the core tools and the two search tools, and finds and calls the rest", async () => {
  const hq = await fakeHq();
  const b = await bridge(hq.url, true);
  try {
    const listed = (await b.ask("tools/list")).tools.map((t: { name: string }) => t.name);
    assert.deepEqual(listed, ["fleet_status", "find_tools", "use_tool"]);
    const found = JSON.parse((await b.ask("tools/call", { name: "find_tools", arguments: { query: "play some music on spotify" } })).content[0].text);
    assert.equal(found[0].name, "spotify_play");
    assert.ok(found[0].input_schema.properties.query, "a match carries its full schema");
    const used = await b.ask("tools/call", { name: "use_tool", arguments: { name: "spotify_play", arguments: { query: "jazz" } } });
    assert.equal(used.content[0].text, "called spotify_play");
    assert.deepEqual(hq.calls.at(-1), { name: "spotify_play", body: { query: "jazz" } });
    const nothing = await b.ask("tools/call", { name: "find_tools", arguments: { query: "zzqx" } });
    assert.match(nothing.content[0].text, /No tool matches/);
    const loop = await b.ask("tools/call", { name: "use_tool", arguments: { name: "use_tool" } });
    assert.equal(loop.isError, true);
  } finally {
    b.stop();
    hq.close();
  }
});

test("with search off, the bridge lists every tool and no search tools", async () => {
  const hq = await fakeHq();
  const b = await bridge(hq.url, false);
  try {
    const listed = (await b.ask("tools/list")).tools.map((t: { name: string }) => t.name);
    assert.deepEqual(listed, TOOLS.map((t) => t.name));
  } finally {
    b.stop();
    hq.close();
  }
});
