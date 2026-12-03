import crypto from "node:crypto";
import type { World } from "./world.js";
import { readSecret, removeSecret, writeSecret } from "./secrets.js";

/**
 * The operator's Spotify, for G.A.R.T.H. only (its tools in garth-tools.ts; nothing reaches outposts or tasks).
 * Spotify Web API, Authorization Code flow with PKCE (no client secret). The refresh token lives in the secrets
 * directory (spotify.json, mode 600); access tokens only in memory. Neither is ever logged or returned.
 */
const ACCOUNTS = "https://accounts.spotify.com";
const API = "https://api.spotify.com/v1";
const SCOPES = "user-read-playback-state user-modify-playback-state user-read-currently-playing playlist-read-private user-library-read";
export const SPOTIFY_CALLBACK_PATH = "/api/spotify/callback";
const PENDING_MS = 10 * 60_000;
const FILE = "spotify.json";

interface Stored { refreshToken: string; connectedAt: number; scope?: string }

const clientId = () => process.env.SPOTIFY_CLIENT_ID?.trim() || undefined;
export const redirectUri = () => process.env.SPOTIFY_REDIRECT_URI?.trim() || `http://127.0.0.1:${process.env.HQ_PORT ?? 4800}${SPOTIFY_CALLBACK_PATH}`;

let access: { token: string; expiresAt: number } | null = null;
/** Sign-ins started by spotify_connect, by OAuth state: one-shot, expire after 10 minutes. */
const pending = new Map<string, { verifier: string; at: number; channelId?: string }>();

const NOT_CONNECTED = "Spotify isn't connected. Use spotify_connect to get a sign-in link for the operator.";
const REVOKED = "Spotify access was revoked or has expired. Use spotify_connect to get a new sign-in link for the operator.";
const NO_DEVICE = "No Spotify device is active. Ask the operator to open Spotify on their phone (or computer) once so it shows up as a device, then try again.";
const PREMIUM = "Spotify only lets apps control playback on Premium accounts; this one isn't Premium.";

class SpotifyError extends Error {}

export function spotifyConnected() {
  return !!readSecret<Stored>(FILE)?.refreshToken;
}

export function spotifyConfigured() {
  return !!clientId();
}

/** spotify_connect: a sign-in URL for the operator to open on the Headquarters machine (the redirect is to its loopback address). */
export function connectUrl(channelId?: string) {
  const id = clientId();
  if (!id) throw new SpotifyError("SPOTIFY_CLIENT_ID isn't set in Headquarters' .env. The operator needs to create an app at developer.spotify.com, add the redirect URI " + redirectUri() + ", put its client id in .env as SPOTIFY_CLIENT_ID and restart Headquarters.");
  const redirect = redirectUri();
  if (!new URL(redirect).pathname.endsWith(SPOTIFY_CALLBACK_PATH)) throw new SpotifyError(`SPOTIFY_REDIRECT_URI must end in ${SPOTIFY_CALLBACK_PATH}`);
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at > PENDING_MS) pending.delete(k);
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  pending.set(state, { verifier, at: now, channelId });
  const q = new URLSearchParams({ client_id: id, response_type: "code", redirect_uri: redirect, code_challenge_method: "S256", code_challenge: challenge, state, scope: SCOPES });
  return { url: `${ACCOUNTS}/authorize?${q}`, redirectUri: redirect, expiresInMinutes: 10 };
}

/**
 * GET /api/spotify/callback (outside the HQ_TOKEN check: the browser comes back from Spotify): valid only for a
 * state spotify_connect issued in the last 10 minutes, once. Shows a plain page and exposes no data.
 */
export async function handleCallback(world: World, params: URLSearchParams): Promise<{ status: 200 | 400; html: string }> {
  const page = (title: string, text: string) =>
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Headquarters · Spotify</title>` +
    `<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#05070a;color:#d8e2ea;font:16px system-ui,sans-serif"><div style="max-width:30em;padding:2em"><h1 style="font-size:16px;letter-spacing:.15em;text-transform:uppercase;color:#8fb3c9">${title}</h1><p>${text}</p></div>`;
  const state = params.get("state") ?? "";
  const p = pending.get(state);
  if (!state || !p || Date.now() - p.at > PENDING_MS) return { status: 400, html: page("Link expired", "This sign-in link isn't valid any more. Ask G.A.R.T.H. to connect Spotify again.") };
  pending.delete(state); // one shot, whatever happens next
  if (params.get("error")) return { status: 400, html: page("Not connected", "Spotify sign-in was cancelled or refused.") };
  const code = params.get("code");
  if (!code) return { status: 400, html: page("Not connected", "Spotify didn't send a code back.") };
  try {
    const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri(), client_id: clientId() ?? "", code_verifier: p.verifier });
    if (!t.refresh_token) throw new Error("no refresh token");
    writeSecret(FILE, { refreshToken: t.refresh_token, connectedAt: Date.now(), scope: t.scope } satisfies Stored);
    access = { token: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000 };
  } catch (e) {
    console.warn("[spotify] sign-in failed:", e instanceof TokenError ? e.code : "network");
    return { status: 400, html: page("Not connected", "Spotify didn't accept the sign-in. Ask G.A.R.T.H. to try again.") };
  }
  world.notify({ level: "success", title: "Spotify connected", body: "G.A.R.T.H. can now control your Spotify playback.", channelId: p.channelId });
  return { status: 200, html: page("Spotify connected", "G.A.R.T.H. can now control your playback. You can close this tab.") };
}

class TokenError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function tokenRequest(form: Record<string, string>) {
  if (process.env.HQ_BOOT_CHECK === "1") throw new Error("a throwaway Headquarters doesn't talk to Spotify"); // without a token, api() can't either
  const r = await fetch(`${ACCOUNTS}/api/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string };
  if (!r.ok || !j.access_token) throw new TokenError(j.error ?? `http_${r.status}`);
  return j as { access_token: string; refresh_token?: string; expires_in: number; scope?: string };
}

async function accessToken(force = false): Promise<string> {
  if (!force && access && Date.now() < access.expiresAt) return access.token;
  const stored = readSecret<Stored>(FILE);
  if (!stored?.refreshToken) throw new SpotifyError(NOT_CONNECTED);
  if (!clientId()) throw new SpotifyError("SPOTIFY_CLIENT_ID isn't set in Headquarters' .env any more.");
  try {
    const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: stored.refreshToken, client_id: clientId()! });
    // PKCE refresh tokens rotate: keep the new one
    if (t.refresh_token && t.refresh_token !== stored.refreshToken) writeSecret(FILE, { ...stored, refreshToken: t.refresh_token });
    access = { token: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000 };
    return access.token;
  } catch (e) {
    if (e instanceof TokenError && (e.code === "invalid_grant" || e.code === "invalid_client")) {
      removeSecret(FILE);
      access = null;
      throw new SpotifyError(REVOKED);
    }
    throw new SpotifyError("Couldn't reach Spotify to refresh access; try again in a moment.");
  }
}

/** One Web API call: refreshes once on 401, and turns Spotify's errors into sentences G.A.R.T.H. can speak. */
async function api<T = unknown>(method: string, pathname: string, body?: unknown, retried = false): Promise<T | undefined> {
  const token = await accessToken();
  let r: Response;
  try {
    r = await fetch(`${API}${pathname}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : method !== "GET" ? { body: "" } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new SpotifyError("Couldn't reach Spotify; try again in a moment.");
  }
  if (r.status === 401 && !retried) {
    access = null;
    return api<T>(method, pathname, body, true);
  }
  if (r.status === 204 || r.status === 202) return undefined;
  const text = await r.text();
  let j: unknown;
  try {
    j = text ? JSON.parse(text) : undefined;
  } catch {
    j = undefined;
  }
  if (r.ok) return j as T;
  const err = (j as { error?: { message?: string; reason?: string } } | undefined)?.error;
  const reason = err?.reason ?? "";
  if (reason === "NO_ACTIVE_DEVICE" || (r.status === 404 && /device/i.test(err?.message ?? ""))) throw new SpotifyError(NO_DEVICE);
  if (reason === "PREMIUM_REQUIRED" || (r.status === 403 && /premium/i.test(err?.message ?? ""))) throw new SpotifyError(PREMIUM);
  if (r.status === 401) throw new SpotifyError(REVOKED);
  if (r.status === 403 && /scope/i.test(err?.message ?? "")) throw new SpotifyError("Spotify refused: the sign-in lacks a permission this needs. Use spotify_connect to sign in again.");
  if (r.status === 429) throw new SpotifyError("Spotify is rate-limiting requests; try again in a few seconds.");
  throw new SpotifyError(`Spotify refused that (${r.status}${err?.message ? `: ${err.message}` : ""}).`);
}

interface Device { id: string | null; name: string; type: string; is_active: boolean; is_restricted?: boolean; volume_percent: number | null }
type Item = { uri: string; name: string; type: string; artists?: Array<{ name: string }>; owner?: { display_name?: string }; album?: { name: string } };

const deviceView = (d: Device) => ({ name: d.name, type: d.type, active: d.is_active, volume: d.volume_percent, ...(d.is_restricted ? { restricted: true } : {}) });
const itemLabel = (i: Item) =>
  i.type === "track" || i.type === "album" ? `${i.name} by ${(i.artists ?? []).map((a) => a.name).join(", ")}` : i.type === "playlist" ? `${i.name}${i.owner?.display_name ? ` (playlist by ${i.owner.display_name})` : " (playlist)"}` : i.name;

export async function status() {
  if (!spotifyConnected()) return { connected: false, configured: spotifyConfigured(), note: spotifyConfigured() ? NOT_CONNECTED : "SPOTIFY_CLIENT_ID isn't set in .env." };
  const s = await api<{ is_playing: boolean; device?: Device; item?: Item; shuffle_state?: boolean; repeat_state?: string; progress_ms?: number; context?: { uri: string; type: string } }>("GET", "/me/player");
  if (!s) return { connected: true, playing: false, note: "Nothing is playing and no device is active." };
  // which playlist it is, so "this one" can be played again; its name is a nicety, and Spotify won't show every playlist
  const list = s.context?.type === "playlist"
    ? await api<{ name?: string; owner?: { display_name?: string } }>("GET", `/playlists/${s.context.uri.split(":")[2]}?fields=name,owner(display_name)`).catch(() => undefined)
    : undefined;
  return {
    connected: true,
    playing: s.is_playing,
    track: s.item ? itemLabel(s.item) : null,
    ...(s.item?.album ? { album: s.item.album.name } : {}),
    device: s.device ? deviceView(s.device) : null,
    volume: s.device?.volume_percent ?? null,
    shuffle: s.shuffle_state,
    repeat: s.repeat_state,
    ...(s.context ? { context: s.context.type, contextUri: s.context.uri } : {}),
    ...(list?.name ? { playlist: list.name, playlistOwner: list.owner?.display_name ?? null } : {}),
  };
}

/** What's playing, for karaoke mode (karaoke.ts): read only. Null when nothing is, or it isn't a track (a podcast). */
export interface PlayerState {
  trackId: string;
  name: string;
  artists: string[];
  album?: string;
  durationMs: number;
  progressMs: number;
  playing: boolean;
  /** HQ's clock when the answer arrived, less half the request's time: when progressMs was true. Spotify's own timestamp is when the state last changed, not this. */
  at: number;
  /** Which player it came from (karaoke follows either); Spotify when unset. */
  source?: "spotify" | "jellyfin" | "phone";
  /** How soon to read it again while it plays, when not karaoke's usual POLL_MS. */
  pollMs?: number;
}

/**
 * When a reading taken during a request was true, by HQ's clock: its midpoint, sent plus half the round trip, so the
 * request's latency (each way about half of it) counts neither for nor against the anchor.
 */
export const requestMidpoint = (sentMs: number, receivedMs: number) => Math.round(sentMs + Math.max(0, receivedMs - sentMs) / 2);

export async function playerState(): Promise<PlayerState | null> {
  const sent = Date.now();
  const s = await api<{ is_playing: boolean; progress_ms?: number | null; currently_playing_type?: string; item?: { id?: string | null; uri: string; name: string; type: string; duration_ms?: number; artists?: Array<{ name: string }>; album?: { name: string } } | null }>("GET", "/me/player");
  const at = requestMidpoint(sent, Date.now());
  const i = s?.item;
  if (!s || !i || i.type !== "track") return null;
  return {
    trackId: i.id ?? i.uri,
    name: i.name,
    artists: (i.artists ?? []).map((a) => a.name),
    ...(i.album?.name ? { album: i.album.name } : {}),
    durationMs: i.duration_ms ?? 0,
    progressMs: s.progress_ms ?? 0,
    playing: s.is_playing,
    at,
  };
}

export async function devices() {
  const d = await api<{ devices: Device[] }>("GET", "/me/player/devices");
  const list = d?.devices ?? [];
  return list.length ? list.map(deviceView) : { devices: [], note: NO_DEVICE };
}

const TYPE_WORDS: Record<string, string[]> = {
  smartphone: ["phone", "mobile", "iphone", "android", "smartphone", "cell"],
  computer: ["computer", "laptop", "mac", "desktop", "pc", "macbook"],
  speaker: ["speaker", "sonos", "echo", "homepod"],
  tv: ["tv", "television"],
  tablet: ["tablet", "ipad"],
  castvideo: ["chromecast", "cast"],
  castaudio: ["chromecast", "cast"],
};

/** deviceName → a device: by name (exact, then contains), else by type ("phone" matches Smartphone). */
async function findDevice(want: string): Promise<Device> {
  const list = (await api<{ devices: Device[] }>("GET", "/me/player/devices"))?.devices ?? [];
  if (!list.length) throw new SpotifyError(NO_DEVICE);
  const w = want.trim().toLowerCase();
  const usable = list.filter((d) => d.id);
  const hit =
    usable.find((d) => d.name.toLowerCase() === w) ??
    usable.find((d) => d.name.toLowerCase().includes(w) || w.includes(d.name.toLowerCase())) ??
    usable.find((d) => d.type.toLowerCase() === w || (TYPE_WORDS[d.type.toLowerCase()] ?? []).some((t) => w.includes(t)));
  if (!hit) throw new SpotifyError(`No Spotify device matches "${want}". Available: ${list.map((d) => `${d.name} (${d.type})`).join(", ")}. If the one you want is missing, open Spotify on it once.`);
  return hit;
}

// "&" and "and" are the same word to a listener ("Mumford and Sons" must match the artist "Mumford & Sons")
const norm = (s: string) => s.toLowerCase().replace(/&/g, " and ").normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Search tracks, albums, artists and playlists and pick the best match for a spoken request. */
async function search(query: string, types = "track,album,artist,playlist"): Promise<Item> {
  let q = query.trim();
  // "the album OK Computer", "my workout playlist", "song Hey Jude", "artist Radiohead"
  let prefer: string | undefined;
  const kind = /\b(album|playlist|artist|band|song|track)\b/i.exec(q)?.[1]?.toLowerCase();
  if (kind) {
    prefer = kind === "song" ? "track" : kind === "band" ? "artist" : kind;
    q = q.replace(/\b(the|my)\s+(album|playlist|artist|band|song|track)\b|\b(album|playlist|artist|band|song|track)\b/gi, " ").replace(/\s+/g, " ").trim() || q;
  }
  const r = await api<Record<string, { items: Array<Item | null> }>>("GET", `/search?${new URLSearchParams({ q, type: prefer && types.includes(prefer) ? prefer : types, limit: "5" })}`);
  const nq = norm(q);
  const cands: Array<{ item: Item; score: number }> = [];
  for (const [key, group] of Object.entries(r ?? {})) {
    (group?.items ?? []).forEach((item, rank) => {
      if (!item?.uri) return;
      const type = item.type ?? key.replace(/s$/, "");
      const name = norm(item.name ?? "");
      const withArtist = norm(`${item.name} ${(item.artists ?? []).map((a) => a.name).join(" ")}`);
      let score = name === nq || withArtist === nq ? 4 : nq.includes(name) && name.length > 2 ? 2.5 : name.includes(nq) ? 2 : 0;
      if (type === "track" && nq.includes(name) && (item.artists ?? []).some((a) => nq.includes(norm(a.name)))) score += 2; // "karma police radiohead"
      if (prefer === type) score += 3;
      score += (5 - rank) * 0.1; // Spotify's own ranking within a type
      if (type === "track") score += 0.05; // ties go to a track
      cands.push({ item: { ...item, type }, score });
    });
  }
  cands.sort((a, b) => b.score - a.score);
  if (!cands.length) throw new SpotifyError(`Nothing on Spotify matches "${query}".`);
  return cands[0].item;
}

/** spotify:… URIs as given, or open.spotify.com links turned into URIs. */
function toUri(u: string) {
  const s = u.trim();
  const m = /open\.spotify\.com\/(?:intl-[\w-]+\/)?(track|album|artist|playlist|episode|show)\/([A-Za-z0-9]+)/.exec(s);
  if (m) return `spotify:${m[1]}:${m[2]}`;
  if (/^spotify:(track|album|artist|playlist|episode|show):[A-Za-z0-9]+$/.test(s)) return s;
  throw new SpotifyError(`"${u}" isn't a Spotify URI or link.`);
}

export async function play(opts: { query?: string; uri?: string; deviceName?: string; shuffle?: boolean }) {
  let device: Device | undefined;
  if (opts.deviceName?.trim()) device = await findDevice(opts.deviceName);
  let picked: { uri: string; label: string; type: string } | undefined;
  if (opts.uri?.trim()) {
    const uri = toUri(opts.uri);
    picked = { uri, label: uri, type: uri.split(":")[1] };
  } else if (opts.query?.trim()) {
    const item = await search(opts.query);
    picked = { uri: item.uri, label: itemLabel(item), type: item.type };
  }
  // no device named and none active: use the only (or first) available one rather than fail
  if (!device) {
    const list = (await api<{ devices: Device[] }>("GET", "/me/player/devices"))?.devices ?? [];
    if (!list.length) throw new SpotifyError(NO_DEVICE);
    if (!list.some((d) => d.is_active)) device = list.find((d) => d.id) ?? undefined;
  }
  const q = device?.id ? `?device_id=${encodeURIComponent(device.id)}` : "";
  if (picked) {
    // A bare { uris: [track] } was accepted (204) but left the Pixel with nothing playing, while a context_uri plays
    // (tested on the operator's phone, 2026-11-01). So a track plays from its album, starting at that track.
    let body: Record<string, unknown> = picked.type === "track" || picked.type === "episode" ? { uris: [picked.uri] } : { context_uri: picked.uri };
    if (picked.type === "track") {
      const track = await api<{ album?: { uri?: string } }>("GET", `/tracks/${picked.uri.split(":")[2]}`).catch(() => undefined);
      if (track?.album?.uri) body = { context_uri: track.album.uri, offset: { uri: picked.uri } };
    }
    await api("PUT", `/me/player/play${q}`, body);
  } else if (device?.id && !device.is_active) {
    await api("PUT", "/me/player", { device_ids: [device.id], play: true }); // move playback there
  } else {
    await api("PUT", `/me/player/play${q}`); // resume
  }
  if (typeof opts.shuffle === "boolean") {
    await api("PUT", `/me/player/shuffle?state=${opts.shuffle}${device?.id ? `&device_id=${encodeURIComponent(device.id)}` : ""}`).catch(() => {});
  }
  return {
    playing: picked ? picked.label : "resumed",
    ...(picked ? { kind: picked.type, uri: picked.uri } : {}),
    ...(device ? { device: `${device.name} (${device.type})` } : {}),
    ...(typeof opts.shuffle === "boolean" ? { shuffle: opts.shuffle } : {}),
  };
}

export const pause = async () => (await api("PUT", "/me/player/pause"), "paused");
export const next = async () => (await api("POST", "/me/player/next"), "skipped to the next track");
export const previous = async () => (await api("POST", "/me/player/previous"), "back to the previous track");

export async function volume(v: number) {
  if (!Number.isFinite(v)) throw new SpotifyError("volume must be a number from 0 to 100");
  const pct = Math.max(0, Math.min(100, Math.round(v)));
  try {
    await api("PUT", `/me/player/volume?volume_percent=${pct}`);
  } catch (e) {
    if (/VOLUME_CONTROL_DISALLOW|403/.test((e as Error).message)) throw new SpotifyError("That device doesn't let Spotify change its volume (phones usually don't); use the device's own volume.");
    throw e;
  }
  return `volume ${pct}%`;
}

export async function queue(opts: { query?: string; uri?: string }) {
  let uri: string, label: string;
  if (opts.uri?.trim()) (uri = toUri(opts.uri)), (label = uri);
  else if (opts.query?.trim()) {
    const item = await search(opts.query, "track");
    (uri = item.uri), (label = itemLabel(item));
  } else throw new SpotifyError("give a query or a uri to queue");
  if (!/^spotify:(track|episode):/.test(uri)) throw new SpotifyError("Only tracks and episodes can be queued; use spotify_play for albums, artists and playlists.");
  await api("POST", `/me/player/queue?uri=${encodeURIComponent(uri)}`);
  return { queued: label, uri };
}

/** The tracks of one of the operator's playlists (by uri or link; default: his "Car Songs"), read in pages of 100, at most 600. */
export const CAR_SONGS_URI = "spotify:playlist:5mG4ytgH0XuYZeFmW5zupA";
export async function playlistTracks(opts: { uri?: string } = {}) {
  const uri = opts.uri?.trim() ? toUri(opts.uri) : CAR_SONGS_URI;
  const m = /^spotify:playlist:([A-Za-z0-9]+)$/.exec(uri);
  if (!m) throw new SpotifyError("That isn't a playlist; give a playlist uri or link.");
  const id = m[1];
  const head = await api<{ name?: string; owner?: { display_name?: string } }>("GET", `/playlists/${id}?fields=name,owner(display_name)`);
  const tracks: string[] = [];
  let total = 0;
  for (let offset = 0; offset < 600; offset += 100) {
    type T = { name?: string; artists?: Array<{ name?: string }>; album?: { name?: string } } | null;
    // /items is the current endpoint (Spotify moved it from /tracks); its entries carry the track as `item` (older ones as `track`)
    const page = await api<{ total?: number; items?: Array<{ item?: T; track?: T }> }>(
      "GET",
      `/playlists/${id}/items?limit=100&offset=${offset}`,
    );
    total = page?.total ?? total;
    for (const it of page?.items ?? []) {
      const t = it.item ?? it.track;
      if (t?.name) tracks.push(`${t.name} - ${(t.artists ?? []).map((a) => a.name).filter(Boolean).join(", ")}${t.album?.name ? ` [album: ${t.album.name}]` : ""}`);
    }
    if (!page?.items?.length || offset + 100 >= total) break;
  }
  return { playlist: head?.name ?? "(unnamed)", owner: head?.owner?.display_name ?? null, total, shown: tracks.length, tracks };
}
