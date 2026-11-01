import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { GarthBrainKind, HqToUi } from "@hq/protocol";
import { listVoices, synthesize, voiceStatus } from "./voice.js";
import { sttStatus, transcribe } from "./stt.js";
import { updateSettings, type SettingsPatch } from "./settings.js";
import type { Fleet } from "./fleet.js";
import type { Garth } from "./garth.js";
import type { Tasks } from "./tasks.js";
import type { World } from "./world.js";

/** Two minutes of 16 kHz float32 audio. */
const MAX_STT_BYTES = 16_000 * 4 * 120;

/**
 * The Vite dev server `pnpm dev` runs alongside HQ: while it's up, HQ serves the UI from it, so every device
 * (by LAN or tailnet name, on HQ's one port) gets the live UI and its hot reload, never a stale build.
 */
const DEV_UI_PORT = Number(process.env.HQ_DEV_UI_PORT ?? 5180);
let devUi: { up: boolean; at: number } = { up: false, at: 0 };
async function devUiUp() {
  if (Date.now() - devUi.at > 5_000) {
    const up = await fetch(`http://127.0.0.1:${DEV_UI_PORT}/@vite/client`, { signal: AbortSignal.timeout(300) }).then((r) => r.ok, () => false);
    devUi = { up, at: Date.now() };
  }
  return devUi.up;
}

export interface ApiDeps { world: World; fleet: Fleet; tasks: Tasks; garth: Garth; port: number; token: string; webDist: string }

export function startApi({ world, fleet, tasks, garth, port, token, webDist }: ApiDeps) {
  const app = new Hono();
  const json = (c: { json: (v: unknown, s?: 200 | 400 | 404) => Response }, fn: () => Promise<unknown> | unknown) =>
    Promise.resolve()
      .then(fn)
      .then((v) => c.json(v ?? { ok: true }))
      .catch((e) => c.json({ error: (e as Error).message }, 400));

  app.get("/api/state", (c) => c.json(world.snapshot()));

  // the page the operator speaks from becomes the one that reads replies aloud
  const claimVoice = (clientId?: string) => {
    if (!clientId || world.speaker === clientId) return;
    world.speaker = clientId;
    world.changed();
  };

  app.post("/api/garth", async (c) => {
    const { text, channelId, clientId } = await c.req.json<{ text: string; channelId?: string; clientId?: string }>();
    claimVoice(clientId);
    garth.handleUser(channelId, text);
    return c.json({ ok: true });
  });

  // operator settings: defaults for new channels and page loads (also changeable by asking G.A.R.T.H.)
  app.get("/api/settings", (c) => c.json({ settings: world.settings, brains: world.brains }));
  app.post("/api/settings", async (c) => {
    const patch = await c.req.json<SettingsPatch>();
    return json(c, () => updateSettings(world, patch));
  });
  app.get("/api/voices", (c) => json(c, () => listVoices()));

  // channels: separate G.A.R.T.H. conversations
  app.post("/api/channels", async (c) => {
    const { name } = await c.req.json<{ name?: string }>().catch(() => ({ name: undefined }));
    const ch = world.createChannel(name?.trim() || undefined);
    return c.json({ id: ch.id, name: ch.name });
  });
  // which harness a channel's G.A.R.T.H. runs on: { kind: "claude-code" | "codex" | "cursor" | "antigravity" | "api", model? }
  app.post("/api/channels/:id/brain", async (c) => {
    const { kind, model } = await c.req.json<{ kind: GarthBrainKind; model?: string }>();
    return json(c, () => garth.setBrain(c.req.param("id"), kind, model));
  });
  // the operator closed one of G.A.R.T.H.'s panels
  app.delete("/api/channels/:id/surfaces/:surface", (c) => json(c, () => void world.closeSurface(c.req.param("id"), c.req.param("surface"))));
  app.delete("/api/channels/:id", (c) =>
    json(c, () => {
      world.deleteChannel(c.req.param("id"));
      garth.forget(c.req.param("id"));
    }),
  );

  // G.A.R.T.H.'s tools, called by the MCP bridge that Claude Code spawns. Bearer-token protected.
  const authed = (h?: string) => h?.replace(/^Bearer /, "") === token;
  app.get("/api/garth/tools", (c) => (authed(c.req.header("authorization")) ? c.json(garth.tools()) : c.json({ error: "unauthorized" }, 401 as 400)));
  app.post("/api/garth/tools/:name", async (c) => {
    if (!authed(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401 as 400);
    const input = await c.req.json().catch(() => ({}));
    return garth
      .callTool(c.req.param("name"), input, c.req.header("x-hq-channel") || undefined)
      .then((result) => c.json({ result: result ?? "ok" }))
      .catch((e) => c.json({ error: (e as Error).message }, 400));
  });

  // G.A.R.T.H.'s neural voice: one sentence in, a WAV file out
  app.get("/api/tts", (c) => c.json(voiceStatus()));
  app.post("/api/tts", async (c) => {
    const { text, voice } = await c.req.json<{ text: string; voice?: string }>();
    if (!text?.trim()) return c.json({ error: "no text" }, 400);
    try {
      const wav = await synthesize(text.slice(0, 1000), voice);
      return new Response(wav, { headers: { "content-type": "audio/wav", "cache-control": "no-store" } });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 503 as 400);
    }
  });

  // G.A.R.T.H.'s ears: the operator's speech in (16 kHz mono float32 PCM), text out
  app.get("/api/stt", (c) => c.json(sttStatus()));
  app.post("/api/stt", async (c) => {
    const body = await c.req.arrayBuffer();
    if (!body.byteLength || body.byteLength % 4) return c.json({ error: "expected float32 PCM" }, 400);
    if (body.byteLength > MAX_STT_BYTES) return c.json({ error: "too long: two minutes at most" }, 413 as 400);
    try {
      return c.json({ text: await transcribe(new Float32Array(body)) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 503 as 400);
    }
  });

  // performance reports from the UI's ?diag run, appended to data/diag.jsonl
  app.post("/api/diag", async (c) => {
    const report = await c.req.json().catch(() => null);
    if (report) fs.appendFileSync(path.join(path.dirname(webDist), "../../data/diag.jsonl"), JSON.stringify(report) + "\n");
    return c.json({ ok: true });
  });

  app.post("/api/tasks", async (c) => {
    const body = await c.req.json();
    return json(c, async () => {
      const task = tasks.create({ ...body, createdBy: "user" });
      return tasks.dispatch(task);
    });
  });
  app.post("/api/tasks/:id/cancel", (c) => json(c, () => tasks.cancel(c.req.param("id"))));
  app.post("/api/tasks/:id/send", async (c) => {
    const { text } = await c.req.json<{ text: string }>();
    return json(c, () => tasks.send(c.req.param("id"), text));
  });

  app.post("/api/notifications/:id/read", (c) =>
    json(c, () => {
      const n = world.notifications.find((n) => n.id === c.req.param("id"));
      if (n) (n.read = true), world.changed();
    }),
  );
  app.post("/api/notifications/:id/answer", async (c) => {
    const { answer, clientId } = await c.req.json<{ answer: string; clientId?: string }>();
    claimVoice(clientId);
    return json(c, () => {
      const n = world.notifications.find((n) => n.id === c.req.param("id"));
      if (!n?.decision) throw new Error("not a decision");
      n.decision.answer = answer;
      n.read = true;
      world.changed();
      garth.handleDecision(n.channelId, n.decision.question, answer, n.taskId);
    });
  });

  app.post("/api/outposts/:id/fs", async (c) => {
    const { op, path: p, content } = await c.req.json<{ op: "list" | "read" | "write"; path: string; content?: string }>();
    return json(c, () =>
      op === "write"
        ? fleet.request(c.req.param("id"), "fs.write", { path: p, content: content ?? "" })
        : fleet.request(c.req.param("id"), op === "list" ? "fs.list" : "fs.read", { path: p }),
    );
  });
  app.post("/api/outposts/:id/exec", async (c) => {
    const { cmd, cwd } = await c.req.json<{ cmd: string; cwd?: string }>();
    return json(c, () => fleet.request(c.req.param("id"), "exec", { cmd, cwd, timeoutMs: 60_000 }, 65_000));
  });

  app.get("*", async (c, next) => {
    const url = new URL(c.req.url);
    if (url.pathname.startsWith("/api/") || !(await devUiUp())) return next();
    const headers = new Headers(c.req.raw.headers);
    headers.delete("host"); // Vite only answers to its own host names
    const r = await fetch(`http://127.0.0.1:${DEV_UI_PORT}${url.pathname}${url.search}`, { headers }).catch(() => null);
    if (!r) return next();
    const out = new Headers(r.headers);
    out.delete("content-encoding"); // fetch has already decoded the body
    out.delete("content-length");
    return new Response(r.body, { status: r.status, headers: out });
  });

  if (fs.existsSync(webDist)) {
    const root = path.relative(process.cwd(), webDist);
    app.use("/*", serveStatic({ root }));
    app.get("*", serveStatic({ root, path: "index.html" }));
  } else {
    app.get("/", (c) => c.text("Headquarters is running. Web UI not built: run `pnpm --filter @hq/web dev` (dev) or `pnpm build`."));
  }

  const server = serve({ fetch: app.fetch, port }, () => console.log(`[hq] http://localhost:${port}`));

  // ── WebSockets: /ws/ui (browser) and /ws/outpost (devices) ──
  const wss = new WebSocketServer({ noServer: true });
  const uiClients = new Set<WebSocket>();

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/ws/ui") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        uiClients.add(ws);
        ws.send(JSON.stringify({ type: "snapshot", state: world.snapshot() } satisfies HqToUi));
        ws.on("close", () => uiClients.delete(ws));
      });
    } else if (url.pathname === "/ws/outpost") {
      const presented = url.searchParams.get("token") ?? req.headers.authorization?.replace(/^Bearer /, "");
      if (presented !== token) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => fleet.attach(ws));
    } else if (devUi.up) {
      // the dev UI's hot-reload socket: pass it through to Vite untouched, bar the host
      const vite = net.connect(DEV_UI_PORT, "127.0.0.1", () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          if (req.rawHeaders[i].toLowerCase() !== "host") lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        lines.push(`Host: 127.0.0.1:${DEV_UI_PORT}`);
        vite.write(lines.join("\r\n") + "\r\n\r\n");
        vite.write(head);
        socket.pipe(vite).pipe(socket);
      });
      vite.on("error", () => socket.destroy());
      socket.on("error", () => vite.destroy());
    } else {
      socket.destroy();
    }
  });

  const broadcast = (msg: HqToUi) => {
    const data = JSON.stringify(msg);
    for (const ws of uiClients) if (ws.readyState === ws.OPEN) ws.send(data);
  };
  let snapTimer: NodeJS.Timeout | null = null;
  world.on("change", () => {
    if (snapTimer) return;
    snapTimer = setTimeout(() => {
      snapTimer = null;
      broadcast({ type: "snapshot", state: world.snapshot() });
    }, 30);
  });
  world.on("ui", broadcast);

  return server;
}
