import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { GarthBrainKind, HqToUi } from "@hq/protocol";
import { listVoices, synthesize, voiceStatus } from "./voice.js";
import { sttStatus, transcribe } from "./stt.js";
import { updateSettings, type SettingsPatch } from "./settings.js";
import { makeAuth } from "./auth.js";
import * as push from "./push.js";
import { iconPng } from "./icons.js";
import { SPOTIFY_CALLBACK_PATH, handleCallback as handleSpotifyCallback } from "./spotify.js";
import { phoneUpgrade, redeemCode } from "./phone.js";
import { acceptTurn as acceptCarTurn, carAuthorized, fromTailnet, redeemCode as redeemCarCode, replyStream as carReplyStream } from "./car.js";
import { CALL_AUDIO_PATH, callAudioResponse } from "./twilio.js";
import { TWILIO_PATH, twilioUpgrade, twilioWebhook } from "./twilio-call.js";
import type { Fleet } from "./fleet.js";
import type { Garth } from "./garth.js";
import type { Tasks } from "./tasks.js";
import type { World } from "./world.js";

/** A page opened sooner than this after the operator was last here (a reload, a second tab) gets no briefing. */
const BRIEFING_GAP_MS = 60_000;
/** Two minutes of 16 kHz float32 audio. */
const MAX_STT_BYTES = 16_000 * 4 * 120;
/** Longest client message id accepted; they are kept in hq.json. */
const MAX_MESSAGE_ID = 128;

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

/**
 * The PWA files apps/web/public provides: fetched by the browser without the login cookie (the manifest and its
 * icons are, in Chrome; the service worker's update checks may be), so they never need auth and hold nothing secret.
 */
const PWA_PUBLIC = /^\/(sw\.js|manifest\.webmanifest|icons\/[\w-]+\.(png|svg))$/;

/** Who a refused outpost upgrade says it is: its address, and the X-Outpost-* headers newer outposts send (URI-encoded). */
function outpostClaim(req: IncomingMessage) {
  const header = (k: string) => {
    const v = req.headers[k];
    const s = (Array.isArray(v) ? v[0] : v)?.trim();
    if (!s) return undefined;
    try {
      return decodeURIComponent(s).slice(0, 120);
    } catch {
      return s.slice(0, 120);
    }
  };
  return { address: (req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, ""), name: header("x-outpost-name"), id: header("x-outpost-id"), instance: header("x-outpost-instance") };
}

export interface ApiDeps { world: World; fleet: Fleet; tasks: Tasks; garth: Garth; port: number; hostname?: string; token: string; previousToken?: string; webDist: string }

export function startApi({ world, fleet, tasks, garth, port, hostname, token, previousToken, webDist }: ApiDeps) {
  const app = new Hono();
  // every API route needs HQ_TOKEN: a bearer header (MCP bridge, scripts) or the cookie /login sets (browsers);
  // HQ_TOKEN_PREVIOUS is accepted from outposts only, during a rotation
  const auth = makeAuth(token, previousToken);
  // Tailscale Funnel and Cloudflare Tunnel mark what they bring in from the internet with these headers. Such a request
  // reaches the clip route and Twilio's webhooks and nothing else, however the tunnel happens to be configured
  app.use("*", async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    const fromInternet = c.req.header("tailscale-funnel-request") !== undefined || c.req.header("cf-connecting-ip") !== undefined || c.req.header("cf-ray") !== undefined;
    if (fromInternet && !pathname.startsWith(`${CALL_AUDIO_PATH}/`) && !pathname.startsWith(`${TWILIO_PATH}/`)) return c.text("not found", 404);
    return next();
  });
  // Twilio's webhooks (twilio-call.ts): no HQ token, as Twilio has none; each must carry Twilio's signature instead.
  // Everything under this prefix ends here, so nothing here can fall through to the UI
  app.all(`${TWILIO_PATH}/*`, (c) => twilioWebhook(c.req.raw));
  // a clip for Twilio to play (twilio.ts): no token, as Twilio has none. One unguessable path, one use, five minutes.
  // Everything under this prefix ends here, so nothing here can fall through to the UI
  app.all(`${CALL_AUDIO_PATH}/*`, (c) => callAudioResponse(new URL(c.req.url).pathname, c.req.method));
  // the other exception: Spotify's OAuth redirect back to this machine, which carries no HQ token. It is valid only
  // for a state spotify_connect issued (one-shot, 10 minutes, PKCE) and shows nothing but "connected" or not
  app.get(SPOTIFY_CALLBACK_PATH, async (c) => {
    const r = await handleSpotifyCallback(world, new URL(c.req.url).searchParams);
    return c.html(r.html, r.status, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
  });
  // the phone's installer, also without the HQ token: valid only for a phone_pair code (one-shot, 10 minutes). A HEAD
  // would run this handler too, so only a real GET can spend the code
  app.get("/phone/install", async (c) => {
    const headers = { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" };
    if (c.req.method !== "GET") return c.body(null, 405, headers);
    const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
    const script = redeemCode(c.req.query("code"), (incoming?.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, ""));
    if (script) return c.body(script, 200, headers);
    await new Promise((r) => setTimeout(r, 300));
    return c.body("That pairing code isn't valid: it may be used up or expired. Ask G.A.R.T.H. for a new one.\n", 404, headers);
  });
  // the car app's pairing, also without the HQ token: valid only for a car_pair code (one-shot, 10 minutes), and only
  // over Tailscale. POST alone, so nothing that merely follows a link can spend it
  app.post("/car/pair", async (c) => {
    const headers = { "cache-control": "no-store" };
    const remote = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket.remoteAddress;
    const { code } = await c.req.json<{ code?: unknown }>().catch(() => ({}) as { code?: unknown });
    const paired = fromTailnet(remote, (h) => c.req.header(h)) ? redeemCarCode(code, (remote ?? "unknown").replace(/^::ffff:/, "")) : null;
    if (paired) return c.json(paired, 200, headers);
    await new Promise((r) => setTimeout(r, 300));
    return c.json({ error: "That pairing code isn't valid: it may be used up or expired. Ask G.A.R.T.H. for a new one." }, 404, headers);
  });
  // the car credential opens its own few routes (car.ts) and no others; everything else needs HQ_TOKEN, as ever
  const carRequests = new WeakSet<Request>();
  app.use("/api/*", (c, next) => {
    const remote = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket.remoteAddress;
    if (!carAuthorized(c.req.method, new URL(c.req.url).pathname, c.req.header("authorization"), remote, (h) => c.req.header(h))) return auth.requireApi(c, next);
    carRequests.add(c.req.raw);
    return next();
  });
  app.get("/login", auth.login);
  app.post("/login", auth.login);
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

  // one turn's words and state for the car app, and nothing else. HQ_TOKEN gets no stream here: it has /ws/ui
  app.get("/api/car/replies", (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    const since = Number(c.req.query("since"));
    return carReplyStream(c.req.query("turn"), Number.isInteger(since) && since > 0 ? since : 0);
  });

  app.post("/api/garth", async (c) => {
    if (carRequests.has(c.req.raw)) {
      const r = acceptCarTurn(await c.req.json<Parameters<typeof acceptCarTurn>[0]>().catch(() => null));
      return c.json(r.json, r.status);
    }
    const { text, channelId, clientId, messageId } = await c.req.json<{ text: string; channelId?: string; clientId?: string; messageId?: unknown }>();
    // messageId is optional: the UI's outbox sends one so that a resend is acknowledged without a second turn
    if (messageId !== undefined && (typeof messageId !== "string" || !messageId || messageId.length > MAX_MESSAGE_ID)) return c.json({ error: "bad messageId" }, 400);
    if (messageId && world.hasClientMessage(messageId)) return c.json({ ok: true, duplicate: true });
    // nothing awaits from the check above to the save below, so concurrent resends can't both get through
    claimVoice(clientId);
    garth.handleUser(channelId, text);
    if (messageId) {
      world.rememberClientMessage(messageId);
      world.flush(); // on disk with the queued turn before the ack: a crash can't forget the id yet keep the turn
    }
    return c.json({ ok: true });
  });

  // a page just loaded: G.A.R.T.H. opens with a status report on the tasks that ended since the operator's last visit and those still running
  app.post("/api/garth/briefing", async (c) => {
    const { channelId, clientId } = await c.req.json<{ channelId?: string; clientId?: string }>().catch(() => ({}) as { channelId?: string; clientId?: string });
    const since = world.lastSeen;
    world.seen();
    // a reload, or another page already open: the operator never left
    if (since && Date.now() - since < BRIEFING_GAP_MS) return c.json({ ok: true, skipped: true });
    claimVoice(clientId);
    garth.brief(channelId, since);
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

  // lets the UI tell "signed out" from "HQ down" when its websocket won't open
  app.get("/api/auth", (c) => c.json({ ok: true }));

  // G.A.R.T.H.'s tools, called by the MCP bridge the brains spawn (bearer token, checked above). The Spotify and
  // Signal tools also need the bridge key only G.A.R.T.H.'s own bridges have (x-hq-garth-key; HQ_TOKEN isn't enough)
  app.get("/api/garth/tools", (c) => c.json(garth.tools(garth.isBridge(c.req.header("x-hq-garth-key")))));
  app.post("/api/garth/tools/:name", async (c) => {
    const input = await c.req.json().catch(() => ({}));
    return garth
      .callTool(c.req.param("name"), input, c.req.header("x-hq-channel") || undefined, garth.isBridge(c.req.header("x-hq-garth-key")))
      .then((result) => c.json({ result: result ?? "ok" }))
      .catch((e) => c.json({ error: (e as Error).message }, 400));
  });

  // G.A.R.T.H.'s neural voice: one sentence in, a WAV file out
  app.get("/api/tts", (c) => c.json(voiceStatus()));
  app.post("/api/tts", async (c) => {
    const { text, voice } = await c.req.json<{ text: string; voice?: string }>();
    if (!text?.trim()) return c.json({ error: "no text" }, 400);
    try {
      const wav = await synthesize(text.slice(0, 8000), voice);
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

  // phone notifications (push.ts): the UI's service worker subscribes with HQ's VAPID public key
  app.get("/api/push/key", (c) => json(c, () => ({ publicKey: push.publicKey() })));
  app.post("/api/push/subscribe", async (c) => {
    const sub = await c.req.json().catch(() => null);
    return json(c, () => {
      const rec = push.subscribe(sub, c.req.header("user-agent"));
      return { ok: true, deviceLabel: rec.deviceLabel, devices: push.listSubscriptions(rec.endpoint) };
    });
  });
  // whether HQ still holds this device's subscription: the push service can drop one (410) while the browser still believes in it
  app.post("/api/push/check", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: string };
    return c.json({ known: !!body.endpoint && push.listSubscriptions(body.endpoint).some((s) => s.thisDevice) });
  });
  app.post("/api/push/unsubscribe", async (c) => {
    const { endpoint } = await c.req.json<{ endpoint?: string }>().catch(() => ({}) as { endpoint?: string });
    return json(c, () => ({ ok: true, removed: push.unsubscribe(endpoint) }));
  });
  // a test push to this browser's subscription (body.endpoint), or to every subscription without one
  app.post("/api/push/test", async (c) => {
    const { endpoint } = await c.req.json<{ endpoint?: string }>().catch(() => ({}) as { endpoint?: string });
    return json(c, async () => {
      const mine = endpoint ? world.push.subscriptions.some((s) => s.endpoint === endpoint) : false;
      if (endpoint && !mine) throw new Error("this browser isn't subscribed here; press Enable first");
      if (!world.push.subscriptions.length) throw new Error("no browser is subscribed to phone notifications yet");
      const r = await push.send(
        { title: "Headquarters test", body: "Phone notifications are working.", tag: "hq-test", url: "/?inbox=1", level: "info" },
        mine ? (s) => s.endpoint === endpoint : undefined,
      );
      if (!r.sent) throw new Error(r.removed ? "the push service says that subscription has expired; press Enable again" : "the push service didn't accept it (see HQ's log)");
      return r;
    });
  });

  app.post("/api/tasks", async (c) => {
    const body = await c.req.json();
    return json(c, async () => {
      const task = tasks.create({ ...body, createdBy: "user" });
      return tasks.dispatch(task);
    });
  });
  // a task's full event list (UI snapshots carry only the latest few); behind requireApi like all of /api
  app.get("/api/tasks/:id/events", async (c) => {
    const t = world.tasks.get(c.req.param("id"));
    if (!t) return c.json({ error: "no such task" }, 404);
    const events = await world.taskEvents(t);
    return c.json({ events, eventCount: events.length });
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
    return json(c, () => {
      const n = world.notifications.find((n) => n.id === c.req.param("id"));
      if (!n?.decision) throw new Error("not a decision");
      // already answered (a double tap, another device): the first answer stands and no new turn starts
      if (n.decision.answer) return { ok: true, answer: n.decision.answer, alreadyAnswered: true };
      claimVoice(clientId);
      n.decision.answer = answer;
      n.read = true;
      world.changed();
      garth.handleDecision(n.channelId, n.decision.question, answer, n.taskId);
      world.flush(); // saved before the reply, so a restart can't forget the answer and allow a second turn
      return { ok: true, answer };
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

  // the PWA's PNG icons, drawn by HQ (icons.ts): public, like the manifest that lists them
  app.get("/icons/:file", async (c, next) => {
    const png = iconPng(c.req.param("file"));
    if (!png) return next();
    return c.body(new Uint8Array(png), 200, { "content-type": "image/png", "cache-control": "public, max-age=86400" });
  });

  // the PWA's service worker must always be revalidated, or a phone could keep an old one for a day
  app.get("/sw.js", async (c, next) => {
    await next();
    c.res.headers.set("cache-control", "no-cache");
  });

  app.get("*", async (c, next) => {
    const url = new URL(c.req.url);
    if (url.pathname.startsWith("/api/") || !(await devUiUp())) return next();
    // the dev server can serve any repo file (/@fs/…, data/hq.json included), so it's for signed-in browsers only;
    // bar the PWA's public files (manifest, service worker, icons), which browsers fetch without the cookie
    if (!PWA_PUBLIC.test(url.pathname) && !auth.requestOk({ cookie: c.req.header("cookie"), authorization: c.req.header("authorization") }))
      return url.pathname === "/" || c.req.header("accept")?.includes("text/html") ? c.redirect("/login", 303) : c.text("unauthorized", 401);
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

  const server = serve({ fetch: app.fetch, port, hostname }, () => console.log(`[hq] listening on ${hostname ?? "all interfaces"}, port ${port}`));

  // ── WebSockets: /ws/ui (browser) and /ws/outpost (devices) ──
  const wss = new WebSocketServer({ noServer: true });
  const uiClients = new Set<WebSocket>();

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    // Twilio's stream, which proves itself by signature and a single-use token (twilio-call.ts), whichever way it came
    if (url.pathname.startsWith(`${TWILIO_PATH}/`)) return twilioUpgrade(req, socket, head);
    if (req.headers["tailscale-funnel-request"] !== undefined || req.headers["cf-connecting-ip"] !== undefined || req.headers["cf-ray"] !== undefined) {
      // no other socket is for the internet
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    if (url.pathname === "/ws/ui") {
      if (!auth.uiUpgradeOk(req, url)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        uiClients.add(ws);
        world.pages = uiClients.size;
        ws.send(JSON.stringify({ type: "snapshot", state: world.snapshot() } satisfies HqToUi));
        ws.on("close", () => (uiClients.delete(ws), (world.pages = uiClients.size), world.seen()));
      });
    } else if (url.pathname === "/ws/outpost") {
      if (process.env.HQ_BOOT_CHECK === "1") {
        // a throwaway HQ (scripts/supervise.mjs) never has outposts, so it can't act on one
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const which = auth.outpostUpgrade(req, url);
      if (!which) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        // say so, rather than leave the outpost looking merely offline
        const event = fleet.authRejected(outpostClaim(req));
        if (event) garth.event(world.lastTurnChannel, event);
        return;
      }
      const claim = outpostClaim(req);
      if (fleet.duplicate(claim)) {
        // a second live process under an id already connected (e.g. two hq-local outposts): the first keeps it
        socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => fleet.attach(ws, { previousToken: which === "previous", instance: claim.instance }));
    } else if (url.pathname === "/ws/phone") {
      phoneUpgrade(req, socket, head); // the phone's own token and nothing else (phone.ts)
    } else if (devUi.up && auth.requestOk({ cookie: req.headers.cookie, authorization: req.headers.authorization })) {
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
  // while a page is open the operator counts as here, so a visit ends at the last beat even if HQ dies
  setInterval(() => uiClients.size && world.seen(), 30_000).unref();

  return server;
}
