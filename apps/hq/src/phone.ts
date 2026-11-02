import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { Outpost } from "@hq/protocol";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { PHONE_DEVICE_ID, PRIVATE_SURFACE_PREFIX, type World } from "./world.js";
import { readSecret, removeSecret, sameSecret, writeSecret } from "./secrets.js";

/**
 * The operator's phone, for G.A.R.T.H. only (its tools in garth-tools.ts; nothing reaches outposts or tasks), through a
 * small client on the phone (scripts/phone-outpost.mjs, Node on Termux). It isn't an outpost: it has its own socket
 * (/ws/phone), its own frames (below, not @hq/protocol's), and its own credential, stored here as a hash. The token opens
 * /ws/phone and nothing else, and HQ_TOKEN doesn't open /ws/phone.
 *
 * Pairing: phone_pair makes a one-time code held in memory as a hash for 10 minutes and shows one command on screen, in a
 * panel that never reaches hq.json (PRIVATE_SURFACE_PREFIX). The code isn't in the tool result either, so it stays out
 * of the brain's session files. GET /phone/install?code= spends it and returns a script holding a new token.
 *
 * A text or call goes out only as an exact draft the operator confirmed, sent once by id within 10 minutes from the
 * channel that made it, as with signal.ts. Contacts are held in memory for a minute and never written anywhere.
 */
const FILE = "phone.json";
const DRAFT_MS = 10 * 60_000;
const CODE_MS = 10 * 60_000;
const CONTACTS_MS = 60_000;
const MAX_TEXT = 1600; // scripts/phone-outpost.mjs refuses more too
const SILENCE_LIMIT = 75_000; // the client beats every 25 s
const REFUSED_LOG_EVERY = 60_000;
const E164 = /^\+[1-9]\d{6,14}$/;
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ"; // nothing that reads as another character on a phone screen
const clientFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/phone-outpost.mjs");
// how long HQ waits for the client's answer: longer than the client's own deadline for that op, so its clear error wins
const WAIT = { "sms.send": 40_000, "call.place": 30_000, "contacts.list": 40_000, status: 25_000 } as const;
type PhoneOp = keyof typeof WAIT;
/** Errors that mean the phone did not attempt the action, so the draft stays good. Any other may have gone out. */
const NOT_ATTEMPTED = new Set(["offline", "missing", "permission", "refused"]);

interface Stored { tokenHash: string; pairedAt: number }
type Kind = "sms" | "call";
interface Draft { id: string; kind: Kind; channelId: string; number: string; label: string; text?: string; createdAt: number; sending?: boolean }
interface Contact { name: string; number: string; e164?: string }
interface Conn { ws: WebSocket; address: string; name?: string; node?: string; heard: number }
interface Pending { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export class PhoneError extends Error {
  constructor(message: string, readonly code = "failed") {
    super(message);
  }
}

const Frame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), name: z.string().optional(), node: z.string().optional() }),
  z.object({ type: z.literal("heartbeat") }),
  z.object({ type: z.literal("res"), id: z.string(), ok: z.boolean(), data: z.unknown().optional(), code: z.string().optional(), error: z.string().optional() }),
]);

let world: World | undefined;
let hq: { port: number; hostname?: string } = { port: 4800 };
let conn: Conn | null = null;
let lastSeen: number | undefined;
let lastName: string | undefined;
let pairing: { codeHash: string; expires: number; channelId: string; panel: string; timer: NodeJS.Timeout } | null = null;
let contactCache: { at: number; list: Contact[] } | null = null;
let nextReq = 1;
const pending = new Map<string, Pending>();
const drafts = new Map<string, Draft>();
const refusedLogged = new Map<string, number>();
// its own server: a smaller frame limit than the outposts', and the phone never shares their handling
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

const account = () => readSecret<Stored>(FILE);
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const bootCheck = () => process.env.HQ_BOOT_CHECK === "1"; // a throwaway HQ (scripts/supervise.mjs) has no phone

export function startPhone(w: World, opts: { port: number; hostname?: string }) {
  world = w;
  hq = opts;
  showDevice();
  setInterval(sweep, 5_000).unref();
}

export const phonePaired = () => !!account()?.tokenHash;

/** The graph and fleet_status show it as a device with no harnesses. It lives outside world.outposts, so nothing can send it fleet work. */
function showDevice() {
  if (!world) return;
  const acct = account();
  const device: Outpost | undefined = acct?.tokenHash
    ? { id: PHONE_DEVICE_ID, name: conn?.name ?? lastName ?? "Phone", platform: "android", hostname: "phone", home: "", harnesses: [], status: conn?.name !== undefined ? "online" : "offline", lastSeen: lastSeen ?? acct.pairedAt, embedded: false }
    : undefined;
  world.phoneDevice = device;
  world.changed();
}

function sweep() {
  if (conn && Date.now() - conn.heard > SILENCE_LIMIT) {
    console.log("[phone] silent; dropping the connection");
    conn.ws.terminate();
  }
}

// ── the socket ──

function refuse(socket: Duplex, status: string) {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  socket.destroy();
}

/** /ws/phone: the phone token, sent as a `token.<value>` subprotocol. Nothing else gets in, HQ_TOKEN included. */
export function phoneUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
  if (bootCheck()) return refuse(socket, "403 Forbidden");
  const address = (req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
  const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
  const token = offered.find((p) => p.startsWith("token."))?.slice(6);
  const hash = account()?.tokenHash;
  if (!token || !hash || !sameSecret(sha(token), hash)) {
    const now = Date.now();
    if (now - (refusedLogged.get(address) ?? 0) >= REFUSED_LOG_EVERY) {
      refusedLogged.set(address, now);
      console.warn(`[phone] refused a connection from ${address}: not the paired phone's token`);
    }
    return refuse(socket, "401 Unauthorized");
  }
  wss.handleUpgrade(req, socket, head, (ws) => attach(ws, address));
}

function attach(ws: WebSocket, address: string) {
  // one connection at a time. The newest wins: a phone that lost signal often leaves a half-open socket behind it
  conn?.ws.close(4409, "replaced");
  const mine: Conn = { ws, address, heard: Date.now() };
  conn = mine;
  ws.on("message", (raw) => {
    if (conn !== mine) return;
    mine.heard = Date.now();
    let msg;
    try {
      msg = Frame.parse(JSON.parse(raw.toString()));
    } catch {
      return void console.warn("[phone] ignored a malformed frame"); // never its content
    }
    switch (msg.type) {
      case "hello":
        mine.name = (msg.name ?? "").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40) || "Phone";
        mine.node = msg.node?.slice(0, 20);
        lastName = mine.name;
        lastSeen = Date.now();
        console.log(`[phone] connected: ${mine.name} from ${address}`);
        showDevice();
        break;
      case "heartbeat":
        lastSeen = Date.now();
        ws.send(JSON.stringify({ type: "beat" }));
        world?.toUi({ type: "outpost.beat", outpostId: PHONE_DEVICE_ID, lastSeen });
        break;
      case "res": {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new PhoneError(msg.error ?? "the phone reported an error", msg.code ?? "failed"));
        break;
      }
    }
  });
  ws.on("error", () => ws.terminate());
  ws.on("close", () => {
    if (conn !== mine) return;
    conn = null;
    lastSeen = Date.now();
    // whatever was on its way may have been done: "lost" lets a send report that
    for (const [id, p] of pending) clearTimeout(p.timer), p.reject(new PhoneError("the connection to the phone dropped", "lost")), pending.delete(id);
    console.log("[phone] disconnected");
    showDevice();
  });
}

function request<T>(op: PhoneOp, args: Record<string, unknown>): Promise<T> {
  const c = conn;
  if (!phonePaired()) return Promise.reject(new PhoneError("No phone is paired. Use phone_pair to show the operator the install command.", "offline"));
  if (!c || c.name === undefined || c.ws.readyState !== c.ws.OPEN) return Promise.reject(new PhoneError(`The phone isn't connected${lastSeen ? ` (last seen ${new Date(lastSeen).toLocaleString()})` : ""}. Android may have stopped Termux, or Tailscale may be off on the phone.`, "offline"));
  const id = `p${nextReq++}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => (pending.delete(id), reject(new PhoneError("the phone didn't answer in time", "no_answer"))), WAIT[op]);
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
    c.ws.send(JSON.stringify({ type: "req", id, op, args }));
  });
}

// ── pairing ──

const isTailnet = (ip: string) => {
  const [a, b] = ip.split(".").map(Number);
  return a === 100 && b >= 64 && b <= 127; // Tailscale hands out 100.64.0.0/10
};

/** Where the phone should dial: HQ_PHONE_HOST, else the address HQ is bound to, else the tailnet address, else the LAN. */
function dialAddress(): { host: string; transport: string; warning?: string } {
  const named = process.env.HQ_PHONE_HOST?.trim() || (hq.hostname && !["0.0.0.0", "::"].includes(hq.hostname) ? hq.hostname : undefined);
  const plain = "Plain HTTP over the tailnet, which Tailscale already encrypts. The code works once and lasts 10 minutes.";
  const unencrypted = "Plain HTTP that isn't on the tailnet, so anyone on this network could read the pairing code, the token and later messages. Put HQ and the phone on Tailscale, then pair again.";
  if (named) {
    if (/^(127\.|localhost$|::1$)/.test(named)) return { host: named, transport: "loopback only", warning: "HQ only listens on this machine, so the phone can't reach it. Set a real HQ_TOKEN or HQ_HOST (see the README)." };
    return isTailnet(named) || named.endsWith(".ts.net") ? { host: named, transport: plain } : { host: named, transport: "plain HTTP", warning: unencrypted };
  }
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i!.address);
  const tail = ips.find(isTailnet);
  if (tail) return { host: tail, transport: plain };
  if (ips[0]) return { host: ips[0], transport: "plain HTTP", warning: unencrypted };
  throw new PhoneError("This machine has no network address the phone could reach.");
}

function clearPairing() {
  if (!pairing) return;
  clearTimeout(pairing.timer);
  world?.closeSurface(pairing.channelId, pairing.panel);
  pairing = null;
}

function newCode() {
  let code = "";
  // rejection-free because crypto.randomInt is uniform; 10 of 30 characters is about 49 bits, for a 10 minute window
  for (let i = 0; i < 10; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

export const copyBox = (command: string) => `<div style="display:grid;gap:8px">
<textarea id="c" readonly rows="4" style="width:100%;font:13px/1.4 var(--mono),monospace;color:var(--text);background:transparent;border:1px solid var(--line);border-radius:6px;padding:8px;resize:none" onclick="this.select()">${command}</textarea>
<button style="padding:10px;font:inherit;color:var(--text);background:transparent;border:1px solid var(--line);border-radius:6px" onclick="var c=document.getElementById('c');c.select();c.setSelectionRange(0,9999);var ok=false;try{ok=document.execCommand('copy')}catch(e){};this.textContent=ok?'Copied':'Selected: long-press to copy'">Copy</button>
</div>`;

/** phone_pair: make a one-time code and put the install command on screen. The result holds neither the code nor the command. */
export function pair(channelId: string, repair = false) {
  if (bootCheck() || !world) throw new PhoneError("Pairing isn't available on this Headquarters.");
  if (phonePaired() && !repair) throw new PhoneError("A phone is already paired. Pass repair: true to replace it; its token stops working once the new code is used.");
  const where = dialAddress();
  clearPairing();
  const code = newCode();
  const panel = `${PRIVATE_SURFACE_PREFIX}${crypto.randomBytes(4).toString("hex")}`;
  const host = where.host.includes(":") ? `[${where.host}]` : where.host;
  const command = `curl -fsSL 'http://${host}:${hq.port}/phone/install?code=${code}' | sh`;
  const now = Date.now();
  pairing = { codeHash: sha(code), expires: now + CODE_MS, channelId, panel, timer: setTimeout(clearPairing, CODE_MS) };
  pairing.timer.unref();
  world.showSurface(channelId, {
    id: panel, title: "Pair your phone", createdAt: now, updatedAt: now,
    blocks: [
      { type: "text", text: "Paste this into **Termux** on the phone. It works once, for 10 minutes." },
      { type: "html", html: copyBox(command), height: 170 },
      ...(where.warning ? [{ type: "callout" as const, tone: "warn" as const, title: "Check the connection", text: where.warning }] : [{ type: "text" as const, text: where.transport }]),
    ],
  });
  return {
    panelId: panel,
    onScreen: "the install command is on the operator's screen, ready to copy; it isn't in this result",
    expiresInMinutes: 10,
    transport: where.transport,
    ...(where.warning ? { warning: where.warning } : {}),
    next: "Tell the operator to paste it into Termux. Headquarters posts a notification when it's used, and phone_status shows the phone once it connects. The operator must then grant Termux:API its SMS, Phone and Contacts permissions.",
  };
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The script /phone/install returns. Held in one function, so a transfer cut short runs nothing. */
function installScript(url: string, token: string) {
  const client = fs.readFileSync(clientFile, "utf8");
  return `#!/bin/sh
# Headquarters phone client installer. This script was made for one use and holds this phone's token.
hq_phone_install() {
  dir="$HOME/.hq-phone"
  umask 077
  mkdir -p "$dir" || exit 1
  chmod 700 "$dir"
  old="$(cat "$dir/client.pid" 2>/dev/null || true)"
  if [ -n "$old" ]; then
    case "$(ps -o args= -p "$old" 2>/dev/null)" in
      *phone-outpost*) kill "$old" 2>/dev/null; sleep 1 ;;
    esac
  fi
  cat > "$dir/phone-outpost.mjs" <<'HQ_PHONE_CLIENT_EOF'
${client}
HQ_PHONE_CLIENT_EOF
  printf '%s\\n' ${sh(token)} > "$dir/token"
  printf '%s\\n' ${sh(url)} > "$dir/url"
  chmod 600 "$dir/token" "$dir/url" "$dir/phone-outpost.mjs"
  cat > "$dir/start.sh" <<'HQ_PHONE_START_EOF'
#!/bin/sh
cd "$HOME/.hq-phone" || exit 1
if [ -f client.log ] && [ "$(wc -c < client.log)" -gt 1000000 ]; then : > client.log; fi
nohup node phone-outpost.mjs >> client.log 2>&1 < /dev/null &
HQ_PHONE_START_EOF
  chmod 700 "$dir/start.sh"

  need=""
  command -v node >/dev/null 2>&1 || need="nodejs"
  command -v termux-sms-send >/dev/null 2>&1 || need="$need termux-api"
  if [ -n "$need" ]; then
    if ! command -v pkg >/dev/null 2>&1; then
      echo "pkg isn't available, so this doesn't look like Termux. Needed: $need"
      exit 1
    fi
    echo "Installing:$need"
    # </dev/null: this script arrives on stdin, and a prompt must not read it
    if ! pkg install -y $need </dev/null; then
      echo "pkg couldn't install$need. Your token is saved, so fix that, run: pkg install$need"
      echo "then start the client with: sh ~/.hq-phone/start.sh"
      exit 1
    fi
  fi
  if ! node -e 'process.exit(typeof WebSocket === "function" ? 0 : 1)'; then
    echo "This Node has no WebSocket client. Run: pkg upgrade nodejs"
    echo "then start the client with: sh ~/.hq-phone/start.sh"
    exit 1
  fi

  sh "$dir/start.sh"

  boot="$HOME/.termux/boot"
  if [ -d "$boot" ] || pm list packages 2>/dev/null </dev/null | grep -q com.termux.boot; then
    mkdir -p "$boot"
    prefix="\${PREFIX:-/data/data/com.termux/files/usr}"
    {
      echo "#!$prefix/bin/sh"
      echo 'termux-wake-lock'
      echo 'sh "$HOME/.hq-phone/start.sh"'
    } > "$boot/hq-phone"
    chmod 700 "$boot/hq-phone"
    echo "Termux:Boot found: the client starts again after a reboot. Open the Termux:Boot app once if you never have."
  else
    echo "Termux:Boot isn't installed: after a reboot, open Termux and run: sh ~/.hq-phone/start.sh"
  fi
  echo
  echo "Done. The client is running; its log is ~/.hq-phone/client.log"
  echo "Grant Termux:API the SMS, Phone and Contacts permissions in Android settings, and set"
  echo "Termux, Termux:API and Tailscale to Unrestricted battery use so Android doesn't stop them."
}
hq_phone_install
`;
}

/** GET /phone/install: spend the code and return the install script, or null. The token exists only in that script and, hashed, here. */
export function redeemCode(code: string | undefined, address: string, now = Date.now()): string | null {
  if (bootCheck() || !code || !pairing) return null;
  if (now > pairing.expires) {
    clearPairing();
    return null;
  }
  if (!sameSecret(sha(code), pairing.codeHash)) return null;
  const { channelId } = pairing;
  const host = dialAddress().host;
  const script = (token: string) => installScript(`ws://${host.includes(":") ? `[${host}]` : host}:${hq.port}/ws/phone`, token);
  const token = crypto.randomBytes(32).toString("base64url");
  const body = script(token); // before anything is spent: a missing client file leaves the code good
  clearPairing();
  writeSecret(FILE, { tokenHash: sha(token), pairedAt: now } satisfies Stored);
  forgetPhoneState();
  conn?.ws.close(4401, "unpaired"); // a phone paired before this one
  showDevice();
  console.log(`[phone] pairing code used from ${address}`);
  world?.notify({ level: "success", title: "Phone pairing code used", body: `It was used from ${address}. If that wasn't you, ask G.A.R.T.H. to unpair the phone.`, channelId }, { push: true });
  return body;
}

function forgetPhoneState() {
  contactCache = null;
  drafts.clear();
}

/** phone_unpair: the token stops working at once, and any code on screen with it. */
export function unpair() {
  const had = phonePaired();
  clearPairing();
  removeSecret(FILE);
  forgetPhoneState();
  conn?.ws.close(4401, "unpaired");
  conn = null;
  lastSeen = undefined;
  lastName = undefined;
  showDevice();
  if (had) console.log("[phone] unpaired");
  return { unpaired: had, ...(had ? { note: "Its token no longer works. The client on the phone keeps retrying and is refused; it can be removed with: rm -rf ~/.hq-phone ~/.termux/boot/hq-phone" } : { note: "No phone was paired." }) };
}

// ── status and contacts ──

export function summary() {
  return { paired: phonePaired(), connected: conn?.name !== undefined };
}

export async function status() {
  const acct = account();
  const base = {
    paired: !!acct?.tokenHash,
    connected: conn?.name !== undefined,
    ...(acct?.pairedAt ? { pairedAt: new Date(acct.pairedAt).toISOString().slice(0, 10) } : {}),
    ...(conn?.name ?? lastName ? { name: conn?.name ?? lastName } : {}),
    ...(pairing ? { pairing: "a code is on screen, waiting to be used" } : {}),
  };
  if (!base.paired) return { ...base, note: "Not paired: use phone_pair." };
  if (!base.connected) return { ...base, ...(lastSeen ? { lastSeen: new Date(lastSeen).toLocaleString() } : {}), note: "Not connected. Android may have stopped Termux, Tailscale may be off, or the client needs starting: sh ~/.hq-phone/start.sh" };
  try {
    return { ...base, ...(await request<object>("status", {})) };
  } catch (e) {
    return { ...base, statusError: (e as Error).message };
  }
}

/** A contact's number as E.164 if it can be known: HQ_PHONE_COUNTRY_CODE (digits, e.g. 1) completes numbers saved without a country code. */
function toE164(raw: string): string | undefined {
  const s = raw.replace(/[\s().\-/]/g, "");
  if (E164.test(s)) return s;
  if (/^00[1-9]\d+$/.test(s)) return E164.test(`+${s.slice(2)}`) ? `+${s.slice(2)}` : undefined;
  const cc = process.env.HQ_PHONE_COUNTRY_CODE?.trim().replace(/^\+/, "");
  if (!cc || !/^\d{1,3}$/.test(cc) || !/^\d+$/.test(s)) return undefined;
  const national = cc === "1" && s.length === 11 && s.startsWith("1") ? s.slice(1) : s.replace(/^0/, "");
  if (cc === "1" && national.length !== 10) return undefined;
  const full = `+${cc}${national}`;
  return E164.test(full) ? full : undefined;
}

async function addressBook(now = Date.now()): Promise<Contact[]> {
  if (contactCache && now - contactCache.at < CONTACTS_MS) return contactCache.list;
  const r = await request<{ contacts: Array<{ name: string; number: string }> }>("contacts.list", {});
  const seen = new Set<string>();
  const list: Contact[] = [];
  for (const c of r.contacts ?? []) {
    const e164 = toE164(c.number);
    const key = `${c.name}\n${e164 ?? c.number}`;
    if (!c.name?.trim() || seen.has(key)) continue;
    seen.add(key);
    list.push({ name: c.name.trim(), number: c.number, ...(e164 ? { e164 } : {}) });
  }
  contactCache = { at: now, list };
  return list;
}

const fold = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();

export async function contacts(query?: string, limit = 25) {
  const book = await addressBook();
  const q = fold(query ?? "");
  const digits = q.replace(/[^\d]/g, "");
  const hits = book.filter((c) => !q || fold(c.name).includes(q) || (digits.length >= 3 && c.number.replace(/\D/g, "").includes(digits)));
  const max = Math.max(1, Math.min(100, limit));
  return {
    contacts: hits.slice(0, max).map((c) => ({ name: c.name, number: c.e164 ?? c.number, ...(c.e164 ? {} : { noCountryCode: true }) })),
    ...(hits.length > max ? { more: hits.length - max } : {}),
  };
}

/** A recipient as an E.164 number and a label to read back. Ambiguous names ask. */
async function resolve(to: string): Promise<{ number: string; label: string }> {
  const t = to?.trim();
  if (!t) throw new PhoneError("say who it's for");
  const plain = t.replace(/[\s().\-/]/g, "");
  if (/^\+?\d+$/.test(plain)) {
    const number = toE164(plain);
    if (!number) throw new PhoneError(`"${t}" isn't a full international number. It needs a + and its country code, e.g. +1…; short codes and emergency numbers aren't allowed here.`);
    const known = conn?.name !== undefined ? (await addressBook().catch(() => [])).find((c) => c.e164 === number) : undefined;
    return { number, label: known ? `${known.name} (${number})` : number };
  }
  const book = await addressBook();
  const q = fold(t);
  const exact = book.filter((c) => fold(c.name) === q);
  const found = exact.length ? exact : book.filter((c) => fold(c.name).includes(q));
  if (!found.length) throw new PhoneError(`No phone contact matches "${t}". Use phone_contacts to search, or give a number with its country code.`);
  const numbers = new Set(found.map((c) => c.e164 ?? c.number));
  if (numbers.size > 1 || new Set(found.map((c) => fold(c.name))).size > 1) {
    const options = found.slice(0, 8).map((c) => `${c.name} (${c.e164 ?? c.number})`);
    throw new PhoneError(`"${t}" matches more than one: ${options.join("; ")}. Ask the operator which, then draft again with the full name or the number.`);
  }
  const c = found[0];
  if (!c.e164) throw new PhoneError(`${c.name}'s number is saved without a country code (${c.number}). Ask the operator for the full number with its country code.`);
  return { number: c.e164, label: `${c.name} (${c.e164})` };
}

// ── drafts, sending, calling ──

function hold(kind: Kind, channelId: string, number: string, label: string, text?: string, now = Date.now()) {
  for (const [k, d] of drafts) if (now - d.createdAt > DRAFT_MS) drafts.delete(k);
  const id = `${kind === "sms" ? "smsd" : "calld"}_${crypto.randomBytes(6).toString("hex")}`;
  drafts.set(id, { id, kind, channelId, number, label, ...(text !== undefined ? { text } : {}), createdAt: now });
  return id;
}

/** phone_sms_draft: resolve the recipient and hold the exact text. Sends nothing. */
export async function smsDraft(channelId: string, to: string, text: string) {
  const body = text?.trim();
  if (!body) throw new PhoneError("the message is empty");
  if (body.includes("\0")) throw new PhoneError("the message holds a character SMS can't carry");
  if (body.length > MAX_TEXT) throw new PhoneError(`that's too long (${body.length} characters, at most ${MAX_TEXT})`);
  const r = await resolve(to);
  const id = hold("sms", channelId, r.number, r.label, body);
  return {
    draftId: id, to: r.label, text: body, expiresInMinutes: 10, sent: false,
    ...(body.length > 160 ? { note: "Over 160 characters, so it goes out as several SMS parts." } : {}),
    next: "Read the recipient and the exact text back to the operator and ask whether to send it. Call phone_sms_send with this draftId only after an explicit yes; to change anything, make a new draft.",
  };
}

/** phone_call_draft: resolve who to call. Calls nobody. */
export async function callDraft(channelId: string, to: string) {
  const r = await resolve(to);
  const id = hold("call", channelId, r.number, r.label);
  return {
    draftId: id, to: r.label, expiresInMinutes: 10, placed: false,
    next: "Read who you're about to call back to the operator and ask whether to call. Call phone_call_place with this draftId only after an explicit yes.",
  };
}

const usable = (kind: Kind, channelId: string, draftId: string, now: number) => {
  const again = kind === "sms" ? "phone_sms_draft" : "phone_call_draft";
  const d = drafts.get(draftId?.trim() ?? "");
  if (!d || d.kind !== kind) throw new PhoneError(`No such ${kind === "sms" ? "message" : "call"} draft (drafts last 10 minutes and can be used once). Make a new one with ${again} and confirm it with the operator.`, "refused");
  if (now - d.createdAt > DRAFT_MS) {
    drafts.delete(d.id);
    throw new PhoneError(`That draft has expired (10 minutes). Make a new one with ${again} and confirm it with the operator again.`, "refused");
  }
  if (d.channelId !== channelId) throw new PhoneError("That draft was made in another channel; confirm and use it there, or draft it again here.", "refused");
  if (d.sending) throw new PhoneError("That draft is already being used.", "refused");
  return d;
};

/** Run a draft once. A failure that means the phone never tried leaves the draft good; anything else spends it, since it may have gone out. */
async function fire(d: Draft, op: PhoneOp, args: Record<string, unknown>, unknown: string) {
  d.sending = true;
  try {
    await request(op, args);
    drafts.delete(d.id);
  } catch (e) {
    const err = e as PhoneError;
    if (NOT_ATTEMPTED.has(err.code)) {
      d.sending = false;
      throw err;
    }
    drafts.delete(d.id);
    throw new PhoneError(`${unknown} (${err.message}) Don't retry this draft. Ask the operator to check their phone before drafting it again.`, "unknown");
  }
}

/** phone_sms_send: send exactly one stored draft, once. */
export async function smsSend(channelId: string, draftId: string, now = Date.now()) {
  const d = usable("sms", channelId, draftId, now);
  await fire(d, "sms.send", { number: d.number, text: d.text }, "It may or may not have been sent.");
  return { sent: true, to: d.label, note: "Android accepted it. SMS gives Headquarters no delivery confirmation." };
}

/** phone_call_place: ask Android to place exactly one stored call, once. */
export async function callPlace(channelId: string, draftId: string, now = Date.now()) {
  const d = usable("call", channelId, draftId, now);
  await fire(d, "call.place", { number: d.number }, "The call may or may not have started.");
  return { to: d.label, status: "asked Android to place the call", note: "That isn't confirmation it connected: Android can block a call started from the background. Ask the operator whether it's ringing." };
}
