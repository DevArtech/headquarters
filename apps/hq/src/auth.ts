import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";

/**
 * HQ_TOKEN guards everything that can act on the fleet: /api/* (bearer header or the login cookie),
 * /ws/ui (cookie or ?token=) and /ws/outpost (?token= or bearer). Browsers sign in once at /login,
 * which swaps the token for an HttpOnly cookie. During a token rotation HQ_TOKEN_PREVIOUS also lets outposts in.
 */
export const AUTH_COOKIE = "hq_auth";
const COOKIE_MAX_AGE = 365 * 24 * 3600; // a year (browsers cap cookies at 400 days)

/** Constant-time string comparison (hashing first makes the lengths equal). */
function same(a: string, b: string) {
  const h = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

export function makeAuth(token: string, previousToken?: string) {
  const previous = previousToken && previousToken !== token ? previousToken : undefined;
  // the cookie carries a value derived from the token, so a leaked cookie doesn't hand out the outpost token
  const session = crypto.createHmac("sha256", token).update("hq-ui-session").digest("base64url");
  const bearer = (h?: string | null) => (h?.startsWith("Bearer ") ? h.slice(7) : undefined);
  const tokenOk = (t?: string | null) => t != null && same(t, token);
  const cookieOk = (c?: string | null) => c != null && same(c, session);

  const requireApi: MiddlewareHandler = async (c, next) => {
    // a browser never attaches a bearer header by itself, so another page can't forge one: no origin check for it
    if (tokenOk(bearer(c.req.header("authorization")))) return next();
    if (!cookieOk(getCookie(c, AUTH_COOKIE))) return c.json({ error: "unauthorized" }, 401);
    // the cookie, though, any page on HQ's host name gets sent (SameSite ignores the port): refuse one that isn't HQ's (M1)
    const header = (n: string) => c.req.header(n);
    const why = SAFE_METHOD.test(c.req.method) ? undefined : notOwnPage(header, new URL(c.req.url).protocol, true);
    if (why) {
      console.warn(`[auth] refused a cookie ${c.req.method} ${new URL(c.req.url).pathname}: ${why}`); // a fixed code, never a header value
      return c.json({ error: forbiddenText(why) }, 403);
    }
    return next();
  };

  /** Whether a plain request (the dev UI pass-through, which can serve repo files via /@fs) is signed in. */
  const requestOk = (req: { cookie?: string; authorization?: string | null }) =>
    tokenOk(bearer(req.authorization)) || cookieOk(readCookie(req.cookie, AUTH_COOKIE));

  /** Signed in at /login, in a browser. A bearer token doesn't count: it is what the MCP bridge and scripts hold. */
  const browserOk = (cookieHeader?: string) => cookieOk(readCookie(cookieHeader, AUTH_COOKIE));

  /**
   * /ws/ui: ?token=, or the login cookie from HQ's own page. Browsers send the cookie on any page's WebSocket handshake,
   * so a cookie upgrade with another page's Origin is refused (cross-site WebSocket hijacking, M1).
   */
  const uiUpgrade = (req: IncomingMessage, url: URL): { ok: true } | { ok: false; status: 401 } | { ok: false; status: 403; reason: string } => {
    if (tokenOk(url.searchParams.get("token"))) return { ok: true };
    if (!cookieOk(readCookie(req.headers.cookie, AUTH_COOKIE))) return { ok: false, status: 401 };
    const header = (n: string) => {
      const v = req.headers[n];
      return Array.isArray(v) ? v[0] : v;
    };
    const why = notOwnPage(header, (req.socket as { encrypted?: boolean }).encrypted ? "https:" : "http:", true); // Sec-Fetch-Site same-origin or none, as on /api/*
    if (!why) return { ok: true };
    console.warn(`[auth] refused a cookie /ws/ui upgrade: ${why}`); // a fixed code, never a header value
    return { ok: false, status: 403, reason: forbiddenText(why) };
  };
  const uiUpgradeOk = (req: IncomingMessage, url: URL) => uiUpgrade(req, url).ok;

  /**
   * /ws/outpost: ?token= or a bearer header. "current" for HQ_TOKEN, "previous" for HQ_TOKEN_PREVIOUS (a rotation
   * grace that only outposts get: never browsers or the API), null when neither matches.
   */
  const outpostUpgrade = (req: IncomingMessage, url: URL): "current" | "previous" | null => {
    const t = url.searchParams.get("token") ?? bearer(req.headers.authorization);
    if (tokenOk(t)) return "current";
    return previous && t != null && same(t, previous) ? "previous" : null;
  };
  const outpostUpgradeOk = (req: IncomingMessage, url: URL) => outpostUpgrade(req, url) !== null;

  /** GET /login?token=… or POST /login (form field `token`): on a match set the cookie and go to /, else show the form. */
  const login = async (c: Context) => {
    const rawShare = c.req.query("share");
    const share = rawShare && /^[a-f0-9-]{36}$/.test(rawShare) ? rawShare : undefined;
    let presented = c.req.query("token");
    if (c.req.method === "POST") presented = String((await c.req.parseBody().catch(() => ({}) as Record<string, unknown>))["token"] ?? "");
    if (tokenOk(presented)) {
      const https = new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto")?.split(",")[0].trim() === "https";
      setCookie(c, AUTH_COOKIE, session, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: COOKIE_MAX_AGE, secure: https });
      return c.redirect(share ? "/?share=" + share : "/", 303);
    }
    if (presented) await new Promise((r) => setTimeout(r, 500)); // slow down guessing a little
    return c.html(loginPage(!!presented, share), presented ? 401 : 200, { "cache-control": "no-store" });
  };

  return { requireApi, requestOk, browserOk, uiUpgrade, uiUpgradeOk, outpostUpgrade, outpostUpgradeOk, login };
}

const SAFE_METHOD = /^(GET|HEAD|OPTIONS)$/i;

/** The short text a refused cookie request gets, the same on /api/* and /ws/ui. */
const forbiddenText = (why: NotOwnPageReason) => `forbidden: not from HQ's page (${why})`;

/**
 * The origin HQ's own page has, as this request reached HQ: the Host header as received (localhost, the LAN IP, or the
 * tailnet name, which `tailscale serve` passes through) with the scheme the browser used. Behind `tailscale serve` HQ
 * itself is reached over http, so X-Forwarded-Proto says https, the same header /login already trusts for `Secure`.
 * Lowercase, with no default port, the way a browser writes an Origin. Undefined for a Host that isn't a plain host[:port].
 */
export function ownOrigin(header: (name: string) => string | undefined, scheme: string): string | undefined {
  const host = header("host");
  if (!host || !/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/.test(host)) return undefined;
  const forwarded = header("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const proto = forwarded === "https" || forwarded === "http" ? forwarded : scheme.replace(/:$/, "").toLowerCase();
  if (proto !== "http" && proto !== "https") return undefined;
  try {
    return new URL(`${proto}://${host}`).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Why a cookie request was refused. Fixed codes only: they go in logs and replies, so they never carry a header's value. */
export type NotOwnPageReason = "fetch-site-same-site" | "fetch-site-cross-site" | "fetch-site-none" | "fetch-site-invalid" | "origin-mismatch";

/**
 * For a request the login cookie authenticated, why it isn't from HQ's own page, or undefined when it is (M1 in
 * docs/research/security-review-auth.md). Each header a browser sent must agree: Sec-Fetch-Site must say same-origin
 * (or none, a navigation the user started, when `allowNone`), and the Origin header, as sent, must be exactly HQ's own
 * origin (scheme and host compared case-insensitively). Anything else is refused: `null`, a path, `blob:`, another port.
 * A request with neither header (curl with a cookie, an old WebView) isn't a browser page's cross-origin request, so it passes.
 */
export function notOwnPage(header: (name: string) => string | undefined, scheme: string, allowNone: boolean): NotOwnPageReason | undefined {
  const site = header("sec-fetch-site");
  if (site !== undefined && site !== "same-origin" && !(allowNone && site === "none")) {
    return site === "same-site" ? "fetch-site-same-site" : site === "cross-site" ? "fetch-site-cross-site" : site === "none" ? "fetch-site-none" : "fetch-site-invalid";
  }
  const origin = header("origin");
  if (origin === undefined) return undefined;
  const own = ownOrigin(header, scheme);
  // the header string itself, not something parsed out of it: URL() would turn "http://h:4800/x" or "blob:http://h:4800/x" into HQ's origin
  if (!own || origin.toLowerCase() !== own) return "origin-mismatch";
  return undefined;
}

function readCookie(header: string | undefined, name: string) {
  for (const part of header?.split(";") ?? []) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const loginPage = (wrong: boolean, share?: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Headquarters · sign in</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#05070a;color:#d8e2ea;font:16px system-ui,sans-serif}
  form{display:grid;gap:12px;width:min(320px,86vw)}
  h1{font-size:15px;letter-spacing:.2em;text-transform:uppercase;font-weight:500;margin:0 0 8px;color:#8fb3c9}
  input,button{font:inherit;padding:12px;border-radius:8px;border:1px solid #2a3a48;background:#0c1218;color:inherit}
  button{background:#16324a;cursor:pointer}
  p{margin:0;color:#e07a6a;font-size:14px}
</style></head>
<body><form method="post" action="/login${share ? "?share=" + share : ""}">
  <h1>Headquarters</h1>
  ${wrong ? "<p>That token is not right.</p>" : ""}
  <input name="token" type="password" placeholder="HQ token" autocomplete="current-password" autofocus required>
  <button type="submit">Sign in</button>
</form></body></html>`;
