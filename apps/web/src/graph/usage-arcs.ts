import { USAGE_STALE_MS, usageWindowCurrent, type GarthBrainKind, type UsageAccount, type UsageService, type UsageWindow } from "@hq/protocol";

/**
 * The orb's usage instrument, without the orb: which arcs to draw and which one a pointer is on. Orb3D and Orb2D each turn
 * these into their own lines, only when usageSignature changes, so this costs nothing per frame.
 */

/** Each arc is this many fine ticks round: a closer look shows a gauge, a glance one more of the orb's scales. */
export const USAGE_TICKS = 120;
/** Lanes in the band the instrument has. Windows past this keep their figures in the details. */
export const USAGE_LANES = 7;
/** A little more between services than between one service's windows, in lanes. */
const SERVICE_GAP = 0.6;
/** How often the orbs check for a change: readings arrive minutes apart, but a reading can also age or a window reset. */
export const USAGE_CHECK_MS = 5_000;

export interface UsageArc {
  accountKey: string;
  windowId: string;
  service: UsageService;
  lane: number; // 0 is innermost; not whole across a gap between services
  used?: number; // unset: visible harness ring, usage unavailable
  stale: boolean;
}

/** A figure only while it still means something: the snapshot may be older than the window's reset. */
export const currentFigure = (w: UsageWindow & { expired?: boolean }, now: number) => (!w.expired && usageWindowCurrent(w, now) ? w.usedPercent : undefined);

/** Subscription service for the channel's harness. API billing has no subscription gauge. */
export const usageServiceForBrain = (brain: GarthBrainKind | undefined): UsageService | undefined =>
  brain === "claude-code" ? "claude" : brain === "api" || brain === "local" ? undefined : brain;

/** One arc per window with a real figure. No figure, no arc: never a placeholder, and never a zero. */
export function usageArcs(accounts: UsageAccount[], now: number): UsageArc[] {
  const out: UsageArc[] = [];
  let lane = 0;
  let last: string | undefined;
  for (const a of accounts) {
    const stale = !a.readAt || now - a.readAt > USAGE_STALE_MS;
    for (const w of a.windows) {
      const used = currentFigure(w, now);
      if (used === undefined) continue;
      if (out.length >= USAGE_LANES) return out;
      if (last && last !== a.key) lane += SERVICE_GAP;
      out.push({ accountKey: a.key, windowId: w.id, service: a.service, lane, used, stale });
      lane += 1;
      last = a.key;
    }
  }
  return out;
}

/** The hub shows only the selected channel's subscription, including when its readings are missing. */
export function brainUsageArcs(accounts: UsageAccount[], now: number, brain: GarthBrainKind | undefined): UsageArc[] {
  const service = usageServiceForBrain(brain);
  const matching = accounts.filter((a) => a.service === service);
  const arcs = usageArcs(matching, now);
  if (brain === "cursor" && !arcs.length) {
    return [{ accountKey: matching[0]?.key ?? "cursor:unavailable", windowId: "unavailable", service: "cursor", lane: 0, stale: false }];
  }
  return arcs;
}

/** What the drawing depends on: unchanged, nothing is redrawn. */
export const usageSignature = (arcs: UsageArc[]) => arcs.map((a) => `${a.lane}:${a.used === undefined ? "unknown" : litTicks(a.used)}:${a.stale ? 1 : 0}`).join("|");

/** Ticks lit, clockwise from the top. Anything above zero shows at least one; a real 0% lights none. */
export const litTicks = (used: number | undefined) => (used === undefined || used <= 0 ? 0 : Math.max(1, Math.round((used / 100) * USAGE_TICKS)));

/** The arc nearest a lane position, if it is within `slop` lanes. */
export function arcAt(arcs: UsageArc[], lane: number, slop: number): UsageArc | null {
  let best: UsageArc | null = null;
  let bestD = slop;
  for (const a of arcs) {
    const d = Math.abs(a.lane - lane);
    if (d <= bestD) (best = a), (bestD = d);
  }
  return best;
}

/**
 * The live orb's hit test, set by whichever orb is showing. A pointer's screen position and how forgiving to be, in screen
 * pixels, gives the arc under it. Called on pointer events only, never per frame.
 */
type UsageHit = (clientX: number, clientY: number, slopPx: number) => UsageArc | null;
/**
 * Every mounted orb registers its hit test; the newest one answers. A second orb (the canvas's corner orb) used to
 * overwrite the graph's and, on unmounting, clear it, which left the graph's ring deaf to clicks until a reload.
 */
const usageHits: UsageHit[] = [];
export const orbUsage: { readonly hit: UsageHit | null; register(hit: UsageHit): () => void } = {
  get hit() {
    return usageHits[usageHits.length - 1] ?? null;
  },
  register(hit) {
    usageHits.push(hit);
    return () => {
      const i = usageHits.lastIndexOf(hit);
      if (i >= 0) usageHits.splice(i, 1);
    };
  },
};

/** Clockwise erase from twelve, then counterclockwise reveal from the same seam. */
export class UsageWipe {
  private brain: GarthBrainKind | undefined;
  private initialized = false;
  private shown: UsageArc[] = [];
  private incoming: UsageArc[] = [];
  private incomingBrain: GarthBrainKind | undefined;
  private started: number | null = null;
  static readonly LEG_MS = 550;

  frame(brain: GarthBrainKind | undefined, arcs: UsageArc[], now: number, reduced = false) {
    if (!this.initialized || reduced) {
      this.initialized = true;
      this.brain = brain;
      this.shown = arcs;
      this.started = null;
    }
    if (this.started !== null && now - this.started >= UsageWipe.LEG_MS * 2) {
      this.brain = this.incomingBrain;
      this.shown = this.incoming;
      this.started = null;
    }
    if (this.started === null && brain !== this.brain) {
      this.incomingBrain = brain;
      this.incoming = arcs;
      this.started = now;
    }
    if (this.started === null) {
      this.shown = arcs;
      return { arcs: this.shown, first: 0, end: USAGE_TICKS, moving: false };
    }
    // A further switch waits for this sweep to finish; its latest reading is used next.
    if (brain === this.incomingBrain) this.incoming = arcs;
    const elapsed = now - this.started;
    const revealing = elapsed >= UsageWipe.LEG_MS;
    const progress = Math.min(1, (elapsed % UsageWipe.LEG_MS) / UsageWipe.LEG_MS);
    const eased = progress * progress * (3 - 2 * progress);
    return {
      arcs: revealing ? this.incoming : this.shown,
      first: revealing ? Math.floor((1 - eased) * USAGE_TICKS) : Math.floor(eased * USAGE_TICKS),
      end: USAGE_TICKS,
      moving: true,
    };
  }
}
