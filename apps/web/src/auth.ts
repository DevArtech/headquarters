/**
 * HQ answers 401 to API calls without its token. The browser's token is an HttpOnly cookie set by /login,
 * so a 401 (or a /ws/ui socket HQ refuses) means this browser isn't signed in: go to /login.
 */
let leaving = false;
export function toLogin() {
  if (leaving) return;
  leaving = true;
  const params = new URLSearchParams(location.search);
  const share = params.get("share"), shared = params.get("shared");
  location.assign("/login" + (share && /^[a-f0-9-]{36}$/.test(share) ? "?share=" + share : shared ? "?shared=" + encodeURIComponent(shared) : ""));
}

const isApi = (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  return url.origin === location.origin && url.pathname.startsWith("/api/");
};

const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const r = await nativeFetch(input, init);
  if (r.status === 401 && isApi(input)) toLogin();
  return r;
};

/** A websocket that never opened: signed out, or HQ down? Only the first sends the operator to /login. */
export function checkSignedIn() {
  nativeFetch("/api/auth").then((r) => r.status === 401 && toLogin(), () => {});
}
