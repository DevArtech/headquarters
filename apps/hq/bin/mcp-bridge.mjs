#!/usr/bin/env node
/**
 * MCP stdio bridge: exposes G.A.R.T.H.'s Headquarters tools to Claude Code.
 *
 * Claude Code spawns this process (see --mcp-config in garth-cc.ts). It speaks newline-delimited
 * JSON-RPC 2.0 on stdin/stdout and forwards tool calls to HQ's HTTP API, so the tool list and
 * implementations live in one place (apps/hq/src/garth.ts). No dependencies on purpose.
 */
import fs from "node:fs";
import readline from "node:readline";

const API = process.env.HQ_API ?? "http://127.0.0.1:4800";
const TOKEN = process.env.HQ_TOKEN ?? "dev-token";
const base = { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-hq-channel": process.env.HQ_CHANNEL ?? "" };
// G.A.R.T.H.'s bridge key (apps/hq/src/secrets.ts): HQ writes a fresh one to its secrets directory at each boot and
// tells only the bridges it spawns for G.A.R.T.H. where it is. It unlocks the Spotify and Signal tools. Read on
// every request, so a restarted HQ's new key is picked up.
const KEY_FILE = process.env.HQ_GARTH_KEY_FILE ?? "";
function headers() {
  let key = "";
  try {
    if (KEY_FILE) key = fs.readFileSync(KEY_FILE, "utf8").trim();
  } catch {
    /* no key: the integration tools stay hidden */
  }
  return key ? { ...base, "x-hq-garth-key": key } : base;
}

// Tool search (HQ_TOOL_SEARCH=1): the brain sees a few core tools and two more, find_tools and use_tool, rather than every
// tool up front. For harnesses without a search of their own, and above all a local model, whose context the full list
// would crowd. Claude Code has its own deferred loading, so it gets the full list.
const SEARCH = process.env.HQ_TOOL_SEARCH === "1";
const CORE = new Set((process.env.HQ_CORE_TOOLS ?? "fleet_status,task_status,dispatch_task,show_ui,close_ui,notify_user,schedule,request_decision,set_brain,car_say").split(",").filter(Boolean));
const FIND = {
  name: "find_tools",
  description:
    "Search Headquarters' other tools by what you want to do, e.g. \"spotify play\", \"send a signal message\", \"cancel a schedule\", \"read a task's result\". Returns the best matches with their full input schemas. Then call one with use_tool. Only a few tools are listed up front: search before saying you can't do something.",
  inputSchema: { type: "object", properties: { query: { type: "string", description: "What you want to do, in a few words" }, limit: { type: "number", description: "How many matches (default 5, at most 10)" } }, required: ["query"] },
};
const USE = {
  name: "use_tool",
  description: "Call a Headquarters tool found with find_tools, by its exact name, with arguments that match its input schema.",
  inputSchema: { type: "object", properties: { name: { type: "string", description: "The tool's exact name" }, arguments: { type: "object", description: "Its arguments" } }, required: ["name"] },
};

async function allTools() {
  const r = await fetch(`${API}/api/garth/tools`, { headers: headers() });
  return r.json();
}

/** Tools ranked by the query's words in their name (worth more) and description. */
export function rankTools(tools, query, limit = 5) {
  const words = String(query).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  const scored = tools.map((t) => {
    const name = t.name.toLowerCase(), text = `${name.replace(/_/g, " ")} ${String(t.description ?? "").toLowerCase()}`;
    let score = name === String(query).trim().toLowerCase() ? 100 : 0;
    for (const w of words) {
      if (name.split("_").includes(w)) score += 6;
      else if (name.includes(w)) score += 3;
      if (text.includes(w)) score += 1;
    }
    return { t, score };
  });
  return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(10, Number(limit) || 5))).map((s) => s.t);
}

async function callTool(id, name, args) {
  try {
    const r = await fetch(`${API}/api/garth/tools/${encodeURIComponent(name)}`, { method: "POST", headers: headers(), body: JSON.stringify(args ?? {}) });
    const j = await r.json();
    if (!r.ok) return reply(id, { content: [{ type: "text", text: `error: ${j.error ?? r.statusText}` }], isError: true });
    const text = typeof j.result === "string" ? j.result : JSON.stringify(j.result, null, 1);
    return reply(id, { content: [{ type: "text", text }] });
  } catch (e) {
    return reply(id, { content: [{ type: "text", text: `error: Headquarters unreachable (${e.message})` }], isError: true });
  }
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "headquarters", version: "0.1.0" },
        instructions: "Headquarters fleet control: outposts, tasks, files and shell on any device, operator notifications and decisions.",
      });
    case "ping":
      return reply(id, {});
    case "tools/list": {
      const tools = await allTools();
      const shown = SEARCH ? tools.filter((t) => CORE.has(t.name)) : tools;
      return reply(id, { tools: [...shown.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })), ...(SEARCH ? [FIND, USE] : [])] });
    }
    case "tools/call": {
      if (SEARCH && params.name === FIND.name) {
        try {
          const found = rankTools(await allTools(), params.arguments?.query ?? "", params.arguments?.limit);
          const text = found.length ? JSON.stringify(found.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })), null, 1) : "No tool matches that. Try other words.";
          return reply(id, { content: [{ type: "text", text }] });
        } catch (e) {
          return reply(id, { content: [{ type: "text", text: `error: Headquarters unreachable (${e.message})` }], isError: true });
        }
      }
      if (SEARCH && params.name === USE.name) {
        const name = String(params.arguments?.name ?? "");
        if (!name || name === FIND.name || name === USE.name) return reply(id, { content: [{ type: "text", text: "error: use_tool needs the name of a Headquarters tool" }], isError: true });
        return callTool(id, name, params.arguments?.arguments);
      }
      return callTool(id, params.name, params.arguments);
    }
    default:
      if (id !== undefined && id !== null) return fail(id, -32601, `method not found: ${method}`);
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, -32700, "parse error");
  }
  handle(msg).catch((e) => msg.id != null && fail(msg.id, -32603, e.message));
});
