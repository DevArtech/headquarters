import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import { hasLoginFor, openLoginFor, readSession, writeSession } from "./credentials.js";
import { ensureSecretsDir, secretsDir } from "./secrets.js";

/**
 * MakerWorld 3MF downloads with the operator's Bambu Lab account, so that G.A.R.T.H. never holds the password or a token
 * (docs/credentials.md, "MakerWorld").
 *
 * The password is a login in the credential store with use "makerworld", which the pilot can't see or fill. HQ signs in
 * with it the way Bambu Studio and ha-bambulab do (POST api.bambulab.com/v1/user-service/user/login), and keeps the
 * session sealed in that same store. When Bambu asks for an emailed code or a 2FA code, the operator types it on HQ's
 * page (the MakerWorld prompt, or Settings → Credentials), which posts it straight here: no brain is in the way.
 *
 * Nothing here returns, logs or notifies a token, a password or a code. Errors are this file's own words, plus Bambu's
 * error text with any secret scrubbed out of it.
 */

// ── what it talks to ──

export const API = "https://api.bambulab.com/v1";
export const MW_API = "https://makerworld.com/api/v1";
const LOGIN_URL = `${API}/user-service/user/login`;
const SEND_CODE_URL = `${API}/user-service/user/sendemail/code`;
const REFRESH_URL = `${API}/user-service/user/refreshtoken`;
const CSRF_URL = "https://bambulab.com/api/csrf";
const TFA_URL = "https://bambulab.com/api/sign-in/tfa";
/** The cheap authenticated call: the MakerWorld account's own preferences, about 1 kB. */
const CHECK_URL = `${API}/design-user-service/my/preference`;
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const MAX_3MF = 1024 * 1024 * 1024;
const DAY = 24 * 60 * 60_000;
/** Renew this far ahead of a known expiry. */
const RENEW_AHEAD_MS = 7 * DAY;
/** With no way to renew but a code, warn when the session has this long left. */
const WARN_AHEAD_MS = 3 * DAY;
const CODE_WAIT_MS = 15 * 60_000;
/** After Bambu refuses the password, wait this long before trying it again on its own: a wrong one shouldn't lock the account. */
const REFUSED_GAP_MS = 6 * 60 * 60_000;
/** A check-driven sign-in (one that may email a code) at most this often, across restarts. */
const AUTO_SIGNIN_GAP_MS = 12 * 60 * 60_000;

export const FALLBACK_HINT = "Fallback: the operator can click Download 3MF on the model's page in his browser, and then take the newest .3mf from his Windows Downloads folder (/mnt/c/Users/*/Downloads).";

export const downloadsDir = () => process.env.HQ_MAKERWORLD_DIR?.trim() || path.join(os.homedir(), ".local/share/hq-exp/printer/downloads");
/** The token file the Python pipeline used before this, imported once and then removed. */
export const legacyTokenFile = () => path.join(secretsDir(), "makerworld.json");
const stateFile = () => path.join(ensureSecretsDir(), "makerworld-state.json");

// ── the transport ──

export interface HttpRequest { url: string; method: "GET" | "POST"; headers: Record<string, string>; body?: string }
export interface HttpResponse { status: number; contentType: string; text: string; setCookies: string[] }
export type Http = (req: HttpRequest) => Promise<HttpResponse>;

export const nodeHttp: Http = async (req) => {
  const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  const text = await r.text();
  return { status: r.status, contentType: r.headers.get("content-type") ?? "", text: text.slice(0, 4_000_000), setCookies: r.headers.getSetCookie?.() ?? [] };
};

/**
 * Cloudflare in front of Bambu's API sometimes answers Node's fetch with its challenge page while Python's urllib, from
 * the same machine, gets through (tested 2026-11-19: one call passed on one host and failed on the other). So a blocked
 * request is sent again by Python's standard library, in isolated mode. The request, its token included, goes on stdin,
 * never in an argument that `ps` would show.
 */
const PY = String.raw`
import json, sys, urllib.request, urllib.error
q = json.load(sys.stdin)
data = q["body"].encode() if q.get("body") is not None else None
req = urllib.request.Request(q["url"], data=data, headers=q["headers"], method=q["method"])
try:
    r = urllib.request.urlopen(req, timeout=30)
except urllib.error.HTTPError as e:
    r = e
body = r.read(4000000)
json.dump({"status": r.status if hasattr(r, "status") else r.code, "contentType": r.headers.get("Content-Type", ""), "text": body.decode("utf-8", "replace"), "setCookies": r.headers.get_all("Set-Cookie") or []}, sys.stdout)
`;

export const pythonHttp: Http = (req) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.env.HQ_PYTHON || "python3", ["-I", "-c", PY], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => child.kill(), 45_000);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.on("error", (e) => (clearTimeout(timer), reject(e)));
    child.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out) as HttpResponse);
      } catch {
        reject(new Error("python's request failed"));
      }
    });
    child.stdin.end(JSON.stringify(req));
  });

export const looksLikeCloudflare = (r: HttpResponse) =>
  (r.status === 403 || r.status === 429 || r.status === 503) && (/html/i.test(r.contentType) || /just a moment|challenge-platform|cloudflare/i.test(r.text.slice(0, 5000)));

// ── what can go wrong ──

export type MwErrorKind = "needs-code" | "no-login" | "refused" | "blocked" | "network" | "bad-input";
export class MwError extends Error {
  constructor(public kind: MwErrorKind, message: string) {
    super(message);
  }
}
export const NEEDS_CODE = "needs sign-in code: the operator was asked";
export const NO_LOGIN = "no MakerWorld login saved: add it in Settings → Credentials";
export const AUTO_CODE = "needs sign-in code: Headquarters is reading it from Gmail now; try again in a minute";

// ── what's kept ──

export interface MwSession {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  source: "migrated" | "password" | "code" | "tfa" | "refresh";
  obtainedAt: number;
}

/** Not secret: when things last happened, so a restart doesn't ask or warn again. */
interface MwState {
  lastHealthAt?: number;
  lastAutoSignInAt?: number;
  lastRefusedAt?: number;
  lastCheck?: { at: number; ok: boolean | null; note: string };
  /** A hash of the old token file's token when it was imported: only that file, still holding it, is ever shredded. */
  migratedHash?: string;
}

/** auto: HQ is fetching an emailed code from Gmail itself (gmail.ts), and hasn't asked the operator yet. */
interface Pending { kind: "email" | "tfa"; account: string; tfaKey?: string; askedAt: number; expiresAt: number; auto?: true }

export interface MwDeps {
  http: Http;
  /** For a request Cloudflare blocked. */
  fallbackHttp: Http;
  /** The CDN file: a plain GET with no credentials, streamed to `file`. Bytes written. */
  fetchFile: (url: string, file: string, max: number) => Promise<number>;
  now: () => number;
  loadSession: () => MwSession | undefined;
  saveSession: (s: MwSession | undefined) => void;
  login: () => { username: string; password: string } | undefined;
  hasLogin: () => boolean;
  loadState: () => MwState;
  saveState: (s: MwState) => void;
  /** Ask the operator for a code (a phone push plus HQ's own prompt). Never given the code. */
  askCode: (title: string, body: string) => void;
  /** One health warning, already limited to once a day here. */
  warn: (title: string, body: string) => void;
  log: (line: string) => void;
  /**
   * Bambu's emailed code, fetched by HQ itself from the operator's Gmail (gmail.ts), from a mail received after `since`.
   * Undefined when there's no Gmail login, nothing came in time, or `signal` stopped it. Unset: the operator is always asked.
   */
  autoCode?: (o: { since: number; signal: AbortSignal }) => Promise<string | undefined>;
}

const realFetchFile = async (url: string, file: string, max: number) => {
  const r = await fetch(url, { headers: { "user-agent": UA }, redirect: "follow", signal: AbortSignal.timeout(300_000) });
  if (!r.ok || !r.body) throw new MwError("refused", `MakerWorld refused: the file's link answered HTTP ${r.status}`);
  const out = fs.createWriteStream(file, { mode: 0o600 });
  let n = 0;
  try {
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      n += chunk.length;
      if (n > max) throw new MwError("refused", "MakerWorld refused: the file is over 1 GiB, so it was dropped");
      if (!out.write(chunk)) await new Promise<void>((res) => out.once("drain", () => res()));
    }
  } finally {
    await new Promise<void>((res) => out.end(() => res()));
  }
  return n;
};

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

export const realDeps = (): MwDeps => ({
  http: nodeHttp,
  fallbackHttp: pythonHttp,
  fetchFile: realFetchFile,
  now: Date.now,
  loadSession: () => readSession<MwSession>("makerworld"),
  saveSession: (s) => writeSession("makerworld", s),
  login: () => openLoginFor("makerworld"),
  hasLogin: () => hasLoginFor("makerworld"),
  loadState: () => readJson<MwState>(stateFile()) ?? {},
  saveState: (s) => {
    const file = stateFile();
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(s), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  },
  askCode: () => {},
  warn: () => {},
  log: (line) => console.log(`[makerworld] ${line}`),
});

// ── references ──

export interface MwRef { modelId: number; profileId?: number; instanceId?: number }

/** A MakerWorld URL or a model id. A URL's #profileId-N is a print profile's profileId, which MakerWorld numbers apart from its instance id. */
export function parseRef(ref: unknown, instanceId?: unknown): MwRef {
  const raw = typeof ref === "number" ? String(ref) : typeof ref === "string" ? ref.trim() : "";
  const m = /makerworld\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?models\/(\d+)/i.exec(raw) ?? /^(\d{1,12})$/.exec(raw);
  if (!m) throw new MwError("bad-input", "not a MakerWorld model URL or id");
  const pid = /profileId-(\d+)/.exec(raw);
  const iid = instanceId === undefined || instanceId === null || instanceId === "" ? undefined : Number(instanceId);
  if (iid !== undefined && !(Number.isInteger(iid) && iid > 0)) throw new MwError("bad-input", "instanceId must be a number");
  return { modelId: Number(m[1]), ...(pid ? { profileId: Number(pid[1]) } : {}), ...(iid ? { instanceId: iid } : {}) };
}

const slugOf = (s: unknown) => (typeof s === "string" ? s : "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "model";

/** The names in a zip's central directory, or null when it isn't a readable zip (a zip64 archive gives [] and is accepted on its signature). */
export function zipNames(buf: Buffer): string[] | null {
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) return null;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  if (at === 0xffffffff || count === 0xffff) return [];
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) return null;
    const n = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32);
    names.push(buf.toString("utf8", at + 46, at + 46 + n));
    at += 46 + n + extra + comment;
  }
  return names;
}

/** Overwrite, then remove: the old token file, once the sealed store has proven itself. */
export function shred(file: string): boolean {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r+");
    try {
      fs.writeSync(fd, crypto.randomBytes(Math.max(size, 256)), 0, Math.max(size, 256), 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.rmSync(file);
    return true;
  } catch {
    return false;
  }
}

// ── the sign-in, the session and the downloads ──

export interface DownloadResult {
  path: string;
  bytes: number;
  profileTitle: string;
  instanceId: number;
  profileId?: number;
  design: Record<string, unknown>;
}

export interface MwStatus {
  login: boolean;
  session: null | { source: MwSession["source"]; obtainedAt: number; expiresAt?: number };
  pending: null | { kind: "email" | "tfa"; askedAt: number; expiresAt: number; auto?: true };
  lastCheck?: MwState["lastCheck"];
}

const bambuHeaders = (extra: Record<string, string> = {}) => ({ "user-agent": UA, accept: "application/json", "accept-language": "en-US,en;q=0.9", ...extra });
const json = (r: HttpResponse): Record<string, unknown> | undefined => {
  if (!/json/i.test(r.contentType) && !/^\s*[[{]/.test(r.text)) return undefined;
  try {
    return JSON.parse(r.text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};
const cookieValue = (setCookies: string[], name: string) => {
  for (const c of setCookies) {
    const m = new RegExp(`^\\s*${name}=([^;]*)`).exec(c);
    if (m && m[1]) return { value: decodeURIComponent(m[1]), maxAge: Number(/;\s*max-age=(\d+)/i.exec(c)?.[1]) || undefined, expires: Date.parse(/;\s*expires=([^;]+)/i.exec(c)?.[1] ?? "") || undefined };
  }
  return undefined;
};

export class MakerWorld {
  private pending: Pending | undefined;
  private renewing: Promise<string> | undefined;
  /** Stops a Gmail wait once the code has come some other way. */
  private autoStop: AbortController | undefined;

  constructor(public deps: MwDeps) {}

  private secrets(): string[] {
    const s = this.deps.loadSession();
    return [s?.accessToken, s?.refreshToken, this.pending?.tfaKey].filter((x): x is string => !!x && x.length >= 6);
  }

  /** Bambu's words, without anything secret in them, cut short. */
  private scrub(text: unknown, extra: string[] = []): string {
    let t = typeof text === "string" ? text : JSON.stringify(text ?? "");
    for (const s of [...this.secrets(), ...extra]) if (s.length >= 4) t = t.split(s).join("…");
    return t.replace(/\s+/g, " ").slice(0, 200);
  }

  /** One request, sent again by the fallback when Cloudflare blocks it or the network fails. */
  private async send(req: HttpRequest): Promise<HttpResponse> {
    let first: HttpResponse | undefined;
    try {
      first = await this.deps.http(req);
      if (!looksLikeCloudflare(first)) return first;
      this.deps.log(`Cloudflare blocked ${req.method} ${new URL(req.url).host}${new URL(req.url).pathname}; retrying through Python`);
    } catch {
      this.deps.log(`network error on ${new URL(req.url).host}; retrying through Python`);
    }
    let second: HttpResponse;
    try {
      second = await this.deps.fallbackHttp(req);
    } catch {
      if (first) throw new MwError("blocked", "MakerWorld refused: Cloudflare's bot check blocked the request");
      throw new MwError("network", "MakerWorld refused: Bambu's servers couldn't be reached");
    }
    if (looksLikeCloudflare(second)) throw new MwError("blocked", "MakerWorld refused: Cloudflare's bot check blocked the request");
    return second;
  }

  private state(): MwState {
    try {
      return this.deps.loadState();
    } catch {
      return {};
    }
  }
  private setState(patch: Partial<MwState>) {
    try {
      this.deps.saveState({ ...this.state(), ...patch });
    } catch {
      this.deps.log("its state couldn't be saved");
    }
  }

  /** One warning a day at most, whatever the cause, across restarts. */
  private warnOnce(title: string, body: string) {
    const last = this.state().lastHealthAt ?? 0;
    if (this.deps.now() - last < DAY) return this.deps.log(`not warning again today: ${title}`);
    this.setState({ lastHealthAt: this.deps.now() });
    this.deps.log(`warning the operator: ${title}`);
    this.deps.warn(title, body);
  }

  status(): MwStatus {
    const s = this.deps.loadSession();
    const p = this.livePending();
    return {
      login: this.deps.hasLogin(),
      session: s ? { source: s.source, obtainedAt: s.obtainedAt, ...(s.expiresAt ? { expiresAt: s.expiresAt } : {}) } : null,
      pending: p ? { kind: p.kind, askedAt: p.askedAt, expiresAt: p.expiresAt, ...(p.auto ? { auto: true as const } : {}) } : null,
      ...(this.state().lastCheck ? { lastCheck: this.state().lastCheck } : {}),
    };
  }

  private livePending() {
    if (this.pending && this.pending.expiresAt <= this.deps.now()) this.pending = undefined;
    return this.pending;
  }

  private keep(t: { accessToken?: unknown; refreshToken?: unknown; expiresIn?: unknown; refreshExpiresIn?: unknown }, source: MwSession["source"]): string {
    if (typeof t.accessToken !== "string" || !t.accessToken) throw new MwError("refused", "MakerWorld refused: the sign-in gave no token");
    const now = this.deps.now();
    const s: MwSession = {
      accessToken: t.accessToken,
      ...(typeof t.refreshToken === "string" && t.refreshToken ? { refreshToken: t.refreshToken } : {}),
      ...(typeof t.expiresIn === "number" && t.expiresIn > 0 ? { expiresAt: now + t.expiresIn * 1000 } : {}),
      ...(typeof t.refreshExpiresIn === "number" && t.refreshExpiresIn > 0 ? { refreshExpiresAt: now + t.refreshExpiresIn * 1000 } : {}),
      source,
      obtainedAt: now,
    };
    this.deps.saveSession(s);
    this.pending = undefined;
    this.autoStop?.abort();
    this.setState({ lastRefusedAt: undefined });
    this.deps.log(`signed in (${source})${s.expiresAt ? `, good until ${new Date(s.expiresAt).toISOString().slice(0, 10)}` : ""}`);
    return s.accessToken;
  }

  private ask(kind: Pending["kind"], account: string, tfaKey?: string) {
    const now = this.deps.now();
    this.pending = { kind, account, ...(tfaKey ? { tfaKey } : {}), askedAt: now, expiresAt: now + CODE_WAIT_MS };
    const body = kind === "email"
      ? "Bambu Lab emailed a MakerWorld sign-in code. Open Headquarters and type it into the MakerWorld prompt. Don't send it to G.A.R.T.H."
      : "MakerWorld sign-in needs the code from your authenticator app. Open Headquarters and type it into the MakerWorld prompt. Don't send it to G.A.R.T.H.";
    this.deps.log(`asking the operator for a ${kind === "email" ? "emailed" : "2FA"} code`);
    this.deps.askCode(kind === "email" ? "MakerWorld sign-in code emailed" : "MakerWorld sign-in code needed", body);
  }

  /** The password sign-in. Ends with a token, or asks the operator for a code and throws NEEDS_CODE. */
  async signIn(why: "download" | "check" | "operator"): Promise<string> {
    const waiting = this.livePending();
    if (waiting?.auto) throw new MwError("needs-code", AUTO_CODE);
    if (waiting) throw new MwError("needs-code", NEEDS_CODE);
    const login = this.deps.login();
    if (!login) throw new MwError("no-login", NO_LOGIN);
    const refusedAt = this.state().lastRefusedAt;
    if (why !== "operator" && refusedAt && this.deps.now() - refusedAt < REFUSED_GAP_MS) throw new MwError("refused", "MakerWorld refused: Bambu turned the saved password down recently; replace the login in Settings → Credentials, or press Sign in now there");
    const secret = [login.password, login.username];
    this.deps.log(`signing in with the saved login (${why})`);
    const r = await this.send({ url: LOGIN_URL, method: "POST", headers: bambuHeaders({ "content-type": "application/json" }), body: JSON.stringify({ account: login.username, password: login.password, apiError: "" }) });
    const j = json(r);
    if (r.status === 200 && j) {
      if (j.accessToken) return this.keep(j, "password");
      if (j.loginType === "verifyCode") {
        const sentAt = this.deps.now();
        await this.sendEmailCode(login.username);
        if (this.deps.autoCode) {
          const token = await this.autoSignIn(login.username, sentAt, this.deps.autoCode);
          if (token) return token;
        }
        this.ask("email", login.username);
        throw new MwError("needs-code", NEEDS_CODE);
      }
      if (j.loginType === "tfa" && typeof j.tfaKey === "string") {
        this.ask("tfa", login.username, j.tfaKey);
        throw new MwError("needs-code", NEEDS_CODE);
      }
    }
    if (r.status === 400 || r.status === 401 || r.status === 403) this.setState({ lastRefusedAt: this.deps.now() });
    throw new MwError("refused", `MakerWorld refused: sign-in answered HTTP ${r.status}${j?.error ? ` (${this.scrub(j.error, secret)})` : ""}`);
  }

  /**
   * The emailed code, read from Gmail by HQ and sent straight to Bambu: no brain and no log sees it. A token, or undefined when
   * the operator must be asked after all (no Gmail, nothing in time, or Bambu refused it). Throws NEEDS_CODE when the code worked
   * but Bambu now wants something only the operator has (an authenticator code), or a fresh code was emailed and asked for.
   */
  private async autoSignIn(account: string, sentAt: number, autoCode: NonNullable<MwDeps["autoCode"]>): Promise<string | undefined> {
    const now = this.deps.now();
    this.pending = { kind: "email", account, askedAt: now, expiresAt: now + CODE_WAIT_MS, auto: true };
    const stop = new AbortController();
    this.autoStop = stop;
    this.deps.log("Bambu emailed a code; looking for it in Gmail");
    let code: string | undefined;
    try {
      code = await autoCode({ since: sentAt, signal: stop.signal });
    } catch {
      code = undefined;
    } finally {
      if (this.autoStop === stop) this.autoStop = undefined;
    }
    // the operator answered while HQ looked: their sign-in stands
    const s = this.deps.loadSession();
    if (stop.signal.aborted) {
      if (s && s.obtainedAt >= sentAt) return s.accessToken;
      // a newer sign-in took over (Sign in now): it does the asking, not this one
      throw new MwError("needs-code", this.livePending()?.auto ? AUTO_CODE : NEEDS_CODE);
    }
    const p = this.livePending();
    if (!p?.auto) {
      if (p) throw new MwError("needs-code", NEEDS_CODE);
      if (s && s.obtainedAt >= sentAt) return s.accessToken;
      return undefined;
    }
    if (!code) {
      this.deps.log("no code came from Gmail in time; asking the operator");
      return undefined;
    }
    const r = await this.submitCode(code);
    if (r.ok) return this.deps.loadSession()?.accessToken;
    if (this.livePending() && !this.livePending()!.auto) throw new MwError("needs-code", NEEDS_CODE);
    this.deps.log("Bambu refused the code from Gmail; asking the operator");
    return undefined;
  }

  private async sendEmailCode(account: string) {
    const r = await this.send({ url: SEND_CODE_URL, method: "POST", headers: bambuHeaders({ "content-type": "application/json" }), body: JSON.stringify({ email: account, type: "codeLogin" }) });
    if (r.status !== 200) throw new MwError("refused", `MakerWorld refused: asking Bambu to email a code answered HTTP ${r.status}`);
  }

  /** The code the operator typed on HQ's page. A sentence to show them; never the token. */
  async submitCode(raw: unknown): Promise<{ ok: boolean; message: string }> {
    const p = this.livePending();
    if (!p) return { ok: false, message: "No MakerWorld sign-in is waiting for a code. Press Sign in now to start one." };
    const code = typeof raw === "string" ? raw.replace(/[\s-]/g, "") : "";
    if (!/^[0-9]{4,8}$/.test(code)) return { ok: false, message: "A code is 4 to 8 digits." };
    try {
      if (p.kind === "email") {
        const r = await this.send({ url: LOGIN_URL, method: "POST", headers: bambuHeaders({ "content-type": "application/json" }), body: JSON.stringify({ account: p.account, code }) });
        const j = json(r);
        if (r.status === 200 && j?.accessToken) return this.done(this.keep(j, "code"));
        if (r.status === 200 && j?.loginType === "tfa" && typeof j.tfaKey === "string") {
          this.ask("tfa", p.account, j.tfaKey);
          return { ok: false, message: "That worked, and now Bambu wants the code from your authenticator app as well." };
        }
        if (j?.code === 1) {
          await this.sendEmailCode(p.account);
          this.ask("email", p.account);
          return { ok: false, message: "That code had expired, so Bambu emailed a new one." };
        }
        if (j?.code === 2) return { ok: false, message: "That code isn't right. Check the newest email from Bambu Lab." };
        return { ok: false, message: `Bambu refused the code (HTTP ${r.status}${j?.error ? `: ${this.scrub(j.error, [code])}` : ""}).` };
      }
      const csrf = await this.send({ url: CSRF_URL, method: "GET", headers: bambuHeaders() });
      const token = cookieValue(csrf.setCookies, "bbl_csrf_token");
      if (!token) return { ok: false, message: "Bambu's sign-in page gave no CSRF cookie, so the 2FA code couldn't be sent." };
      const r = await this.send({
        url: TFA_URL, method: "POST",
        headers: bambuHeaders({ "content-type": "application/json", "x-bbl-csrf-token": token.value, cookie: `bbl_csrf_token=${token.value}` }),
        body: JSON.stringify({ tfaKey: p.tfaKey, tfaCode: code }),
      });
      const j = json(r);
      const fromCookie = cookieValue(r.setCookies, "token");
      if (r.status === 200 && (fromCookie || j?.accessToken)) {
        const refresh = cookieValue(r.setCookies, "refreshToken");
        const life = fromCookie?.maxAge ?? (fromCookie?.expires ? Math.round((fromCookie.expires - this.deps.now()) / 1000) : undefined);
        return this.done(this.keep({ accessToken: j?.accessToken ?? fromCookie?.value, refreshToken: j?.refreshToken ?? refresh?.value, expiresIn: j?.expiresIn ?? life, refreshExpiresIn: j?.refreshExpiresIn }, "tfa"));
      }
      if (/incorrect code/i.test(r.text)) return { ok: false, message: "That code isn't right. Use the one your authenticator app shows now." };
      return { ok: false, message: `Bambu refused the code (HTTP ${r.status}).` };
    } catch (e) {
      return { ok: false, message: e instanceof MwError ? e.message : "The code couldn't be sent to Bambu." };
    }
  }

  private done(_token: string) {
    return { ok: true, message: "Signed in to MakerWorld." };
  }

  private async refresh(s: MwSession): Promise<string | undefined> {
    if (!s.refreshToken || (s.refreshExpiresAt && s.refreshExpiresAt <= this.deps.now())) return undefined;
    const r = await this.send({ url: REFRESH_URL, method: "POST", headers: bambuHeaders({ "content-type": "application/json" }), body: JSON.stringify({ refreshToken: s.refreshToken }) }).catch(() => undefined);
    const j = r && json(r);
    if (r?.status === 200 && j?.accessToken) return this.keep(j, "refresh");
    this.deps.log(`renewal by refresh token didn't work (HTTP ${r?.status ?? "none"})`);
    return undefined;
  }

  /** A fresh token: the refresh token first, then the password. One renewal at a time, however many ask. */
  private renew(why: "download" | "check" | "operator"): Promise<string> {
    this.renewing ??= (async () => {
      const s = this.deps.loadSession();
      return (s && (await this.refresh(s))) ?? (await this.signIn(why));
    })().finally(() => (this.renewing = undefined));
    return this.renewing;
  }

  /** The token for a request: the session's while it's good, else a renewed one. */
  async token(): Promise<string> {
    const s = this.deps.loadSession();
    if (s && (!s.expiresAt || s.expiresAt > this.deps.now() + 60_000)) return s.accessToken;
    if (!s && !this.deps.hasLogin()) throw new MwError("no-login", NO_LOGIN);
    return this.renew("download");
  }

  /** The operator's "Sign in now", e.g. after saving the password. */
  async signInNow(): Promise<{ ok: boolean; message: string }> {
    try {
      this.pending = undefined;
      this.autoStop?.abort();
      await this.signIn("operator");
      return { ok: true, message: "Signed in to MakerWorld." };
    } catch (e) {
      if (e instanceof MwError && e.kind === "needs-code") return { ok: true, message: e.message === AUTO_CODE ? "Bambu sent a code, and Headquarters is reading it from Gmail." : "Bambu sent a code: type it into the prompt that's now showing." };
      return { ok: false, message: e instanceof MwError ? e.message : "The sign-in failed." };
    }
  }

  /** Whether the token is still accepted: true, false (Bambu said no), or null (couldn't tell: blocked or offline). */
  async probe(token: string): Promise<boolean | null> {
    try {
      const r = await this.send({ url: CHECK_URL, method: "GET", headers: bambuHeaders({ authorization: `Bearer ${token}` }) });
      if (r.status === 200 && json(r)?.uid !== undefined) return true;
      if (r.status === 401 || r.status === 403 || (r.status === 200 && json(r)?.uid === undefined)) return false;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * The daily check: is the session accepted, and is it close to its end? Renews when it can. Warns the operator once a day at
   * most when renewing failed, or when the session will lapse and nothing but a code could renew it.
   */
  async check(): Promise<MwState["lastCheck"]> {
    const now = this.deps.now();
    const note = (ok: boolean | null, text: string) => {
      const c = { at: now, ok, note: text };
      this.setState({ lastCheck: c });
      this.deps.log(`check: ${text}`);
      return c;
    };
    const s = this.deps.loadSession();
    if (!s) return note(null, this.deps.hasLogin() ? "no session yet; the next download signs in" : "no session and no login");
    const accepted = await this.probe(s.accessToken);
    if (accepted === null) return note(null, "couldn't tell: Bambu's servers were blocked or unreachable");
    const lapsing = accepted && s.expiresAt !== undefined && s.expiresAt - now < RENEW_AHEAD_MS;
    if (accepted && !lapsing) return note(true, "session accepted");
    // it has lapsed, or soon will: renew, unless an automatic sign-in happened recently (each may email a code)
    const canRefresh = !!s.refreshToken && (!s.refreshExpiresAt || s.refreshExpiresAt > now);
    const lastAuto = this.state().lastAutoSignInAt ?? 0;
    if (!canRefresh && !this.deps.hasLogin()) {
      if (!accepted) {
        this.warnOnce("MakerWorld sign-in has lapsed", "Headquarters' MakerWorld session no longer works, and no Bambu login is saved. Add it in Settings → Credentials, as a MakerWorld login, so downloads work again.");
        return note(false, "session refused, and no login to renew it");
      }
      if (s.expiresAt! - now < WARN_AHEAD_MS) this.warnOnce("MakerWorld sign-in lapses soon", `Headquarters' MakerWorld session ends ${new Date(s.expiresAt!).toISOString().slice(0, 10)}, and no Bambu login is saved to renew it. Add it in Settings → Credentials, as a MakerWorld login.`);
      return note(true, "session accepted, ending soon, and no login to renew it");
    }
    if (!canRefresh && now - lastAuto < AUTO_SIGNIN_GAP_MS) return note(accepted, accepted ? "session accepted; renewal tried recently" : "session refused; renewal tried recently");
    if (!canRefresh) this.setState({ lastAutoSignInAt: now });
    try {
      await this.renew("check");
      return note(true, "session renewed");
    } catch (e) {
      const why = e instanceof MwError ? e.message : "it failed";
      if (e instanceof MwError && e.kind === "needs-code") {
        this.warnOnce("MakerWorld sign-in needs a code", "Renewing Headquarters' MakerWorld session needs the code Bambu just sent. Type it into the MakerWorld prompt on Headquarters.");
      } else {
        this.warnOnce("MakerWorld sign-in couldn't be renewed", `Renewing Headquarters' MakerWorld session failed: ${why}.${accepted ? " The current session still works for now." : " Downloads won't work until it's fixed."}`);
      }
      return note(accepted ? true : false, `renewal failed: ${why}`);
    }
  }

  /** Imports the Python pipeline's token as the starting session, once. True if it did. */
  migrate(file = this.legacyFile()): boolean {
    if (this.deps.loadSession()) return false;
    const old = readJson<{ token?: unknown }>(file);
    if (typeof old?.token !== "string" || old.token.length < 20) return false;
    this.deps.saveSession({ accessToken: old.token, source: "migrated", obtainedAt: this.deps.now() });
    this.setState({ migratedHash: hashOf(old.token) });
    this.deps.log("imported the old token file's session into the sealed store");
    return true;
  }

  private async design(modelId: number): Promise<Record<string, unknown>> {
    let last = "";
    for (const base of [MW_API, API]) {
      const r = await this.send({ url: `${base}/design-service/design/${modelId}`, method: "GET", headers: bambuHeaders({ referer: `https://makerworld.com/en/models/${modelId}` }) }).catch((e: unknown) => {
        last = e instanceof MwError ? e.message : "unreachable";
        return undefined;
      });
      if (!r) continue;
      const j = json(r);
      if (r.status === 200 && j?.id) return j;
      if (r.status === 404 || (r.status === 200 && j && !j.id)) throw new MwError("refused", `MakerWorld refused: model ${modelId} wasn't found (deleted, private or a wrong id)`);
      last = `the model's details answered HTTP ${r.status}`;
    }
    throw new MwError("refused", last.startsWith("MakerWorld refused") ? last : `MakerWorld refused: ${last}`);
  }

  /** The signed link for one print profile's 3MF. Tries both hosts the site uses; a refused session is renewed once. */
  private async link(instanceId: number, modelId: number): Promise<{ name?: string; url: string }> {
    let renewed = false;
    for (;;) {
      const token = await this.token();
      const tries: HttpRequest[] = [
        { url: `${API}/design-service/instance/${instanceId}/f3mf?type=download`, method: "GET", headers: bambuHeaders({ authorization: `Bearer ${token}` }) },
        { url: `${MW_API}/design-service/instance/${instanceId}/f3mf?type=download`, method: "GET", headers: bambuHeaders({ authorization: `Bearer ${token}`, cookie: `token=${token}`, referer: `https://makerworld.com/en/models/${modelId}` }) },
      ];
      let why = "", loggedOut = false;
      for (const req of tries) {
        let r: HttpResponse;
        try {
          r = await this.send(req);
        } catch (e) {
          why = e instanceof MwError ? e.message.replace(/^MakerWorld refused: /, "") : "unreachable";
          continue;
        }
        const j = json(r);
        if (r.status === 200 && typeof j?.url === "string" && /^https:\/\//.test(j.url)) return { url: j.url, ...(typeof j.name === "string" ? { name: j.name } : {}) };
        const said = this.scrub(j?.error ?? j?.message ?? "");
        if (r.status === 401 || /log ?in/i.test(said)) loggedOut = true;
        why = `the download answered HTTP ${r.status}${said ? ` (${said})` : ""}`;
        if (!loggedOut) break; // a real refusal (paid model, gone): the other host says the same
      }
      if (loggedOut && !renewed) {
        renewed = true;
        this.deps.log("the session was refused; renewing it");
        const s = this.deps.loadSession();
        // the token just failed: drop its expiry so token() renews rather than using it again
        if (s) this.deps.saveSession({ ...s, expiresAt: 1 });
        continue;
      }
      throw new MwError("refused", `MakerWorld refused: ${why}`);
    }
  }

  async download(input: { url?: unknown; modelId?: unknown; ref?: unknown; instanceId?: unknown }): Promise<DownloadResult> {
    const ref = parseRef(input.url ?? input.ref ?? input.modelId, input.instanceId);
    const d = await this.design(ref.modelId);
    const instances = (Array.isArray(d.instances) ? d.instances : []) as Array<Record<string, unknown>>;
    if (!instances.length) throw new MwError("refused", "MakerWorld refused: this model has no print profiles, so there's no 3MF");
    const want = ref.instanceId ?? ref.profileId;
    const inst = want !== undefined
      ? instances.find((i) => i.id === want || i.profileId === want)
      : instances.find((i) => i.isDefault) ?? instances[0];
    if (!inst) throw new MwError("bad-input", `no print profile ${want} on model ${ref.modelId}; it has instances ${instances.map((i) => `${i.id} (profile ${i.profileId})`).join(", ")}`);
    const instanceId = Number(inst.id);
    const { url } = await this.link(instanceId, ref.modelId);

    const dir = downloadsDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${ref.modelId}-${instanceId}-${slugOf(d.slug ?? d.title)}.3mf`);
    const part = `${file}.${process.pid}.part`;
    try {
      const bytes = await this.deps.fetchFile(url, part, MAX_3MF);
      const names = zipNames(fs.readFileSync(part));
      if (!names) throw new MwError("refused", "MakerWorld refused: what came back isn't a 3MF (not a zip), so it wasn't kept");
      if (names.length && !names.includes("3D/3dmodel.model")) throw new MwError("refused", "MakerWorld refused: the zip has no 3D/3dmodel.model, so it isn't a 3MF and wasn't kept");
      fs.renameSync(part, file);
      this.afterSuccess();
      this.deps.log(`downloaded model ${ref.modelId}, instance ${instanceId}: ${bytes} bytes`);
      return { path: file, bytes, profileTitle: String(inst.title ?? ""), instanceId, ...(typeof inst.profileId === "number" ? { profileId: inst.profileId } : {}), design: summarise(d, inst) };
    } finally {
      fs.rmSync(part, { force: true });
    }
  }

  /**
   * The first download through the sealed session proves it, so the old plain token file goes: but only the file whose token
   * this store imported. Any other file there (one put back by hand, or another HQ's) is left alone.
   */
  private afterSuccess(file = this.legacyFile()) {
    const hash = this.state().migratedHash;
    if (!hash || !fs.existsSync(file)) return;
    const old = readJson<{ token?: unknown }>(file);
    if (typeof old?.token !== "string" || hashOf(old.token) !== hash) return this.deps.log("the old token file holds a token this store didn't import, so it was left alone");
    this.deps.log(shred(file) ? "the old token file was overwritten and removed" : "the old token file couldn't be removed");
  }

  /** Where the old token file is: the secrets folder, unless a test says otherwise. */
  legacyFile = () => legacyTokenFile();
}

const hashOf = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

const num = (x: unknown) => (typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x)) ? Number(x) : undefined);

/** What the tool says about a design: its own words and numbers, no links that carry anything signed. */
export function summarise(d: Record<string, unknown>, inst: Record<string, unknown>) {
  const creator = (d.designCreator ?? {}) as Record<string, unknown>;
  const mi = (((inst.extention ?? {}) as Record<string, unknown>).modelInfo ?? {}) as Record<string, unknown>;
  const comp = (mi.compatibility ?? {}) as Record<string, unknown>;
  const plates = (Array.isArray(mi.plates) ? mi.plates : []) as Array<Record<string, unknown>>;
  const filaments = (Array.isArray(inst.instanceFilaments) ? inst.instanceFilaments : []) as Array<Record<string, unknown>>;
  return {
    modelId: d.id,
    title: d.title,
    url: `https://makerworld.com/en/models/${d.id}${d.slug ? `-${d.slug}` : ""}`,
    designer: creator.name,
    license: d.license,
    tags: d.tags,
    counts: { likes: d.likeCount, downloads: d.downloadCount, prints: d.printCount },
    profile: {
      instanceId: inst.id,
      profileId: inst.profileId,
      title: inst.title,
      printer: comp.devProductName,
      nozzle: comp.nozzleDiameter,
      needsAms: !!inst.needAms,
      weightG: num(inst.weight),
      predictionS: num(inst.prediction),
      filaments: filaments.map((f) => ({ type: f.type, colour: String(f.color ?? "").replace(/^#/, "").toUpperCase(), usedG: num(f.usedG) })),
      plates: plates.map((p) => ({ index: p.index, name: p.name ?? "", weightG: num(p.weight), predictionS: num(p.prediction) })),
    },
  };
}

// ── HQ's one instance ──

export const makerworld = new MakerWorld(realDeps());

/** At boot (api.ts): the operator's prompts and warnings, the old token's import, and the daily check. */
export function startMakerWorld(o: { askCode: MwDeps["askCode"]; warn: MwDeps["warn"]; autoCode?: MwDeps["autoCode"]; timers: boolean }) {
  makerworld.deps.askCode = o.askCode;
  makerworld.deps.warn = o.warn;
  if (o.autoCode) makerworld.deps.autoCode = o.autoCode;
  if (!o.timers) return;
  try {
    makerworld.migrate();
  } catch {
    console.warn("[makerworld] the old token couldn't be imported");
  }
  const run = () => void makerworld.check().catch(() => {});
  setTimeout(run, 3 * 60_000).unref();
  setInterval(run, DAY).unref();
}

/** What the tool and the route say for an error: one line, with the fallback when a download didn't happen. */
export const errorLine = (e: unknown) => {
  const msg = e instanceof MwError ? e.message : "MakerWorld refused: the download failed";
  return e instanceof MwError && e.kind === "bad-input" ? msg : `${msg}. ${FALLBACK_HINT}`;
};

// ── the routes ──

/**
 * Sign-in status and the code, for the signed-in page alone (`pageCaller`, the same test as the credential routes). The download,
 * behind HQ's normal auth: what it gives back has no token in it.
 */
export function makerworldRoutes(app: Hono, mw: MakerWorld, pageCaller: (c: { req: { raw: Request; header(name: string): string | undefined } }) => boolean) {
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" };
  const notThePage = { error: "only from the signed-in page" };
  app.get("/api/makerworld/signin", (c) => (pageCaller(c) ? c.json(mw.status(), 200, headers) : c.json(notThePage, 403, headers)));
  app.post("/api/makerworld/signin", async (c) => {
    if (!pageCaller(c)) return c.json(notThePage, 403, headers);
    const body = (await c.req.json().catch(() => null)) as { code?: unknown; start?: unknown } | null;
    const r = body?.start === true ? await mw.signInNow() : await mw.submitCode(body?.code);
    return c.json({ ...r, status: mw.status() }, r.ok ? 200 : 400, headers);
  });
  app.post("/api/makerworld/download", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { url?: unknown; modelId?: unknown; ref?: unknown; instanceId?: unknown } | null;
    try {
      return c.json({ ok: true, result: await mw.download(body ?? {}) }, 200, headers);
    } catch (e) {
      return c.json({ ok: false, error: errorLine(e) }, e instanceof MwError && e.kind === "bad-input" ? 400 : 502, headers);
    }
  });
}
