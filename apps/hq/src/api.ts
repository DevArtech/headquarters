import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { attachmentRoutes } from "./attachments.js";
import { LOOK_MAX_BYTES, receiveLook } from "./canvas-look.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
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
import { CensorClient } from "./censor-client.js";
import { Credentials, credentialRoutes, startPilotSocket } from "./credentials.js";
import { makerworld, makerworldRoutes, startMakerWorld } from "./makerworld.js";
import { gmail, gmailRoutes, startGmail } from "./gmail.js";
import { printerRoutes } from "./printer.js";
import { sameOriginEmbedPath } from "@hq/protocol";
import { DesktopViews, desktopSessionName } from "./desktop-view.js";
import { readPilotLog, runnerAlive } from "./pilot-log.js";
import { HumanChecks, PilotLogWatch, pilotEndMessages, realHandoffHost, type HandoffCaller, type RunAnnouncer } from "./pilot-human-check.js";
import { DEFAULT_CHANNEL } from "./world.js";
import { pilotChannelOf } from "./pilot.js";
import { ResetBurner } from "./usage-resets.js";
import * as push from "./push.js";
import { iconPng } from "./icons.js";
import { assetLinks } from "./assetlinks.js";
import { SPOTIFY_CALLBACK_PATH, handleCallback as handleSpotifyCallback } from "./spotify.js";
import { phoneUpgrade, redeemCode } from "./phone.js";
import { ackMedia, acceptTurn as acceptCarTurn, acknowledgeAnnouncement, announcementStream, announcementsAlive, carAuthorized, mediaCommandStream, reportMedia, carImage, carVoiced, panelStream as carPanelStream, fromTailnet, redeemCode as redeemCarCode, replyStream as carReplyStream, reportConnected, reportPresence, reportTrace } from "./car.js";
import { CALL_AUDIO_PATH, callAudioResponse } from "./twilio.js";
import { TWILIO_PATH, twilioUpgrade, twilioWebhook } from "./twilio-call.js";
import { LAB_ALERTS_PATH, labAlertsWebhook } from "./lab-alerts.js";
import { ConsultService, consultRoutes } from "./consult.js";
import { realHarnesses } from "./consult-runners.js";
import { RunMemoryCache, summarize } from "./run-memory.js";
import type { RunSummary } from "@hq/protocol";
import type { Fleet } from "./fleet.js";
import type { Garth } from "./garth.js";
import type { Tasks } from "./tasks.js";
import type { World } from "./world.js";
import type { ExpertRuntime } from "./experts/runtime.js";

/** A page opened sooner than this after the operator was last here (a reload, a second tab) gets no briefing. */
const BRIEFING_GAP_MS = 60_000;
/** Two minutes of 16 kHz float32 audio. */
const MAX_STT_BYTES = 16_000 * 4 * 120;
/** Longest client message id accepted; they are kept in hq.json. */
const MAX_MESSAGE_ID = 128;
/** What may wait for one page before it counts as behind: about 8 snapshots of today's state. */
const UI_MAX_QUEUED = Number(process.env.HQ_UI_MAX_QUEUED) || 16 * 1024 * 1024;
/** A page behind that takes nothing for this long is cut off. */
const UI_STALL_MS = Number(process.env.HQ_UI_STALL_MS) || 60_000;
/**
 * A page that doesn't confirm snapshots (one loaded before acks, or a test) gets at most one this often. The state is
 * megabytes, and sent on every change it once queued tens of MB a second for a phone, which jammed WSL's port forwarding.
 */
const UI_UNPACED_SNAPSHOT_MS = Number(process.env.HQ_UI_UNPACED_SNAPSHOT_MS) || 1_000;
/** What a page may send on /ws/ui: only its acks, so anything big is refused. */
const UI_MAX_INBOUND = 4 * 1024;
/** What the browser says a request is for when it would show the answer in a frame. */
const FRAME_DESTS = new Set(["iframe", "frame", "embed", "object"]);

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

export interface ApiDeps { world: World; fleet: Fleet; tasks: Tasks; garth: Garth; port: number; hostname?: string; token: string; previousToken?: string; webDist: string; attachmentDir?: string; experts?: ExpertRuntime }

export function startApi({ world, fleet, tasks, garth, port, hostname, token, previousToken, webDist, attachmentDir, experts }: ApiDeps) {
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
  // Nothing of HQ's is ever shown in a frame. A canvas embed runs with allow-same-origin, so if it redirected to HQ, HQ's
  // own page would load inside it, on HQ's origin and with the login cookie. 'none' rather than 'self' for that reason:
  // the canvas's frames are srcdoc or third-party, and the installed app is a top-level page, so neither needs framing
  // The one exception: HQ's own panels a canvas embed may show (sameOriginEmbedPath, e.g. /printer), framed by HQ's own
  // page alone. A navigation another site started (a third-party embed redirecting here) says cross-site and is refused
  app.use("*", async (c, next) => {
    const dest = c.req.header("sec-fetch-dest") ?? "";
    const site = c.req.header("sec-fetch-site");
    const ownPanel = c.req.method === "GET" && !!sameOriginEmbedPath(new URL(c.req.url).pathname) && (!site || site === "same-origin");
    if (FRAME_DESTS.has(dest) && !(ownPanel && dest === "iframe")) return c.text("Headquarters can't be shown in a frame", 403, { "content-security-policy": "frame-ancestors 'none'" });
    await next();
    c.res.headers.append("content-security-policy", ownPanel ? "frame-ancestors 'self'" : "frame-ancestors 'none'");
    // On Android, Chromium isolates only some sites, and this header is one thing that makes HQ's one of them. Only then does a
    // canvas frame get its own process, so a loop in one can't freeze the app. Nothing of HQ's needs a window opener
    c.res.headers.set("cross-origin-opener-policy", "same-origin");
  });
  // Twilio's webhooks (twilio-call.ts): no HQ token, as Twilio has none; each must carry Twilio's signature instead.
  // Everything under this prefix ends here, so nothing here can fall through to the UI
  app.all(`${TWILIO_PATH}/*`, (c) => twilioWebhook(c.req.raw));
  // a clip for Twilio to play (twilio.ts): no token, as Twilio has none. One unguessable path, one use, five minutes.
  // Everything under this prefix ends here, so nothing here can fall through to the UI
  app.all(`${CALL_AUDIO_PATH}/*`, (c) => callAudioResponse(new URL(c.req.url).pathname, c.req.method));
  // the homelab's alerts (lab-alerts.ts): no HQ token, as Alertmanager, Flux and Backrest have none; the URL carries the
  // webhook's own token instead (or a bearer header). Everything under this prefix ends here
  app.all(LAB_ALERTS_PATH, (c) => labAlertsWebhook(c.req.raw));
  app.all(`${LAB_ALERTS_PATH}/*`, (c) => labAlertsWebhook(c.req.raw));
  // the consult door (consult.ts): its own token, which opens /api/consult* and nothing else; HQ_TOKEN does not open it.
  // Registered ahead of the /api/* auth below, which a consult token would fail on every other route
  consultRoutes(app, new ConsultService({ dataDir: path.resolve(process.env.HQ_DATA_DIR || "data"), harnesses: realHarnesses }));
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
    // a task's Expert token (experts/access.ts) opens its own Expert's task endpoints and nothing else
    const authz = c.req.header("authorization");
    if (authz?.startsWith("Bearer hqx.")) {
      const verdict = experts ? experts.authorize(c.req.raw, c.req.method, new URL(c.req.url).pathname, authz.slice(7)) : "unauthorized";
      if (verdict === "ok") return next();
      return Promise.resolve(c.json({ error: verdict }, verdict === "forbidden" ? 403 : 401));
    }
    const remote = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket.remoteAddress;
    if (!carAuthorized(c.req.method, new URL(c.req.url).pathname, c.req.header("authorization"), remote, (h) => c.req.header(h))) return auth.requireApi(c, next);
    carRequests.add(c.req.raw);
    return next();
  });
  app.post("/share-target", (c) => c.text("Open GARTH once to update its share receiver, then share again.", 503));
  app.get("/login", auth.login);
  app.post("/login", auth.login);
  const json = (c: { json: (v: unknown, s?: 200 | 400 | 404) => Response }, fn: () => Promise<unknown> | unknown) =>
    Promise.resolve()
      .then(fn)
      .then((v) => c.json(v ?? { ok: true }))
      .catch((e) => c.json({ error: (e as Error).message }, 400));

  app.route("/api/attachments", attachmentRoutes(attachmentDir ?? path.resolve(process.env.HQ_DATA_DIR || "data", "attachments")));

  app.get("/api/state", (c) => c.json(world.snapshot()));
  experts?.routes(app);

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

  // what G.A.R.T.H. chose to say to the car unprompted, and the app's few words back. The car credential's alone
  app.get("/api/car/announcements", (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    const since = Number(c.req.query("since"));
    return announcementStream(Number.isSafeInteger(since) && since > 0 ? since : 0);
  });
  app.post("/api/car/announcements/ack", async (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    const r = acknowledgeAnnouncement(await c.req.json<Parameters<typeof acknowledgeAnnouncement>[0]>().catch(() => null));
    return c.json(r.json, r.status);
  });
  app.post("/api/car/announcements/alive", (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    announcementsAlive();
    return c.json({ ok: true });
  });
  // the Car channel's panels, for the car screen, and the images they show. The car credential's alone
  app.get("/api/car/panels", (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    return carPanelStream();
  });
  app.get("/api/car/image", async (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    const image = await carImage(c.req.query("ref"));
    if (!image) return c.text("not found", 404, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return c.body(new Uint8Array(image.bytes), 200, { "cache-control": "no-store", "content-type": image.type, "x-content-type-options": "nosniff" });
  });
  // what the phone's music apps play, and commands for them (phone-media.ts). The car credential's alone
  app.post("/api/car/media", async (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    if (Number(c.req.header("content-length")) > 1_048_576) return c.json({ error: "too large" }, 413);
    const r = reportMedia(await c.req.text().catch(() => ""));
    return c.json(r.json, r.status);
  });
  app.get("/api/car/media/commands", (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    return mediaCommandStream();
  });
  app.post("/api/car/media/ack", async (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    const r = ackMedia(await c.req.json().catch(() => null));
    return c.json(r.json, r.status);
  });
  app.post("/api/car/presence", async (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    const r = reportPresence(await c.req.json<Parameters<typeof reportPresence>[0]>().catch(() => null));
    return c.json(r.json, r.status);
  });
  app.post("/api/car/connected", async (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    const r = reportConnected(await c.req.json<Parameters<typeof reportConnected>[0]>().catch(() => null));
    return c.json(r.json, r.status);
  });
  app.post("/api/car/trace", async (c) => {
    if (!carRequests.has(c.req.raw)) return c.json({ error: "not for this credential" }, 403);
    const r = reportTrace(await c.req.json<Parameters<typeof reportTrace>[0]>().catch(() => null), path.join(process.env.HQ_DATA_DIR || path.join(path.dirname(webDist), "../../data"), "car-trace.jsonl"));
    return c.json(r.json, r.status);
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
  // which harness a channel's G.A.R.T.H. runs on: { kind: "claude-code" | "codex" | "cursor" | "antigravity" | "api" | "local", model? }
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
  // the list for the channel the bridge serves: a guest's channel sees only its profile's tools
  app.get("/api/garth/tools", (c) => c.json(garth.tools(garth.isBridge(c.req.header("x-hq-garth-key")), c.req.header("x-hq-channel") || undefined)));
  app.post("/api/garth/tools/:name", async (c) => {
    const input = await c.req.json().catch(() => ({}));
    return garth
      .callTool(c.req.param("name"), input, c.req.header("x-hq-channel") || undefined, garth.isBridge(c.req.header("x-hq-garth-key")))
      .then((result) => c.json({ result: result ?? "ok" }))
      .catch((e) => c.json({ error: (e as Error).message }, 400));
  });

  // burn a rate-limit reset, irreversibly (usage-resets.ts). For the operator's popup alone: past the check on all of
  // /api, it takes only the browser's login cookie, not the bearer token the MCP bridge and scripts hold
  const resetBurner = new ResetBurner(world, fleet);
  world.resetBurner = resetBurner;
  // for the operator's tap alone, as the burn is: what lets G.A.R.T.H. use a few resets on its own while they're away
  app.post("/api/usage/resets/allow", async (c) => {
    if (carRequests.has(c.req.raw) || !auth.browserOk(c.req.header("cookie"))) return c.json({ error: "only from the signed-in page" }, 403);
    const body = (await c.req.json().catch(() => null)) as { count?: unknown; hours?: unknown } | null;
    const count = Number(body?.count), hours = Number(body?.hours);
    if (!(count >= 0 && count <= 3) || !(hours > 0 && hours <= 72)) return c.json({ error: "bad request" }, 400);
    return c.json(resetBurner.grantAllowance(count, hours), 200, { "cache-control": "no-store" });
  });
  app.post("/api/usage/resets/burn", async (c) => {
    if (carRequests.has(c.req.raw) || !auth.browserOk(c.req.header("cookie"))) return c.json({ error: "only from the signed-in page" }, 403);
    const r = await resetBurner.burn(await c.req.json().catch(() => null));
    return c.json(r.body, r.status, { "cache-control": "no-store" });
  });

  // The canvas, for the signed-in page alone: the login cookie, not the bearer token that outposts and scripts hold.
  // G.A.R.T.H. writes to it with tools; a page reads it from here, and can only clear it, close or move windows, or undo that.
  // None of these call world.changed(): a drag must not send a snapshot to every page (docs/memory.md)
  const canvasPage = (c: { req: { raw: Request; header(name: string): string | undefined } }) => !carRequests.has(c.req.raw) && auth.browserOk(c.req.header("cookie"));
  const notThePage = { error: "only from the signed-in page" };
  const noStore = { "cache-control": "no-store" };
  world.canvas.attachmentDir = attachmentDir ?? path.resolve(process.env.HQ_DATA_DIR || "data", "attachments");
  app.get("/api/canvas", (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    world.canvas.noteOwnHost(c.req.header("host"));
    return c.json({ canvas: world.canvas.manifest() }, 200, noStore);
  });
  app.post("/api/canvas/clear", (c) => (canvasPage(c) ? c.json({ ok: true, cleared: world.canvas.clear() }, 200, noStore) : c.json(notThePage, 403)));
  app.post("/api/canvas/undo", (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    const restored = world.canvas.undo();
    const more = world.canvas.undoable();
    return c.json({ ok: true, restored, ...(more ? { more } : {}) }, 200, noStore);
  });
  app.post("/api/canvas/close", async (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    const body = (await c.req.json().catch(() => null)) as { canvas?: unknown; window?: unknown } | null;
    return c.json({ ok: true, closed: world.canvas.closeWindow(body?.canvas, body?.window) }, 200, noStore);
  });
  // A look the operator's page took because G.A.R.T.H. asked (canvas-look.ts): the signed-in page alone, like every canvas route, and only
  // as the answer to the look under way. The picture and its metadata are saved as ordinary attachments
  app.post("/api/canvas/look", bodyLimit({ maxSize: LOOK_MAX_BYTES + 256 * 1024, onError: (c) => c.json({ error: "that picture is too big" }, 413) }), async (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    const form = await c.req.raw.formData().catch(() => null);
    if (!form) return c.json({ error: "could not read the look" }, 400, noStore);
    const r = await receiveLook(world.look, form, world.canvas.attachmentDir);
    return c.json(r.body, r.status as 200 | 400 | 409 | 413, noStore);
  });
  app.post("/api/canvas/geometry", async (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    try {
      return c.json({ ok: true, applied: world.canvas.setGeometry(((await c.req.json().catch(() => null)) ?? {}) as object) }, 200, noStore);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400, noStore);
    }
  });
  // An image a canvas holds, and nothing else: the reference must be on a canvas, and the bytes must really be an allowed image
  app.get("/api/canvas/image/:ref", async (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    const image = await world.canvas.image(c.req.param("ref"));
    if (!image) return c.text("not found", 404, { ...noStore, "x-content-type-options": "nosniff" });
    return c.body(new Uint8Array(image.bytes), 200, { ...noStore, "content-type": image.type, "x-content-type-options": "nosniff", "content-security-policy": "sandbox" });
  });

  // An image a panel's image block shows, and nothing else: some channel's panel must hold the reference (show_ui checked it)
  app.get("/api/ui/image/:ref", async (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    const ref = c.req.param("ref");
    const held = [...world.channels.values()].some((ch) => ch.surfaces?.some((s) => s.blocks.some((b) => (b.type === "image" || b.type === "product") && b.source === ref)));
    const image = held ? await world.canvas.imageByRef(ref) : undefined;
    if (!image) return c.text("not found", 404, { ...noStore, "x-content-type-options": "nosniff" });
    return c.body(new Uint8Array(image.bytes), 200, { ...noStore, "content-type": image.type, "x-content-type-options": "nosniff", "content-security-policy": "sandbox" });
  });

  // A session VM's live screen (desktop-view.ts), and how it's going. View-only: the one way to send a VM anything is the human-check
  // handoff further down, for the operator's page alone and only while a check waits or they've taken control.
  // Only for a session a window on the current canvas names, and the viewer is dropped soon after that stops being true.
  const desktopViews = new DesktopViews({ allowed: (session) => world.canvas.namesDesktop(session) });
  // The cookie is SameSite=Lax, so a frame on another origin doesn't send it. These refuse what's left: a frame with an opaque
  // origin, a page that isn't this one, and a request that isn't for an <img> or the page's own fetch. Browsers send
  // Sec-Fetch-* only over https and to localhost; elsewhere the cookie has to do
  const desktopCaller = (c: { req: { raw: Request; header(name: string): string | undefined } }) => {
    const site = c.req.header("sec-fetch-site"), dest = c.req.header("sec-fetch-dest");
    return canvasPage(c) && (!site || site === "same-origin") && (!dest || dest === "image" || dest === "empty") && c.req.header("origin") !== "null";
  };
  const desktopHeaders = { ...noStore, "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" };
  const desktopSession = (raw: string) => {
    const session = desktopSessionName(raw);
    return session && world.canvas.namesDesktop(session) ? session : undefined;
  };
  const desktopToken = (raw?: string) => (raw && /^[a-z0-9]{1,24}$/.test(raw) ? raw : undefined);
  app.get("/api/canvas/desktop/:session", (c) => {
    if (c.req.method !== "GET") return c.body(null, 405, desktopHeaders); // a HEAD would run this too, and start a capture
    if (!desktopCaller(c)) return c.json(notThePage, 403, desktopHeaders);
    const session = desktopSession(c.req.param("session"));
    if (!session) return c.json({ error: "no window on the canvas shows that session" }, 404, desktopHeaders);
    const outgoing = (c.env as { outgoing?: { destroy(): void } } | undefined)?.outgoing;
    const opened = desktopViews.open(session, { token: desktopToken(c.req.query("v")), kill: () => outgoing?.destroy() });
    if (!opened.ok) return c.json({ error: opened.error }, opened.status, desktopHeaders);
    return new Response(opened.stream, { headers: { ...desktopHeaders, "content-type": `multipart/x-mixed-replace; boundary=${opened.boundary}`, "content-security-policy": "sandbox" } });
  });
  app.get("/api/canvas/desktop/:session/status", (c) => {
    if (!desktopCaller(c)) return c.json(notThePage, 403, desktopHeaders);
    const session = desktopSession(c.req.param("session"));
    if (!session) return c.json({ error: "no window on the canvas shows that session" }, 404, desktopHeaders);
    return c.json(desktopViews.status(session, desktopToken(c.req.query("v"))), 200, desktopHeaders);
  });
  // A pilot's log, for a "pilotlog" window (pilot-log.ts). The page polls with the cursor it was given. Like the routes around it, but
  // only the page's own fetch, and no bearer token even alongside a cookie. Reads a file, so no snapshot is involved
  const pilotLogDir = path.join(process.env.HQ_DATA_DIR || path.join(path.dirname(webDist), "../../data"), "pilot-logs");
  app.get("/api/canvas/desktop/:session/log", async (c) => {
    if (c.req.method !== "GET") return c.body(null, 405, desktopHeaders);
    const dest = c.req.header("sec-fetch-dest");
    if (!desktopCaller(c) || c.req.header("authorization") || (dest && dest !== "empty")) return c.json(notThePage, 403, desktopHeaders);
    const session = desktopSessionName(c.req.param("session"));
    if (!session || !world.canvas.namesPilotLog(session)) return c.json({ error: "no log window on the canvas names that session" }, 404, desktopHeaders);
    const read = await readPilotLog(pilotLogDir, session, c.req.query("since"));
    return c.json({ ...read, gone: desktopViews.status(session).state === "gone", handoff: humanChecks.view(session) }, 200, desktopHeaders);
  });
  // The human-check handoff (pilot-human-check.ts, docs/pilot-human-check.md): a pilot's human check becomes a push, an [event], its
  // input tools turned off by the gate (pilot-gate.ts, whose file lives beside the log) and, until the check clears or ten minutes pass,
  // a way for this page alone to click, hold and type into that VM. No tool reaches any of it
  // A pilot's messages go to the channel that started it, as recorded when it started (pilot-launch.sh), and to General only when that
  // is unknown or gone: never to whichever channel happened to be used last
  const pilotChannel = (startedIn: string | undefined) => (startedIn && world.channels.has(startedIn) ? startedIn : DEFAULT_CHANNEL);
  const humanChecks = new HumanChecks(
    realHandoffHost({
      notify: (title, body, level) => void world.notify({ level, title, body }, { push: level === "warn" }),
      tellGarth: (channelId, text) => garth.event(pilotChannel(channelId), text, { operator: false }),
      // a name no session can have, so the watcher never takes it for a pilot's log
      auditFile: path.join(pilotLogDir, "_handoff-audit.jsonl"),
      gateDir: pilotLogDir,
    }),
    // a check, and control with it, ends the moment the session's runner is gone, not at the watcher's next look
    { gateDir: pilotLogDir, alive: (session) => runnerAlive(pilotLogDir, session) },
  );
  // A pilot started some other way than pilot-launch.sh has no gate: its input tools would stay on during a check
  const pilotUngated = (session: string, startedIn: string | undefined) => {
    const channelId = pilotChannel(startedIn);
    world.notify({ level: "warn", title: `Pilot without its human-check gate: ${session}`, body: `The pilot on session ${session} wasn't started through apps/hq/src/pilot-launch.sh, so nothing turns its input tools off during a human check. Stop it and start it again with pilot_start, or fix whatever launched it.`, channelId }, { push: true });
    garth.event(channelId, `The pilot on session ${session} is running without its human-check gate (it wasn't started through pilot-launch.sh), so during a human check nothing in code stops it acting. Tell the operator; pilot_stop it if they want.`, { operator: false });
  };
  // The same watcher tells G.A.R.T.H. and the operator when a run ends, however it ended, exactly once per run (docs/pilot-log.md). Each
  // step is on disk before the watcher marks it done: saveNowOrThrow throws if it isn't, so the step is tried again next time, and
  // delivered() then finds what is already in memory by the run's id, and says so only once that too is on disk
  // what this HQ has handed over itself, so a step whose save failed isn't sent again even if its turn has been taken off the queue since
  const pilotHandedOver = new Set<string>();
  const pilotAnnouncer: RunAnnouncer = {
    deliver: (step, end) => {
      const m = pilotEndMessages(end);
      const channelId = pilotChannel(end.channelId);
      if (step === "event") garth.event(channelId, m.event, { operator: false });
      else world.notify({ level: m.level, title: m.title, body: m.body, channelId, runId: end.key }, { push: m.push });
      pilotHandedOver.add(`${step} ${end.key}`);
      world.saveNowOrThrow();
    },
    delivered: (step, end) => {
      const has = (t: { text: string } | undefined) => !!t?.text.includes(`(run ${end.key})`);
      const found = pilotHandedOver.has(`${step} ${end.key}`) || (step === "notice"
        ? world.notifications.some((n) => n.runId === end.key)
        : [...world.pendingTurns.values()].some((list) => list.some(has)) || [...world.inFlightTurns.values()].some(has));
      if (found) world.saveNowOrThrow();
      return found;
    },
    // the watcher's first boot: the runs already in pilot-logs are history, told in one notice and not one by one
    history: (h) => {
      const names = h.sessions.slice(0, 8).join(", ") + (h.sessions.length > 8 ? ` and ${h.sessions.length - 8} more` : "");
      world.notify({ level: "info", title: `${h.runs} earlier pilot run${h.runs === 1 ? "" : "s"} marked as history`, body: `Headquarters began telling each pilot run's end, and found ${h.runs} run${h.runs === 1 ? "" : "s"} that had already ended (${names}). They're marked as history rather than told one by one; their logs are in data/pilot-logs. Every run from now on is told when it ends.`, runId: h.key }, { push: false });
      world.saveNowOrThrow();
    },
    historyDelivered: (h) => {
      const found = world.notifications.some((n) => n.runId === h.key);
      if (found) world.saveNowOrThrow();
      return found;
    },
  };
  if (process.env.HQ_BOOT_CHECK !== "1") new PilotLogWatch(humanChecks, { dir: pilotLogDir, channelOf: (s) => pilotChannelOf(s), announcer: pilotAnnouncer, onUngated: pilotUngated }).start();
  // Who is asking, for the handoff: only the operator's signed-in page counts, and the rest are refused there with their own name
  const handoffCaller = (c: { req: { raw: Request; header(name: string): string | undefined } }): HandoffCaller | undefined => {
    if (carRequests.has(c.req.raw)) return "car";
    if (c.req.header("authorization")) return "agent";
    if (!auth.browserOk(c.req.header("cookie"))) return "guest";
    // the page's own fetch, and nothing a frame or another site could make
    return credentialPage(c) ? "operator" : undefined;
  };
  const handoffSession = (raw: string) => {
    const session = desktopSessionName(raw);
    return session && (world.canvas.namesDesktop(session) || world.canvas.namesPilotLog(session)) ? session : undefined;
  };
  app.post("/api/canvas/desktop/:session/control", async (c) => {
    const caller = handoffCaller(c);
    if (!caller) return c.json(notThePage, 403, desktopHeaders);
    const session = handoffSession(c.req.param("session"));
    if (!session) return c.json({ error: "no window on the canvas shows that session" }, 404, desktopHeaders);
    const body = (await c.req.json().catch(() => null)) as { on?: unknown } | null;
    if (typeof body?.on !== "boolean") return c.json({ error: "on must be true or false" }, 400, desktopHeaders);
    const r = humanChecks.hold(session, body.on, caller);
    return r.ok ? c.json(humanChecks.view(session), 200, desktopHeaders) : c.json({ error: r.error }, r.status, desktopHeaders);
  });
  // The operator's "Done": they've passed the check, so the gate lets the pilot act again
  app.post("/api/canvas/desktop/:session/done", async (c) => {
    const caller = handoffCaller(c);
    if (!caller) return c.json(notThePage, 403, desktopHeaders);
    const session = handoffSession(c.req.param("session"));
    if (!session) return c.json({ error: "no window on the canvas shows that session" }, 404, desktopHeaders);
    const r = humanChecks.done(session, caller);
    return r.ok ? c.json(humanChecks.view(session), 200, desktopHeaders) : c.json({ error: r.error }, r.status, desktopHeaders);
  });
  app.post("/api/canvas/desktop/:session/input", async (c) => {
    const caller = handoffCaller(c);
    if (!caller) return c.json(notThePage, 403, desktopHeaders);
    const session = desktopSession(c.req.param("session"));
    if (!session) return c.json({ error: "no window on the canvas shows that session" }, 404, desktopHeaders);
    const r = await humanChecks.input(session, await c.req.json().catch(() => null), caller);
    return r.ok ? c.json({ ok: true, handoff: humanChecks.view(session) }, 200, desktopHeaders) : c.json({ error: r.error, handoff: humanChecks.view(session) }, r.status, desktopHeaders);
  });
  app.post("/api/canvas/desktop/:session/console", async (c) => {
    const caller = handoffCaller(c);
    if (!caller) return c.json(notThePage, 403, desktopHeaders);
    const session = handoffSession(c.req.param("session"));
    if (!session) return c.json({ error: "no window on the canvas shows that session" }, 404, desktopHeaders);
    const r = await humanChecks.openConsole(session, caller);
    return r.ok ? c.json({ ok: true, said: r.said }, 200, desktopHeaders) : c.json({ error: r.error }, r.status, desktopHeaders);
  });
  // The operator's "Censor: on/off", which affects this live view and nothing else: the pilot's screenshots don't go through here
  // and can't ask (censor-client.ts). Takes effect at the capture's next look, within a second.
  app.get("/api/canvas/desktop/:session/censor", (c) => {
    if (!desktopCaller(c)) return c.json(notThePage, 403, desktopHeaders);
    const session = desktopSession(c.req.param("session"));
    if (!session) return c.json({ error: "no window on the canvas shows that session" }, 404, desktopHeaders);
    // the handoff rides along, so the window learns of a human check from the poll it already makes
    return c.json({ ...desktopViews.censorStatus(session), handoff: humanChecks.view(session) }, 200, desktopHeaders);
  });
  app.post("/api/canvas/desktop/:session/censor", async (c) => {
    if (!desktopCaller(c)) return c.json(notThePage, 403, desktopHeaders);
    const session = desktopSession(c.req.param("session"));
    if (!session) return c.json({ error: "no window on the canvas shows that session" }, 404, desktopHeaders);
    const body = (await c.req.json().catch(() => null)) as { on?: unknown } | null;
    if (typeof body?.on !== "boolean") return c.json({ error: "on must be true or false" }, 400, desktopHeaders);
    desktopViews.setCensor(session, body.on);
    return c.json(desktopViews.censorStatus(session), 200, desktopHeaders);
  });
  // Filling a field from the host. There's no tool for this in the pilot's server, and these need the signed-in page's cookie. The
  // credential store and the phone's approval will stand in front of it later. Fields come back without values, and a fill's value
  // goes to the daemon and into the page: it's in no log and no reply, and neither is anything Edge said about it.
  const censorFor = async <T>(session: string, ask: (client: CensorClient) => Promise<T>): Promise<{ ok: true; result: T } | { ok: false }> => {
    const client = new CensorClient(session);
    try {
      await client.connect();
      return { ok: true, result: await ask(client) };
    } catch {
      return { ok: false };
    } finally {
      client.close();
    }
  };
  const noCensor = { error: "the censor isn't running for that session" };
  app.get("/api/canvas/desktop/:session/fields", async (c) => {
    if (!desktopCaller(c)) return c.json(notThePage, 403, desktopHeaders);
    const session = desktopSessionName(c.req.param("session"));
    if (!session) return c.json({ error: "no such session" }, 404, desktopHeaders);
    const r = await censorFor(session, (client) => client.fields());
    return r.ok ? c.json({ fields: r.result }, 200, desktopHeaders) : c.json(noCensor, 503, desktopHeaders);
  });
  app.post("/api/canvas/desktop/:session/fill", async (c) => {
    if (!desktopCaller(c)) return c.json(notThePage, 403, desktopHeaders);
    const session = desktopSessionName(c.req.param("session"));
    if (!session) return c.json({ error: "no such session" }, 404, desktopHeaders);
    const body = (await c.req.json().catch(() => null)) as { field?: { id?: unknown; name?: unknown; origin?: unknown }; value?: unknown } | null;
    const f = body?.field;
    const field = typeof f?.id === "string" ? { id: f.id } : typeof f?.name === "string" ? { name: f.name, ...(typeof f.origin === "string" ? { origin: f.origin } : {}) } : undefined;
    if (!field || typeof body?.value !== "string") return c.json({ error: "a fill needs field {id} or {name}, and a value" }, 400, desktopHeaders);
    const value = body.value;
    const r = await censorFor(session, (client) => client.fill(field, value));
    if (!r.ok) return c.json(noCensor, 503, desktopHeaders);
    return c.json(r.result, r.result.ok ? 200 : 422, desktopHeaders);
  });

  // Logins and cards the pilot can use and never hold (credentials.ts). For the signed-in page and nothing else: no bearer token, even
  // alongside a cookie, no car, no frame, and only the page's own fetch. No route here gives back a value, whoever is asking.
  const credentials = new Credentials({
    push: async (p) => (push.shouldPush(world.settings, ["decision"], true) ? push.send(p) : { sent: 0 }),
  });
  const credentialPage = (c: { req: { raw: Request; header(name: string): string | undefined } }) => {
    const site = c.req.header("sec-fetch-site"), dest = c.req.header("sec-fetch-dest");
    return canvasPage(c) && !c.req.header("authorization") && (!site || site === "same-origin") && (!dest || dest === "empty") && c.req.header("origin") !== "null";
  };
  credentialRoutes(app, credentials, credentialPage);
  // MakerWorld downloads with the operator's Bambu account (makerworld.ts). A sign-in code comes from this same signed-in page
  // and goes nowhere else; the phone is told only that one was emailed. A warning reaches the phone at most once a day
  startMakerWorld({
    askCode: (title, body) => {
      world.notify({ level: "info", title, body }, { push: false });
      if (push.shouldPush(world.settings, ["decision"], true)) void push.send({ title, body, tag: "makerworld-code", url: "/", level: "decision" }).catch(() => {});
    },
    warn: (title, body) => void world.notify({ level: "warn", title, body }, { push: true }),
    // Bambu's emailed code, read by HQ from the operator's Gmail when a Gmail login is saved (gmail.ts); else he's asked as before
    autoCode: (o) => gmail.waitForBambuCode(o),
    timers: process.env.HQ_BOOT_CHECK !== "1",
  });
  makerworldRoutes(app, makerworld, credentialPage);
  // Read-only Gmail (gmail.ts): a failed sign-in (a revoked app password) warns the phone at most once a day
  startGmail({ warn: (title, body) => void world.notify({ level: "warn", title, body }, { push: true }), timers: process.env.HQ_BOOT_CHECK !== "1" });
  gmailRoutes(app, gmail, credentialPage);
  // The live printer panel (printer.ts): its page, which a canvas embed {url: "/printer"} shows, and its /api/printer/* routes
  printerRoutes(app, { pageOk: (cookie, authorization) => auth.requestOk({ cookie, authorization }) });
  // A boot check is a throwaway HQ running alongside the real one: it must not take this socket from it
  if (process.env.HQ_BOOT_CHECK !== "1") startPilotSocket(credentials);

  // G.A.R.T.H.'s neural voice: one sentence in, a WAV file out
  app.get("/api/tts", (c) => c.json(voiceStatus()));
  app.post("/api/tts", async (c) => {
    const { text, voice } = await c.req.json<{ text: string; voice?: string }>();
    if (!text?.trim()) return c.json({ error: "no text" }, 400);
    try {
      const wav = await synthesize(text.slice(0, 8000), voice);
      // how HQ knows when a car reply ends: the app fetches each sentence just before it plays (car-sent-panels.ts)
      if (carRequests.has(c.req.raw)) carVoiced(text, wav);
      return new Response(wav, { headers: { "content-type": "audio/wav", "cache-control": "no-store" } });
    } catch (e) {
      if (carRequests.has(c.req.raw)) carVoiced(text, undefined); // the phone says it in its own voice instead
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
  // a task's run memory, for the 3D graph's specks (run-memory.ts): the signed-in page alone, not the bearer token the
  // MCP bridge and scripts hold (what a run read, changed and ran is the operator's to look at), and never in the snapshot
  const runMemoryCache = new RunMemoryCache((t) => world.taskEvents(t));
  // every task's counts at once, for the layout; ?ids=a,b,c (at most 400)
  app.get("/api/run-memory", async (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    const ids = (c.req.query("ids") ?? "").split(",").filter(Boolean).slice(0, 400);
    const all = [...world.tasks.values()];
    const memory: Record<string, RunSummary> = {};
    for (const id of ids) {
      const t = world.tasks.get(id);
      if (t) memory[id] = summarize(await runMemoryCache.get(t, all));
    }
    return c.json({ memory }, 200, noStore);
  });
  // one task's, with the lines behind each speck, when one is clicked
  app.get("/api/tasks/:id/run-memory", async (c) => {
    if (!canvasPage(c)) return c.json(notThePage, 403);
    const t = world.tasks.get(c.req.param("id"));
    if (!t) return c.json({ error: "no such task" }, 404);
    return c.json({ groups: await runMemoryCache.get(t, world.tasks.values()) }, 200, noStore);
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

  // which Android app may show this site with no address bar (assetlinks.ts): public, as Chrome fetches it with no cookie
  app.get("/.well-known/assetlinks.json", (c) => c.json(assetLinks(), 200, { "cache-control": "public, max-age=300" }));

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
      return url.pathname === "/" || c.req.header("accept")?.includes("text/html") ? c.redirect("/login" + (/^[a-f0-9-]{36}$/.test(url.searchParams.get("share") ?? "") ? "?share=" + url.searchParams.get("share") : ""), 303) : c.text("unauthorized", 401);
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
  // Pages get their own server so only they negotiate compression: snapshots are JSON and shrink about 4x at level 1.
  const uiWss = new WebSocketServer({
    noServer: true,
    maxPayload: UI_MAX_INBOUND,
    perMessageDeflate: { threshold: 16 * 1024, zlibDeflateOptions: { level: 1 }, serverNoContextTakeover: true, clientNoContextTakeover: true },
  });
  const uiClients = new Set<WebSocket>();
  // Snapshot pacing. A page that connects with ?ack=1 confirms each snapshot once it has applied it, and gets the next only
  // then, and only the latest state: one snapshot in flight per page however fast the world changes, so neither the
  // network path nor the page's own parsing can fall behind. Other pages get at most one per UI_UNPACED_SNAPSHOT_MS.
  type Pace = { acks: boolean; waiting: boolean; waitingSince: number; dirty: boolean; lastAt: number };
  const pace = new Map<WebSocket, Pace>();
  // one serialisation shared by every page sent the same state; dropped on any change, and after a second for what moves
  // without one (heartbeats, usage)
  let snapCache: { data: string; at: number } | null = null;
  const snapshotData = () => {
    if (!snapCache || Date.now() - snapCache.at > 1_000) {
      snapCache = { data: JSON.stringify({ type: "snapshot", state: world.snapshot() } satisfies HqToUi), at: Date.now() };
    }
    return snapCache.data;
  };
  const sendSnapshot = (ws: WebSocket) => {
    const p = pace.get(ws);
    if (p) {
      p.dirty = false;
      p.lastAt = Date.now();
      if (p.acks) (p.waiting = true), (p.waitingSince = p.lastAt);
    }
    ws.send(snapshotData());
  };
  /** Whether a page can take a snapshot now; if not, it is marked to get the latest one when it can. */
  const snapshotDue = (ws: WebSocket) => {
    const p = pace.get(ws);
    if (!p) return true;
    const ready = p.acks ? !p.waiting : Date.now() - p.lastAt >= UI_UNPACED_SNAPSHOT_MS;
    if (!ready) p.dirty = true;
    return ready;
  };
  // Pages that have stopped keeping up, with when they last made progress. ws keeps what the socket hasn't taken as
  // strings on the heap, so one page that stops reading used to hold every snapshot since, without limit.
  const behind = new Map<WebSocket, { since: number; buffered: number }>();
  const uiCounts = { skipped: 0, cutOff: 0 };
  world.uiStats = () => {
    const buffered = [...uiClients].map((ws) => ws.bufferedAmount);
    return { ui: { pages: uiClients.size, queuedBytes: buffered.reduce((a, b) => a + b, 0), maxQueuedBytes: Math.max(0, ...buffered), behind: behind.size, ...uiCounts } };
  };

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
      const ui = auth.uiUpgrade(req, url);
      if (!ui.ok) {
        // 403: signed in, but the handshake came from another page (auth.ts notOwnPage), with the same fixed reason /api/* gives; 401: not signed in
        if (ui.status === 403) {
          const body = JSON.stringify({ error: ui.reason });
          // end(), not destroy(): destroy can drop the reply before it's flushed
          socket.end(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
          return;
        }
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      uiWss.handleUpgrade(req, socket, head, (ws) => {
        uiClients.add(ws);
        pace.set(ws, { acks: url.searchParams.get("ack") === "1", waiting: false, waitingSince: 0, dirty: false, lastAt: 0 });
        world.pages = uiClients.size;
        sendSnapshot(ws);
        ws.on("message", (raw) => {
          let type: unknown;
          try {
            type = (JSON.parse(raw.toString()) as { type?: unknown })?.type;
          } catch {
            return;
          }
          const p = pace.get(ws);
          if (type !== "ack" || !p) return;
          p.waiting = false;
          if (p.dirty && !behind.has(ws) && ws.readyState === ws.OPEN) sendSnapshot(ws);
        });
        ws.on("error", () => ws.terminate());
        ws.on("close", () => (uiClients.delete(ws), behind.delete(ws), pace.delete(ws), (world.pages = uiClients.size), world.seen()));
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
    let data: string | undefined;
    for (const ws of uiClients) {
      if (ws.readyState !== ws.OPEN) continue;
      // a page that is behind gets nothing more until it has caught up, and then the latest state, which makes up for all it missed
      if (behind.has(ws)) {
        uiCounts.skipped++;
        continue;
      }
      if (ws.bufferedAmount > UI_MAX_QUEUED) {
        behind.set(ws, { since: Date.now(), buffered: ws.bufferedAmount });
        uiCounts.skipped++;
        continue;
      }
      if (msg.type === "snapshot") {
        if (snapshotDue(ws)) sendSnapshot(ws);
        continue;
      }
      ws.send((data ??= JSON.stringify(msg)));
    }
  };
  // pages that are owed the latest snapshot: unpaced ones once their interval is up, paced ones whose ack never came
  setInterval(() => {
    const now = Date.now();
    for (const [ws, p] of pace) {
      if (ws.readyState !== ws.OPEN || behind.has(ws)) continue;
      if (p.acks && p.waiting && now - p.waitingSince >= UI_STALL_MS) {
        // a page that wakes up reconnects by itself (store.ts) and is sent the latest state
        console.warn(`[api] a page hasn't confirmed a snapshot in ${Math.round((now - p.waitingSince) / 1000)} s; cutting it off`);
        uiCounts.cutOff++;
        ws.terminate();
      } else if (p.dirty && snapshotDue(ws)) {
        sendSnapshot(ws);
      }
    }
  }, 250).unref();
  setInterval(() => {
    const now = Date.now();
    for (const [ws, b] of behind) {
      if (ws.readyState !== ws.OPEN) {
        behind.delete(ws);
      } else if (ws.bufferedAmount <= UI_MAX_QUEUED / 2) {
        behind.delete(ws);
        if (snapshotDue(ws)) sendSnapshot(ws);
      } else if (ws.bufferedAmount < b.buffered) {
        // slow, not stuck
        b.since = now;
        b.buffered = ws.bufferedAmount;
      } else if (now - b.since >= UI_STALL_MS) {
        // a page that wakes up reconnects by itself (store.ts) and is sent the latest state
        console.warn(`[api] a page's socket took nothing for ${Math.round((now - b.since) / 1000)} s with ${Math.round(ws.bufferedAmount / 1024 / 1024)} MB queued; cutting it off`);
        uiCounts.cutOff++;
        behind.delete(ws);
        ws.terminate();
      }
    }
  }, 1000).unref();
  let snapTimer: NodeJS.Timeout | null = null;
  world.on("change", () => {
    snapCache = null;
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
