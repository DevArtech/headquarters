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
    if (tokenOk(bearer(c.req.header("authorization"))) || cookieOk(getCookie(c, AUTH_COOKIE))) return next();
    return c.json({ error: "unauthorized" }, 401);
  };

  /** Whether a plain request (the dev UI pass-through, which can serve repo files via /@fs) is signed in. */
  const requestOk = (req: { cookie?: string; authorization?: string | null }) =>
    tokenOk(bearer(req.authorization)) || cookieOk(readCookie(req.cookie, AUTH_COOKIE));

  /** /ws/ui: the login cookie, or ?token= */
  const uiUpgradeOk = (req: IncomingMessage, url: URL) =>
    tokenOk(url.searchParams.get("token")) || cookieOk(readCookie(req.headers.cookie, AUTH_COOKIE));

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
    let presented = c.req.query("token");
    if (c.req.method === "POST") presented = String((await c.req.parseBody().catch(() => ({}) as Record<string, unknown>))["token"] ?? "");
    if (tokenOk(presented)) {
      const https = new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto")?.split(",")[0].trim() === "https";
      setCookie(c, AUTH_COOKIE, session, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: COOKIE_MAX_AGE, secure: https });
      return c.redirect("/", 303);
    }
    if (presented) await new Promise((r) => setTimeout(r, 500)); // slow down guessing a little
    return c.html(loginPage(!!presented), presented ? 401 : 200, { "cache-control": "no-store" });
  };

  return { requireApi, requestOk, uiUpgradeOk, outpostUpgrade, outpostUpgradeOk, login };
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

const loginPage = (wrong: boolean) => `<!doctype html>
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
<body><form method="post" action="/login">
  <h1>Headquarters</h1>
  ${wrong ? "<p>That token is not right.</p>" : ""}
  <input name="token" type="password" placeholder="HQ token" autocomplete="current-password" autofocus required>
  <button type="submit">Sign in</button>
</form></body></html>`;
