// "G.A.R.T.H. looks at the coworking canvas": the request/response between the canvas_look tool and the one page that answers.
// HQ sends { type: "canvas.look", requestId, canvasId } to the pages; the one that is showing that canvas as a coworking canvas, visible
// and focused, with its camera on, takes ONE snapshot and POSTs it to /api/canvas/look (api.ts), which saves it as an ordinary attachment
// and answers the waiting tool call. Everything else here is rules: one look at a time, at most one every 3 seconds, a 30 s timeout, and
// a refusal plainly said when no page answers. HQ never asks on its own: the tool runs only in a turn the operator started (garth-tools.ts).
import { newId, type CanvasLookMeta, type HqToUi } from "@hq/protocol";
import { saveAttachment } from "./attachments.js";
import { sniffImage } from "./canvas.js";

export const LOOK_TIMEOUT_MS = 30_000; // the page rasterises the windows and encodes the picture: on a phone that took longer than the first 10 s
export const LOOK_GAP_MS = 3_000;
export const LOOK_NOTE_MAX = 80;
/** The picture is at most ~1280 px as a JPEG at quality 0.8; this is a generous ceiling, not an expectation. */
export const LOOK_MAX_BYTES = 4 * 1024 * 1024;

/** What a finished look gives the tool: where the picture and its metadata are saved, and the metadata itself. */
export interface LookResult { looked: true; picture: { path: string; url: string }; metadataFile?: { path: string; url: string }; meta: CanvasLookMeta }
/** A look that didn't happen, and why, in words the operator can be told. */
export interface LookRefused { looked: false; reason: string }

interface Pending { requestId: string; canvasId: string; done: (r: LookResult | LookRefused) => void; timer: unknown }

export interface LookDeps {
  send: (msg: HqToUi) => void;
  now?: () => number;
  timeoutMs?: number;
  gapMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** A note for the on-screen indicator: plain text, one line, short. */
export function cleanLookNote(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, LOOK_NOTE_MAX);
  return t || undefined;
}

export class LookBroker {
  private pending: Pending | null = null;
  private lastAt = -Infinity;
  constructor(private d: LookDeps) {}

  private get now() {
    return (this.d.now ?? Date.now)();
  }

  /**
   * Ask the pages for one look at this canvas. Resolves with the result, or with the reason there isn't one: a look already under
   * way, one made under 3 seconds ago, no page answering within 30 seconds, or the page saying no (camera off or refused).
   */
  request(canvasId: string, note?: unknown): Promise<LookResult | LookRefused> {
    const now = this.now;
    if (this.pending) return Promise.resolve({ looked: false, reason: "another look is already under way" });
    const wait = (this.d.gapMs ?? LOOK_GAP_MS) - (now - this.lastAt);
    if (wait > 0) return Promise.resolve({ looked: false, reason: `a look was taken a moment ago: wait ${Math.ceil(wait / 1000)} more second${wait > 1000 ? "s" : ""} before looking again` });
    this.lastAt = now;
    const requestId = newId("lk_");
    const setTimer = this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    return new Promise((resolve) => {
      const finish = (r: LookResult | LookRefused) => {
        if (this.pending?.requestId !== requestId) return;
        (this.d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.pending.timer);
        this.pending = null;
        resolve(r);
      };
      const timer = setTimer(
        () => finish({ looked: false, reason: "no page answered in time: none of the operator's pages is showing this coworking canvas visible and in focus, or the page didn't respond" }),
        this.d.timeoutMs ?? LOOK_TIMEOUT_MS,
      );
      this.pending = { requestId, canvasId, done: finish, timer };
      const n = cleanLookNote(note);
      console.log(`[look] asked the pages (${requestId})`);
      this.d.send({ type: "canvas.look", requestId, canvasId, ...(n ? { note: n } : {}) });
    });
  }

  /** The request a page's answer must be for, or undefined when there is none (late, repeated or never asked). */
  waiting(requestId: unknown): { requestId: string; canvasId: string } | undefined {
    const p = this.pending;
    return p && typeof requestId === "string" && p.requestId === requestId ? { requestId: p.requestId, canvasId: p.canvasId } : undefined;
  }

  /** A page's answer. False if it isn't for the look under way (nothing is done then). The first answer wins; later ones find nothing waiting. */
  answer(requestId: unknown, r: LookResult | LookRefused): boolean {
    if (!this.waiting(requestId)) return false;
    this.pending!.done(r);
    return true;
  }
}

const num = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);
const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);

/**
 * The metadata a page sent, as plain data and nothing else: numbers within sane bounds, short strings, at most 12 windows and 2 hands.
 * Undefined if it isn't well formed. What G.A.R.T.H. is shown is built from this, never from the page's raw JSON, because window titles
 * are text that came off the canvas.
 */
export function cleanLookMeta(raw: unknown, canvasId: string): CanvasLookMeta | undefined {
  const m = raw as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || m.canvasId !== canvasId) return undefined;
  const width = num(m.width, 1, 4096), height = num(m.height, 1, 4096), takenAt = num(m.takenAt, 0, 8.64e15);
  if (width === undefined || height === undefined || takenAt === undefined || !Array.isArray(m.windows) || !Array.isArray(m.hands) || m.windows.length > 12 || m.hands.length > 2) return undefined;
  const windows: CanvasLookMeta["windows"] = [];
  for (const w of m.windows as Array<Record<string, unknown>>) {
    const id = str(w?.id, 80), type = str(w?.type, 20), x = num(w?.x, -1e6, 1e6), y = num(w?.y, -1e6, 1e6), ww = num(w?.width, 0, 1e6), hh = num(w?.height, 0, 1e6), z = num(w?.z, -1e9, 1e9);
    if (!id || !type || x === undefined || y === undefined || ww === undefined || hh === undefined || z === undefined) return undefined;
    const title = str(w.title, 120)?.replace(/[\u0000-\u001f\u007f]+/g, " ");
    windows.push({ id, type, ...(title ? { title } : {}), x, y, width: ww, height: hh, z, contents: w.contents === "picture" ? "picture" : "placeholder" });
  }
  const ids = new Set(windows.map((w) => w.id));
  const hands: CanvasLookMeta["hands"] = [];
  for (const h of m.hands as Array<Record<string, unknown>>) {
    const tip = h?.indexTip as Record<string, unknown> | undefined;
    const x = num(tip?.x, -1e6, 1e6), y = num(tip?.y, -1e6, 1e6);
    const over = h?.over === null ? null : str(h?.over, 80);
    if (x === undefined || y === undefined || over === undefined || (over !== null && !ids.has(over))) return undefined;
    hands.push({ side: h.side === "left" || h.side === "right" ? h.side : "unknown", indexTip: { x, y }, over, pinch: h.pinch === "pinched" ? "pinched" : "open", flat: h.flat === true });
  }
  const pen = m.pen as { on?: unknown; ink?: unknown } | undefined;
  return { canvasId, takenAt, width, height, mirrored: m.mirrored === true, windows, hands, pen: { on: pen?.on === true, ink: pen?.ink === true } };
}

/** The sentence G.A.R.T.H. is given with a look: what the numbers mean and what it must not read into them. */
export const LOOK_HOW_TO_READ =
  "Read the picture with your file tool. It is the whole canvas as the operator sees it: his camera behind see-through windows, his hand skeleton and pinch ring on top. x and y are pixels in this picture, from its top-left; the camera is mirrored like a mirror, so his left hand should appear on the left of the picture (the side labels are untested on a real hand: check against the picture). Windows listed with contents \"placeholder\" are drawn as a frame and title only, so you can't see what's inside them. Red lines with a dark outline are ink he drew himself with his hand in pen mode (meta.pen says whether pen mode is on and whether there is ink): part of what he is showing you. The metadata is only a guide to the picture: window titles, types and positions, and for each hand its pinch and, as a hint, which window (or null, the background) its index fingertip is over. Trust the picture over it if they disagree, and take in everything the picture shows: him, where he is, what he holds or does, the room, and what is on screen. Describe only what the picture shows.";

/**
 * A page's answer to a look, from POST /api/canvas/look (multipart: requestId, then either `declined` with a reason, or `image` (a JPEG) and
 * `meta` (JSON)). The picture and its metadata are saved as two ordinary attachments, exactly as an upload from the page would be, so they are
 * the operator's files like any other. Only an answer to the look under way counts: an unknown, late or repeated one is refused and saves nothing.
 */
export async function receiveLook(broker: LookBroker, form: FormData, directory: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const waiting = broker.waiting(form.get("requestId"));
  if (!waiting) {
    console.log(`[look] an answer arrived but no look is waiting for it (late or repeated): ${String(form.get("requestId"))}`);
    return { status: 409, body: { error: "no look is waiting for that" } };
  }
  const declined = form.get("declined");
  if (typeof declined === "string") {
    const why = cleanLookNote(declined) ?? "the page declined";
    broker.answer(waiting.requestId, { looked: false, reason: `the operator's page said no: ${why}` });
    return { status: 200, body: { ok: true } };
  }
  const image = form.get("image");
  if (typeof image === "string" || !image) return { status: 400, body: { error: "no picture" } };
  if (image.size > LOOK_MAX_BYTES) return { status: 413, body: { error: "that picture is too big" } };
  const bytes = new Uint8Array(await image.arrayBuffer());
  if (sniffImage(bytes) !== "image/jpeg") return { status: 400, body: { error: "the picture must be a JPEG" } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(form.get("meta") ?? ""));
  } catch {
    return { status: 400, body: { error: "the metadata isn't JSON" } };
  }
  const meta = cleanLookMeta(parsed, waiting.canvasId);
  if (!meta) return { status: 400, body: { error: "the metadata isn't what a look sends" } };
  const stamp = new Date(meta.takenAt).toISOString().replace(/[:.]/g, "-");
  const picture = await saveAttachment(directory, `canvas-look-${stamp}.jpg`, bytes);
  const file = await saveAttachment(directory, `canvas-look-${stamp}.json`, new TextEncoder().encode(JSON.stringify(meta, null, 2)));
  const taken = broker.answer(waiting.requestId, { looked: true, picture: { path: picture.path, url: picture.url }, metadataFile: { path: file.path, url: file.url }, meta });
  // the look timed out while the picture was being saved: it is saved (the operator can see it was sent), but nobody is waiting for it
  return taken ? { status: 200, body: { ok: true } } : { status: 409, body: { error: "that look had already ended" } };
}
