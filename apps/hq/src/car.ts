import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { lastJellyfin } from "./last-jellyfin.js";
import { CarAutoplay, realCarAutoplay } from "./car-autoplay.js";
import { CarSentPanels, isSentMessagePanel, wavMs } from "./car-sent-panels.js";
import { CarAnnouncements, CarLink, DEFAULT_TTL_MS, MAX_ANNOUNCEMENT_TEXT, MAX_TTL_MS, MIN_TTL_MS, type AnnouncementOutcome, type CarAnnouncement } from "./car-announcements.js";
import { copyBox } from "./phone.js";
import { PhoneMedia, phoneMedia } from "./phone-media.js";
import { qrSvg } from "./qr.js";
import { readSecret, removeSecret, sameSecret, writeSecret } from "./secrets.js";
import { SentenceSplitter } from "./twilio-audio.js";
import { CAR_CHANNEL, PRIVATE_SURFACE_PREFIX, type World } from "./world.js";
import type { Garth } from "./garth.js";
import { Surface as SurfaceSchema, type Surface } from "@hq/protocol";

/**
 * The Android Auto panel (apps/car). Its own credential, stored here as a hash, which opens CAR_ROUTES and nothing else:
 * never the rest of /api, /ws/ui, /ws/phone or /ws/outpost. HQ_TOKEN doesn't stand in for it on the reply stream.
 *
 * Tailnet only, three ways: the internet guard in api.ts answers 404 to anything from Funnel or Cloudflare, fromTailnet
 * refuses the credential from any other address (the LAN included, since HQ listens on every interface), and the app
 * refuses to send it anywhere but HTTPS on a .ts.net name. HTTPS rather than the phone client's plain http://100.x: with
 * Tailscale off on the phone, plain HTTP to a 100.x address would hand the credential to the carrier's network, while
 * HTTPS just fails. Android also blocks cleartext by default.
 *
 * Pairing: car_pair makes a one-time code held in memory as a hash for 10 minutes and shows it in a panel that never
 * reaches hq.json (PRIVATE_SURFACE_PREFIX). The code isn't in the tool result, so it stays out of the brain's session
 * files. POST /car/pair spends it and returns a new credential, once.
 *
 * Turns: POST /api/garth from this credential always goes to the Car channel, whatever the body says, as an operator's
 * turn marked car, and never as a reboot or a voice claim. Its words reach the app only through that turn's own stream, so
 * an [event] in the Car channel or anything in another channel can't. A turn saved over a restart is dropped, not replayed
 * (garth.ts): its answer has nowhere to go, and a "yes" means nothing without what it answered.
 *
 * Announcements: the one way to speak unprompted, and only when G.A.R.T.H. decides to, with car_say. Turns' words never
 * leak onto this stream. The app holds GET /api/car/announcements open while its session runs, replays by id after a
 * reconnect and acknowledges each one. An announcement is capped text with an expiry, carries no authority and starts no
 * turn, but the next car turn is told of it, and a yes straight after one is refused like a yes after a cut-off reply. The
 * phone also reports whether it's on Android Auto at all, so car_say can tell "panel closed" from "not in the car"
 * (car-announcements.ts); HQ never places a call because of that, G.A.R.T.H. decides.
 */
const FILE = "car.json";
const CODE_MS = 10 * 60_000;
const CODE_TRIES = 10;
const TURN_KEEP_MS = 15 * 60_000; // long enough for the app to come back after a dropped connection
const MAX_TURNS = 30;
const BEAT_MS = 15_000; // keeps a stream alive through the tailscale proxy, and tells the app HQ is still there
const MAX_TEXT = 4_000;
const REFUSED_LOG_EVERY = 60_000;
const SPEAKER = "car"; // no page reads replies aloud while they're being said in the car
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const MESSAGE_ID = /^[\w-]{8,128}$/;
const TAILSCALE_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/** Exactly what the credential opens, by method and exact path. */
const CAR_ROUTES = new Set([
  "GET /api/stt", "POST /api/stt", "GET /api/tts", "POST /api/tts", "POST /api/garth", "GET /api/car/replies",
  "GET /api/car/announcements", "POST /api/car/announcements/ack", "POST /api/car/announcements/alive", "POST /api/car/presence", "POST /api/car/connected", "POST /api/car/trace",
  "GET /api/car/panels", "GET /api/car/image",
  "POST /api/car/media", "GET /api/car/media/commands", "POST /api/car/media/ack",
]);

interface Stored { credentialHash: string; pairedAt: number }

export type CarState = "queued" | "thinking" | "speaking" | "idle";
export interface CarFrame { seq: number; state: CarState; say?: string; done?: boolean; spoke?: boolean; quiet?: boolean }
interface CarTurn { id: string; frames: CarFrame[]; listeners: Set<(f: CarFrame) => void>; at: number; done: boolean; spoke: boolean }

export class CarError extends Error {}

let world: World | undefined;
let garth: Garth | undefined;
let hqPort = 4800;
let pairing: { codeHash: string; expires: number; channelId: string; panel: string; tries: number; url: string; timer: NodeJS.Timeout } | null = null;
let lastUsed: number | undefined;
let refusedAt = 0;
const turns = new Map<string, CarTurn>();
const streams = new Set<() => void>();
let announcements: CarAnnouncements | undefined;
const link = new CarLink();
const announcementStreams = new Set<{ send: (a: CarAnnouncement) => void; close: () => void }>();
const mediaStreams = new Set<{ close: () => void }>();
let runningTurn: string | undefined; // the car turn whose brain is at work now, if any
// a sent message's panel, cleared once the reply that says so has played (car-sent-panels.ts)
const sentPanels = new CarSentPanels((id) => {
  const s = world?.channels.get(CAR_CHANNEL)?.surfaces?.find((x) => x.id === id);
  if (s && isSentMessagePanel(s)) world!.closeSurface(CAR_CHANNEL, id);
});

const account = () => readSecret<Stored>(FILE);
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const bootCheck = () => process.env.HQ_BOOT_CHECK === "1"; // a throwaway HQ (scripts/supervise.mjs) has no car

export function startCar(w: World, g: Garth, opts: { port: number }) {
  world = w;
  garth = g;
  hqPort = opts.port;
  lastJellyfin.open(path.join(w.dataDir, "jellyfin-last.json"));
  lastJellyfin.attach(phoneMedia);
  announcements = new CarAnnouncements(w.carAnnouncements, () => w.persist());
  // a speaker left behind by a crash mid-turn would silence every page
  if (w.speaker === SPEAKER) {
    w.speaker = undefined;
    w.changed();
  }
  setInterval(sweep, 60_000).unref();
}

export const carPaired = () => !!account()?.credentialHash;

function sweep(now = Date.now()) {
  for (const [id, t] of turns) if (t.done && now - t.at > TURN_KEEP_MS) turns.delete(id);
}

// ── who may use it ──

const stripV4 = (a: string) => a.replace(/^::ffff:/i, "");

const isTailnetAddress = (raw: string) => {
  const a = stripV4(raw.trim());
  if (/^fd7a:115c:a1e0:/i.test(a)) return true; // Tailscale's IPv6 range
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(a);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127; // 100.64.0.0/10
};
const isLoopback = (raw: string) => /^(127\.\d+\.\d+\.\d+|::1|localhost)$/i.test(stripV4(raw.trim()));

/**
 * Whether a request came over Tailscale: straight from a tailnet address, or through `tailscale serve`, which reaches HQ
 * on loopback, with the name it was asked for in Host and the peer's address in X-Forwarded-For. A LAN device is never
 * either, nor is a tunnel with its markers stripped, which arrives from loopback with a public X-Forwarded-For.
 */
export function fromTailnet(remote: string | undefined, header: (name: string) => string | undefined): boolean {
  if (header("tailscale-funnel-request") !== undefined || header("cf-connecting-ip") !== undefined || header("cf-ray") !== undefined) return false;
  if (!remote) return false;
  if (isTailnetAddress(remote)) return true;
  if (!isLoopback(remote)) return false;
  const host = (header("host") ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!isLoopback(host) && !isTailnetAddress(host) && !host.endsWith(".ts.net")) return false;
  const forwarded = header("x-forwarded-for")?.split(",").at(-1)?.trim();
  return !forwarded || isTailnetAddress(forwarded) || isLoopback(forwarded);
}

/** Whether this is the car credential on one of its routes, over Tailscale. Anywhere else the caller treats it as no credential at all. */
export function carAuthorized(method: string, pathname: string, authorization: string | undefined, remote: string | undefined, header: (name: string) => string | undefined): boolean {
  if (bootCheck() || !CAR_ROUTES.has(`${method} ${pathname}`) || !authorization?.startsWith("Bearer ")) return false;
  const hash = account()?.credentialHash;
  if (!hash || !sameSecret(sha(authorization.slice(7)), hash)) return false;
  if (!fromTailnet(remote, header)) {
    const now = Date.now();
    if (now - refusedAt >= REFUSED_LOG_EVERY) {
      refusedAt = now;
      console.warn(`[car] refused the car's credential from ${remote ?? "unknown"}: not over Tailscale`);
    }
    return false;
  }
  lastUsed = Date.now();
  return true;
}

// ── pairing ──

function run(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(bin, args, { timeout: 4_000 }, (e, out) => (e ? reject(e) : resolve(out))));
}

/** From `tailscale status --json` and `tailscale serve status --json`: the HTTPS address on which tailscale serve reaches this HQ, if it does. */
export function serveUrl(statusJson: string, serveJson: string, port: number): string | undefined {
  try {
    const name = String(JSON.parse(statusJson)?.Self?.DNSName ?? "").replace(/\.$/, "");
    if (!name.endsWith(".ts.net")) return undefined;
    const proxy = JSON.parse(serveJson)?.Web?.[`${name}:443`]?.Handlers?.["/"]?.Proxy;
    return typeof proxy === "string" && new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${port}/?$`).test(proxy) ? `https://${name}` : undefined;
  } catch {
    return undefined;
  }
}

const NO_HTTPS = (port: number) => `Headquarters has no HTTPS address on the tailnet for the car app. On the Headquarters machine, run: tailscale serve --bg ${port}. Then ask again. HQ_CAR_URL sets the address by hand.`;

/** Where the app should reach HQ: HQ_CAR_URL, else what tailscale serve offers. Never a plain address, which is what the app would refuse. */
async function carUrl(): Promise<{ url: string; warning?: string }> {
  const named = process.env.HQ_CAR_URL?.trim().replace(/\/+$/, "");
  if (named) {
    const u = (() => {
      try {
        return new URL(named);
      } catch {
        throw new CarError(`HQ_CAR_URL isn't a URL: ${named}`);
      }
    })();
    if (u.protocol === "https:" && u.hostname.endsWith(".ts.net")) return { url: u.origin };
    if (isLoopback(u.hostname)) return { url: u.origin, warning: "This address is on this machine only, so the app will refuse it." };
    throw new CarError("HQ_CAR_URL must be an https address on a .ts.net name, because the app only works over Tailscale.");
  }
  for (const bin of [process.env.HQ_TAILSCALE_BIN, ...(process.env.HQ_TAILSCALE_BIN ? [] : ["tailscale", TAILSCALE_APP])]) {
    if (!bin) continue;
    try {
      const url = serveUrl(await run(bin, ["status", "--json"]), await run(bin, ["serve", "status", "--json"]), hqPort);
      if (url) return { url };
    } catch {
      /* not this one */
    }
  }
  throw new CarError(NO_HTTPS(hqPort));
}

function clearPairing() {
  if (!pairing) return;
  clearTimeout(pairing.timer);
  world?.closeSurface(pairing.channelId, pairing.panel);
  pairing = null;
}

function newCode() {
  let code = "";
  for (let i = 0; i < 10; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]; // about 49 bits
  return code;
}

/** car_pair: make a one-time code and put it on screen. The result holds neither the code nor the pairing text. */
export async function pair(channelId: string, repair = false) {
  if (bootCheck() || !world) throw new CarError("Pairing isn't available on this Headquarters.");
  if (carPaired() && !repair) throw new CarError("The car app is already paired. Pass repair: true to replace it; its credential stops working once the new code is used.");
  const { url, warning } = await carUrl();
  clearPairing();
  const code = newCode();
  const panel = `${PRIVATE_SURFACE_PREFIX}${crypto.randomBytes(4).toString("hex")}`;
  const link = `garth-car://pair?url=${encodeURIComponent(url)}&code=${code}`;
  const now = Date.now();
  pairing = { codeHash: sha(code), expires: now + CODE_MS, channelId, panel, tries: 0, url, timer: setTimeout(clearPairing, CODE_MS) };
  pairing.timer.unref();
  world.showSurface(channelId, {
    id: panel, title: "Pair the car app", createdAt: now, updatedAt: now,
    blocks: [
      { type: "text", text: "While parked: scan this with the phone, or copy the text below, long-press **G.A.R.T.H.** on the phone, choose **Pair car** and paste it there. It works once, for 10 minutes." },
      { type: "html", html: `<div style="display:grid;place-items:center;padding:12px">${qrSvg(link, 280)}</div>`, height: 320 },
      { type: "html", html: copyBox(link), height: 170 },
      ...(warning ? [{ type: "callout" as const, tone: "warn" as const, title: "Check the address", text: warning }] : []),
    ],
  });
  return {
    panelId: panel,
    onScreen: "the pairing code is on the operator's screen; it isn't in this result",
    expiresInMinutes: 10,
    address: url,
    ...(warning ? { warning } : {}),
    next: "Tell the operator, while parked, to scan it, or to long-press the G.A.R.T.H. icon on the phone, choose Pair car and paste it there, and to allow the microphone when asked. Headquarters posts a notification when the code is used.",
  };
}

/** POST /car/pair: spend the code and return the credential, or null. The credential exists only in this answer and, hashed, here. */
export function redeemCode(code: unknown, address: string, now = Date.now()): { credential: string; url: string } | null {
  if (bootCheck() || typeof code !== "string" || !code || !pairing) return null;
  if (now > pairing.expires) return clearPairing(), null;
  if (!sameSecret(sha(code), pairing.codeHash)) {
    if (++pairing.tries >= CODE_TRIES) {
      console.warn(`[car] pairing code withdrawn after ${CODE_TRIES} wrong tries, the last from ${address}`);
      clearPairing();
    }
    return null;
  }
  const { channelId, url } = pairing;
  const credential = crypto.randomBytes(32).toString("base64url");
  clearPairing();
  closeEverything(); // a car app paired before this one
  writeSecret(FILE, { credentialHash: sha(credential), pairedAt: now } satisfies Stored);
  lastUsed = undefined;
  console.log(`[car] pairing code used from ${address}`);
  world?.notify({ level: "success", title: "Car app pairing code used", body: `It was used from ${address}. If that wasn't you, ask G.A.R.T.H. to unpair the car app.`, channelId }, { push: true });
  return { credential, url };
}

function closeEverything() {
  for (const close of [...streams]) close();
  turns.clear();
  announcements?.clear();
  link.reset();
}

/** car_unpair: the credential stops working at once, along with any code on screen, any open stream and what it left queued or running. */
export function unpair(fromChannel?: string) {
  const had = carPaired();
  clearPairing();
  removeSecret(FILE);
  closeEverything();
  phoneMedia.clear(); // what the unpaired phone last said is no longer anyone's to act on
  lastUsed = undefined;
  garth?.dropCarTurns();
  // not the turn saying this, which still has to answer whoever asked
  if (fromChannel !== CAR_CHANNEL) garth?.cancelTurn(CAR_CHANNEL, "the car app was unpaired");
  if (had) console.log("[car] unpaired");
  return { unpaired: had, note: had ? "Its credential no longer works. What it left queued or running in the Car channel was stopped." : "No car app was paired." };
}

export function status() {
  const acct = account();
  const now = Date.now();
  const recent = announcements?.recent(now) ?? [];
  return {
    paired: !!acct?.credentialHash,
    ...(acct?.pairedAt ? { pairedAt: new Date(acct.pairedAt).toISOString().slice(0, 10) } : {}),
    ...(lastUsed ? { lastUsed: new Date(lastUsed).toLocaleString() } : {}),
    ...(pairing ? { pairing: "a code is on screen, waiting to be used" } : {}),
    delivery: link.delivery(now),
    ...(recent.length ? { announcements: recent } : {}),
  };
}

// ── announcements ──

/** car_say. The answer says what HQ knows and no more: "queued" is not "heard", and only the app's acknowledgement is "played". */
export function say(input: { text?: unknown; expiresInMinutes?: unknown }) {
  const w = world;
  if (bootCheck() || !w || !announcements) throw new CarError("The car isn't available on this Headquarters.");
  // text only: control characters go, so it can't pass for anything but words in the transcript or the next turn
  const text = typeof input.text === "string" ? input.text.replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
  if (!text) throw new CarError("Say what to announce: the text is empty.");
  if (text.length > MAX_ANNOUNCEMENT_TEXT) throw new CarError(`That's too long to say in a car: keep it under ${MAX_ANNOUNCEMENT_TEXT} characters, in a sentence or two.`);
  const minutes = input.expiresInMinutes;
  if (minutes !== undefined && typeof minutes !== "number") throw new CarError("expiresInMinutes must be a number.");
  const ttl = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, minutes === undefined || !Number.isFinite(minutes) ? DEFAULT_TTL_MS : minutes * 60_000));
  if (!carPaired()) return { state: "not-in-car" as const, paired: false, queued: false, note: "No car app is paired, so nothing was queued. Use notify_user." };
  const now = Date.now();
  const a = announcements.add(text, ttl, now);
  const expiresInMinutes = Math.round((a.expires - now) / 60_000);
  for (const s of announcementStreams) s.send(a);
  const state = link.delivery(now);
  const base = { state, paired: true, queued: true, id: a.id, expiresInMinutes };
  if (state === "spoken-queued") return { ...base, note: "The car app is connected and has this queued. That doesn't mean the operator heard it: car_status shows played once the app says it finished. If Android refuses it the audio, it's shown on the car screen instead, and car_status says notified." };
  const held = `It's held for ${expiresInMinutes} minutes and plays only if the panel is opened by then, which G.A.R.T.H. can't do: Android Auto doesn't let an app open itself.`;
  if (state === "in-car-panel-closed") return { ...base, note: `The phone is on Android Auto, but the panel isn't connected, so the operator will not hear this now. ${held}` };
  return { ...base, note: `The phone hasn't said it's on Android Auto, so as far as Headquarters knows the operator isn't in the car. ${held}` };
}

/** GET /api/car/announcements?since=: what's owed after `since`, then each new one, as server-sent events. */
export function announcementStream(since: number): Response {
  if (!announcements) return new Response(JSON.stringify({ error: "not ready" }), { status: 400, headers: { "content-type": "application/json" } });
  const store = announcements;
  const encoder = new TextEncoder();
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const write = (chunk: string) => {
        if (!open) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          finish();
          return false;
        }
      };
      const send = (a: CarAnnouncement) => {
        const now = Date.now();
        // the remaining time rather than a time of day: the phone's clock needn't agree with this one
        if (write(`id: ${a.id}\ndata: ${JSON.stringify({ id: a.id, text: a.text, ttlMs: a.expires - now })}\n\n`)) store.markSent(a.id);
      };
      const beat = setInterval(() => write(": beat\n\n"), BEAT_MS);
      beat.unref();
      // a reconnecting app may arrive before HQ has noticed its old connection die
      for (const old of [...announcementStreams]) old.close();
      const entry = { send, close: () => finish() };
      finish = () => {
        if (!open) return;
        open = false;
        clearInterval(beat);
        announcementStreams.delete(entry);
        streams.delete(finish);
        link.closed();
        try {
          controller.close();
        } catch {
          /* the far end went first */
        }
      };
      announcementStreams.add(entry);
      streams.add(finish);
      const now = Date.now();
      link.opened(now);
      for (const a of store.waiting(since, now)) send(a);
    },
    cancel: () => finish(),
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}

const OUTCOMES: ReadonlySet<unknown> = new Set<AnnouncementOutcome>(["played", "interrupted", "notified"]);
const RECORDED: Record<AnnouncementOutcome, string> = { played: "Said over the car", interrupted: "Started over the car, and the operator tapped Talk during it", notified: "Shown on the car screen, not spoken" };

/** POST /api/car/announcements/ack: how one ended. It goes in the Car channel's transcript and starts nothing. */
export function acknowledgeAnnouncement(body: { id?: unknown; outcome?: unknown } | null): { status: 200 | 400 | 404; json: Record<string, unknown> } {
  if (!Number.isSafeInteger(body?.id) || !OUTCOMES.has(body?.outcome)) return { status: 400, json: { error: "bad acknowledgement" } };
  if (!announcements || !world) return { status: 400, json: { error: "not ready" } };
  const outcome = body!.outcome as AnnouncementOutcome;
  const r = announcements.resolve(body!.id as number, outcome);
  if (!r) return { status: 404, json: { error: "no such announcement" } };
  if (r.first) world.say(world.carChannel().id, "system", `${RECORDED[outcome]}: "${r.announcement.text}"`);
  return { status: 200, json: { ok: true } };
}

/** POST /api/car/announcements/alive: a dead connection can look open from here, so the app says it's still there. */
export function announcementsAlive() {
  link.alive(Date.now());
}

/** POST /api/car/presence: whether the phone is on Android Auto, as it sees it. Only ever a true or a false. */
export function reportPresence(body: { inCar?: unknown } | null): { status: 200 | 400; json: Record<string, unknown> } {
  if (typeof body?.inCar !== "boolean") return { status: 400, json: { error: "bad report" } };
  link.reported(body.inCar, Date.now());
  if (!body.inCar) autoplay?.left();
  return { status: 200, json: { ok: true } };
}

// ── Car Songs on connecting to Android Auto (car-autoplay.ts, docs/jellyfin.md) ──

let autoplay: CarAutoplay | undefined;
export const carAutoplay = () => (autoplay ??= realCarAutoplay(() => world?.settings.carAutoplay));

/** POST /api/car/connected: the phone has just connected to Android Auto. Answered at once; what's done about it is HQ's business, logged quietly. */
export function reportConnected(body: { mediaPlaying?: unknown; inCall?: unknown } | null, ap: CarAutoplay = carAutoplay()): { status: 200 | 400; json: Record<string, unknown> } {
  if (!body || typeof body.mediaPlaying !== "boolean" || typeof body.inCall !== "boolean") return { status: 400, json: { error: "bad report" } };
  const event = { mediaPlaying: body.mediaPlaying, inCall: body.inCall };
  const wake = ap.wantsWake(event);
  void ap.connected(event).catch((e) => console.log(`[car-autoplay] failed: ${e instanceof Error ? e.message : "unknown"}`));
  return { status: 200, json: { ok: true, wake } };
}

// ── what the phone's music apps play, and controls for them (phone-media.ts, docs/jellyfin.md) ──

/** POST /api/car/media: the phone's media session, as the app reads it. Held in memory; only counts are logged. */
export function reportMedia(text: string, media: PhoneMedia = phoneMedia): { status: 200 | 400 | 413 | 429; json: Record<string, unknown> } {
  const r = media.accept(text);
  if (r.status === 429) rateLimitedLog();
  return r;
}

let lastRateLog = 0;
function rateLimitedLog() {
  const now = Date.now();
  if (now - lastRateLog < REFUSED_LOG_EVERY) return;
  lastRateLog = now;
  console.log("[car] the phone's media reports are coming too fast; some were refused");
}

/** POST /api/car/media/ack */
export function ackMedia(body: unknown, media: PhoneMedia = phoneMedia) {
  return media.ack(body);
}

/** GET /api/car/media/commands: commands for the phone's music app as server-sent events, held open for as long as the app runs its reader. */
export function mediaCommandStream(media: PhoneMedia = phoneMedia): Response {
  const encoder = new TextEncoder();
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const write = (chunk: string) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          finish();
        }
      };
      const beat = setInterval(() => write(": beat\n\n"), BEAT_MS);
      beat.unref();
      const link = { send: (frame: string) => write(`data: ${frame}\n\n`) };
      for (const old of [...mediaStreams]) old.close(); // a reconnecting app may arrive before its old connection is noticed
      const entry = { close: () => finish() };
      finish = () => {
        if (!open) return;
        open = false;
        clearInterval(beat);
        media.detach(link);
        mediaStreams.delete(entry);
        streams.delete(finish);
        try {
          controller.close();
        } catch {
          /* the far end went first */
        }
      };
      mediaStreams.add(entry);
      streams.add(finish);
      media.attach(link);
      write(": connected\n\n");
    },
    cancel: () => finish(),
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}

// ── panels ──

/**
 * The car screen's panels are the Car channel's: whatever show_ui puts there, from a car turn or, with target "car", from
 * any channel. GET /api/car/panels sends the whole set on connect and again whenever it changes, so an update in place, a
 * new one and a closed one all arrive the same way and a reconnect needs no replay. A task block is sent with its task's
 * title and status, which the car can't look up, and is re-sent as they change. Private panels (pairing codes) never go.
 */
const PANEL_SETTLE_MS = 120; // a burst of changes, such as a turn's messages, sends one set
const panelStreams = new Set<{ close: () => void }>();

type CarBlock = Surface["blocks"][number] | { type: "task"; taskId: string; title: string; status: string; outpost?: string };

export function carPanels(w: World | undefined = world): Array<Omit<Surface, "blocks"> & { blocks: CarBlock[] }> {
  const c = w?.channels.get(CAR_CHANNEL);
  return (c?.surfaces ?? [])
    .filter((s) => !s.id.startsWith(PRIVATE_SURFACE_PREFIX))
    .map((s) => ({
      ...s,
      blocks: s.blocks.map((b): CarBlock => {
        if (b.type !== "task") return b;
        const t = w!.tasks.get(b.taskId);
        if (!t) return { type: "task", taskId: b.taskId, title: "Task no longer found", status: "unknown" };
        const outpost = w!.outposts.get(t.outpostId)?.name;
        return { type: "task", taskId: b.taskId, title: t.title, status: t.status, ...(outpost ? { outpost } : {}) };
      }),
    }));
}

/** Whether the car app is holding its panel stream open now. */
export const carPanelsConnected = () => panelStreams.size > 0;

/** GET /api/car/panels: the set of panels now, then the whole set again each time it changes, as server-sent events. */
export function panelStream(): Response {
  const w = world;
  if (!w) return new Response(JSON.stringify({ error: "not ready" }), { status: 400, headers: { "content-type": "application/json" } });
  const encoder = new TextEncoder();
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      let last = "";
      let timer: NodeJS.Timeout | undefined;
      const write = (chunk: string) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          finish();
        }
      };
      const send = () => {
        timer = undefined;
        const now = JSON.stringify({ panels: carPanels(w) });
        if (now === last) return;
        last = now;
        // sentAt: HQ's clock, so the app can turn a karaoke anchor (HQ's time) into its own without trusting the clocks agree
        write(`data: ${now.slice(0, -1)},"sentAt":${Date.now()}}\n\n`);
      };
      const changed = () => {
        if (!timer) timer = setTimeout(send, PANEL_SETTLE_MS);
      };
      const beat = setInterval(() => write(": beat\n\n"), BEAT_MS);
      beat.unref();
      for (const old of [...panelStreams]) old.close(); // a reconnecting app may arrive before its old connection is noticed
      const entry = { close: () => finish() };
      finish = () => {
        if (!open) return;
        open = false;
        clearInterval(beat);
        clearTimeout(timer);
        w.off("change", changed);
        panelStreams.delete(entry);
        streams.delete(finish);
        try {
          controller.close();
        } catch {
          /* the far end went first */
        }
      };
      panelStreams.add(entry);
      streams.add(finish);
      w.on("change", changed);
      send();
    },
    cancel: () => finish(),
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}

/** GET /api/car/image?ref=: an image one of the car's panels shows, and nothing else, with its bytes checked to be a real image. */
export async function carImage(ref: string | undefined): Promise<{ bytes: Buffer; type: string } | undefined> {
  if (!ref || !world) return undefined;
  const held = carPanels().some((s) => s.blocks.some((b) => (b.type === "image" || b.type === "product") && b.source === ref));
  return held ? world.canvas.imageByRef(ref) : undefined;
}

/** Puts a panel HQ made itself (a message draft, messages read out) on the car screen, or updates the one with its id. */
export function showOnCar(id: string, title: string, blocks: Surface["blocks"]) {
  const w = world;
  if (!w) return;
  const now = Date.now();
  const prev = w.carChannel().surfaces?.find((x) => x.id === id);
  const parsed = SurfaceSchema.safeParse({ id, title, blocks, createdAt: prev?.createdAt ?? now, updatedAt: now });
  if (!parsed.success) {
    console.warn(`[car] couldn't show panel ${id}: ${parsed.error.issues[0]?.message}`);
    return;
  }
  w.showSurface(CAR_CHANNEL, parsed.data);
}

/**
 * A new message draft supersedes any older unsent one, so an edited draft replaces its panel rather than stacking a
 * second one beside it (the operator, 2026-11-26). Only draft panels go: sent ones keep their own timed close.
 */
export function supersedeDraftsOnCar(keepId: string) {
  const w = world;
  if (!w) return;
  for (const s of w.carChannel().surfaces ?? []) {
    if (s.id === keepId || !s.id.startsWith("ui_msg_")) continue;
    if (s.blocks.length && s.blocks.every((b) => b.type === "message" && b.direction === "draft")) w.closeSurface(CAR_CHANNEL, s.id);
  }
}

/** A draft's panel on the car screen now says sent: it goes once the reply of the turn that sent it has played. */
export function sentOnCar(id: string) {
  sentPanels.sent(id, runningTurn);
}

/** POST /api/tts from the car credential: the app was given these words' audio, or none if `wav` is undefined. */
export function carVoiced(text: string, wav: ArrayBuffer | undefined) {
  sentPanels.voiced(text, wav ? wavMs(wav) : undefined);
}

const TRACE_BATCH = 50;
const TRACE_LINE = 200;
const TRACE_FILE_MAX = 2_000_000;

/** POST /api/car/trace: what the car's host did, since the phone has no cable to a computer in the car. A diagnostic, so it stops at a size rather than grow. */
export function reportTrace(body: { lines?: unknown } | null, file: string): { status: 200 | 400; json: Record<string, unknown> } {
  const lines = body?.lines;
  if (!Array.isArray(lines) || lines.length > TRACE_BATCH || !lines.every((l) => typeof l === "string" && l.length <= TRACE_LINE)) return { status: 400, json: { error: "bad report" } };
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    /* the first report */
  }
  if (size < TRACE_FILE_MAX && lines.length) fs.appendFileSync(file, lines.map((line: string) => JSON.stringify({ line }) + "\n").join(""));
  return { status: 200, json: { ok: true } };
}

// ── turns and their stream ──

function publish(t: CarTurn, frame: Omit<CarFrame, "seq">) {
  const full = { seq: t.frames.length + 1, ...frame };
  t.frames.push(full);
  for (const l of [...t.listeners]) l(full);
}

/** The body of POST /api/garth, from the car credential. The channel is never the caller's to choose. */
export function acceptTurn(body: { text?: unknown; messageId?: unknown; cutOff?: unknown; tapped?: unknown } | null): { status: 200 | 400; json: Record<string, unknown> } {
  const text = typeof body?.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  const messageId = body?.messageId;
  if (!text || text.length > MAX_TEXT) return { status: 400, json: { error: "bad text" } };
  if (typeof messageId !== "string" || !MESSAGE_ID.test(messageId)) return { status: 400, json: { error: "bad messageId" } };
  if (!world || !garth) return { status: 400, json: { error: "not ready" } };
  // its own namespace among the ids world keeps, so the car can't answer for a page's message
  const key = `car:${messageId}`;
  if (world.hasClientMessage(key)) return { status: 200, json: { ok: true, duplicate: true } };
  // nothing awaits from the check above to the save below, so concurrent resends can't both get through
  const t: CarTurn = { id: messageId, frames: [], listeners: new Set(), at: Date.now(), done: false, spoke: false };
  turns.set(messageId, t);
  sentPanels.turnArrived(messageId);
  if (turns.size > MAX_TURNS) for (const [id, old] of turns) if (old.done && turns.size > MAX_TURNS) turns.delete(id);
  publish(t, { state: "queued" });
  const cutOff = body?.cutOff === true;
  const w = world;
  const splitter = new SentenceSplitter();
  let sawDelta = false;
  let before: string | undefined;
  let quiet = false; // said nothing on purpose (a song change): the app ends the turn without its no-answer line
  const say = (pieces: string[]) => {
    for (const piece of pieces) {
      t.spoke = true;
      sentPanels.said(messageId, piece);
      publish(t, { state: "speaking", say: piece });
    }
  };
  w.say(w.carChannel().id, "user", text);
  const announced = announcements?.forNextTurn(Date.now()) ?? { ended: [], pending: [] };
  garth.carTurn(carContext(text, cutOff, announced, body?.tapped === true), text, cutOff, {
    started: () => {
      runningTurn = messageId;
      before = w.speaker;
      w.speaker = SPEAKER;
      w.changed();
      publish(t, { state: "thinking" });
    },
    delta: (d) => {
      sawDelta = true;
      say(splitter.push(d));
    },
    // brains that stream send the block again when it's complete; those that don't only send this
    message: (m) => {
      const whole = sawDelta ? [] : splitter.push(`${m}\n`);
      sawDelta = false;
      say([...whole, ...splitter.flush()]);
    },
    done: () => {
      say(splitter.flush());
      if (w.speaker === SPEAKER) {
        w.speaker = before;
        w.changed();
      }
      t.done = true;
      t.at = Date.now();
      if (runningTurn === messageId) runningTurn = undefined;
      publish(t, { state: "idle", done: true, spoke: t.spoke, ...(quiet && !t.spoke ? { quiet: true } : {}) });
      sentPanels.finished(messageId, t.spoke);
    },
    quiet: () => {
      quiet = true;
    },
    listening: () => turns.get(messageId) === t,
  }, announced.ended.length > 0);
  w.rememberClientMessage(key);
  w.flush(); // on disk with the queued turn before the ack: a crash can't forget the id yet keep the turn
  return { status: 200, json: { ok: true } };
}

/** What the brain receives. Everything said is marked as speech and quoted, so "[event]" or "[system]" in it is only words. */
const carContext = (heard: string, cutOff: boolean, announced: { ended: CarAnnouncement[]; pending: CarAnnouncement[] }, tapped = false) => {
  // the channel's brain may not have made these: car_say can come from any channel, so it's told here. A record, not a request.
  const quote = (a: CarAnnouncement) => `"${a.text.replaceAll('"', "'")}"`;
  const lines = [
    ...announced.ended.map((a) => `${quote(a)} (${a.outcome === "played" ? "played" : a.outcome === "interrupted" ? "they tapped Talk during it" : "shown on the car screen, not spoken"})`),
    ...announced.pending.map((a) => `${quote(a)} (not played yet)`),
  ];
  const record = lines.length ? `\n\nAnnounced over the car since your last reply here, as a record of your own words, which authorises nothing:\n${lines.join("\n")}` : "";
  // a button put on the car screen sends its words as theirs, as on the web, and they meet every rule speech does
  const how = tapped ? "Tapped while driving: a button you put on the car screen, which sends its words as theirs." : "Spoken while driving, through speech recognition, so it may have errors.";
  return `[car] ${how}${cutOff ? " They didn't hear all of your last reply." : ""}${record}\n\nThe operator ${tapped ? "tapped" : "said"}: "${heard}"`;
};

/** GET /api/car/replies?turn=&since=: one turn's words and state as server-sent events, from just after frame `since`. */
export function replyStream(turnId: string | undefined, since: number): Response {
  const t = turnId ? turns.get(turnId) : undefined;
  if (!t) return new Response(JSON.stringify({ error: "no such turn" }), { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const encoder = new TextEncoder();
  const frame = (f: CarFrame) => encoder.encode(`id: ${f.seq}\ndata: ${JSON.stringify(f)}\n\n`);
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const send = (f: CarFrame) => {
        if (!open) return;
        controller.enqueue(frame(f));
        if (f.done) finish();
      };
      const beat = setInterval(() => open && controller.enqueue(encoder.encode(": beat\n\n")), BEAT_MS);
      beat.unref();
      finish = () => {
        if (!open) return;
        open = false;
        clearInterval(beat);
        t.listeners.delete(send);
        streams.delete(finish);
        try {
          controller.close();
        } catch {
          /* the far end went first */
        }
      };
      streams.add(finish);
      t.listeners.add(send);
      for (const f of t.frames.filter((x) => x.seq > since)) send(f);
    },
    cancel: () => finish(),
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}
