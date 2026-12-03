import fsSync from "node:fs";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CANVAS_BOUNDS, canvasClamp, canvasDefaultSize, canvasFreeSpot, newId, sameOriginEmbedPath, type CanvasGeometry, type CanvasGeometryKey, type CanvasManifest, type CanvasPointer, type CanvasWindow, type HqToUi } from "@hq/protocol";
import { desktopSessionName, sameDesktopSession } from "./desktop-view.js";
import { iconPng } from "./icons.js";

export const CANVAS_MAX_WINDOWS = 12;
export const CANVAS_MAX_HTML_BYTES = 256 * 1024;
const CANVAS_MAX_MERMAID_BYTES = 64 * 1024;
const MAX_TITLE = 120;
const MAX_URL = 2048;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** The page's toast lasts 10 s; a little longer here so a tap at the last moment still counts. */
const UNDO_MS = 15_000;
const TEST_CARD = "test-card";
/** The same shape attachments.ts gives its files: a UUID and a cleaned name, so no separators and no "..". */
const ATTACHMENT_ID = /^[a-f0-9-]{36}-[a-zA-Z0-9._-]{1,180}$/;
const FORBIDDEN_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".ts.net"];

/** The image types the canvas shows, by their leading bytes. No SVG: it can carry script. */
export function sniffImage(b: Uint8Array): string | undefined {
  const ascii = (at: number, s: string) => s.split("").every((c, i) => b[at + i] === c.charCodeAt(0));
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, "PNG") && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) return "image/gif";
  if (b.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return undefined;
}

/** Whether an address is this machine, a private network or the tailnet, none of which an embed may reach. */
export function privateAddress(ip: string): boolean {
  const a = ip.toLowerCase().replace(/^::ffff:/, "");
  const v4 = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)?.slice(1).map(Number);
  if (v4) {
    const [p, q] = v4;
    return p === 0 || p === 10 || p === 127 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || p >= 224;
  }
  return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^fd7a:115c:a1e0/.test(a);
}

/** Why this URL can't be an embed, or undefined if it can. By its text alone: resolveRefusal looks up the name. */
export function embedRefusal(raw: unknown, ownHosts: Iterable<string>): string | undefined {
  if (typeof raw !== "string" || !raw || raw.length > MAX_URL) return "an embed needs an https URL";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "that isn't a URL";
  }
  if (u.protocol !== "https:") return `only https URLs can be embedded, not ${u.protocol}`;
  if (u.username || u.password) return "an embed URL can't carry a username or password";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  // the parser has already turned 0x7f.1, 2130706433 and the like into dotted form
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return "an embed needs a public host name, not an IP address";
  if (!host.includes(".") || FORBIDDEN_SUFFIXES.some((s) => host.endsWith(s))) return `${host} is a private or local name`;
  for (const own of ownHosts) if (own && host === own.toLowerCase().replace(/\.$/, "")) return "an embed can't load Headquarters itself";
  return undefined;
}

/** What an own-panel embed shows as its host, in its window's strip. */
export const OWN_EMBED_HOST = "headquarters";

/** The path of HQ's own panel this embed URL names ("/printer", or https://<HQ's name>/printer), else undefined. */
export function ownEmbedPath(raw: unknown, ownHosts: Iterable<string>): string | undefined {
  if (typeof raw !== "string" || raw.length > MAX_URL) return undefined;
  if (raw.startsWith("/")) return sameOriginEmbedPath(raw);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return undefined;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  for (const own of ownHosts) if (own && host === own.toLowerCase().replace(/\.$/, "")) return sameOriginEmbedPath(u.pathname);
  return undefined;
}

/**
 * The name's addresses, at this moment. A name can still change afterwards (DNS rebinding) and a page can still
 * redirect: what stops either from showing HQ in a frame is that HQ refuses to be framed (api.ts). So a failed lookup
 * doesn't refuse the embed.
 */
async function resolveRefusal(host: string): Promise<string | undefined> {
  const found = await Promise.race([dns.lookup(host, { all: true }).catch(() => []), new Promise<[]>((r) => setTimeout(() => r([]), 1500).unref())]);
  return found.some((a) => privateAddress(a.address)) ? `${host} points at a private address` : undefined;
}

const cleanTitle = (v: unknown) => (typeof v === "string" ? v.replace(/[\x00-\x1f]/g, " ").trim().slice(0, MAX_TITLE) || undefined : undefined);

/** The geometry a tool or page gave: refused if it isn't a number, clamped if it's out of bounds. */
export function parseGeometry(w: Record<string, unknown>): Partial<Record<CanvasGeometryKey, number>> {
  const out: Partial<Record<CanvasGeometryKey, number>> = {};
  for (const key of Object.keys(CANVAS_BOUNDS) as CanvasGeometryKey[]) {
    const v = w[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`a window's ${key} must be a number`);
    out[key] = canvasClamp(key, v);
  }
  return out;
}

const sameContent = (a: CanvasWindow, b: CanvasWindow) =>
  a.type === "html" ? b.type === "html" && a.html === b.html && !!a.tapToRun === !!b.tapToRun
  : a.type === "image" ? b.type === "image" && a.ref === b.ref && a.alt === b.alt
  : a.type === "mermaid" ? b.type === "mermaid" && a.code === b.code
  : a.type === "desktop" ? b.type === "desktop" && a.session === b.session
  : a.type === "pilotlog" ? b.type === "pilotlog" && a.session === b.session
  : b.type === "embed" && a.url === b.url;

/** The built-in canvas the operator can test on their phone. */
function testWindows(): unknown[] {
  return [
    { type: "image", title: "Test image", source: TEST_CARD, alt: "The Headquarters icon" },
    {
      type: "html", title: "Harmless animation",
      html: `<style>.o{width:64px;height:64px;margin:18px auto;border-radius:50%;background:#3fd0ff;animation:p 1.6s ease-in-out infinite}@keyframes p{50%{transform:scale(.55);opacity:.5}}p{margin:8px 12px;text-align:center}</style><div class="o"></div><p id="n">Network test: running</p><script>fetch("/api/state").then(()=>"REACHED HQ, report this",()=>"blocked, as it should be").then((r)=>document.getElementById("n").textContent="Network test: "+r)</script>`,
    },
    {
      type: "html", title: "Runaway loop (tap to run)", tapToRun: true,
      html: `<p style="margin:12px">If you can read this, the loop has not frozen this frame's paint yet.</p><script>while(true){}</script>`,
    },
    { type: "embed", title: "YouTube", url: "https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ" },
  ];
}

/**
 * The canvas: the current one and the last one cleared. Nothing here calls world.changed(): a page gets
 * one small message and fetches the content, because a snapshot goes to every page on every change, and that is what
 * once held hundreds of megabytes on the heap (docs/memory.md). A page that lags skips messages and catches up from
 * the pointer in its next snapshot. The current one is kept in its own file, so a restart brings it back as it was; the
 * last one cleared and Undo's list are for the moment only.
 *
 * Geometry goes the same way, by its own small message and a new rev for the pointer, so a page that missed one catches up.
 */
export class CanvasStore {
  private held: CanvasManifest | null = null;
  private saveTimer?: NodeJS.Timeout;
  private get current() {
    return this.held;
  }
  /** Every change comes through here, so there's one place that saves. A drag changes it many times a second, so it's a moment later. */
  private set current(next: CanvasManifest | null) {
    this.held = next;
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 500);
    this.saveTimer.unref();
  }
  private lastCleared: { manifest: CanvasManifest; at: number } | null = null;
  /** Windows the operator closed, newest last, for Undo. */
  private closed: Array<{ canvas: string; window: CanvasWindow; at: number }> = [];
  private rev = 0;
  /** Set by api.ts. */
  attachmentDir = path.resolve(process.env.HQ_DATA_DIR || "data", "attachments");
  /** This machine's names, and whichever names pages reach it by. */
  private ownHosts = new Set<string>([os.hostname(), process.env.HQ_HOST ?? "", "localhost"]);

  constructor(private send: (msg: HqToUi) => void, private now: () => number = Date.now, private file?: string) {
    if (!file) return;
    try {
      const saved = JSON.parse(fsSync.readFileSync(file, "utf8")) as { canvas?: CanvasManifest; rev?: number } | null;
      if (typeof saved?.canvas?.id === "string" && Array.isArray(saved.canvas.windows)) {
        this.held = saved.canvas;
        this.rev = Math.max(saved.canvas.rev, saved.rev ?? 0);
      }
    } catch {
      /* none yet, or unreadable: there's simply no canvas to bring back */
    }
  }

  /** On disk now, whole or not at all. Headquarters calls this on its way down. */
  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.file) return;
    try {
      const tmp = `${this.file}.tmp`;
      fsSync.writeFileSync(tmp, JSON.stringify({ canvas: this.held, rev: this.rev }));
      fsSync.renameSync(tmp, this.file);
    } catch (e) {
      console.warn("[canvas] couldn't save:", (e as Error).message);
    }
  }

  pointer(): CanvasPointer | undefined {
    return this.current ? { id: this.current.id, rev: this.current.rev } : undefined;
  }

  manifest(): CanvasManifest | null {
    return this.current;
  }

  noteOwnHost(hostHeader?: string) {
    if (!hostHeader) return;
    const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    if (this.ownHosts.size < 32) this.ownHosts.add(host);
  }

  private announce(id: string | null, cleared = false) {
    this.send({ type: "canvas", id, rev: this.rev, ...(cleared ? { cleared } : {}) });
  }

  /** The bytes behind an image reference: the test card or one attachment by its id. Nothing else can be named. */
  private async imageBytes(ref: string): Promise<Buffer | undefined> {
    if (ref === TEST_CARD) return iconPng("icon-192.png");
    if (!ATTACHMENT_ID.test(ref)) return undefined;
    const file = path.join(this.attachmentDir, ref);
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile() || stat.size > MAX_IMAGE_BYTES) return undefined;
    return fs.readFile(file).catch(() => undefined);
  }

  /** An image by its reference, if its bytes really are an allowed type. The caller checks that something on screen holds it. */
  async imageByRef(ref: string): Promise<{ bytes: Buffer; type: string } | undefined> {
    const bytes = await this.imageBytes(ref);
    const type = bytes && sniffImage(bytes);
    return bytes && type ? { bytes, type } : undefined;
  }

  /** An image for the route: only one a canvas holds, and only if its bytes really are an allowed image type. */
  async image(ref: string): Promise<{ bytes: Buffer; type: string } | undefined> {
    const held = [this.current, this.lastCleared?.manifest].some((m) => m?.windows.some((w) => w.type === "image" && w.ref === ref));
    if (!held) return undefined;
    const bytes = await this.imageBytes(ref);
    const type = bytes && sniffImage(bytes);
    return bytes && type ? { bytes, type } : undefined;
  }

  /** Whether a window on the current canvas shows this session. Not the one last cleared: nothing goes on watching a canvas that's down. */
  namesDesktop(session: string): boolean {
    return !!this.current?.windows.some((w) => w.type === "desktop" && sameDesktopSession(w.session, session));
  }

  /** Whether a log window on the current canvas names this session. It's no leave to watch the screen: that needs namesDesktop. */
  namesPilotLog(session: string): boolean {
    return !!this.current?.windows.some((w) => w.type === "pilotlog" && sameDesktopSession(w.session, session));
  }

  /** What a tool may give as an image's source: "test-card", or an attachment's id, /api/attachments/ URL or path. */
  private async imageRef(w: Record<string, unknown>): Promise<string> {
    const source = w.source ?? w.attachment;
    if (typeof source !== "string") throw new Error(`an image window needs source: "${TEST_CARD}" or an attachment`);
    return this.imageSource(source);
  }

  /** The same rule for a panel's image block: the reference it names, checked to be a real image, or an error saying why not. */
  async imageSource(source: string): Promise<string> {
    let ref = source.trim().replace(/^\/api\/attachments\//, "");
    if (path.isAbsolute(ref) && path.dirname(ref) === this.attachmentDir) ref = path.basename(ref);
    if (ref !== TEST_CARD && !ATTACHMENT_ID.test(ref)) throw new Error("an image's source must be the test card or one of the operator's attachments");
    const bytes = await this.imageBytes(ref);
    if (!bytes) throw new Error("no such attachment");
    if (!sniffImage(bytes)) throw new Error("that attachment isn't a PNG, JPEG, GIF or WebP image");
    return ref;
  }

  private async parseWindow(input: unknown, prior?: CanvasWindow): Promise<CanvasWindow> {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("each window must be an object");
    const w = input as Record<string, unknown>;
    const type = w.type ?? prior?.type;
    if (prior && type !== prior.type) throw new Error("a window can't change type; remove it and add another");
    if (!prior && w.id !== undefined && (typeof w.id !== "string" || !/^[\w-]{1,40}$/.test(w.id))) throw new Error("a window id is letters, digits, - and _, up to 40");
    const base = { id: prior?.id ?? (w.id as string | undefined) ?? newId("win_"), rev: 0, title: cleanTitle(w.title) ?? prior?.title, ...this.nextGeometry(w, prior) };
    const parsed = await this.parseContent(w, type, base, prior);
    // the page remounts a window when this changes, which would restart its frame
    parsed.rev = prior && sameContent(prior, parsed) ? prior.rev : ++this.rev;
    return parsed;
  }

  /** A pinned window keeps its geometry whatever a tool says. A new window with no place stays auto until place() finds one; z -1 is the same. */
  private nextGeometry(w: Record<string, unknown>, prior?: CanvasWindow): Omit<CanvasGeometry, "id"> {
    const given = parseGeometry(w);
    if (prior) {
      const { x, y, width, height, z, pinned, auto } = prior;
      if (pinned) return { x, y, width, height, z, pinned };
      const placed = given.x !== undefined || given.y !== undefined;
      return { x, y, width, height, z, ...given, ...(auto && !placed ? { auto } : {}) };
    }
    const auto = given.x === undefined && given.y === undefined;
    const size = canvasDefaultSize(w.type);
    return { x: given.x ?? 0, y: given.y ?? 0, width: given.width ?? size.width, height: given.height ?? size.height, z: given.z ?? -1, ...(auto ? { auto } : {}) };
  }

  private async parseContent(w: Record<string, unknown>, type: unknown, base: CanvasGeometry & { rev: number; title?: string }, prior?: CanvasWindow): Promise<CanvasWindow> {
    if (type === "html") {
      const html = w.html ?? (prior?.type === "html" ? prior.html : undefined);
      if (typeof html !== "string" || !html) throw new Error("an html window needs html");
      if (Buffer.byteLength(html) > CANVAS_MAX_HTML_BYTES) throw new Error(`an html window can hold ${CANVAS_MAX_HTML_BYTES / 1024} KB at most`);
      const tapToRun = typeof w.tapToRun === "boolean" ? w.tapToRun : prior?.type === "html" ? prior.tapToRun : undefined;
      return { ...base, type: "html", html, ...(tapToRun ? { tapToRun } : {}) };
    }
    if (type === "mermaid") {
      const code = w.code ?? (prior?.type === "mermaid" ? prior.code : undefined);
      if (typeof code !== "string" || !code.trim()) throw new Error("a mermaid window needs code");
      if (Buffer.byteLength(code) > CANVAS_MAX_MERMAID_BYTES) throw new Error(`a mermaid window can hold ${CANVAS_MAX_MERMAID_BYTES / 1024} KB at most`);
      return { ...base, type: "mermaid", code };
    }
    if (type === "image") {
      const given = w.source !== undefined || w.attachment !== undefined;
      const ref = !given && prior?.type === "image" ? prior.ref : await this.imageRef(w);
      const alt = cleanTitle(w.alt) ?? (prior?.type === "image" ? prior.alt : undefined);
      return { ...base, type: "image", ref, ...(alt ? { alt } : {}) };
    }
    if (type === "embed") {
      // a move or a new title doesn't look the name up again
      if (prior?.type === "embed" && w.url === undefined) return { ...base, type: "embed", url: prior.url, host: prior.host };
      // HQ's own panel by its path ("/printer"), or by a full URL on one of HQ's own names: shown on HQ's origin
      const own = ownEmbedPath(w.url, this.ownHosts);
      if (own) return { ...base, type: "embed", url: own, host: OWN_EMBED_HOST };
      const refused = embedRefusal(w.url, this.ownHosts);
      if (refused) throw new Error(refused);
      const u = new URL(w.url as string);
      const unresolvable = await resolveRefusal(u.hostname);
      if (unresolvable) throw new Error(unresolvable);
      return { ...base, type: "embed", url: u.href, host: u.hostname.toLowerCase() };
    }
    if (type === "desktop") {
      const session = desktopSessionName(w.session ?? (prior?.type === "desktop" ? prior.session : undefined));
      if (!session) throw new Error("a desktop window needs session: the short name x of a VM HQ-Session-x, in letters, digits and dashes, up to 32");
      return { ...base, type: "desktop", session };
    }
    if (type === "pilotlog") {
      const session = desktopSessionName(w.session ?? (prior?.type === "pilotlog" ? prior.session : undefined));
      if (!session) throw new Error("a pilotlog window needs session: the short name x of a VM HQ-Session-x, in letters, digits and dashes, up to 32");
      return { ...base, type: "pilotlog", session };
    }
    throw new Error("a window's type is image, html, embed, mermaid, desktop or pilotlog");
  }

  /** Give new windows the z and the place they weren't given: above the others, and overlapping none. */
  private static place(fresh: CanvasWindow[], others: CanvasWindow[]) {
    const taken = [...others, ...fresh.filter((w) => !w.auto)];
    let top = Math.max(-1, ...others.map((w) => w.z), ...fresh.map((w) => w.z));
    for (const w of fresh) {
      if (w.z < 0) w.z = canvasClamp("z", ++top);
      if (w.auto) {
        Object.assign(w, canvasFreeSpot(taken, w.width, w.height));
        taken.push(w);
      }
    }
  }

  private checkCount(n: number) {
    if (n > CANVAS_MAX_WINDOWS) throw new Error(`a canvas holds ${CANVAS_MAX_WINDOWS} windows at most`);
  }

  private static unique(windows: CanvasWindow[]) {
    if (new Set(windows.map((w) => w.id)).size !== windows.length) throw new Error("two windows have the same id");
  }

  async open(input: { title?: unknown; windows?: unknown; preset?: unknown; coworking?: unknown }): Promise<CanvasPointer & { windows: string[] }> {
    if (input.preset !== undefined && input.preset !== "test") throw new Error('the only preset is "test"');
    const list = input.preset === "test" ? testWindows() : input.windows ?? [];
    if (!Array.isArray(list)) throw new Error("windows must be a list");
    this.checkCount(list.length);
    const windows = await Promise.all(list.map((w) => this.parseWindow(w)));
    CanvasStore.unique(windows);
    CanvasStore.place(windows, []);
    this.closed = [];
    if (input.coworking !== undefined && typeof input.coworking !== "boolean") throw new Error("coworking must be true or false");
    this.current = { id: newId("cv_"), rev: ++this.rev, title: cleanTitle(input.title) ?? (input.preset === "test" ? "Canvas test" : undefined), windows, ...(input.coworking ? { coworking: true } : {}) };
    this.announce(this.current.id);
    return { id: this.current.id, rev: this.current.rev, windows: windows.map((w) => w.id) };
  }

  async changeWindows(input: { add?: unknown; update?: unknown; remove?: unknown }): Promise<CanvasPointer & { windows: string[]; pinnedKept?: string[] }> {
    const list = (v: unknown, name: string): unknown[] => {
      if (v === undefined) return [];
      if (!Array.isArray(v)) throw new Error(`${name} must be a list`);
      return v;
    };
    const add = list(input.add, "add"), update = list(input.update, "update"), remove = list(input.remove, "remove");
    if (!add.length && !update.length && !remove.length) throw new Error("nothing to change: give add, update or remove");
    this.checkCount(add.length);
    this.checkCount(update.length);
    const before = this.current;
    if (!before) throw new Error("no canvas is open; use canvas_open");
    const byId = new Map(before.windows.map((w) => [w.id, w]));
    for (const id of remove) if (typeof id !== "string" || !byId.delete(id)) throw new Error(`no window ${String(id)} to remove`);
    // checked in full first, and applied in one step below: a refused change leaves the canvas as it was
    const updated = await Promise.all(update.map((u) => {
      const prior = byId.get((u as { id?: string } | null)?.id ?? "");
      if (!prior) throw new Error(`no window ${String((u as { id?: string } | null)?.id)} to update`);
      return this.parseWindow(u, prior);
    }));
    const added = await Promise.all(add.map((w) => this.parseWindow(w)));
    if (this.current !== before) throw new Error("the canvas changed meanwhile; look again and retry");
    for (const w of updated) byId.set(w.id, w);
    const windows = [...byId.values(), ...added];
    this.checkCount(windows.length);
    CanvasStore.unique(windows);
    CanvasStore.place(added, [...byId.values()]);
    this.current = { ...before, rev: ++this.rev, windows };
    this.announce(this.current.id);
    // so G.A.R.T.H. knows its new geometry didn't take
    const asked = update.filter((u) => Object.keys(parseGeometry(u as Record<string, unknown>)).length).map((u) => (u as { id: string }).id);
    const pinnedKept = asked.filter((id) => byId.get(id)?.pinned);
    return { id: this.current.id, rev: this.current.rev, windows: windows.map((w) => w.id), ...(pinnedKept.length ? { pinnedKept } : {}) };
  }

  /**
   * The operator moved, resized or raised windows, from a page. A move or resize pins the window; raising alone doesn't.
   * Windows that have gone are skipped: a late message from a drag is no error. False if this canvas isn't the one up.
   */
  setGeometry(input: { canvas?: unknown; from?: unknown; windows?: unknown }): boolean {
    const before = this.current;
    if (!before || input.canvas !== before.id) return false;
    if (!Array.isArray(input.windows)) throw new Error("windows must be a list");
    this.checkCount(input.windows.length);
    const patches = new Map<unknown, Partial<Record<CanvasGeometryKey, number>>>();
    for (const p of input.windows) {
      if (!p || typeof p !== "object") throw new Error("each window must be an object");
      patches.set((p as { id?: unknown }).id, parseGeometry(p as Record<string, unknown>));
    }
    const changed: CanvasGeometry[] = [];
    const windows = before.windows.map((w) => {
      const patch = patches.get(w.id);
      if (!patch || Object.entries(patch).every(([k, v]) => w[k as CanvasGeometryKey] === v)) return w;
      const moved = (["x", "y", "width", "height"] as const).some((k) => patch[k] !== undefined && patch[k] !== w[k]);
      const next = { ...w, ...patch } as CanvasWindow;
      if (moved) {
        next.pinned = true;
        delete next.auto;
      }
      const { id, x, y, width, height, z, pinned, auto } = next;
      changed.push({ id, x, y, width, height, z, ...(pinned ? { pinned } : {}), ...(auto ? { auto } : {}) });
      return next;
    });
    if (!changed.length) return true;
    const prev = before.rev;
    this.current = { ...before, rev: ++this.rev, windows };
    const from = typeof input.from === "string" && /^[\w-]{1,40}$/.test(input.from) ? input.from : undefined;
    this.send({ type: "canvas.geometry", id: before.id, rev: this.current.rev, prev, ...(from ? { from } : {}), windows: changed });
    return true;
  }

  /** The operator closed one window. Undo can bring it back for a moment. False if it wasn't there. */
  closeWindow(canvas: unknown, id: unknown): boolean {
    const before = this.current;
    const window = before?.windows.find((w) => w.id === id);
    if (!before || before.id !== canvas || !window) return false;
    this.closed = this.closed.filter((c) => this.now() - c.at <= UNDO_MS);
    this.closed.push({ canvas: before.id, window, at: this.now() });
    this.current = { ...before, rev: ++this.rev, windows: before.windows.filter((w) => w !== window) };
    this.announce(before.id);
    return true;
  }

  /** How many closed windows Undo could still bring back. */
  undoable(): number {
    return this.closed.filter((c) => c.canvas === this.current?.id && this.now() - c.at <= UNDO_MS).length;
  }

  /** What G.A.R.T.H. can read back: where each window is, and which the operator has pinned. No content. */
  state() {
    const m = this.current;
    if (!m) return { open: false };
    return {
      open: true, id: m.id, rev: m.rev, title: m.title, coworking: !!m.coworking,
      windows: m.windows.map(({ id, type, title, x, y, width, height, z, pinned, auto }) => ({ id, type, title, x, y, width, height, z, pinned: !!pinned, placedByDefault: !!auto })),
    };
  }

  /** Clear for every page. False if there was nothing to clear. */
  clear(): boolean {
    if (!this.current) return false;
    this.lastCleared = { manifest: this.current, at: this.now() };
    this.current = null;
    this.rev++;
    this.announce(null, true);
    return true;
  }

  /**
   * Bring back what was just cleared or, with a canvas up, the window closed last, unless the moment has passed or another
   * canvas has opened. A window comes back waiting for a tap, as a whole canvas does: nothing restarts by itself.
   */
  undo(): boolean {
    if (this.current) return this.undoClose();
    const last = this.lastCleared;
    if (!last || this.now() - last.at > UNDO_MS) return false;
    this.lastCleared = null;
    this.current = { ...last.manifest, rev: ++this.rev, restored: true };
    this.announce(this.current.id);
    return true;
  }

  private undoClose(): boolean {
    const before = this.current!;
    if (!this.undoable() || before.windows.length >= CANVAS_MAX_WINDOWS) return false;
    const { window } = this.closed.pop()!;
    if (before.windows.some((w) => w.id === window.id)) return false; // G.A.R.T.H. has used its id since
    const back: CanvasWindow = window.type === "html" ? { ...window, tapToRun: true } : window;
    this.current = { ...before, rev: ++this.rev, windows: [...before.windows, back] };
    this.announce(before.id);
    return true;
  }
}
