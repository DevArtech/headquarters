import Anthropic from "@anthropic-ai/sdk";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { cleanEnv } from "@hq/outpost";
import type { GarthBrainKind } from "@hq/protocol";
import { antigravityAgent } from "./garth-acp.js";
import { terminate } from "./garth-cc.js";
import { loadConfig } from "./local-model.js";

export interface BrainModel { id: string; name: string }
type Json = Record<string, any>;

/** Read harness metadata only. No user prompt or model turn is sent. */
async function catalogProcess(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  protocol: "rpc" | "claude" | "cursor", read: (request: (method: string, params: Json) => Promise<Json>) => Promise<BrainModel[]>,
): Promise<BrainModel[]> {
  const proc = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
  let sequence = 0;
  const pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
  const fail = (error: Error) => {
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  const timer = setTimeout(() => {
    fail(new Error("Model discovery timed out. Try again after checking the harness sign-in."));
    void terminate(proc);
  }, 20_000);
  proc.on("error", fail);
  proc.on("close", () => fail(new Error("The harness closed before it returned its model list.")));
  proc.stderr.resume();
  proc.stdin.on("error", fail);
  const lines = readline.createInterface({ input: proc.stdout });
  lines.on("line", (line) => {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return; }
    const response = protocol === "claude" ? msg.response : msg;
    const id = Number(protocol === "claude" ? response?.request_id : response?.id);
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (response.error || response.subtype === "error") p.reject(new Error(response.error?.message ?? String(response.error ?? "Model discovery failed")));
    else p.resolve(protocol === "claude" ? response.response : response.result);
  });
  const request = (method: string, params: Json): Promise<Json> => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    const message = protocol === "claude" ? { type: "control_request", request_id: String(id), request: { subtype: method, ...params } }
      : protocol === "cursor" ? { id, op: method, ...params } : { jsonrpc: "2.0", id, method, params };
    proc.stdin.write(JSON.stringify(message) + "\n");
  });
  try { return await read(request); }
  finally {
    clearTimeout(timer);
    lines.close();
    await terminate(proc);
    await closed;
  }
}

export async function listBrainModels(kind: GarthBrainKind, cwd: string): Promise<BrainModel[]> {
  const env = cleanEnv();
  let models: BrainModel[];
  switch (kind) {
    case "codex":
      models = await catalogProcess(env.GARTH_CODEX_BIN ?? "codex", ["app-server", "-c", "notify=[]", ...(env.GARTH_CODEX_ARGS ?? "").split(/\s+/).filter(Boolean)], cwd, env, "rpc", async (request) => {
        await request("initialize", { clientInfo: { name: "hq-models", version: "0.1.0" }, capabilities: { experimentalApi: false } });
        const all: BrainModel[] = [];
        let cursor: string | undefined;
        do {
          const page = await request("model/list", { cursor, includeHidden: false });
          all.push(...page.data.map((m: Json) => ({ id: m.model, name: m.displayName ?? m.model })));
          cursor = page.nextCursor;
        } while (cursor);
        return all;
      });
      break;
    case "claude-code":
      models = await catalogProcess(env.GARTH_CLAUDE_BIN ?? "claude", ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence"], cwd, env, "claude", async (request) => {
        const res = await request("initialize", {});
        return (res.models ?? []).map((m: Json) => ({ id: m.resolvedModel ?? m.value, name: m.displayName ?? m.value }));
      });
      break;
    case "cursor":
      models = await catalogProcess(process.execPath, [path.join(cwd, "apps/hq/bin/cursor-worker.mjs")], cwd, env, "cursor", async (request) => {
        const res = await request("models", {});
        return res.models.map((m: Json) => ({ id: m.id, name: m.displayName ?? m.id }));
      });
      break;
    case "antigravity": {
      const agent = antigravityAgent();
      if (!agent) throw new Error("Antigravity is unavailable here.");
      const tmp = agent.tmpRoot ? fs.mkdtempSync(path.join(agent.tmpRoot, "run-")) : undefined;
      try {
        models = await catalogProcess(agent.command, agent.args, cwd, { ...env, ...agent.env, ...(tmp ? { TMPDIR: tmp } : {}) }, "rpc", async (request) => {
          await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
          const res = await request("session/new", { cwd, mcpServers: [] });
          return (res.models?.availableModels ?? []).map((m: Json) => ({ id: m.modelId, name: m.name ?? m.modelId }));
        });
      } finally { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); }
      break;
    }
    case "api": {
      models = [];
      const client = new Anthropic({ timeout: 20_000, maxRetries: 0 });
      for await (const m of client.models.list()) models.push({ id: m.id, name: m.display_name });
      break;
    }
    case "local": {
      // LocalBrain shares one configured server across its channels.
      const { config } = loadConfig();
      models = [{ id: config.id, name: config.id }];
      break;
    }
  }
  const unique = new Map(models.filter((m) => typeof m.id === "string" && m.id.length).map((m) => [m.id, m]));
  if (!unique.size) throw new Error("The harness returned no models. Check its sign-in and model discovery support.");
  return [...unique.values()];
}
