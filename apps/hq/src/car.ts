import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { copyBox } from "./phone.js";
import { qrSvg } from "./qr.js";
import { readSecret, removeSecret, sameSecret, writeSecret } from "./secrets.js";
import { SentenceSplitter } from "./twilio-audio.js";
import { CAR_CHANNEL, PRIVATE_SURFACE_PREFIX, type World } from "./world.js";
import type { Garth } from "./garth.js";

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
const CAR_ROUTES = new Set(["GET /api/stt", "POST /api/stt", "GET /api/tts", "POST /api/tts", "POST /api/garth", "GET /api/car/replies"]);

interface Stored { credentialHash: string; pairedAt: number }

export type CarState = "queued" | "thinking" | "speaking" | "idle";
export interface CarFrame { seq: number; state: CarState; say?: string; done?: boolean; spoke?: boolean }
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

const account = () => readSecret<Stored>(FILE);
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const bootCheck = () => process.env.HQ_BOOT_CHECK === "1"; // a throwaway HQ (scripts/supervise.mjs) has no car

export function startCar(w: World, g: Garth, opts: { port: number }) {
  world = w;
  garth = g;
  hqPort = opts.port;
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
      { type: "text", text: "While parked: scan this with the phone, or copy the text below and paste it into **G.A.R.T.H.** on the phone. It works once, for 10 minutes." },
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
    next: "Tell the operator to scan it or paste it into the G.A.R.T.H. app on the phone, while parked, and allow the microphone when asked. Headquarters posts a notification when the code is used.",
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
}

/** car_unpair: the credential stops working at once, along with any code on screen, any open stream and what it left queued or running. */
export function unpair(fromChannel?: string) {
  const had = carPaired();
  clearPairing();
  removeSecret(FILE);
  closeEverything();
  lastUsed = undefined;
  garth?.dropCarTurns();
  // not the turn saying this, which still has to answer whoever asked
  if (fromChannel !== CAR_CHANNEL) garth?.cancelTurn(CAR_CHANNEL, "the car app was unpaired");
  if (had) console.log("[car] unpaired");
  return { unpaired: had, note: had ? "Its credential no longer works. What it left queued or running in the Car channel was stopped." : "No car app was paired." };
}

export function status() {
  const acct = account();
  return {
    paired: !!acct?.credentialHash,
    ...(acct?.pairedAt ? { pairedAt: new Date(acct.pairedAt).toISOString().slice(0, 10) } : {}),
    ...(lastUsed ? { lastUsed: new Date(lastUsed).toLocaleString() } : {}),
    ...(pairing ? { pairing: "a code is on screen, waiting to be used" } : {}),
  };
}

// ── turns and their stream ──

function publish(t: CarTurn, frame: Omit<CarFrame, "seq">) {
  const full = { seq: t.frames.length + 1, ...frame };
  t.frames.push(full);
  for (const l of [...t.listeners]) l(full);
}

/** The body of POST /api/garth, from the car credential. The channel is never the caller's to choose. */
export function acceptTurn(body: { text?: unknown; messageId?: unknown; cutOff?: unknown } | null): { status: 200 | 400; json: Record<string, unknown> } {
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
  if (turns.size > MAX_TURNS) for (const [id, old] of turns) if (old.done && turns.size > MAX_TURNS) turns.delete(id);
  publish(t, { state: "queued" });
  const cutOff = body?.cutOff === true;
  const w = world;
  const splitter = new SentenceSplitter();
  let sawDelta = false;
  let before: string | undefined;
  const say = (pieces: string[]) => {
    for (const piece of pieces) {
      t.spoke = true;
      publish(t, { state: "speaking", say: piece });
    }
  };
  w.say(w.carChannel().id, "user", text);
  garth.carTurn(carContext(text, cutOff), text, cutOff, {
    started: () => {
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
      publish(t, { state: "idle", done: true, spoke: t.spoke });
    },
    listening: () => turns.get(messageId) === t,
  });
  w.rememberClientMessage(key);
  w.flush(); // on disk with the queued turn before the ack: a crash can't forget the id yet keep the turn
  return { status: 200, json: { ok: true } };
}

/** What the brain receives. Everything said is marked as speech and quoted, so "[event]" or "[system]" in it is only words. */
const carContext = (heard: string, cutOff: boolean) =>
  `[car] Spoken while driving, through speech recognition, so it may have errors.${cutOff ? " They didn't hear all of your last reply." : ""}\n\nThe operator said: "${heard}"`;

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
