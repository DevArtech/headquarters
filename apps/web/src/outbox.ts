/**
 * What the operator said to G.A.R.T.H., kept in localStorage until HQ has acknowledged it, because HQ restarts
 * routinely. A message that can't be delivered stays here and is sent again, oldest first, when the socket
 * reconnects, on page load and every so often. Each carries an id HQ remembers (POST /api/garth), so a resend after
 * a lost acknowledgement, or from a second tab, never starts a second turn.
 *
 * A message that has waited over STALE_MS isn't sent on its own, since a voice command may no longer apply: the
 * operator chooses Send or Discard.
 */
import { useSyncExternalStore } from "react";

export interface QueuedMessage {
  id: string;
  text: string;
  channelId?: string; // the channel it was meant for
  at: number; // when the operator said it, or last pressed Send
  /** failed: will be retried. signin: HQ answered 401. refused: HQ rejected it, so only the operator can resend it. */
  problem?: "failed" | "signin" | "refused";
}

const KEY = "garth.outbox";
export const STALE_MS = 10 * 60_000;
const POST_TIMEOUT_MS = 15_000;
const RETRY_MS = 15_000; // also catches a failure the socket never notices, like a 5xx or a timeout
const QUIET_MS = 2_000; // a first attempt shows nothing unless it takes this long

export const isStale = (m: QueuedMessage, now = Date.now()) => now - m.at > STALE_MS;
/** Whether the operator should see it: a message on its first, normal attempt stays out of the way. */
export const isVisible = (m: QueuedMessage, now = Date.now()) => !!m.problem || now - m.at > QUIET_MS;

/** Only used once localStorage has failed (private mode, full): the queue then lasts as long as the page. */
let memory: QueuedMessage[] | null = null;

function load(): QueuedMessage[] {
  if (memory) return memory;
  try {
    const list: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(list)) return [];
    return (list as QueuedMessage[]).filter((m) => typeof m?.id === "string" && typeof m.text === "string" && typeof m.at === "number");
  } catch {
    return [];
  }
}

function save(list: QueuedMessage[]) {
  if (memory) {
    memory = list;
    return;
  }
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list));
    else localStorage.removeItem(KEY);
  } catch {
    memory = list;
  }
}

// ── what the UI renders ──
let view: QueuedMessage[] = [];
const listeners = new Set<() => void>();
function refresh() {
  const next = load();
  if (!next.length && !view.length) return;
  view = next; // a new array each time, so a message going stale re-renders too
  for (const l of listeners) l();
}
function change(fn: (list: QueuedMessage[]) => QueuedMessage[]) {
  save(fn(load()));
  refresh();
}
const mark = (id: string, problem: QueuedMessage["problem"]) => change((list) => list.map((m) => (m.id === id ? { ...m, problem } : m)));

export function useOutbox() {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => view,
  );
}

// ── delivery ──
let clientId: string | undefined;
let running = false;
let rerun = false;
let inFlight: { id: string; abort: AbortController } | null = null;

type Attempt = "acked" | "retry" | "signin" | "refused";

async function attempt(m: QueuedMessage): Promise<Attempt> {
  const abort = new AbortController();
  inFlight = { id: m.id, abort };
  const timer = setTimeout(() => abort.abort(), POST_TIMEOUT_MS);
  try {
    const r = await fetch("/api/garth", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: m.text, channelId: m.channelId, clientId, messageId: m.id }),
      signal: abort.signal,
    });
    if (r.status === 401) return "signin"; // auth.ts's fetch wrapper is already on its way to /login
    if (r.status >= 400 && r.status < 500 && ![408, 425, 429].includes(r.status)) return "refused";
    if (!r.ok) return "retry";
    // only HQ's own answer counts: a proxy's page in front of a restarting HQ isn't an acknowledgement
    const j = (await r.json().catch(() => null)) as { ok?: boolean } | null;
    return j?.ok === true ? "acked" : "retry";
  } catch {
    return "retry";
  } finally {
    clearTimeout(timer);
    inFlight = null;
  }
}

/** Send whatever may go on its own, oldest first, stopping at the first failure so messages stay in order. */
async function flush() {
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  try {
    do {
      rerun = false;
      for (;;) {
        const m = load().find((x) => (!x.problem || x.problem === "failed") && !isStale(x));
        if (!m) break;
        const result = await attempt(m);
        if (!load().some((x) => x.id === m.id)) continue; // cancelled, or another tab finished it
        if (result === "acked") change((list) => list.filter((x) => x.id !== m.id));
        else if (result === "refused") mark(m.id, "refused");
        else if (result === "signin") {
          change((list) => list.map((x) => (x.problem === "refused" ? x : { ...x, problem: "signin" })));
          break;
        } else {
          mark(m.id, "failed");
          break;
        }
      }
    } while (rerun);
  } finally {
    running = false;
  }
}

/** The socket opening, or a page loading, is a fresh start: sign-in is no longer in doubt, so try again. */
export function resendOutbox() {
  if (load().some((m) => m.problem === "signin")) change((list) => list.map((m) => (m.problem === "signin" ? { ...m, problem: undefined } : m)));
  void flush();
}

/** Keep a message and try to send it now. id: one that already stands for this message (a retried recording). */
export function queueMessage(text: string, channelId?: string, id = newMessageId()) {
  change((list) => (list.some((m) => m.id === id) ? list : [...list, { id, text, ...(channelId ? { channelId } : {}), at: Date.now() }]));
  setTimeout(refresh, QUIET_MS + 50); // still undelivered by then: time to show it
  void flush();
}

/** The operator's Send: a deliberate choice, so it counts as just said (and has another STALE_MS to get through). */
export function sendMessageNow(id: string) {
  change((list) => list.map((m) => (m.id === id ? { ...m, at: Date.now(), problem: undefined } : m)));
  setTimeout(refresh, QUIET_MS + 50);
  void flush();
}

/** The operator's Cancel or Discard. An attempt in flight is aborted, though HQ may already have received it. */
export function discardMessage(id: string) {
  if (inFlight?.id === id) inFlight.abort.abort();
  change((list) => list.filter((m) => m.id !== id));
}

export function newMessageId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12)); // randomUUID needs HTTPS; HQ is also opened over plain LAN
  return `m_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Once per page: pick up whatever an earlier page left behind, and keep trying while anything is queued. */
export function startOutbox(id: string) {
  clientId = id;
  refresh();
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) refresh();
  });
  setInterval(() => {
    refresh();
    if (view.length) void flush();
  }, RETRY_MS);
  resendOutbox();
}
