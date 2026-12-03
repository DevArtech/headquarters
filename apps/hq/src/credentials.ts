import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { Hono } from "hono";
import type { CredentialPart, CredentialValues, FillRule, FillSetResult, FillSurvey } from "./censor-client.js";
import { CensorClient } from "./censor-client.js";
import { cleanOrder, orderPushLine, orderView, type OrderItem } from "./order-items.js";
import { isGuestSession } from "./pilot.js";
import { deviceLabel } from "./push.js";
import { ensureSecretsDir, secretsDir } from "./secrets.js";

/**
 * Logins and cards the pilot can use without holding their values (docs/credentials.md).
 *
 * Nothing here touches the world object, so nothing here reaches hq.json, a snapshot, a transcript or a task event. The files are in
 * <secrets>/credentials: store.json, which has only sealed values, and audit.jsonl, which has none.
 *
 * Logins: AES-256-GCM, with the key in a file apart from the data (~/.hq-credential-key/logins.key, or HQ_CREDENTIAL_KEY_FILE). That
 * stops someone who only has the secrets folder, a copy of it, or a stray read of store.json. It does not stop a process running as
 * this same user: it can read both, and decrypt. HQ has to be able to fill a login unattended, so nothing on this machine can stop that.
 *
 * Cards: encrypted in the operator's browser, under a key that browser made non-extractable and keeps. This file only ever holds what
 * came out of that, and can't open it. What's sealed is bound to the record's id, name and hosts, so an altered list of sites makes it
 * fail to open on the device. Approving a use sends the card here for that one fill; it's held by one running function and let go.
 *
 * Error messages are this file's own words. None quotes what it was given: a JSON.parse error would, so those are never passed on.
 */

export type CredentialKind = "login" | "card";
/**
 * What a login is for. Unset, the pilot fills it. "makerworld": the operator's Bambu Lab account, which only HQ itself uses to
 * sign in to Bambu's cloud (the MakerWorld module). The pilot isn't told it exists and can't fill it, on any site.
 */
export type CredentialUse = "makerworld" | "gmail" | "paperless" | "jellyfin" | "budgeteer" | "budgeteer-write";
export const CREDENTIAL_USES: readonly CredentialUse[] = ["makerworld", "gmail", "paperless", "jellyfin", "budgeteer", "budgeteer-write"];
/** The hosts a MakerWorld login may name: Bambu's account and cloud, and MakerWorld. */
export const MAKERWORLD_HOSTS = ["api.bambulab.com", "bambulab.com", "makerworld.com"];
/** "gmail": the operator's Gmail address and a Google app password, which only HQ's read-only IMAP reader (gmail.ts) opens. */
export const GMAIL_HOSTS = ["imap.gmail.com"];
/** The lab's tailnet DNS suffix (HQ_TAILNET in .env, e.g. mytailnet.ts.net): the full tailnet names of the lab's services are built from it. */
export const TAILNET = process.env.HQ_TAILNET || "tailnet-example.ts.net";
/**
 * "paperless": the API token of the Paperless-ngx user "garth" (the username), which only HQ's Paperless client (paperless.ts) sends,
 * and only to these hosts: the lab's tailnet name, short and in full.
 */
export const PAPERLESS_HOSTS = ["paperless", `paperless.${TAILNET}`];
/**
 * "jellyfin": a Jellyfin API key made for Headquarters (docs/jellyfin.md); the username is the operator's Jellyfin user id (32 hex
 * digits), whose sessions HQ may control. Only HQ's Jellyfin client (jellyfin.ts) sends it, and only to these hosts: the public name
 * and the tailnet's, in case the lab publishes one.
 */
export const JELLYFIN_HOSTS = ["jellyfin.artzima.dev", "jellyfin", `jellyfin.${TAILNET}`];
/**
 * "budgeteer" and "budgeteer-write": the operator's Budgeteer API tokens, a Read one and a Read-and-write one (docs/budgeteer.md), which
 * only HQ's Budgeteer client (budgeteer.ts) sends, in the Authorization header, and only to these hosts: the lab's tailnet name, short and
 * in full. scripts/budgeteer-setup.sh saves them; the username is just "garth".
 */
export const BUDGETEER_HOSTS = ["budgeteer", `budgeteer.${TAILNET}`];
/** A Budgeteer API token: bgt_ and 43 base64url characters. */
const BUDGETEER_TOKEN = /^bgt_[A-Za-z0-9_-]{43}$/;
/** A Jellyfin API key and a Jellyfin user id: 32 hex digits each. */
const JELLYFIN_HEX = /^[0-9a-f]{32}$/i;
/** A Django REST Framework token: 40 hex digits. */
const DRF_TOKEN = /^[0-9a-f]{40}$/;
/** A Google app password: 16 letters, which Google shows in groups of four. */
const APP_PASSWORD = /^[a-z]{16}$/i;

interface SealedAtRest {
  iv: string;
  data: string;
  /** GCM's tag, for a login. A card's is on the end of data, as WebCrypto leaves it. */
  tag?: string;
}

interface CredentialRecord {
  id: string;
  name: string;
  kind: CredentialKind;
  label: string;
  sites: string[];
  payHosts: string[];
  parts: CredentialPart[];
  /** Which browser holds a card's key. */
  device?: { id: string; label: string };
  /** A login only HQ uses. Part of what its seal is bound to, so it can't be taken off to hand the login to the pilot. */
  use?: CredentialUse;
  /**
   * An HQ-held session (kind "session" in the file only): a sign-in HQ made with a "use" login, sealed like one. Never listed,
   * never filled, never shown: HQ alone reads it back (readSession).
   */
  session?: true;
  sealed: SealedAtRest;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

/** What may be shown of a credential, to the page or to G.A.R.T.H. */
export interface CredentialInfo {
  name: string;
  kind: CredentialKind;
  label: string;
  sites: string[];
  payHosts: string[];
  parts: CredentialPart[];
  device?: string;
  use?: CredentialUse;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

export interface AuditEntry {
  at: number;
  credential: string;
  kind: CredentialKind;
  session: string;
  outcome: "filled" | "refused" | "denied" | "expired" | "failed" | "abandoned";
  site?: string;
  frames?: string[];
  device?: string;
  reason?: string;
}

const LOGIN_PARTS: CredentialPart[] = ["username", "password"];
const CARD_PARTS: CredentialPart[] = ["number", "expiry", "code", "postal", "cardholder"];
const MAX_VALUE = 1024;
const APPROVAL_MS = 2 * 60_000;
/** A pilot denied a moment ago can't keep buzzing the phone until someone taps the wrong button. */
const AFTER_DENIAL_MS = 30_000;

// ── files ──

const storeDir = () => ensureSecretsDir("credentials");
const storeFile = () => path.join(storeDir(), "store.json");
const auditFile = () => path.join(storeDir(), "audit.jsonl");
export const pilotSocketPath = () => process.env.HQ_PILOT_SOCKET?.trim() || path.join(secretsDir(), "pilot-fill.sock");

/** Apart from the data: outside the secrets folder, so that a copy of that folder doesn't hold what opens it. */
export function loginKeyFile(): string {
  return process.env.HQ_CREDENTIAL_KEY_FILE?.trim() || path.join(os.homedir(), ".hq-credential-key", "logins.key");
}

function readRecords(): CredentialRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile(), "utf8")) as { credentials?: CredentialRecord[] };
    return Array.isArray(parsed.credentials) ? parsed.credentials : [];
  } catch {
    return [];
  }
}

function writeRecords(credentials: CredentialRecord[]) {
  const file = storeFile();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, credentials }, null, 1), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

const infoOf = (r: CredentialRecord): CredentialInfo => ({
  name: r.name, kind: r.kind, label: r.label, sites: r.sites, payHosts: r.payHosts, parts: r.parts,
  ...(r.device ? { device: r.device.label } : {}), ...(r.use ? { use: r.use } : {}),
  createdAt: r.createdAt, updatedAt: r.updatedAt, ...(r.lastUsedAt ? { lastUsedAt: r.lastUsedAt } : {}),
});

/** Names, kinds, labels and sites: everything that can be said of what's here. Read fresh, so it holds nothing between calls. */
export const credentialSummaries = (): CredentialInfo[] => readRecords().filter((r) => !r.session).map(infoOf);

function loginKey(create: boolean): Buffer {
  const file = loginKeyFile();
  try {
    const key = fs.readFileSync(file);
    if (key.length !== 32) throw new Error("wrong size");
    return key;
  } catch (e) {
    if (!create || (e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("the key for logins can't be read");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  const key = crypto.randomBytes(32);
  // wx: two saves at once can't each write a different key
  fs.writeFileSync(file, key, { mode: 0o600, flag: "wx" });
  return key;
}

/** What a record's sealed value is bound to. The browser builds the same bytes (apps/web/src/credential-device.ts). */
export const boundTo = (r: { id: string; name: string; kind: CredentialKind; sites: string[]; payHosts: string[]; use?: CredentialUse; session?: true }) =>
  // a login with a use, and a session, add it: one without stays bound to what it always was
  JSON.stringify(r.use || r.session ? ["hq-credential-v1", r.id, r.name, r.kind, r.sites, r.payHosts, r.use ?? null, r.session ? "session" : "login"] : ["hq-credential-v1", r.id, r.name, r.kind, r.sites, r.payHosts]);

function sealLogin(r: Pick<CredentialRecord, "id" | "name" | "kind" | "sites" | "payHosts" | "use" | "session">, values: unknown): SealedAtRest {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", loginKey(true), iv);
  cipher.setAAD(Buffer.from(boundTo(r)));
  const data = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}

function openLogin(r: CredentialRecord): CredentialValues {
  return openSealed(r) as CredentialValues;
}

function openSealed(r: CredentialRecord): unknown {
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", loginKey(false), Buffer.from(r.sealed.iv, "base64"));
    decipher.setAAD(Buffer.from(boundTo(r)));
    decipher.setAuthTag(Buffer.from(r.sealed.tag ?? "", "base64"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(r.sealed.data, "base64")), decipher.final()]).toString("utf8")) as unknown;
  } catch {
    throw new Error("this login can't be opened, so it needs entering again");
  }
}

// ── checking what comes in ──

class BadInput extends Error {}
const refuse = (why: string): never => {
  throw new BadInput(why);
};

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** Exact hostnames, lower case, sorted, no repeats: the browser seals against this same form. */
export function normalHosts(raw: unknown, what: string): string[] {
  if (!Array.isArray(raw) || raw.length > 32) return refuse(`${what} must be a list of hostnames`);
  for (const h of raw) if (typeof h !== "string" || !HOST.test(h) || h.length > 253) return refuse(`${what} must be exact hostnames, such as shop.example.com, with no https:// and no wildcard`);
  return [...new Set(raw as string[])].sort();
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const CARD_LABEL = /^(Visa|Mastercard|American Express|Discover|Card) ····\d{4}$/;
const LONG_DIGITS = /\d{9}/;

function checkName(name: unknown): string {
  if (typeof name !== "string" || !NAME.test(name)) return refuse("A name is 1 to 64 letters, digits, spaces, dots, dashes or underscores");
  // a name goes to the pilot and to G.A.R.T.H.
  if (LONG_DIGITS.test(name)) return refuse("A name can't hold a long run of digits: names are shown to the pilot");
  return name;
}

const isValue = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_VALUE;

function checkLabel(raw: unknown, secrets: string[]): string {
  const label = typeof raw === "string" ? raw.trim() : "";
  if (!label) return "Login";
  if (label.length > 64 || LONG_DIGITS.test(label)) return refuse("A label is at most 64 characters, with no long run of digits");
  const lower = label.toLowerCase();
  if (secrets.some((s) => s.length >= 3 && lower.includes(s.toLowerCase()))) return refuse("A label is shown on screen and to G.A.R.T.H., so it can't hold the username or password");
  return label;
}

const CARD_NUMBER = /^\d{12,19}$/;
const EXPIRY = /^(0[1-9]|1[0-2])\/\d{2}$/;
const CODE = /^\d{3,4}$/;

function checkCardValues(raw: unknown, label: string, parts: CredentialPart[]): CredentialValues | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const v = raw as Record<string, unknown>;
  const out: CredentialValues = {};
  for (const part of parts) {
    const value = v[part];
    if (!isValue(value)) return undefined;
    out[part] = value;
  }
  if (!CARD_NUMBER.test(out.number ?? "") || !EXPIRY.test(out.expiry ?? "") || !CODE.test(out.code ?? "")) return undefined;
  // HQ can't read the card, and so can't compare it with anything but what it was told at the start
  if (!label.endsWith(`····${out.number!.slice(-4)}`)) return undefined;
  return out;
}

// ── the fills ──

/** The daemon's side of a fill, so tests can stand in for a browser. */
export interface FillPort {
  survey(rule: FillRule): Promise<FillSurvey>;
  fill(rule: FillRule, values: CredentialValues): Promise<FillSetResult>;
  close(): void;
}

export interface CredentialDeps {
  /** Throws if there's no censor for this session. */
  censor?: (session: string) => Promise<FillPort>;
  /** Tell the operator's devices. How many it reached. */
  push?: (p: { title: string; body: string; tag: string; url: string; level: "decision" }) => Promise<{ sent: number }>;
  now?: () => number;
  approvalMs?: number;
  afterDenialMs?: number;
}

export async function realCensor(session: string): Promise<FillPort> {
  const client = new CensorClient(session);
  await client.connect();
  return {
    survey: (rule) => client.surveyFill(rule),
    fill: (rule, values) => client.fillSet(rule, values),
    close: () => client.close(),
  };
}

export type PilotAnswer = { ok: true; filled: CredentialPart[]; missing: CredentialPart[] } | { ok: false; reason: string };

/** What the page may know of a request waiting for its tap. */
export interface PendingView {
  id: string;
  name: string;
  label: string;
  site: string;
  frames: string[];
  page: string;
  amount?: string;
  /**
   * What the order is for, read by HQ from the browser (order-items.ts) and never from the pilot. Shown to the operator and used for
   * nothing else. Empty when the page's items couldn't be read.
   */
  items: OrderItem[];
  /** "this page", or "earlier page on <host> at <time>": always the same host as `site`. */
  itemsFrom?: string;
  itemsAt?: number;
  subtotal?: string;
  tax?: string;
  tip?: string;
  /** The items don't add up to the page's subtotal. */
  itemsWarning?: string;
  expiresAt: number;
  device?: { id: string; label: string };
}

type Answer = { kind: "values"; values: CredentialValues; device?: string; done: (r: PilotAnswer) => void } | { kind: "denied"; device?: string } | { kind: "mismatch"; device?: string } | { kind: "expired" } | { kind: "abandoned" };

interface Pending extends PendingView {
  session: string;
  credentialId: string;
  answer: (a: Answer) => void;
  timer: NodeJS.Timeout;
}

export class Credentials {
  private censor: (session: string) => Promise<FillPort>;
  private push: NonNullable<CredentialDeps["push"]>;
  private now: () => number;
  private approvalMs: number;
  private afterDenialMs: number;
  private pending = new Map<string, Pending>();
  private deniedAt = new Map<string, number>();

  constructor(deps: CredentialDeps = {}) {
    this.censor = deps.censor ?? realCensor;
    this.push = deps.push ?? (async () => ({ sent: 0 }));
    this.now = deps.now ?? Date.now;
    this.approvalMs = deps.approvalMs ?? APPROVAL_MS;
    this.afterDenialMs = deps.afterDenialMs ?? AFTER_DENIAL_MS;
  }

  // ── entry, from the signed-in page ──

  list = () => credentialSummaries();

  private save(next: CredentialRecord, replace: boolean) {
    const records = readRecords();
    const had = records.find((r) => !r.session && r.name.toLowerCase() === next.name.toLowerCase());
    if (had && !replace) return refuse(`There's already a credential called ${had.name}: replace it, or choose another name`);
    if (had) next.createdAt = had.createdAt;
    if (had) this.cancelFor(had.id);
    writeRecords([...records.filter((r) => r !== had), next]);
    return infoOf(next);
  }

  /** The password and username arrive in the clear, as HQ has to be able to use them with nobody there. They're sealed and let go. */
  addLogin(body: unknown): CredentialInfo {
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const name = checkName(b.name);
    const sites = normalHosts(b.sites, "Sites");
    if (!sites.length) return refuse("A login needs at least one site");
    const payHosts = normalHosts(b.payHosts ?? [], "Other hosts");
    const use = b.use === undefined || b.use === null || b.use === "" ? undefined : CREDENTIAL_USES.includes(b.use as CredentialUse) ? (b.use as CredentialUse) : refuse("That isn't something a login can be for");
    if (use === "makerworld" && (payHosts.length || sites.some((h) => !MAKERWORLD_HOSTS.includes(h)))) return refuse(`A MakerWorld login can name only ${MAKERWORLD_HOSTS.join(", ")}`);
    if (use === "gmail" && (payHosts.length || sites.some((h) => !GMAIL_HOSTS.includes(h)))) return refuse(`A Gmail login can name only ${GMAIL_HOSTS.join(", ")}`);
    if (use === "paperless" && (payHosts.length || sites.some((h) => !PAPERLESS_HOSTS.includes(h)))) return refuse(`A Paperless login can name only ${PAPERLESS_HOSTS.join(", ")}`);
    if ((use === "budgeteer" || use === "budgeteer-write") && (payHosts.length || sites.some((h) => !BUDGETEER_HOSTS.includes(h)))) return refuse(`A Budgeteer token can name only ${BUDGETEER_HOSTS.join(", ")}`);
    if (use === "jellyfin" && (payHosts.length || sites.some((h) => !JELLYFIN_HOSTS.includes(h)))) return refuse(`A Jellyfin login can name only ${JELLYFIN_HOSTS.join(", ")}`);
    if (!isValue(b.username) || !isValue(b.password)) return refuse(`A login needs a username and a password, each up to ${MAX_VALUE} characters`);
    let username = b.username, password = b.password;
    if (use === "paperless") {
      username = username.trim();
      password = password.trim();
      if (!DRF_TOKEN.test(password)) return refuse("That isn't a Paperless API token: those are 40 hex digits (scripts/paperless-setup.sh makes one)");
    }
    if (use === "budgeteer" || use === "budgeteer-write") {
      username = username.trim();
      password = password.trim();
      if (!BUDGETEER_TOKEN.test(password)) return refuse("That isn't a Budgeteer API token: those are bgt_ and 43 more characters (Budgeteer, Settings → API tokens)");
    }
    if (use === "jellyfin") {
      username = username.trim().replace(/-/g, "").toLowerCase();
      password = password.trim().toLowerCase();
      if (!JELLYFIN_HEX.test(username)) return refuse("A Jellyfin login's username is the operator's Jellyfin user id (32 hex digits)");
      if (!JELLYFIN_HEX.test(password)) return refuse("That isn't a Jellyfin API key: those are 32 hex digits (scripts/jellyfin-setup.sh makes one)");
    }
    if (use === "gmail") {
      // stored without Google's spaces; anything but 16 letters is the account password or a typo, and IMAP would refuse it anyway
      username = username.trim();
      password = password.replace(/\s+/g, "");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) return refuse("A Gmail login's username is the Gmail address");
      if (!APP_PASSWORD.test(password)) return refuse("That isn't an app password: Google's are 16 letters, made at myaccount.google.com/apppasswords. Don't use the Google account's own password");
    }
    if (name.toLowerCase().includes(password.toLowerCase())) return refuse("The name can't hold the password");
    const label = checkLabel(b.label, [username, password]);
    const now = this.now();
    const shape = { id: crypto.randomUUID(), name, kind: "login" as const, sites, payHosts, ...(use ? { use } : {}) };
    return this.save({ ...shape, label, parts: LOGIN_PARTS, sealed: sealLogin(shape, { username, password }), createdAt: now, updatedAt: now }, b.replace === true);
  }

  /** A card arrives already sealed, by a key HQ never sees. A body with a card's values in the clear is refused, not stored. */
  addCard(body: unknown, userAgent?: string): CredentialInfo {
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    for (const part of CARD_PARTS) if (part in b) return refuse("A card's values never come here in the clear: this page should have sealed them first");
    const name = checkName(b.name);
    const id = typeof b.id === "string" && /^[0-9a-f-]{36}$/.test(b.id) ? b.id : refuse("A card needs an id from its device");
    const sites = normalHosts(b.sites, "Sites");
    if (!sites.length) return refuse("A card needs at least one site");
    const payHosts = normalHosts(b.payHosts ?? [], "Payment box hosts");
    if (JSON.stringify(sites) !== JSON.stringify(b.sites) || JSON.stringify(payHosts) !== JSON.stringify(b.payHosts ?? [])) return refuse("Sites must be sent sorted and without repeats");
    const label = typeof b.label === "string" && CARD_LABEL.test(b.label) ? b.label : refuse("A card's label is its brand and last four digits, and nothing else");
    const parts = Array.isArray(b.parts) ? (b.parts as unknown[]).filter((p): p is CredentialPart => CARD_PARTS.includes(p as CredentialPart)) : [];
    for (const required of ["number", "expiry", "code"] as const) if (!parts.includes(required)) return refuse("A card needs a number, an expiry and a security code");
    const deviceId = typeof b.deviceId === "string" && /^[0-9a-f-]{36}$/.test(b.deviceId) ? b.deviceId : refuse("A card needs the id of the device that holds its key");
    const sealed = b.sealed as { iv?: unknown; data?: unknown } | undefined;
    const iv = typeof sealed?.iv === "string" ? Buffer.from(sealed.iv, "base64") : undefined;
    const data = typeof sealed?.data === "string" ? Buffer.from(sealed.data, "base64") : undefined;
    if (iv?.length !== 12 || !data || data.length < 32 || data.length > 8192) return refuse("A card must arrive sealed");
    // a page gone wrong that sent the card merely encoded would show here
    if (/\d{12,19}/.test(data.toString("latin1")) || /\d{12,19}/.test(String(sealed?.data))) return refuse("That doesn't look sealed: it holds a card number");
    const now = this.now();
    return this.save({
      id, name, kind: "card", label, sites, payHosts, parts: CARD_PARTS.filter((p) => parts.includes(p)),
      device: { id: deviceId, label: `${deviceLabel(userAgent)} ${deviceId.slice(0, 6)}` },
      sealed: { iv: iv.toString("base64"), data: data.toString("base64") }, createdAt: now, updatedAt: now,
    }, b.replace === true);
  }

  remove(name: string): boolean {
    const records = readRecords();
    const had = records.find((r) => r.name === name && !r.session);
    if (!had) return false;
    this.cancelFor(had.id);
    writeRecords(records.filter((r) => r !== had));
    return true;
  }

  private cancelFor(credentialId: string) {
    for (const p of [...this.pending.values()]) {
      if (p.credentialId !== credentialId) continue;
      this.settle(p.id);
      p.answer({ kind: "abandoned" });
    }
  }

  private settle(id: string) {
    const p = this.pending.get(id);
    if (!p) return undefined;
    this.pending.delete(id);
    clearTimeout(p.timer);
    return p;
  }

  // ── the audit ──

  private audit(entry: Omit<AuditEntry, "at">) {
    const line: AuditEntry = { at: this.now(), ...entry };
    try {
      fs.appendFileSync(auditFile(), JSON.stringify(line) + "\n", { mode: 0o600 });
    } catch (e) {
      console.warn(`[credentials] the audit could not be written: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
    }
  }

  auditLog(last = 50): AuditEntry[] {
    try {
      return fs.readFileSync(auditFile(), "utf8").trim().split("\n").slice(-last).reverse().map((l) => JSON.parse(l) as AuditEntry);
    } catch {
      return [];
    }
  }

  private used(id: string) {
    const records = readRecords();
    const r = records.find((x) => x.id === id);
    if (!r) return;
    r.lastUsedAt = this.now();
    writeRecords(records);
  }

  // ── the pilot ──

  /** Names and kinds. There's no way from here to anything else. */
  pilotList() {
    return readRecords().filter((r) => !r.use && !r.session).map((r) => ({ name: r.name, kind: r.kind }));
  }

  /**
   * The one thing the pilot can do with a credential. Its answer is ok and which parts went in, or a plain reason. It says nothing of
   * what any value is, or how long, and nothing in a call can name a page, a host or a value: those come from the browser and the store.
   */
  async pilotFill(session: string, name: unknown, field: unknown, abandoned?: AbortSignal): Promise<PilotAnswer> {
    // a guest's session (pilot.ts names them all so): no login or card goes in, whichever is asked for, and the phone isn't troubled
    if (isGuestSession(session)) {
      this.audit({ credential: typeof name === "string" ? name.slice(0, 80) : "", kind: "login", session, outcome: "refused", reason: "a guest's session" });
      return { ok: false, reason: "This session was started for a guest, and nothing saved can be filled in it." };
    }
    const record = typeof name === "string" ? readRecords().find((r) => r.name === name && !r.session) : undefined;
    if (!record) return { ok: false, reason: "There's no credential of that name." };
    // the same answer as no such name would say too much less than it hides: this one says only that the pilot can't have it
    if (record.use) {
      this.audit({ credential: record.name, kind: record.kind, session, outcome: "refused", reason: `kept for ${record.use}` });
      return { ok: false, reason: "That login is kept for Headquarters' own use, and the pilot can't fill it anywhere." };
    }
    const only = field === undefined || field === null || field === "" ? undefined : field;
    if (only !== undefined && !record.parts.includes(only as CredentialPart)) return { ok: false, reason: `This credential has no part called that. It has: ${record.parts.join(", ")}.` };
    const rule: FillRule = { topHosts: record.sites, frameHosts: [...record.sites, ...record.payHosts], parts: record.parts, ...(only ? { only: only as CredentialPart } : {}) };
    const base = { credential: record.name, kind: record.kind, session };

    let port: FillPort;
    try {
      port = await this.censor(session);
    } catch {
      this.audit({ ...base, outcome: "refused", reason: "no censor" });
      return { ok: false, reason: "The censor isn't running for this session, so nothing can be filled." };
    }
    try {
      const survey = await port.survey(rule).catch(() => ({ ok: false, error: "the censor didn't answer" }) as const);
      if (!survey.ok) {
        this.audit({ ...base, outcome: "refused", reason: survey.error });
        return { ok: false, reason: `Not filled: ${survey.error}.` };
      }
      return record.kind === "login" ? await this.fillLogin(record, rule, port, base) : await this.fillCard(record, rule, survey, port, base, abandoned);
    } finally {
      port.close();
    }
  }

  private async fillLogin(record: CredentialRecord, rule: FillRule, port: FillPort, base: Pick<AuditEntry, "credential" | "kind" | "session">): Promise<PilotAnswer> {
    let values: CredentialValues | undefined;
    try {
      values = openLogin(record);
    } catch (e) {
      this.audit({ ...base, outcome: "failed", reason: "couldn't be opened" });
      return { ok: false, reason: `Not filled: ${(e as Error).message}.` };
    }
    const result = await port.fill(rule, values).catch(() => ({ ok: false, error: "the censor didn't answer" }) as const);
    values = undefined;
    return this.finish(record, result, base);
  }

  private finish(record: CredentialRecord, result: FillSetResult, base: Pick<AuditEntry, "credential" | "kind" | "session">, device?: string): PilotAnswer {
    if (!result.ok) {
      this.audit({ ...base, outcome: "failed", reason: result.error, ...(device ? { device } : {}) });
      return { ok: false, reason: `Not filled: ${result.error}.` };
    }
    this.used(record.id);
    this.audit({ ...base, outcome: "filled", site: result.topHost, frames: result.frames, ...(device ? { device } : {}) });
    return { ok: true, filled: result.filled, missing: result.missing };
  }

  private async fillCard(record: CredentialRecord, rule: FillRule, survey: FillSurvey & { ok: true }, port: FillPort, base: Pick<AuditEntry, "credential" | "kind" | "session">, abandoned?: AbortSignal): Promise<PilotAnswer> {
    const where = { site: survey.topHost, frames: survey.frames };
    const refused = (reason: string, outcome: AuditEntry["outcome"]): PilotAnswer => {
      this.audit({ ...base, ...where, outcome, reason });
      return { ok: false, reason };
    };
    if ([...this.pending.values()].some((p) => p.session === base.session || p.credentialId === record.id)) return refused("A card request is already waiting for the operator.", "refused");
    const lastDenied = this.deniedAt.get(`${base.session}|${record.id}`);
    if (lastDenied !== undefined && this.now() - lastDenied < this.afterDenialMs) return refused("The operator just denied this card. Don't ask again straight away.", "refused");

    const id = crypto.randomUUID();
    // display only: the order goes to the operator's eyes and nowhere else, and changes nothing about the fill below
    const order = cleanOrder(survey.order);
    const shown = orderView(order && (!order.itemsFrom || order.itemsFrom.host === survey.topHost) ? order : undefined);
    let reached: number | undefined;
    const answer = await new Promise<Answer>((resolve) => {
      const timer = setTimeout(() => {
        if (this.settle(id)) resolve({ kind: "expired" });
      }, this.approvalMs);
      timer.unref?.();
      const pending: Pending = {
        id, name: record.name, label: record.label, site: survey.topHost, frames: survey.frames, page: survey.topPage,
        ...(survey.amount ? { amount: survey.amount } : {}), ...shown, expiresAt: this.now() + this.approvalMs,
        ...(record.device ? { device: record.device } : {}),
        session: base.session, credentialId: record.id, answer: resolve, timer,
      };
      this.pending.set(id, pending);
      abandoned?.addEventListener("abort", () => {
        if (this.settle(id)) resolve({ kind: "abandoned" });
      }, { once: true });
      if (abandoned?.aborted && this.settle(id)) return resolve({ kind: "abandoned" });
      const body = [survey.topHost, record.label, orderPushLine(shown.items, survey.amount, shown.itemsWarning)].filter(Boolean).join(" · ");
      void this.push({ title: "Approve a card use?", body, tag: `card-${id}`, url: "/", level: "decision" }).then((r) => (reached = r.sent), () => (reached = 0));
    });

    if (answer.kind === "denied") {
      this.deniedAt.set(`${base.session}|${record.id}`, this.now());
      this.audit({ ...base, ...where, outcome: "denied", ...(answer.device ? { device: answer.device } : {}) });
      return { ok: false, reason: "The operator denied this card use." };
    }
    if (answer.kind === "mismatch") {
      this.audit({ ...base, ...where, outcome: "failed", reason: "the device's answer didn't match this card", ...(answer.device ? { device: answer.device } : {}) });
      return { ok: false, reason: "The approving device's answer didn't match this card, so nothing was filled." };
    }
    if (answer.kind === "expired") return refused(`Nobody approved this card use within two minutes, so it wasn't filled.${reached === 0 ? " No phone could be told." : ""}`, "expired");
    if (answer.kind === "abandoned") return refused("This card request was cancelled.", "abandoned");

    // Good for this site and these frames as they were when the operator was asked, and nowhere else, even if the record allows more
    const once: FillRule = { ...rule, topHosts: [survey.topHost], frameHosts: survey.frames };
    let values: CredentialValues | undefined = answer.values;
    const result = await port.fill(once, values).catch(() => ({ ok: false, error: "the censor didn't answer" }) as const);
    values = undefined;
    const done = this.finish(record, result, base, answer.device);
    answer.done(done);
    return done;
  }

  // ── the operator's tap, from the signed-in page alone ──

  approvals(): PendingView[] {
    const now = this.now();
    return [...this.pending.values()].filter((p) => p.expiresAt > now).map((p) => ({
      id: p.id, name: p.name, label: p.label, site: p.site, frames: p.frames, page: p.page,
      ...(p.amount ? { amount: p.amount } : {}), items: p.items,
      ...(p.itemsFrom ? { itemsFrom: p.itemsFrom, itemsAt: p.itemsAt } : {}),
      ...(p.subtotal ? { subtotal: p.subtotal } : {}), ...(p.tax ? { tax: p.tax } : {}), ...(p.tip ? { tip: p.tip } : {}),
      ...(p.itemsWarning ? { itemsWarning: p.itemsWarning } : {}),
      expiresAt: p.expiresAt, ...(p.device ? { device: p.device } : {}),
    }));
  }

  /** The sealed card, for the device to open. Nothing here can open it. */
  sealedFor(approvalId: string) {
    const p = this.live(approvalId);
    const r = p && readRecords().find((x) => x.id === p.credentialId);
    if (!r) return undefined;
    return { id: r.id, name: r.name, kind: r.kind, sites: r.sites, payHosts: r.payHosts, parts: r.parts, sealed: r.sealed };
  }

  private live(id: string): Pending | undefined {
    const p = this.pending.get(id);
    if (!p) return undefined;
    if (p.expiresAt <= this.now()) {
      this.settle(id);
      p.answer({ kind: "expired" });
      return undefined;
    }
    return p;
  }

  private deviceWords(deviceId: unknown, record?: CredentialRecord) {
    const id = typeof deviceId === "string" && /^[0-9a-f-]{36}$/.test(deviceId) ? deviceId : undefined;
    return id && record?.device?.id === id ? record.device.label : id ? `another device ${id.slice(0, 6)}` : "a page with no device id";
  }

  /**
   * Spends the request whatever happens next, so it can't be used twice. The values go straight to the waiting pilot call, which
   * holds them for the one fill: nothing here keeps them, and neither does the request, which is already gone.
   */
  async approve(id: string, deviceId: unknown, rawValues: unknown): Promise<{ status: 200 | 403 | 410 | 422; body: { ok: boolean; reason?: string } }> {
    const p = this.live(id);
    if (!p) return { status: 410, body: { ok: false, reason: "That request has expired or has already been answered." } };
    const record = readRecords().find((r) => r.id === p.credentialId);
    if (!record) return { status: 410, body: { ok: false, reason: "That card has been deleted." } };
    if (record.device && record.device.id !== deviceId) return { status: 403, body: { ok: false, reason: `Only ${record.device.label} holds the key to this card, so it has to be approved there.` } };
    const values = checkCardValues(rawValues, record.label, record.parts);
    this.settle(id);
    const device = this.deviceWords(deviceId, record);
    if (!values) {
      p.answer({ kind: "mismatch", device });
      return { status: 422, body: { ok: false, reason: "What was sent doesn't match this card, so nothing was filled." } };
    }
    return new Promise((resolve) => {
      p.answer({ kind: "values", values, device, done: (r) => resolve(r.ok ? { status: 200, body: { ok: true } } : { status: 422, body: { ok: false, reason: r.reason } }) });
    });
  }

  deny(id: string, deviceId: unknown): { status: 200 | 410; body: { ok: boolean; reason?: string } } {
    const p = this.live(id);
    if (!p) return { status: 410, body: { ok: false, reason: "That request has expired or has already been answered." } };
    this.settle(id);
    const record = readRecords().find((r) => r.id === p.credentialId);
    p.answer({ kind: "denied", device: this.deviceWords(deviceId, record) });
    return { status: 200, body: { ok: true } };
  }
}

// ── HQ's own use: the MakerWorld sign-in ──

/** The username and password of the login kept for `use`, opened for one sign-in. In no route and no tool: HQ alone calls this. */
export function openLoginFor(use: CredentialUse): { name: string; username: string; password: string } | undefined {
  const r = readRecords().find((x) => x.kind === "login" && x.use === use && !x.session);
  if (!r) return undefined;
  const v = openLogin(r);
  return v.username && v.password ? { name: r.name, username: v.username, password: v.password } : undefined;
}

export const hasLoginFor = (use: CredentialUse) => readRecords().some((x) => x.kind === "login" && x.use === use && !x.session);

/**
 * Proves that this process can open and write HQ's credential store, before anything depends on a save (scripts/paperless-setup.sh runs
 * it before touching any token). The store file, if there is one, must read and parse: readRecords would take an unreadable store for an
 * empty one and a save would then write over it. Then a sealed check entry, never listed, goes through the same seal and write as a save,
 * is read back and opened with the key, and is removed again, leaving every other entry as it was. Throws, in words holding no secret.
 */
export function checkCredentialStore(): void {
  let file: string;
  try {
    file = storeFile();
  } catch {
    throw new Error(`HQ's credential folder (under ${secretsDir()}) can't be made or opened`);
  }
  if (fs.existsSync(file)) {
    let parsed: { credentials?: unknown } | undefined;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { credentials?: unknown };
    } catch {
      throw new Error("HQ's credential store exists but can't be read or isn't valid, so a save would write over it");
    }
    if (!Array.isArray(parsed?.credentials)) throw new Error("HQ's credential store exists but isn't in the shape HQ writes, so a save would write over it");
  }
  const before = readRecords();
  const probe = crypto.randomBytes(16).toString("hex");
  const shape = { id: crypto.randomUUID(), name: "store check", kind: "login" as const, sites: ["localhost"], payHosts: [] as string[], session: true as const };
  let wrote = false;
  try {
    let sealed: SealedAtRest;
    try {
      sealed = sealLogin(shape, { probe });
    } catch {
      throw new Error(`the key for logins (${loginKeyFile()}) can't be read or made`);
    }
    try {
      writeRecords([...before, { ...shape, label: "Check", parts: [], sealed, createdAt: Date.now(), updatedAt: Date.now() }]);
      wrote = true;
    } catch {
      throw new Error("HQ's credential store can't be written");
    }
    const back = readRecords().find((r) => r.id === shape.id);
    if (!back || (openSealed(back) as { probe?: string }).probe !== probe) throw new Error("what was written to HQ's credential store didn't read back");
  } finally {
    if (wrote) {
      const rest = readRecords().filter((r) => r.id !== shape.id);
      writeRecords(rest);
      if (readRecords().some((r) => r.id === shape.id)) throw new Error("HQ's credential store's check entry couldn't be removed");
    }
  }
}

/** A session HQ holds for `use`, opened; undefined when there's none or it can't be opened. */
export function readSession<T>(use: CredentialUse): T | undefined {
  const r = readRecords().find((x) => x.session && x.use === use);
  if (!r) return undefined;
  try {
    return openSealed(r) as T;
  } catch {
    return undefined;
  }
}

/** Seals and keeps a session for `use`, replacing any before it; undefined removes it. */
export function writeSession(use: CredentialUse, value: unknown | undefined, sites: string[] = MAKERWORLD_HOSTS) {
  const records = readRecords().filter((x) => !(x.session && x.use === use));
  if (value === undefined) return writeRecords(records);
  const now = Date.now();
  const shape = { id: crypto.randomUUID(), name: `${use} session`, kind: "login" as const, sites: normalHosts(sites, "Sites"), payHosts: [] as string[], use, session: true as const };
  writeRecords([...records, { ...shape, label: "Session", parts: [], sealed: sealLogin(shape, value), createdAt: now, updatedAt: now }]);
}

// ── the routes ──

/** `caller` says whether this is the signed-in page. A bearer token, the car's credential and a frame are not. */
export function credentialRoutes(app: Hono, credentials: Credentials, caller: (c: { req: { raw: Request; header(name: string): string | undefined } }) => boolean) {
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" };
  const notThePage = { error: "only from the signed-in page" };
  // Only a BadInput says why: anything else could be quoting what it was given
  const saved = (c: { json: (v: unknown, s: 200 | 400, h: Record<string, string>) => Response }, fn: () => CredentialInfo) => {
    try {
      return c.json({ ok: true, credential: fn() }, 200, headers);
    } catch (e) {
      if (!(e instanceof BadInput)) console.warn("[credentials] a save failed");
      return c.json({ error: e instanceof BadInput ? e.message : "That couldn't be saved." }, 400, headers);
    }
  };
  app.get("/api/credentials", (c) => (caller(c) ? c.json({ credentials: credentials.list(), audit: credentials.auditLog() }, 200, headers) : c.json(notThePage, 403, headers)));
  app.post("/api/credentials/login", async (c) => {
    if (!caller(c)) return c.json(notThePage, 403, headers);
    const body = await c.req.json().catch(() => null);
    return saved(c, () => credentials.addLogin(body));
  });
  app.post("/api/credentials/card", async (c) => {
    if (!caller(c)) return c.json(notThePage, 403, headers);
    const body = await c.req.json().catch(() => null);
    return saved(c, () => credentials.addCard(body, c.req.header("user-agent")));
  });
  app.delete("/api/credentials/item/:name", (c) => {
    if (!caller(c)) return c.json(notThePage, 403, headers);
    return credentials.remove(c.req.param("name")) ? c.json({ ok: true }, 200, headers) : c.json({ error: "no such credential" }, 404, headers);
  });
  app.get("/api/credentials/approvals", (c) => (caller(c) ? c.json({ approvals: credentials.approvals() }, 200, headers) : c.json(notThePage, 403, headers)));
  app.get("/api/credentials/approvals/:id/sealed", (c) => {
    if (!caller(c)) return c.json(notThePage, 403, headers);
    const sealed = credentials.sealedFor(c.req.param("id"));
    return sealed ? c.json(sealed, 200, headers) : c.json({ error: "That request has expired or has already been answered." }, 410, headers);
  });
  app.post("/api/credentials/approvals/:id/approve", async (c) => {
    if (!caller(c)) return c.json(notThePage, 403, headers);
    const body = (await c.req.json().catch(() => null)) as { deviceId?: unknown; values?: unknown } | null;
    const r = await credentials.approve(c.req.param("id"), body?.deviceId, body?.values);
    return c.json(r.body, r.status, headers);
  });
  app.post("/api/credentials/approvals/:id/deny", async (c) => {
    if (!caller(c)) return c.json(notThePage, 403, headers);
    const body = (await c.req.json().catch(() => null)) as { deviceId?: unknown } | null;
    const r = credentials.deny(c.req.param("id"), body?.deviceId);
    return c.json(r.body, r.status, headers);
  });
}

// ── the pilot's way in ──

const SESSION = /^[a-z0-9][a-z0-9-]{0,31}$/i;

/**
 * A Unix socket and not a route, so that nothing holding HQ_TOKEN reaches it from another machine. It has two requests, and neither
 * can get a value: `list` (names and kinds) and `fill`. Asked for by ~/cua-win/mcp.mjs, one per session. A same-user process can also
 * connect here; that's no more than it could do by reading the key file, and a card still needs the operator's tap.
 */
export function startPilotSocket(credentials: Credentials, file = pilotSocketPath()): net.Server {
  ensureSecretsDir();
  fs.rmSync(file, { force: true });
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    const gone = new AbortController();
    socket.once("close", () => gone.abort());
    readline.createInterface({ input: socket }).on("line", (line) => {
      let m: { id?: unknown; op?: unknown; session?: unknown; name?: unknown; field?: unknown };
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      const reply = (result: unknown) => socket.destroyed || socket.write(JSON.stringify({ id: m.id, result }) + "\n");
      // a guest's session sees no names, if the pilot says which session it's on; a fill there is refused whatever it says (pilotFill)
      if (m.op === "list") reply({ credentials: typeof m.session === "string" && isGuestSession(m.session) ? [] : credentials.pilotList() });
      else if (m.op === "fill") {
        const session = typeof m.session === "string" && SESSION.test(m.session) && !/^(master$|hq-)/i.test(m.session) ? m.session : undefined;
        if (!session) return void reply({ ok: false, reason: "That isn't a session." });
        void credentials.pilotFill(session, m.name, m.field, gone.signal).then(reply, () => reply({ ok: false, reason: "The fill went wrong, and nothing more is known." }));
      } else reply({ ok: false, reason: "Unknown request." });
    });
  });
  const mask = process.umask(0o177);
  server.listen(file, () => process.umask(mask));
  server.on("error", (e) => console.warn(`[credentials] the pilot's socket: ${(e as NodeJS.ErrnoException).code ?? "error"}`));
  return server;
}
