import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { speakName, type Settings } from "@hq/protocol";
import { contactList, contactsView, operatorFirstName, type StoredContact } from "./contacts.js";
import { inQuietHours } from "./push.js";
import { readSecret, secretsDir, writeSecret } from "./secrets.js";
import { trimSilence } from "./twilio-audio.js";
import { synthesize, voiceStatus } from "./voice.js";
import type { World } from "./world.js";

/**
 * G.A.R.T.H.'s own Twilio number, which can call the operator and speak one message (operator-approved 2026-11-01).
 * G.A.R.T.H. only: its tools are in garth-tools.ts under INTEGRATION_TOOLS. Destinations are the caller list in twilio.json
 * (written by scripts/twilio-setup.mjs): the operator's number, and the guests added with --caller. A tool names a caller by id,
 * never a number, and no environment variable sets one.
 *
 * The credentials in twilio.json are read for each call and go nowhere but the Authorization header of a request to
 * Twilio. No message text or phone number is stored or logged here; the call ledger holds times, SIDs and statuses.
 *
 * Two voices. "say" (the default) sends <Say> as inline TwiML, so Twilio speaks it and HQ needs no public address.
 * "play" (only with TWILIO_PUBLIC_BASE_URL) speaks in G.A.R.T.H.'s Kokoro voice: HQ holds one synthesized clip in
 * memory at an unguessable, single-use, short-lived /call-audio/<token>, the one route Twilio can fetch without a token.
 */
const FILE = "twilio.json";
const LEDGER = "twilio-calls.json";
const REAL_API = "https://api.twilio.com/2010-04-01";
/** Tests only: refused unless it is plain http to this machine, in an HQ that ignores .env. See apiBase(). */
const TEST_API_ENV = "HQ_TWILIO_TEST_API_BASE";

export const CALL_AUDIO_PATH = "/call-audio";
export const MAX_MESSAGE = 1000;
const MAX_TWIML = 4000; // Twilio's limit on the Twiml parameter
const RING_SECONDS = 30;
const TIME_LIMIT_SECONDS = 180; // a bound on the bill, whatever the message
const REQUEST_MS = 15_000;
const SYNTH_MS = 90_000;
const CLIP_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const LEDGER_KEEP = 200;

export const CALL_LIMITS = {
  minIntervalMinutes: { default: 5, min: 1, max: 1440 },
  perDay: { default: 6, min: 1, max: 100 },
};

export class TwilioError extends Error {
  /** Twilio gave no clear answer, so the call may be ringing all the same. */
  uncertain = false;
}

/** A salted scrypt hash of the inbound PIN (scripts/twilio-setup.mjs --pin). The PIN itself is stored nowhere. */
export interface PinRecord {
  alg: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  hash: string;
}
export interface Stored {
  accountSid: string;
  apiKeySid?: string; // with one, authSecret is that key's secret; without, it's the Auth Token
  authSecret: string;
  authToken?: string; // the Auth Token, for checking Twilio's signatures only: an API key secret can't do that. Never sent anywhere
  pin?: PinRecord; // the operator's
  from: string;
  to: string; // the operator's number
  /** Everyone else who may call or be called, with a profile of their own (scripts/twilio-setup.mjs --caller). Never the operator. */
  callers?: StoredCaller[];
  /** People the contact agent may ring (contacts.ts), apart from the callers: never a way in. scripts/twilio-setup.mjs --contact. */
  contacts?: StoredContact[];
  /** The operator's first name, which the contact agent introduces itself by (--operator-name). */
  operatorName?: string;
}
export interface StoredCaller {
  id: string;
  name: string;
  number: string;
  pin?: PinRecord;
  profile: "guest";
}

/** What a caller may do. "operator": everything, as before. "guest": the short list in guests.ts, enforced by the tool runner. */
export type CallerProfile = "operator" | "guest";
/** One entry of the caller list: the operator (from `to` and `pin`, as before the list), or one of `callers`. */
export interface Caller {
  id: string;
  name: string;
  number: string;
  pin?: PinRecord;
  profile: CallerProfile;
}
export const OPERATOR_CALLER = "operator";
export const CALLER_ID = /^[a-z][a-z0-9-]{0,23}$/;
interface LedgerEntry {
  id: string;
  at: number;
  urgency: "normal" | "urgent";
  sid?: string;
  status?: string;
  duration?: number;
}
/** A contact the agent rings: from contacts.ts's list, never from a tool's input. */
export interface ContactCallee {
  id: string;
  name: string;
  number: string;
}
/** What started the turn, as far as a call cares: the same shape as garth-tools' TurnCause. */
export interface CallCause {
  operator: boolean;
  taskId?: string;
  scheduled?: boolean;
  noCall?: boolean;
}

const E164 = /^\+[1-9]\d{7,14}$/;
const bootCheck = () => process.env.HQ_BOOT_CHECK === "1"; // a throwaway HQ (scripts/supervise.mjs) calls nobody
const masked = (n: string) => n.replace(/\d(?=\d{4})/g, "•");
/** Twilio's error text can quote a phone number: only the last four digits of any long digit run get through. */
const maskDigits = (s: string) => s.replace(/\+?\d{7,}/g, (d) => d.slice(0, -4).replace(/\d/g, "•") + d.slice(-4));

// ── configuration ──

type Config = { ok: true; stored: Stored } | { ok: false; reason: string };

export function config(): Config {
  const file = path.join(secretsDir(), FILE);
  let mode: number;
  try {
    mode = fs.statSync(file).mode;
  } catch {
    return { ok: false, reason: "not configured" };
  }
  if (mode & 0o077) return { ok: false, reason: "not configured: twilio.json can be read by other users on this Mac. Run pnpm twilio:setup again" };
  const s = readSecret<Partial<Stored>>(FILE);
  const complete = s && /^AC[0-9a-fA-F]{32}$/.test(s.accountSid ?? "") && (s.apiKeySid === undefined || /^SK[0-9a-fA-F]{32}$/.test(s.apiKeySid)) && typeof s.authSecret === "string" && s.authSecret && E164.test(s.from ?? "") && E164.test(s.to ?? "");
  if (!complete) return { ok: false, reason: "not configured: twilio.json is incomplete. Run pnpm twilio:setup again" };
  return { ok: true, stored: s as Stored };
}

export const twilioConfigured = () => !bootCheck() && config().ok;

/**
 * The caller list: the operator first, then each well-formed entry of `callers`. An entry that's malformed, reuses a number already
 * listed (the operator's included) or Twilio's own, or claims the operator's id or any profile but guest is left out, so it can't call
 * or be called: a hand edit can't add a second operator.
 */
export function callerList(s: Stored): Caller[] {
  const out: Caller[] = [{ id: OPERATOR_CALLER, name: "the operator", number: s.to, ...(s.pin ? { pin: s.pin } : {}), profile: "operator" }];
  for (const c of Array.isArray(s.callers) ? s.callers : []) {
    if (!c || typeof c !== "object" || typeof c.id !== "string" || !CALLER_ID.test(c.id) || c.id === OPERATOR_CALLER || c.profile !== "guest") continue;
    if (typeof c.number !== "string" || !E164.test(c.number) || c.number === s.from || out.some((x) => x.number === c.number || x.id === c.id)) continue;
    const name = typeof c.name === "string" && c.name.trim() ? c.name.replace(/\s+/g, " ").trim().slice(0, 40) : c.id;
    out.push({ id: c.id, name, number: c.number, ...(c.pin && typeof c.pin === "object" ? { pin: c.pin } : {}), profile: "guest" });
  }
  return out;
}

/** A caller by id, from the file as it is now. Undefined when Twilio isn't configured or there's no such caller. */
export function callerById(id: string): Caller | undefined {
  const cfg = config();
  return cfg.ok ? callerList(cfg.stored).find((c) => c.id === id) : undefined;
}

/** What Twilio's signatures are checked with: the Auth Token, never an API key secret, which Twilio doesn't sign with. */
export const signingToken = (s: Stored): string | undefined => s.authToken || (s.apiKeySid ? undefined : s.authSecret);

/** The real API, or for the test suite a fake on this machine. A bad override stops calls: it never falls through, and credentials never go anywhere else. */
export function apiBase(): string {
  const raw = process.env[TEST_API_ENV]?.trim();
  if (!raw) return REAL_API;
  let u: URL | undefined;
  try {
    u = new URL(raw);
  } catch {
    /* refused below */
  }
  if (process.env.HQ_NO_DOTENV !== "1" || u?.protocol !== "http:" || u.hostname !== "127.0.0.1") throw new TwilioError(`Calling is off because ${TEST_API_ENV} is set, and that is for the test suite. Remove it and restart Headquarters.`);
  return raw.replace(/\/+$/, "");
}
export const testMode = () => {
  try {
    return apiBase() !== REAL_API;
  } catch {
    return false;
  }
};

/** The https origin Twilio can fetch clips from, or undefined. Nothing else is accepted: no http, path, query or password. */
export function publicBase(): { base?: string; invalid?: boolean } {
  const raw = process.env.TWILIO_PUBLIC_BASE_URL?.trim();
  if (!raw) return {};
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" && !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash) return { base: u.origin };
  } catch {
    /* invalid below */
  }
  return { invalid: true };
}

/** A setting within its hard limits, so that neither a bad value nor a hand-edited hq.json can turn a limit off. */
function limit(v: unknown, l: { default: number; min: number; max: number }) {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(l.max, Math.max(l.min, v)) : l.default;
}
const limitsOf = (s: Settings) => ({ minIntervalMinutes: limit(s.callMinIntervalMinutes, CALL_LIMITS.minIntervalMinutes), perDay: limit(s.callsPerDay, CALL_LIMITS.perDay) });

// ── the ledger: survives restarts, so restarting can't reset a limit ──

function readLedger(): LedgerEntry[] {
  const file = path.join(secretsDir(), LEDGER);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new TwilioError("I can't read the record of past calls, so I can't tell whether another call is within the limits. I won't call until that's fixed.");
  }
  try {
    const j = JSON.parse(text) as LedgerEntry[];
    if (!Array.isArray(j)) throw new Error("not a list");
    return j;
  } catch {
    // writes are atomic, so this isn't a crash: fail closed rather than let a damaged file reset the limits
    throw new TwilioError(`The record of past calls is damaged, so I won't call until it's fixed. The operator can delete ${LEDGER} in the secrets directory if they're content to reset the limits.`);
  }
}
const saveLedger = (list: LedgerEntry[]) => writeSecret(LEDGER, list.slice(-LEDGER_KEEP));

function minutesFrom(ms: number) {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  return m < 120 ? `${m} minute${m === 1 ? "" : "s"}` : `${Math.ceil(m / 60)} hours`;
}

/**
 * Check the limits and record the attempt in one synchronous step, before anything is sent: with no await in between,
 * concurrent calls can't both pass, and a crash mid-request still counts.
 */
function reserve(world: World, urgency: LedgerEntry["urgency"], now: number): string {
  const list = readLedger();
  const { minIntervalMinutes, perDay } = limitsOf(world.settings);
  const interval = minIntervalMinutes * 60_000;
  // a clock set back makes an entry look recent: that errs towards refusing
  const last = list.at(-1);
  if (last && now - last.at < interval) throw new TwilioError(`I can't call yet: the last call was ${minutesFrom(now - last.at)} ago and calls must be at least ${minIntervalMinutes} minutes apart. Try again in ${minutesFrom(interval - (now - last.at))}.`);
  const recent = list.filter((c) => now - c.at < DAY_MS);
  if (recent.length >= perDay) throw new TwilioError(`I can't call: that's ${recent.length} calls in the last 24 hours, and the limit is ${perDay}. The next is possible in ${minutesFrom(DAY_MS - (now - recent[0].at))}.`);
  const id = crypto.randomBytes(6).toString("hex");
  saveLedger([...list, { id, at: now, urgency }]);
  return id;
}

function updateEntry(id: string, change: (e: LedgerEntry) => void) {
  const list = readLedger();
  const e = list.find((x) => x.id === id);
  if (e) change(e), saveLedger(list);
}
/** Twilio refused outright, so nothing rang: the attempt doesn't count. */
const release = (id: string) => saveLedger(readLedger().filter((x) => x.id !== id));

// ── TwiML ──

/** Characters XML 1.0 can't hold at all, escaped or not. */
const NOT_XML = /[^\t\n\r\x20-퟿-�\u{10000}-\u{10FFFF}]/gu;

export function escapeXml(text: string) {
  return text.replace(NOT_XML, "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
}
export const sayTwiml = (message: string) => `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Say>${escapeXml(speakName(message))}</Say></Response>`;
export const playTwiml = (url: string) => `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Play>${escapeXml(url)}</Play></Response>`;

// ── the clip ──

interface Clip {
  audio: Uint8Array<ArrayBuffer>;
  expires: number;
  timer: NodeJS.Timeout;
  fetched?: () => void; // the one GET that spends it
}
/** By hash of the token, in memory only. */
const clips = new Map<string, Clip>();
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const dropClip = (hash: string) => {
  const c = clips.get(hash);
  if (c) clearTimeout(c.timer), clips.delete(hash);
};

export function addClip(audio: Uint8Array<ArrayBuffer>, lifetime = CLIP_MS, fetched?: () => void): { token: string; hash: string } {
  const token = crypto.randomBytes(32).toString("base64url");
  const hash = sha(token);
  const timer = setTimeout(() => dropClip(hash), lifetime);
  timer.unref();
  clips.set(hash, { audio, expires: Date.now() + lifetime, timer, fetched });
  return { token, hash };
}

/**
 * The public route, with no token. A GET spends the clip, and only a GET: HEAD shows it exists without spending it, as
 * /phone/install guards its code. Anything but one live token gets a bare 404 that doesn't say which reason applied.
 */
export function callAudioResponse(pathname: string, method: string): Response {
  const noStore = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
  if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405, headers: noStore });
  const m = /^\/call-audio\/([A-Za-z0-9_-]{43})$/.exec(pathname);
  const hash = m ? sha(m[1]) : undefined;
  const clip = hash ? clips.get(hash) : undefined;
  if (!clip || Date.now() >= clip.expires) {
    if (hash) dropClip(hash);
    return new Response("no such clip\n", { status: 404, headers: { ...noStore, "content-type": "text/plain; charset=utf-8" } });
  }
  const headers = { ...noStore, "content-type": "audio/wav", "content-length": String(clip.audio.byteLength) };
  if (method === "HEAD") return new Response(null, { status: 200, headers });
  dropClip(hash!);
  clip.fetched?.();
  return new Response(clip.audio, { status: 200, headers });
}

/** A WAV's samples as floats. Kokoro's are 32-bit float; 16-bit PCM is read too. */
export function readWav(wav: ArrayBuffer): { rate: number; samples: Float32Array } {
  const v = new DataView(wav);
  const tag = (at: number) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));
  if (wav.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let format = 0, bits = 0, channels = 1, rate = 0;
  for (let at = 12; at + 8 <= wav.byteLength; ) {
    const size = v.getUint32(at + 4, true);
    if (tag(at) === "fmt ") {
      format = v.getUint16(at + 8, true);
      channels = v.getUint16(at + 10, true);
      rate = v.getUint32(at + 12, true);
      bits = v.getUint16(at + 22, true);
    } else if (tag(at) === "data") {
      const step = bits / 8;
      const end = Math.min(at + 8 + size, wav.byteLength);
      const n = Math.floor((end - at - 8) / (step * channels));
      if (channels !== 1 || !((format === 3 && bits === 32) || (format === 1 && bits === 16))) throw new Error("unsupported WAV format");
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = format === 3 ? v.getFloat32(at + 8 + i * 4, true) : v.getInt16(at + 8 + i * 2, true) / 32768;
      return { rate, samples };
    }
    at += 8 + size + (size & 1);
  }
  throw new Error("WAV file has no audio");
}

/** Averaging over each output sample is the low-pass that keeps speech clean going down to telephone rate. */
/**
 * A Blackman-windowed sinc low-pass, cutting at 95% of the new Nyquist, read off at each output sample's position. Without it
 * Kokoro's energy above 4 kHz, which is most of an "s", folds back into the telephone band as a rasp. Tables are per
 * fractional position, so a whole-number ratio such as 24 kHz to 8 kHz has one, and this stays a matter of milliseconds.
 */
export function downsample(samples: Float32Array, from: number, to: number) {
  if (from <= to) return samples;
  const out = new Float32Array(Math.floor((samples.length * to) / from));
  const ratio = from / to;
  const half = Math.ceil(24 * ratio); // 145 taps at 3:1, so the roll-off runs from about 3.35 to 4.25 kHz: a telephone's band is kept
  const cutoff = 0.475 / ratio; // cycles per input sample
  const tables = new Map<number, Float64Array>();
  const table = (key: number) => {
    let t = tables.get(key);
    if (t) return t;
    t = new Float64Array(2 * half + 1);
    const phase = key / 256;
    for (let k = -half; k <= half; k++) {
      const d = k - phase;
      const x = d / (half + 1);
      const sinc = d === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * d) / (Math.PI * d);
      t[k + half] = sinc * (0.42 + 0.5 * Math.cos(Math.PI * x) + 0.08 * Math.cos(2 * Math.PI * x));
    }
    tables.set(key, t);
    return t;
  };
  for (let i = 0; i < out.length; i++) {
    const at = i * ratio;
    let base = Math.floor(at);
    let key = Math.round((at - base) * 256);
    if (key === 256) (base++, (key = 0));
    const t = table(key);
    const a = Math.max(0, base - half), b = Math.min(samples.length - 1, base + half);
    let sum = 0, gain = 0;
    for (let j = a; j <= b; j++) {
      const w = t[j - base + half];
      sum += samples[j] * w;
      gain += w;
    }
    out[i] = sum / gain; // over the taps in range, so the ends of a clip keep their level
  }
  return out;
}

const PHONE_RATE = 8000;

/**
 * Kokoro's float WAV at 24 kHz, joined and turned into 8 kHz 16-bit PCM mono, the plainest WAV a telephone system can take.
 * trim: without Kokoro's own silence around each part, for a clip that has to start as soon as it's answered.
 */
export function telephoneWav(parts: ArrayBuffer[], trim = false): Uint8Array<ArrayBuffer> {
  const gap = new Float32Array(Math.round(PHONE_RATE * 0.15));
  const pieces = parts.flatMap((wav) => {
    const { rate, samples } = readWav(wav);
    const phone = downsample(samples, rate, PHONE_RATE);
    return [trim ? trimSilence(phone, PHONE_RATE) : phone, gap];
  });
  const total = pieces.reduce((n, p) => n + p.length, 0);
  const out = new ArrayBuffer(44 + total * 2);
  const v = new DataView(out);
  const put = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  put(0, "RIFF");
  v.setUint32(4, 36 + total * 2, true);
  put(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, PHONE_RATE, true);
  v.setUint32(28, PHONE_RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  put(36, "data");
  v.setUint32(40, total * 2, true);
  let at = 44;
  for (const p of pieces) for (const x of p) v.setInt16(at, Math.max(-1, Math.min(1, x)) * 32767, true), (at += 2);
  return new Uint8Array(out);
}
/** How long telephoneWav's output plays. */
export const telephoneWavMs = (wav: Uint8Array) => Math.round(((wav.byteLength - 44) / 2 / PHONE_RATE) * 1000);

/** Kokoro cuts its input off at the model's token limit, without saying so: a message goes in sentence by sentence. */
export function speechChunks(text: string, max = 300): string[] {
  const out: string[] = [];
  for (const sentence of text.split(/(?<=[.!?…])\s+/)) {
    let rest = sentence.trim();
    while (rest.length > max) {
      const space = rest.lastIndexOf(" ", max);
      const cut = space > 0 ? space : max;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/** A second of tone at Kokoro's format, so the suite can exercise this path without the model. Only in test mode. */
export function testTone(): ArrayBuffer {
  const n = 24000;
  const b = new ArrayBuffer(44 + n * 4);
  const v = new DataView(b);
  const put = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  put(0, "RIFF");
  v.setUint32(4, 36 + n * 4, true);
  put(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 3, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 24000, true);
  v.setUint32(28, 96000, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 32, true);
  put(36, "data");
  v.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++) v.setFloat32(44 + i * 4, 0.5 * Math.sin((2 * Math.PI * 440 * i) / 24000), true);
  return b;
}

/** A message or its pieces, as one clip. Past the limit it stops asking Kokoro for more, so nothing waiting on the voice queues behind it. */
export async function synthesizeClip(message: string | string[], opts: { ms?: number; trim?: boolean } = {}): Promise<Uint8Array<ArrayBuffer>> {
  const fake = testMode() && process.env.HQ_TWILIO_TEST_TTS === "tone";
  const test = fake ? process.env.HQ_TWILIO_TEST_CLIP : undefined; // the suite's way to have Kokoro fail ("fail") or take this many ms
  let gaveUp = false;
  const job = (async () => {
    if (test === "fail") throw new Error("no voice");
    if (test) await new Promise((r) => setTimeout(r, Number(test)));
    const parts: ArrayBuffer[] = [];
    for (const chunk of typeof message === "string" ? speechChunks(message) : message) {
      if (gaveUp) throw new Error("too slow");
      parts.push(fake ? testTone() : await synthesize(chunk));
    }
    return telephoneWav(parts, opts.trim);
  })();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("too slow")), opts.ms ?? SYNTH_MS)));
  try {
    return await Promise.race([job, late]);
  } finally {
    gaveUp = true;
    clearTimeout(timer);
  }
}

// ── errors G.A.R.T.H. can say ──

function explain(status: number, code: number | undefined, message: string): string {
  const said = maskDigits(message).replace(/\s+/g, " ").trim().slice(0, 200);
  const byCode: Record<number, string> = {
    21219: "Twilio refused: this is a trial account, and it can only call verified numbers. The operator's number needs verifying in the Twilio Console, under Phone Numbers, Verified Caller IDs, or the account needs upgrading.",
    21210: "Twilio refused: the number I call from isn't one this account owns or has verified. Check the Twilio number given to pnpm twilio:setup.",
    21212: "Twilio refused: the number I call from isn't valid. Check the Twilio number given to pnpm twilio:setup.",
    21211: "Twilio refused: the operator's number isn't a valid phone number. Check what was given to pnpm twilio:setup.",
    21214: "Twilio says the operator's number can't be reached at the moment.",
    21215: "Twilio refused: calls to the operator's country aren't enabled on this account. Turn it on in the Twilio Console, under Voice, Settings, Geo Permissions.",
    13227: "Twilio refused: calls to the operator's country aren't enabled on this account. Turn it on in the Twilio Console, under Voice, Settings, Geo Permissions.",
    20003: "Twilio refused the credentials: they may be wrong, revoked, or missing permission to place calls. The operator can run pnpm twilio:setup again.",
    20005: "Twilio says this account isn't active. It may be suspended, or out of funds. The operator should check the Twilio Console.",
    10001: "Twilio says this account isn't active. It may be suspended, or its balance may have reached zero. The operator should check the Twilio Console.",
    10002: "Twilio refused: this is a trial account and that needs a full account. The operator can upgrade in the Twilio Console.",
    20429: "Twilio says there are too many requests just now. Try again in a little while.",
  };
  if (code !== undefined && byCode[code]) return byCode[code];
  if (/insufficient|funds|balance|suspended/i.test(said)) return "Twilio refused: the account looks out of funds or suspended. The operator should check the balance in the Twilio Console.";
  if (status === 401 || status === 403) return byCode[20003];
  if (status === 429) return byCode[20429];
  return `Twilio refused the call${code !== undefined ? ` (error ${code})` : ""}: ${said || `status ${status}`}`;
}

// ── requests ──

function auth(s: Stored) {
  return "Basic " + Buffer.from(`${s.apiKeySid ?? s.accountSid}:${s.authSecret}`).toString("base64");
}

async function request(s: Stored, method: "GET" | "POST", suffix: string, body?: URLSearchParams): Promise<{ status: number; json: Record<string, any> }> {
  const r = await fetch(`${apiBase()}/Accounts/${encodeURIComponent(s.accountSid)}/Calls${suffix}`, {
    method,
    redirect: "error", // credentials go to Twilio and nowhere it might point us
    signal: AbortSignal.timeout(REQUEST_MS),
    headers: { authorization: auth(s), accept: "application/json", ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    ...(body ? { body: body.toString() } : {}),
  });
  const json = (await r.json().catch(() => ({}))) as Record<string, any>;
  return { status: r.status, json };
}

// ── the tools ──

const uncertain = (message: string) => {
  const e = new TwilioError(message);
  e.uncertain = true;
  return e;
};

/** Why an [event] turn may not call, or undefined when it may: callOnFailure is on and HQ itself has the task as failed. */
export function eventRefusal(world: World, cause: CallCause): string | undefined {
  const refused = "A task's event can't make me call. That needs the operator's own turn, or the callOnFailure setting for a task that failed.";
  if (world.settings.callOnFailure !== true || !cause.taskId) return refused;
  // HQ's record of the task, not anything the task said: words in its output can't make this true
  return world.tasks.get(cause.taskId)?.status === "failed" ? undefined : refused;
}

/**
 * Whom a call goes to: the operator unless `caller` names someone on the list. Anyone else only from the operator's own turn or a
 * schedule they set there (callOnFailure rings the operator alone), and a caller with no PIN yet is still callable, as an outbound
 * call needs none. Exported for twilio-call.ts, which checks the same before it holds the line.
 */
export function resolveCallee(s: Stored, caller: unknown, cause: CallCause): Caller {
  const id = caller === undefined || caller === null || caller === "" ? OPERATOR_CALLER : caller;
  if (typeof id !== "string") throw new TwilioError("caller must be a caller's id, such as \"operator\".");
  const list = callerList(s);
  const found = list.find((c) => c.id === id);
  if (!found) throw new TwilioError(`There's no caller "${id.slice(0, 40)}". I can call: ${list.map((c) => `${c.id} (${c.name})`).join(", ")}.`);
  if (found.profile !== "operator" && (!cause.operator || cause.noCall)) throw new TwilioError(`Only the operator's own turn, or a schedule they set, can make me call ${found.name}.`);
  return found;
}

/** A contact call's callee, from the contact list as it is now (contacts.ts): the same id with the same number, or no call. */
function contactCallee(s: Stored, want: ContactCallee): ContactCallee {
  const c = contactList(s).find((x) => x.id === want.id);
  if (!c || c.number !== want.number) throw new TwilioError("That contact isn't on the contact list with that number any more, so I won't call.");
  return { id: c.id, name: c.name, number: c.number };
}

/**
 * call_operator. The number comes from twilio.json alone: nothing in `input` is used as an address, only a caller's id.
 * conversation: what twilio-call.ts adds for a live call, in place of the one-way TwiML (its URLs, detection, limits).
 * prepare: runs once the limits have passed, before Twilio is asked, as the one-way clip does. It must bound itself, and not throw.
 */
export async function callOperator(world: World, input: { message?: unknown; urgency?: unknown; caller?: unknown }, cause: CallCause, conversation?: Record<string, string>, prepare?: (message: string) => Promise<void>, contact?: ContactCallee) {
  if (bootCheck()) throw new TwilioError("A throwaway Headquarters doesn't place calls.");
  const cfg = config();
  if (!cfg.ok) throw new TwilioError(`I can't call: Twilio is ${cfg.reason}. The operator can set it up by running pnpm twilio:setup in a terminal.`);
  // a schedule set during a task's event: its turn says "operator", but the operator didn't ask for this
  if (cause.scheduled && cause.noCall) throw new TwilioError("This schedule wasn't set in the operator's own turn, so it can't make me call.");
  // a contact call (twilio-call.ts placeContactCall) has checked its contact against the list already; the operator's quiet hours
  // are about ringing the operator, so the contact's own (contacts.ts) stand in for them
  // either way from the stored list, read now: a contact by id and the number its draft was made for, never a number given here
  const callee = contact ? contactCallee(cfg.stored, contact) : resolveCallee(cfg.stored, input.caller, cause);
  const message = typeof input.message === "string" ? input.message.replace(NOT_XML, "").replace(/\s+/g, " ").trim() : "";
  if (!message) throw new TwilioError("Say what the call should say: the message is empty.");
  if (message.length > MAX_MESSAGE) throw new TwilioError(`That's too long to speak on a call (${message.length} characters, at most ${MAX_MESSAGE}).`);
  if (input.urgency !== undefined && input.urgency !== "normal" && input.urgency !== "urgent") throw new TwilioError('urgency must be "normal" or "urgent".');
  // what a task's event says about urgency counts for nothing: it can't wake the operator up
  const urgency: LedgerEntry["urgency"] = cause.operator && input.urgency === "urgent" ? "urgent" : "normal";
  if (!contact && urgency !== "urgent" && inQuietHours(world.settings.quietHours)) {
    const q = world.settings.quietHours!;
    throw new TwilioError(`I won't ring now: it's within the operator's quiet hours (${q.start} to ${q.end}). Only an urgent call from the operator's own or a scheduled turn goes through.`);
  }
  // refuses a bad override before a limit is touched
  apiBase();

  // a live call has no clip to make here: what it plays is its own (prepare)
  const { base, invalid } = conversation ? { base: undefined, invalid: false } : publicBase();
  const say = sayTwiml(message);
  if (say.length > MAX_TWIML) throw new TwilioError("That message is too long once it's made safe to send, as it has so many symbols. Please shorten it.");

  const entry = reserve(world, urgency, Date.now());
  let voice: "kokoro" | "twilio" = "twilio";
  let note: string | undefined;
  let clip: { token: string; hash: string } | undefined;
  if (base) {
    try {
      clip = addClip(await synthesizeClip(message));
      voice = "kokoro";
    } catch {
      note = "Kokoro couldn't make the clip in time, so Twilio's own voice speaks instead.";
    }
  } else if (invalid) {
    note = "TWILIO_PUBLIC_BASE_URL isn't a plain https origin, so Twilio's own voice speaks instead.";
  }

  await prepare?.(message);

  let res: { status: number; json: Record<string, any> };
  try {
    res = await request(
      cfg.stored,
      "POST",
      ".json",
      new URLSearchParams({
        To: callee.number,
        From: cfg.stored.from,
        Timeout: String(RING_SECONDS),
        ...(conversation ?? { Twiml: clip ? playTwiml(`${base}${CALL_AUDIO_PATH}/${clip.token}`) : say, TimeLimit: String(TIME_LIMIT_SECONDS) }),
      }),
    );
  } catch {
    // no answer: it may have gone through, so this stays counted, and it must not be retried on its own
    if (clip) dropClip(clip.hash);
    throw uncertain("Twilio didn't answer in time, so the call may or may not have been placed. It counts toward the limits. Ask the operator whether their phone rang before trying again.");
  }
  if (res.status >= 500) {
    if (clip) dropClip(clip.hash);
    throw uncertain(`Twilio had a problem on its side (status ${res.status}), so the call may or may not have been placed. It counts toward the limits. Ask the operator whether their phone rang before trying again.`);
  }
  if (res.status < 200 || res.status >= 300 || typeof res.json.sid !== "string") {
    if (clip) dropClip(clip.hash);
    release(entry);
    throw new TwilioError(explain(res.status, typeof res.json.code === "number" ? res.json.code : undefined, typeof res.json.message === "string" ? res.json.message : ""));
  }
  const sid = res.json.sid as string;
  const status = typeof res.json.status === "string" ? res.json.status : "queued";
  updateEntry(entry, (e) => ((e.sid = sid), (e.status = status)));
  return {
    accepted: true,
    callSid: sid,
    status,
    to: masked(callee.number),
    caller: callee.id,
    voice: voice === "kokoro" ? "G.A.R.T.H.'s Kokoro voice" : "Twilio's voice",
    ...(note ? { note } : {}),
    next: "Twilio has accepted the call. That doesn't mean it was answered: check with call_status in a minute or so.",
  };
}

const FINAL = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);

function statusSentence(status: string, duration?: number) {
  switch (status) {
    case "queued":
    case "ringing":
      return { answered: null, summary: `The call is ${status === "queued" ? "waiting to go out" : "ringing"}.` };
    case "in-progress":
      return { answered: true, summary: "The call was answered and is under way." };
    case "completed":
      return { answered: true, summary: `The call was answered and lasted ${duration ?? 0} seconds. That could have been voicemail: Twilio can't tell from this.` };
    case "busy":
      return { answered: false, summary: "The line was busy." };
    case "no-answer":
      return { answered: false, summary: "Nobody answered." };
    case "canceled":
      return { answered: false, summary: "The call was cancelled before it was answered." };
    case "failed":
      return { answered: false, summary: "The call failed. The reason is in the Twilio Console's call log." };
    default:
      return { answered: null, summary: `Twilio reports the status "${status}".` };
  }
}

/** call_status: only calls HQ placed, by SID or the latest. What comes back is a few fields, never Twilio's whole record. */
export async function callStatus(callSid?: string) {
  if (bootCheck()) throw new TwilioError("A throwaway Headquarters doesn't place calls.");
  const cfg = config();
  if (!cfg.ok) throw new TwilioError(`Twilio is ${cfg.reason}.`);
  const list = readLedger().filter((c) => c.sid);
  const entry = callSid?.trim() ? list.find((c) => c.sid === callSid.trim()) : list.at(-1);
  if (!entry) throw new TwilioError(callSid?.trim() ? "That isn't a call I placed." : "I haven't placed a call yet.");
  if (!entry.status || !FINAL.has(entry.status)) {
    let res: { status: number; json: Record<string, any> };
    try {
      res = await request(cfg.stored, "GET", `/${encodeURIComponent(entry.sid!)}.json`);
    } catch {
      throw new TwilioError("Twilio didn't answer, so I can't say what became of that call yet.");
    }
    if (res.status < 200 || res.status >= 300) throw new TwilioError(explain(res.status, typeof res.json.code === "number" ? res.json.code : undefined, typeof res.json.message === "string" ? res.json.message : ""));
    const status = typeof res.json.status === "string" ? res.json.status : entry.status ?? "unknown";
    const seconds = Number(res.json.duration);
    updateEntry(entry.id, (e) => {
      e.status = status;
      if (Number.isFinite(seconds)) e.duration = seconds;
    });
    entry.status = status;
    if (Number.isFinite(seconds)) entry.duration = seconds;
  }
  return { callSid: entry.sid, placedAt: new Date(entry.at).toISOString(), urgency: entry.urgency, status: entry.status, ...(entry.duration !== undefined ? { durationSeconds: entry.duration } : {}), ...statusSentence(entry.status!, entry.duration) };
}

/** twilio_status: configured or not, masked numbers, the voice and the limits. Never a credential. */
export function status(world: World) {
  const limits = limitsOf(world.settings);
  const common = { limits: { minutesBetweenCalls: limits.minIntervalMinutes, callsPer24Hours: limits.perDay }, callOnFailure: world.settings.callOnFailure === true };
  if (bootCheck()) return { configured: false, status: "disabled: a throwaway Headquarters doesn't place calls", ...common };
  const cfg = config();
  if (!cfg.ok) return { configured: false, status: cfg.reason, note: "The operator can set it up by running pnpm twilio:setup in a terminal.", ...common };
  const { base, invalid } = publicBase();
  let used: number | "unknown" = "unknown";
  try {
    used = readLedger().filter((c) => Date.now() - c.at < DAY_MS).length;
  } catch {
    /* reported as unknown; a call would be refused with the reason */
  }
  return {
    configured: true,
    status: "configured",
    from: masked(cfg.stored.from),
    to: masked(cfg.stored.to),
    credential: cfg.stored.apiKeySid ? "API key" : "Auth Token",
    mode: base ? "play" : "say",
    voice: base ? (voiceStatus().engine === "kokoro" ? "G.A.R.T.H.'s Kokoro voice, through a one-time public clip" : "Twilio's voice, as Kokoro is off here") : "Twilio's voice",
    ...(invalid ? { publicBase: "TWILIO_PUBLIC_BASE_URL is ignored: it must be a plain https origin" } : {}),
    callsInLast24Hours: used,
    liveCalls: {
      signatures: signingToken(cfg.stored) ? "can be checked" : "can't be checked: an API key secret doesn't work for this, so run pnpm twilio:setup --auth-token",
      pin: cfg.stored.pin ? "set" : "not set, so inbound calls are refused: run pnpm twilio:setup --pin",
      publicAddress: base ? "set" : "TWILIO_PUBLIC_BASE_URL isn't set, so no live call can start",
    },
    // who may call in (each with their own PIN) and whom call_operator's caller can name. Numbers masked, PINs never shown
    callers: callerList(cfg.stored).map((c) => ({ id: c.id, name: c.name, number: masked(c.number), profile: c.profile, pin: c.pin ? "set" : `not set, so their calls are refused: the operator runs pnpm twilio:setup --pin${c.id === OPERATOR_CALLER ? "" : ` --caller ${c.id}`}` })),
    // whom contact_call_draft can name: people who agreed to AI calls. Only the operator adds them, with pnpm twilio:setup --contact
    contacts: contactsView(cfg.stored),
    contactAgent: operatorFirstName(cfg.stored) ? "ready" : "needs the operator's first name: ask them, and set it with contact_operator_name",
    ...common,
  };
}

export const summary = () => ({ configured: twilioConfigured() });
