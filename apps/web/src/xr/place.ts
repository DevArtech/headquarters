import type { Snapshot, Surface, UiBlock } from "@hq/protocol";

/**
 * The pure parts of the mixed reality view (xr-scene.ts): how big the graph is in the room and where it goes, what a
 * controller ray or a pinch picks, how a grip drags the graph, a press told apart from a hold, and the words on the
 * floating cards. No three.js and no DOM here, so it is unit-tested (apps/hq/test/xr.test.ts).
 */

export type Vec = [number, number, number];

/** How hard the Quest's mobile GPU is pushed. Medium is the default; the knob is in the VR panel on the page. */
export type Quality = "low" | "medium" | "high";
export const QUALITY: Record<Quality, { framebuffer: number; specks: boolean; fps: number; sphereDetail: number; foveation: number; drift: boolean }> = {
  // low: no run memory specks, nothing drifting, a smaller framebuffer, full foveation, 72 Hz
  low: { framebuffer: 0.7, specks: false, fps: 72, sphereDetail: 0, foveation: 1, drift: false },
  medium: { framebuffer: 0.85, specks: true, fps: 72, sphereDetail: 1, foveation: 1, drift: true },
  high: { framebuffer: 1, specks: true, fps: 90, sphereDetail: 1, foveation: 0.5, drift: true },
};
export const isQuality = (q: unknown): q is Quality => q === "low" || q === "medium" || q === "high";

/** G.A.R.T.H.'s orb this far in front of the operator when the session starts (metres), at eye height. */
export const ORB_DISTANCE = 1.5;
/** Most of the graph fits inside this radius round the orb (metres): a living room, with space to walk round it. */
export const FIT_RADIUS = 0.9;
/** Two-handed scaling stays inside these, as a multiple of the fitted size. */
export const SCALE_MIN = 0.25, SCALE_MAX = 4;

/**
 * Metres per layout unit: the 85th percentile of the points' distances from G.A.R.T.H. lands on `fit` (outliers run
 * a little past it, as on the page). An empty graph still gets a sensible size from the orb's own band.
 */
export function roomScale(distances: ArrayLike<number>, orbBand: number, fit = FIT_RADIUS): number {
  const d = Array.from(distances).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  const r = Math.max(orbBand * 1.3, d[Math.floor(d.length * 0.85)] ?? 0);
  return fit / r;
}

/**
 * Where the graph's centre (G.A.R.T.H.) goes: `dist` in front of the head along its gaze, flattened to the floor's
 * plane so looking down at the start doesn't bury it, at eye height. `yaw` turns the graph to face the operator.
 */
export function placeInFront(head: Vec, forward: Vec, dist = ORB_DISTANCE): { at: Vec; yaw: number } {
  let fx = forward[0], fz = forward[2];
  const len = Math.hypot(fx, fz);
  if (len < 1e-4) (fx = 0), (fz = -1); // looking straight up or down: in front is -z
  else (fx /= len), (fz /= len);
  return { at: [head[0] + fx * dist, head[1], head[2] + fz * dist], yaw: Math.atan2(-fx, -fz) };
}

/**
 * What a ray picks: the point nearest along it among those it passes close to. A point is in reach if the ray passes
 * within its radius plus a little slack that grows with distance (an angular tolerance, so far points aren't harder
 * to hit than near ones). `skip(i)` leaves a point out (G.A.R.T.H.'s own point, hidden specks). -1: nothing.
 */
export function pickRay(origin: Vec, dir: Vec, at: ArrayLike<number>, radius: ArrayLike<number>, skip: (i: number) => boolean = () => false, slack = 0.025): number {
  const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  const dx = dir[0] / dl, dy = dir[1] / dl, dz = dir[2] / dl;
  let best = -1, bestScore = Infinity;
  for (let i = 0; i * 3 < at.length; i++) {
    if (skip(i)) continue;
    const px = at[i * 3] - origin[0], py = at[i * 3 + 1] - origin[1], pz = at[i * 3 + 2] - origin[2];
    const along = px * dx + py * dy + pz * dz;
    if (along <= 0) continue; // behind the hand
    const off = Math.hypot(px - along * dx, py - along * dy, pz - along * dz);
    const reach = radius[i] + slack * along;
    if (off > reach) continue;
    // nearest along the ray wins, unless another is far more squarely on it
    const score = along + 0.5 * (off / reach);
    if (score < bestScore) (bestScore = score), (best = i);
  }
  return best;
}

/** A rigid pose on the floor's plane: a position and a turn about the vertical. */
export interface FloorPose { at: Vec; yaw: number }

/**
 * One-handed grip drag: the graph moves with the hand and turns with the hand's turn about the vertical (never tilts,
 * which is uncomfortable), about the hand itself, as if held. `start`: the graph and the hand when the grip closed.
 */
export function gripDrag(graphStart: FloorPose, handStart: FloorPose, handNow: FloorPose): FloorPose {
  const dyaw = wrapAngle(handNow.yaw - handStart.yaw);
  const c = Math.cos(dyaw), s = Math.sin(dyaw);
  // the graph's offset from the hand, turned with it (three.js turns about +y: x' = x cos + z sin, z' = -x sin + z cos)
  const ox = graphStart.at[0] - handStart.at[0], oz = graphStart.at[2] - handStart.at[2];
  return {
    at: [handNow.at[0] + ox * c + oz * s, graphStart.at[1] + (handNow.at[1] - handStart.at[1]), handNow.at[2] - ox * s + oz * c],
    yaw: graphStart.yaw + dyaw,
  };
}

/** Both grips: the graph scales with how far apart the hands are, inside SCALE_MIN..SCALE_MAX of its fitted size. */
export function twoHandScale(startScale: number, startSpan: number, nowSpan: number, fitted: number): number {
  if (startSpan < 0.02) return startScale;
  return Math.max(fitted * SCALE_MIN, Math.min(fitted * SCALE_MAX, startScale * (nowSpan / startSpan)));
}

/** A yaw from a quaternion (x, y, z, w): the turn about the vertical of its forward (-z) direction. */
export function yawOf(q: [number, number, number, number]): number {
  const [x, y, z, w] = q;
  // forward = q * (0, 0, -1)
  const fx = -2 * (x * z + w * y), fz = -(1 - 2 * (x * x + y * y));
  return Math.atan2(-fx, -fz);
}

export const wrapAngle = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/**
 * The trigger (or a pinch) does two things: a quick press picks, a hold talks. Feed it presses and releases and poll
 * it each frame; it says when a hold begins (start listening) and what a release meant.
 */
export const HOLD_MS = 450;
export class Press {
  private downAt = -1;
  private holding = false;
  down(now: number) {
    this.downAt = now;
    this.holding = false;
  }
  /** Each frame: "hold" once, when a press has lasted HOLD_MS. */
  poll(now: number): "hold" | null {
    if (this.downAt < 0 || this.holding || now - this.downAt < HOLD_MS) return null;
    this.holding = true;
    return "hold";
  }
  /** "tap" (pick), "release" (stop talking), or null (no press was down). */
  up(now: number): "tap" | "release" | null {
    if (this.downAt < 0) return null;
    // a hold that had started ends; anything shorter (or long but never polled into a hold) was a tap
    const out = this.holding ? "release" : "tap";
    void now;
    this.downAt = -1;
    this.holding = false;
    return out;
  }
  get pressed() {
    return this.downAt >= 0;
  }
}

/** Break text into lines of at most `width` characters, at most `lines` of them (the last ends in … if cut). */
export function wrap(text: string, width: number, lines: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const out: string[] = [];
  let line = "";
  for (let k = 0; k < words.length; k++) {
    let w = words[k];
    while (w.length > width) {
      // a word longer than a line: break it
      if (line) out.push(line), (line = "");
      out.push(w.slice(0, width));
      w = w.slice(width);
    }
    if (!line) line = w;
    else if (line.length + 1 + w.length <= width) line += " " + w;
    else out.push(line), (line = w);
  }
  if (line) out.push(line);
  if (out.length <= lines) return out;
  const kept = out.slice(0, lines);
  const last = kept[lines - 1];
  kept[lines - 1] = (last.length >= width ? last.slice(0, width - 1) : last) + "…";
  return kept;
}

/** Markdown and code, flattened for a card. */
export const plain = (s: string) =>
  s
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/[*_>|~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** What a picked node's card says: a title, its status, and a line of its result (or error). */
export interface Card { title: string; status: string; line: string; tone: "live" | "good" | "bad" | "quiet" }
export function nodeCard(id: string, kind: string, s: Snapshot | null, owner?: string): Card | null {
  if (!s) return null;
  if (kind === "task" || kind === "memory") {
    const t = s.tasks.find((x) => x.id === (owner ?? id));
    if (!t) return null;
    const line = t.status === "failed" ? (t.error ?? t.result ?? "") : (t.result ?? (t.status === "running" ? "Working on it…" : ""));
    const tone = t.status === "failed" ? "bad" : t.status === "done" ? "good" : t.status === "running" || t.status === "needs_input" ? "live" : "quiet";
    return { title: t.title, status: t.status.replace("_", " "), line: plain(line), tone };
  }
  if (kind === "outpost") {
    const o = s.outposts.find((x) => x.id === id);
    if (!o) return null;
    const online = o.status === "online";
    return { title: o.name.replace(".local", ""), status: online ? "online" : "offline", line: "Outpost", tone: online ? "good" : "quiet" };
  }
  if (kind === "agent") {
    const a = (s.agents ?? []).find((x) => x.id === id);
    if (!a) return null;
    return { title: a.title ?? `${a.harness} session`, status: String(a.status), line: `${a.harness} session`, tone: a.status === "running" ? "live" : "quiet" };
  }
  if (kind === "expert") {
    const eid = id.startsWith("expert:") ? id.slice(7) : id;
    const e = (s.experts ?? []).find((x) => x.id === eid);
    if (!e) return null;
    const live = s.tasks.filter((t) => t.expert === e.id && (t.status === "running" || t.status === "queued" || t.status === "needs_input")).length;
    return { title: e.name, status: e.state, line: `${e.notes} notes, ${e.sources} sources${live ? `, ${live} live task${live > 1 ? "s" : ""}` : ""}`, tone: live ? "live" : "quiet" };
  }
  return null;
}

/** Stage 1 of panels in VR: the newest panel's title and its first few lines of text. */
export function surfaceLines(surface: Surface | undefined, most = 6): { title: string; lines: string[] } | null {
  if (!surface) return null;
  const lines: string[] = [];
  const add = (s: string) => {
    const t = plain(s);
    if (t) lines.push(t);
  };
  for (const b of surface.blocks) {
    if (lines.length >= most) break;
    blockText(b).forEach(add);
  }
  return { title: surface.title, lines: lines.slice(0, most) };
}
function blockText(b: UiBlock): string[] {
  switch (b.type) {
    case "heading":
    case "text":
      return b.text.split(/\n+/);
    case "callout":
      return [b.title ? `${b.title}: ${b.text}` : b.text];
    case "stats":
      return b.items.map((i) => `${i.label}: ${i.value}`);
    case "kv":
      return b.items.map((i) => `${i.key}: ${i.value}`);
    case "list":
      return b.items.map((i) => `• ${i}`);
    case "steps":
      return b.items.map((i) => `${i.status === "done" ? "✓" : i.status === "failed" ? "✗" : i.status === "active" ? "▸" : "·"} ${i.title}`);
    case "table":
      return [b.columns.join(" | "), ...b.rows.slice(0, 4).map((r) => r.map((c) => String(c ?? "")).join(" | "))];
    case "chart":
      return [`${b.title ?? "Chart"} (${b.kind})`];
    case "progress":
      return [`${b.label}: ${Math.round((b.value / b.max) * 100)}%`];
    case "code":
      return b.code.split("\n").slice(0, 3);
    case "task":
      return [`Task ${b.taskId}`];
    case "actions":
      return [b.items.map((i) => `[${i.label}]`).join("  ")];
    case "message":
      return [`${b.direction === "incoming" ? "From" : "To"} ${b.who}: ${b.text}`];
    case "html":
      return ["(a custom panel: open it on the page)"];
    case "image":
      return [b.alt ? `(image: ${b.alt})` : "(an image)"];
    case "product":
      return [[b.title, b.price].filter((x) => x !== undefined).join(" · "), ...(b.details ?? []).map((d) => `${d.key}: ${d.value}`)];
    case "lyrics":
      return [`♪ ${b.title}${b.artist ? ` · ${b.artist}` : ""}`, ...(b.note ? [b.note] : [])];
  }
}

/** The voice panel by the orb: what the operator last said and what G.A.R.T.H. said or is saying back. */
export function voiceLines(mic: string, heard: string, reply: string): { status: string; you: string; garth: string } {
  const status = mic === "listening" ? "Listening… let go to send" : mic === "transcribing" ? "Transcribing…" : mic === "off" ? "No speech model on HQ" : "Hold the trigger or A/X to talk";
  return { status, you: plain(heard), garth: plain(reply) };
}

/** Frame time, smoothed: a rolling mean over the last `size` frames, in ms, and the frame rate it means. */
export class FrameStats {
  private buf: Float32Array;
  private i = 0;
  private n = 0;
  private last = -1;
  constructor(size = 90) {
    this.buf = new Float32Array(size);
  }
  tick(now: number) {
    if (this.last >= 0) {
      const dt = now - this.last;
      if (dt > 0 && dt < 1000) {
        this.buf[this.i] = dt;
        this.i = (this.i + 1) % this.buf.length;
        this.n = Math.min(this.buf.length, this.n + 1);
      }
    }
    this.last = now;
  }
  get ms() {
    if (!this.n) return 0;
    let s = 0;
    for (let k = 0; k < this.n; k++) s += this.buf[k];
    return s / this.n;
  }
  get fps() {
    const ms = this.ms;
    return ms ? 1000 / ms : 0;
  }
}
