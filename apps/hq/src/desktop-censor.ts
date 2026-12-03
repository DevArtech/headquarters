import { CensorClient, censorSeenBefore, isFreshSample, mergeRects, rectsToWire, type CensorRect, type CensorSample } from "./censor-client.js";

/**
 * What the operator's live view does with the censor. Only desktop-view.ts uses this: the pilot's path (censor-client.ts) doesn't
 * know this file or the toggle in it exists.
 *
 * With the toggle on, one of three things goes to the capture script:
 *   mask  rectangles are fresh: black them out of every frame.
 *   hold  rectangles aren't fresh and a sensitive field has been seen: send no frames at all, and the page says why. The operator can
 *         turn the toggle off to carry on watching, as this view shows them nothing they don't already own.
 *   pass  no finder is running and nothing sensitive has been seen, which is every session that isn't set up for this. The page says
 *         nothing is being censored.
 * With the toggle off it's always pass, and the page says that too.
 */

export type CaptureMode = "mask" | "hold" | "pass";
export type CensorViewState = "masking" | "off" | "held" | "unwatched";

export interface CensorCommand {
  mode: CaptureMode;
  rects: CensorRect[];
  state: CensorViewState;
  reason?: string;
}

/** How many recent samples each rectangle covers, so a frame waiting on the next two samples is covered for wherever a field just was. */
export const CENSOR_WINDOW = 3;

export function censorCommand(input: { on: boolean; samples: readonly CensorSample[]; seen: boolean; now: number; staleMs?: number }): CensorCommand {
  if (!input.on) return { mode: "pass", rects: [], state: "off" };
  const last = input.samples.at(-1);
  if (isFreshSample(last, input.now, input.staleMs)) {
    const recent = input.samples.slice(-CENSOR_WINDOW).filter((s) => s.ok && isFreshSample(s, input.now, input.staleMs));
    return { mode: "mask", rects: mergeRects(...recent.map((s) => s.rects)), state: "masking" };
  }
  const reason = last && !last.ok ? last.reason : last ? "the censor's rectangles are out of date" : "the censor isn't running for this session";
  if (input.seen || last?.seen) return { mode: "hold", rects: [], state: "held", reason };
  return { mode: "pass", rects: [], state: "unwatched", reason };
}

/** One line to desktop-capture.ps1. */
export const commandLine = (c: { mode: CaptureMode; rects: readonly CensorRect[] }, gen: number, tick: number) => `${c.mode === "mask" ? "M" : c.mode === "hold" ? "H" : "P"} ${gen} ${tick} ${c.mode === "mask" ? rectsToWire(c.rects) : ""}`.trimEnd() + "\n";

export interface CensorWatchLike {
  samples(): readonly CensorSample[];
  seen(): boolean;
  stop(): void;
}
export type CensorWatchFactory = (session: string, changed: () => void) => CensorWatchLike;

/** Follows a session's daemon if there is one, and keeps looking for it if there isn't. Never starts one. */
export class CensorWatch implements CensorWatchLike {
  private session: string;
  private changed: () => void;
  private recent: CensorSample[] = [];
  private client?: CensorClient;
  private timer?: NodeJS.Timeout;
  private over = false;
  private seenFile: boolean;

  constructor(session: string, changed: () => void) {
    this.session = session;
    this.changed = changed;
    this.seenFile = censorSeenBefore(session);
    void this.connect();
  }

  private async connect() {
    if (this.over) return;
    const client = new CensorClient(this.session);
    try {
      await client.connect({
        sample: (s) => {
          this.recent.push(s);
          if (this.recent.length > CENSOR_WINDOW) this.recent.shift();
          this.changed();
        },
        close: () => {
          if (this.client === client) this.lost();
        },
      });
      if (this.over) return client.close();
      this.client = client;
    } catch {
      this.retry();
    }
  }

  private lost() {
    this.client = undefined;
    this.recent = [];
    this.seenFile = censorSeenBefore(this.session);
    this.changed();
    this.retry();
  }

  private retry() {
    if (this.over) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.seenFile = censorSeenBefore(this.session);
      void this.connect();
    }, 1000);
    this.timer.unref();
  }

  samples() {
    return this.recent;
  }

  seen() {
    return this.seenFile || !!this.recent.at(-1)?.seen;
  }

  stop() {
    this.over = true;
    clearTimeout(this.timer);
    this.client?.close();
    this.client = undefined;
  }
}
