# Security review: apps/hq/src/auth.ts

2026-11-20, nightly self-improvement (task t_vxwp8a1g4v7d). Read-only: nothing in `auth.ts` or elsewhere was changed because of it. This is the corrected final version of a draft written earlier the same night (task t_fmkv8d1n01bk). Every claim was checked again against the code at commit `ec33902`, and every citation against the Security Expert's corpus.

**Corpus citations** are `source#anchor`. Read one with `node apps/hq/bin/expert.mjs --expert security source <source> <anchor>`. Some anchors repeat across a source's chapters, and `source` returns only the first. In `owasp-top10-2025`, for example, every chapter has a `#description`. For those, the chapter is named as well.

**What was read:**
- `auth.ts` (103 lines);
- how `api.ts` wires it in: the internet filter (103-108), the `/api/*` gate (162-174), `/login` (176-177), the page-only checks `canvasPage` (336), `desktopCaller` (389) and `credentialPage` (485), and the upgrade handler (751-830);
- `fleet.ts` `authRejected` (70-112);
- `index.ts` 38-43 for the bind address;
- `apps/outpost/src/index.ts` 114-120 for how outposts send the token;
- `apps/web/src/store.ts:188` for how the page opens `/ws/ui`;
- the installed `hono` 4.13.14 sources for `csrf()` and `c.req.json()`.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 4 |
| Low | 3 |
| Info | 4 |

Nothing is critical. The token comparison is done correctly. The cookie is HttpOnly and SameSite=Lax, and it holds a value derived from the token, not the token. Only outposts get the grace period for the previous token. The four medium findings are:
- M1: requests authenticated by the cookie aren't checked for where they came from (fixed 2026-11-24);
- M2: the browser session has no lifecycle;
- M3: the master token is accepted, and used by outposts, in URLs;
- M4: cookies aren't isolated by port, so any service on HQ's host name receives the login cookie.

## Findings

### M1. API calls and `/ws/ui` upgrades that the cookie authenticates have no Origin or Fetch Metadata check (medium)

**Fixed 2026-11-24** (nightly self-improvement): `notOwnPage` in `apps/hq/src/auth.ts`, used by `requireApi` for cookie requests that aren't GET/HEAD/OPTIONS and by `uiUpgrade` for `/ws/ui` (403 in `api.ts`'s upgrade handler); tests in `apps/hq/test/auth.test.ts`. Two departures from the fixes below: the own origin is the `Host` header with the scheme from `X-Forwarded-Proto` (which `tailscale serve` sets, and `/login` already trusts), so no `HQ_ORIGINS` is needed; and a cookie request with neither `Origin` nor `Sec-Fetch-Site` still passes, so non-browser cookie clients keep working. Browsers always send `Origin` on a cross-origin POST and on a WebSocket handshake, so the attack in this finding is still refused. The `Origin` header string itself must equal HQ's origin exactly (scheme and host case-insensitive), so `null`, a path, a `blob:` origin or another port is refused, and refusals log and return only a fixed reason code (`origin-mismatch`, `fetch-site-cross-site`, …), never a header value. A first attempt that compared the origin parsed out of the header, and logged raw header values, failed independent review.

**Where:** `requireApi` (`auth.ts:28-31`) and `uiUpgradeOk` (`auth.ts:41-42`). Both accept the `hq_auth` cookie whatever the request's `Origin` or `Sec-Fetch-Site` is. `api.ts` has such checks only on a few page-only routes: `desktopCaller` (`api.ts:389-392`) and `credentialPage` (`api.ts:485-488`).

**Why it matters:** `SameSite=Lax` blocks only cross-*site* requests. Two origins on the same host name or IP with the same scheme are the same site, even on different ports. Examples are a dev server, a notebook, or a tool an agent started on the PC, reached as `http://<pc>:5173` while HQ is `http://<pc>:4800`. The browser attaches HQ's cookie to that page's requests to HQ. Such a page could:
- **Open `/ws/ui` and read HQ's full live state.** This is Cross-Site WebSocket Hijacking: browsers send cookies on the WebSocket handshake. The socket accepts only acks from a page (`api.ts:772-783`), so this is a read, not a write.
- **POST to `/api/*` and act on the fleet.** Hono's `c.req.json()` is `JSON.parse(await text())` and ignores `Content-Type` (`hono/dist/request.js:104-106`). So a `text/plain` POST needs no CORS preflight, yet still reaches every JSON route. The response can't be read, but the action happens.

The attacker needs content served from an origin that counts as the same site as HQ. So this is not an attack from an arbitrary website. It rises to high if HQ's host routinely serves untrusted content on other ports.

M1 covers only a hostile *page* driving the operator's browser. A hostile *service* on another port of HQ's host is a worse problem, and the fixes below don't touch it. Cookies aren't isolated by port, so that service receives the login cookie itself and can replay it from anywhere. That is M4.

**Guidance:**
- `owasp-cheatsheets#authentication-and-authorization` (WebSocket Security Cheat Sheet): browsers include cookies in WebSocket handshakes, which makes cookie-authenticated sockets open to hijacking.
- `owasp-asvs-5#v44-websocket` 4.4.2: "Verify that, during the initial HTTP WebSocket handshake, the Origin header field is checked against a list of origins allowed for the application."
- `cwe-top25-2025#cwe-1385`: CWE-1385, Missing Origin Validation in WebSockets.
- `owasp-cheatsheets#checking-the-origin-header` (CSRF Prevention Cheat Sheet): "If the Origin header is present, verify that its value matches the target origin."
- `hono-security#csrf`: Hono's `csrf()` checks `Origin` and `Sec-Fetch-Site`, and "the request is allowed if either validation passes". The next part explains why it doesn't fit here.

**Why not Hono's `csrf()`.** Checked in the installed source, `node_modules/.pnpm/hono@4.13.14/node_modules/hono/dist/middleware/csrf/index.js`. No options make it enforce what HQ needs:
- **It checks only some content types.** It checks a request only when its `Content-Type` matches `application/x-www-form-urlencoded`, `multipart/form-data` or `text/plain`. A missing `Content-Type` counts as `text/plain`. An `application/json` POST is never checked, so JSON would rest on CORS preflight alone.
- **One passing header is enough.** It refuses only when **both** `Sec-Fetch-Site` and `Origin` fail. A request with a bad `Sec-Fetch-Site` but an allowed `Origin` passes, and so does the reverse.
- **It ignores how a request authenticated.** Mounted on `/api/*`, it would also judge bearer-token callers, which are the MCP bridge, scripts and Expert tokens. Those need no CSRF check.

**Fix 1: `/api/*`.** In `requireApi`, put a small check of HQ's own on every state-changing request the cookie authenticated:

```ts
// HQ's own page origins. Behind `tailscale serve` the request URL HQ sees is http://, not the browser's https://
// origin, so the public ones are configured: HQ_ORIGINS=https://pc.<tailnet>.ts.net,http://127.0.0.1:4800
const OWN_ORIGINS = new Set((process.env.HQ_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const SAFE = /^(GET|HEAD|OPTIONS)$/;

/** For a request the login cookie authenticated: did it come from HQ's own page? */
function fromOwnPage(method: string, url: string, header: (name: string) => string | undefined): boolean {
  if (SAFE.test(method)) return true;
  const site = header("sec-fetch-site");
  const origin = header("origin");
  if (origin === undefined) return false; // browsers send Origin on every non-GET/HEAD request: refuse without it
  if (site !== undefined && site !== "same-origin") return false; // same-site, cross-site, none: refuse
  return origin === new URL(url).origin || OWN_ORIGINS.has(origin); // "null" never matches
}

const requireApi: MiddlewareHandler = async (c, next) => {
  // a browser never attaches a bearer header by itself, so another page can't forge one: no origin check needed
  if (tokenOk(bearer(c.req.header("authorization")))) return next();
  if (!cookieOk(getCookie(c, AUTH_COOKIE))) return c.json({ error: "unauthorized" }, 401);
  if (!fromOwnPage(c.req.method, c.req.url, (n) => c.req.header(n))) return c.json({ error: "forbidden: not from HQ's page" }, 403);
  return next();
};
```

**What fix 1 enforces.** It applies to every request on `/api/*` that the login cookie authenticated, whatever its `Content-Type`, if its method is anything but GET, HEAD or OPTIONS. Such a request gets a 403 unless all three of these hold:
- `Origin` is present;
- `Origin` is exactly the request's own origin, or is listed in `HQ_ORIGINS`;
- `Sec-Fetch-Site`, if sent, is exactly `same-origin`.

A page on another port of the same host sends an `Origin` with a different port, so it is refused. Over HTTPS or on localhost it also sends `Sec-Fetch-Site: same-site`, which is refused on its own. Browsers send `Sec-Fetch-*` only to secure contexts, so on plain-HTTP LAN addresses the `Origin` rule does all the work. That is why `Origin` is required and not optional.

Comparing with the request's own origin is safe against DNS rebinding. A rebound page has the attacker's host name, and the cookie is scoped to HQ's host, so it isn't sent.

Bearer and Expert-token requests aren't checked. The car's credential is handled before `requireApi` (`api.ts:171-173`), so it isn't checked either.

**What fix 1 doesn't cover:**
- **GET routes that change state.** Each needs auditing, and moving to POST if it acts.
- **Cookie-authenticated GETs outside `/api/*`.** These are the dev UI's `/@fs` pass-through (`api.ts:680`) and the printer panel (`api.ts:507`). Another origin can't read the responses, but it can load them as subresources.
- **Script running on HQ's own origin.** That is XSS, not CSRF.
- **A replayed cookie.** A service on another port of the same host receives the cookie (M4). It can then send its own requests with whatever `Origin` and `Sec-Fetch-Site` headers it likes, because those headers only constrain browsers.
- **`/ws/ui`.** Fix 2 covers it.

**Fix 2: `/ws/ui`.** Browsers always send `Origin` on a WebSocket handshake. So `uiUpgradeOk` should require `Origin` to be present and to match the same rule: the `Host` the request came in on, with the scheme matching, or an entry in `HQ_ORIGINS`. Apply this to cookie-authenticated upgrades. Clients that aren't browsers authenticate with an `Authorization` header (see M3), and need no exception. HQ's own page opens the socket without a token (`apps/web/src/store.ts:188`), so nothing legitimate is lost.

### M2. The browser session never expires and can't be revoked (medium)

**Where:**
- `auth.ts:23`: `session = HMAC(token, "hq-ui-session")`;
- `auth.ts:12`: `COOKIE_MAX_AGE` of a year;
- `auth.ts:63`: where the cookie is set.

**Why it matters:** every browser that has ever signed in holds the same fixed value, and it stays valid for as long as `HQ_TOKEN` does. HQ keeps no session state, so:
- **No timeout on the server.** There's neither an idle nor an absolute timeout. `maxAge` only tells the browser when to drop the cookie, and a stolen copy ignores it.
- **No logout.** A lost phone, or a cookie lifted from a shared machine, can only be cut off by rotating `HQ_TOKEN`. That means reconfiguring every outpost, the MCP bridge and the scripts.
- **No way to tell sign-ins apart.** One device's session looks like any other's, so nothing can be logged per device (see L3).

**Guidance:**
- `owasp-cheatsheets#idle-timeout` (Session Management): sessions should have an idle timeout, enforced on the server.
- `owasp-cheatsheets#manual-session-expiration`: provide a logout that invalidates the session on the server.
- `owasp-cheatsheets#reauthentication-after-risk-events`.
- `owasp-cheatsheets#server-side-session-token-storage`: store a hash of the session token, such as SHA-256, and not the token.

**Fix:**
- At each login, issue a random session id of at least 128 bits from `crypto.randomBytes`.
- Store only its SHA-256 on the server, with the time it was created and last seen.
- Enforce an absolute lifetime of about 30 to 90 days, and an idle limit.
- Add `POST /logout`, which deletes the record. Add a "sign out everywhere" action that drops every record without touching `HQ_TOKEN`.
- **Close the open sockets too.** `/ws/ui` checks the cookie only once, at the upgrade (`api.ts:762`). The socket then stays in `uiClients` (`api.ts:768`) and receives every live snapshot until it closes. So deleting a session record cuts off new requests but leaves that browser's open sockets streaming HQ's state. Record the session id with each socket at the upgrade. When a session is deleted, whether by logout, "sign out everywhere", expiry or idle timeout, close its sockets with a policy code (`ws.close(1008)`). Also re-check each socket's session on a timer, a minute or so, so an expiry that nothing announces still takes effect. The page then reconnects, gets refused, and goes to `/login` (`apps/web/src/auth.ts`).

Every existing browser would have to sign in once more.

### M3. The master token is accepted in URL query strings, and outposts send it that way (medium)

**Where:**
- `GET /login?token=` (`auth.ts:59`);
- `/ws/ui?token=` (`auth.ts:42`);
- `/ws/outpost?token=` (`auth.ts:49`).

Every outpost puts the token in its connection URL today: `apps/outpost/src/index.ts:117` does `url.searchParams.set("token", opts.token)`.

**Why it matters:** a URL ends up in places that are logged and kept:
- browser history, and the history the PWA or TWA syncs;
- reverse-proxy and `tailscale serve` logs;
- crash reports and error messages that print the request URL.

`HQ_TOKEN` is the master credential, and it can run commands on every outpost. A leaked URL hands over all of HQ, not just one session.

**Guidance:**
- `owasp-cheatsheets#sensitive-information-in-http-requests` (REST Security Cheat Sheet): "Passwords, security tokens, and API keys should not appear in the URL, as this can be captured in web server logs".
- `owasp-top10-2025`, A06:2025 Insecure Design, "List of Mapped CWEs": CWE-598, Use of GET Request Method With Sensitive Query Strings.
- `mcp-security` (authorization tutorial): "The client sends the access token in the `Authorization` header of **every** HTTP request, and never in the URL".

**Fix:** the master token should be in no URL, anywhere. That includes redirects, links, QR codes, form actions, and forms pre-filled from a query parameter.
- **`/login`:**
  - Accept the token only in a `POST` body (the form already does this) or an `Authorization` header.
  - `GET /login` should never read `token`. If `?token=` is present, serve the blank form, don't echo or use the value, and log the event (L3), since the token has leaked by then.
  - To sign a device in with a link or QR code, issue a one-time code instead. It should be random (at least 128 bits), single-use, valid for a few minutes, and stored as a hash. The device exchanges it for the session cookie with a `POST`, the way `car_pair` codes are already redeemed (`api.ts:151-161`). A spent code is worthless, and it is never the master token.
- **Retire the token-in-URL sign-in instructions.** `docs/vr.md:11` tells the operator to sign the Quest in with the master token in a login URL. Replace that with the one-time-code flow above (or typing the token into the form), and check docs/ and README for any other instruction that puts the token in a URL.
- **`/ws/outpost`:**
  - HQ already accepts `Authorization: Bearer` there (`auth.ts:49`), and the outpost's `ws` client already sends custom headers (`apps/outpost/src/index.ts:120-121`). So change the outpost to send the token in that header.
  - Once `fleet_status` shows every outpost updated, reject `?token=`.
- **`/ws/ui`:** the page authenticates with the cookie (`store.ts:188` sends no token). Remove `?token=`; any client that isn't a browser sends an `Authorization` header. Today only tests use `?token=` there.

### M4. Any service on HQ's host, on any port, receives the login cookie (medium)

**Where:** `auth.ts:63`. The cookie is set with no `Domain`, so it is host-only. Cookies aren't isolated by port, though. The browser sends `hq_auth` to every port on the host name HQ was reached by. A cookie without `Secure` (L1) is also sent to every plain-HTTP port.

**Why it matters:** suppose the operator's browser visits another service on HQ's host name, for example `http://<pc>:5173`, a dev server, a notebook, or a tool an agent started. That service receives the login cookie in the request's `Cookie` header. The relevant protections don't help:
- `HttpOnly` doesn't stop it, because it only hides the cookie from scripts, not from the server it is sent to.
- `SameSite` doesn't stop it, because it is the browser's own request to that host.

A hostile or compromised service, or one that logs request headers, then holds a working session. It can replay that session from anywhere that reaches HQ: every `/api/*` route, `/ws/ui`, and the page-only routes. The fixes in M1 don't help, because the replay doesn't come from a browser and can send any `Origin` and `Sec-Fetch-Site`. Today the session lasts as long as `HQ_TOKEN` (M2).

**The rating is medium.** The impact is a full browser session, which can act on the fleet. The exploit needs an untrusted service on the same host name, plus a visit from the operator's browser. On a PC where agents start servers, that is plausible.

**Guidance:**
- `owasp-cheatsheets#cookies` (Session Management Cheat Sheet: cookie scope and attributes).
- `owasp-cheatsheets#cookie-name-prefixes`.

**Fix.** In order of effect:
- **Give HQ a host name of its own.** No other service should answer on that name. Any of these would do:
  - the `tailscale serve` HTTPS name used for HQ alone;
  - a separate tailnet machine name or local DNS name;
  - on loopback, `localhost` for HQ and `127.0.0.1` for everything else, which are different hosts to a cookie.

  The cookie then goes only to HQ.
- **Bind other services elsewhere.** Dev servers, notebooks and agent-started tools should listen on `127.0.0.1`, or on a different address or name from the one browsers use for HQ, not on HQ's LAN or tailnet name. Where agents start servers, make that their default.
- **Make the cookie `Secure`, and rename it `__Host-hq_auth`** (L1). `Secure` keeps the cookie off every plain-HTTP port. `__Host-` (which requires `Secure`, `Path=/` and no `Domain`) blocks a parent or sibling domain from planting a cookie under that name. It does not stop an *HTTPS* service on the same hostname, on any port, from receiving the cookie, or from setting or overwriting it. Only a separate host name does that.
- **Bound what a stolen copy is worth.** M2's per-login sessions, with short lifetimes and logout, let a leaked cookie be revoked without rotating `HQ_TOKEN`. Closing its sockets with M2 cuts off a live replay too.

### L1. `Secure` depends on the scheme HQ guesses, and the cookie has no `__Host-` prefix (low; medium if HQ is used over plain LAN HTTP)

**Where:** `auth.ts:62-63`. `secure` is set only when the request URL or `x-forwarded-proto` says HTTPS. With a real token and no `HQ_HOST`, HQ listens on every interface (`index.ts:42-43`). On the LAN over plain HTTP, that has two effects:
- `POST /login` carries the token in clear text;
- the cookie travels in clear text on every later request.

Tailnet traffic is encrypted by WireGuard, so the exposed path is plain-HTTP LAN.

**Guidance:**
- `owasp-cheatsheets#use-tls-for-all-pages`.
- `owasp-cheatsheets#cookies` covers the `Secure` attribute.
- `owasp-cheatsheets#cookie-name-prefixes`: a `__Host-` cookie must be `Secure`, have no `Domain`, and use `Path=/`.
- `owasp-asvs-5#v33-cookie-setup` 3.3.1.

**Fix:**
- Serve browsers only over HTTPS. `tailscale serve` already does this for the PC.
- Set `Secure` unconditionally, and rename the cookie `__Host-hq_auth`.
- Then refuse `/login` over plain HTTP from anything but loopback, or bind to loopback plus the tailnet interface only.

### L2. Login throttling is a fixed delay per request (low)

**Where:** `auth.ts:66`. A wrong token waits 500 ms, but nothing counts failures, so parallel requests can guess without limit.

That's why this is only low:
- A random `HQ_TOKEN` of 256 bits (`openssl rand -hex 32`) can't be brute-forced.
- The guessable `dev-token` and `change-me` values make HQ bind to `127.0.0.1` (`index.ts:42-43`). This holds only while `HQ_HOST` is unset: `HQ_HOST` overrides it, with a warning.

**Guidance:** `nist-sp800-63b-4#rate-limiting-throttling` (verifiers limit consecutive failed attempts).

**Fix:**
- Keep a per-address failure counter in memory. After N failures, return 429 with a growing back-off.
- Apply it to `/login` and to refused `/ws/ui` upgrades.

### L3. Failed browser sign-ins and refused browser authentication aren't logged (low)

**Already covered: outposts.** A refused `/ws/outpost` upgrade is logged and reported. `api.ts:795-801` calls `fleet.authRejected`, and that function (`fleet.ts:70-112`):
- logs a `[fleet] refused outpost connection…` warning, at most once a minute per address (`REJECT_LOG_EVERY`, `fleet.ts:12`);
- flags a known outpost as `authRejected`, or keeps a capped list of unknown rejected clients;
- raises a warning notification at most once an hour per outpost (`REJECT_NOTIFY_EVERY`, `fleet.ts:14`), and returns an event that `api.ts:800` passes to G.A.R.T.H.

This finding doesn't apply to that path.

**Out of scope: bearer callers.** Refused bearer-token requests to `/api/*` come from the MCP bridge, scripts and Expert tokens. This finding doesn't cover them.

**The gap: browser authentication and login.** These failures record nothing, so a guessing run, or a stolen cookie replayed after a rotation, goes unseen:
- **`POST /login` and `GET /login?token=`** (`auth.ts:61-67`): a wrong token gets only the 500 ms delay and a 401 page;
- **`/ws/ui` upgrades** refused by `uiUpgradeOk` (`api.ts:762-766`): only a bare 401 on the socket;
- **`/api/*` requests that presented an `hq_auth` cookie and no bearer header**, refused by `requireApi` (`auth.ts:28-31`). These are a stale or forged browser cookie, and get only a 401 JSON response.

**Guidance:**
- `owasp-top10-2025`, A09:2025 Security Logging & Alerting Failures, Description: "Auditable events, such as logins, failed logins, and high-value transactions, are not logged".
- `owasp-cheatsheets#which-events-to-log`: authentication successes and failures must always be logged.

**Fix:** log these three browser failures the way `fleet.authRejected` logs outposts. Each line records:
- the time, the remote address and the route;
- the kind of failure: wrong token, unknown cookie, or no credentials;
- never the value presented.

Rate-limit the log per address. Notify the operator after a burst, such as 10 failures from one address in 10 minutes. L2's counter can be shared.

### I1. One shared secret for every principal (info)

Every client authenticates with `HQ_TOKEN`, or with a value derived from it: the browser, the MCP bridge, scripts and every outpost. If one outpost machine is compromised, the attacker controls everything, and rotating the token touches everything.

The Expert tokens (`hqx.*`, `api.ts:164-169`) and the car credential already show a better pattern. Consider per-outpost tokens with these properties:
- they open only `/ws/outpost`;
- each can be revoked on its own;
- they are sent in the `Authorization` header, never the URL (see M3).

This is a design note, not a bug. Guidance: `owasp-api-top10-2023` API2 (Broken Authentication) and API5 (Broken Function Level Authorization).

### I2. Two cookie parsers (info)

`requireApi` reads the cookie with Hono's `getCookie`. `requestOk`, `browserOk` and `uiUpgradeOk` use the local `readCookie` (`auth.ts:73-85`), which takes the first match. If a duplicate `hq_auth` cookie were planted from a related origin, the two could disagree. The worst case is a failed sign-in, not a bypass, because both compare against the same secret. A `__Host-` prefix (L1) prevents planting from a parent or sibling domain, but not from an HTTPS service on the same hostname on another port; only a separate host name closes that.

### I3. The internet filter covers tunnel-marked requests only (info)

**What it does.** It refuses requests that carry any of the headers Tailscale Funnel or Cloudflare Tunnel add:
- `tailscale-funnel-request`;
- `cf-connecting-ip`;
- `cf-ray`.

Its exceptions differ between HTTP and WebSocket upgrades:
- **HTTP** (`api.ts:104-108`): a marked request is answered `404` unless its path starts with the call-audio prefix or the Twilio prefix (`api.ts:107`). Those two prefixes are handled at `api.ts:128` (Twilio) and `api.ts:131` (call audio).
- **WebSocket upgrades** (`api.ts:751-760`): only the Twilio prefix gets through, and it gets through whether or not it is marked. `api.ts:754` hands it to `twilioUpgrade` before the marker check runs. Any other marked upgrade is answered `404` (`api.ts:755-760`), and that includes `/ws/ui`, `/ws/outpost` and `/ws/phone`. Call audio has no WebSocket path.

**What it covers.** Suppose one of those tunnels is pointed at HQ, by mistake or on purpose, and the request it brings in carries one of those headers. Then that request reaches only the exceptions above. If a request carries none of them, the filter does nothing, whatever route it took.

**What it doesn't cover.** It decides only by those headers. It doesn't prove anything is unreachable from outside:
- **Direct exposure.** A port forward, a public IP, a different proxy, or a VPN other than the tailnet adds no such header. Requests through any of them reach every route under the normal token rules.
- **Bind address.** HQ listens on every interface (`index.ts:42-43`). Whether that is reachable from outside is up to the network: the router, the firewall, and WSL's port relay.

**Fix.** The filter's job is narrow, and it does it. What protects HQ against a directly exposed endpoint is the token, plus the fixes in M1 to M4. If HQ should only ever be on loopback, the LAN and the tailnet, enforce that at the bind address or the firewall. Don't rely on header checks for it.

### I4. What is already right (info)

- **The comparison is constant-time.** `same()` (`auth.ts:15-18`) hashes both sides with SHA-256 before `timingSafeEqual`, so the lengths are equal. This is the remedy `node-security#information-exposure-through-timing-attacks-cwe-208` gives.
- **The cookie isn't the token.** It holds an HMAC of a fixed label keyed by the token (`auth.ts:23`), so a leaked cookie can't open `/ws/outpost` or authenticate as a bearer.
- **The cookie's attributes are sound.** It is `HttpOnly`, `SameSite=Lax` and `Path=/`, and the login page is sent `no-store`.
- **The rotation grace is narrow.** `HQ_TOKEN_PREVIOUS` is accepted from outposts only (`auth.ts:48-52`), never from browsers or the API.
- **`share` is validated.** It must match `^[a-f0-9-]{36}$` before it goes into the redirect or the form action (`auth.ts:58`). There's no open redirect and no HTML injection there.
- **A bearer token doesn't count as a browser.** `browserOk` (`auth.ts:38`) accepts only the cookie. So bearer callers can't reach the page-only routes behind `canvasPage` (`api.ts:336`), and `credentialPage` refuses any request that has an `Authorization` header.

## Suggested order

1. M1: fixed 2026-11-24 (see M1).
2. M3: change the outposts to the header first, then refuse `?token=` everywhere.
3. M4's host-name and binding changes. These are configuration, not code, and can come at any time.
4. M2 (including closing sockets), with L1 at the same time, since the cookie changes anyway.
5. L2 and L3 together.
