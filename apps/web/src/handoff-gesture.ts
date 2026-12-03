/**
 * What a finger or a mouse button on the handoff layer means for the VM (docs/pilot-human-check.md): a quick tap is a click; a press
 * held past HOLD_AFTER_MS without moving is a press and hold, sent as "down" then, and "up" when it lifts, is cancelled, the page is
 * hidden, or the hold reaches its limit. HQ lets go at its own limit too, and so does the machine's side: this is only the first of three.
 * Pure, with its clock and timers given, so the suite can drive it.
 */

export const HOLD_AFTER_MS = 350;
/** Moving further than this, in CSS pixels, turns a press into a slip: nothing is sent, and a hold already sent is let go. */
export const SLIP_PX = 12;

export type GestureInput =
  | { kind: "click"; x: number; y: number; button: "left" | "right" }
  | { kind: "down"; x: number; y: number; button: "left" }
  | { kind: "up"; button: "left" };

export interface GestureHost {
  send(input: GestureInput): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
  /** The holding state changed, for the layer to show. */
  holding?(on: boolean): void;
}

export class HandoffGesture {
  private press?: { cx: number; cy: number; x: number; y: number; timer?: unknown; held: boolean; limit?: unknown };

  constructor(private host: GestureHost, private maxHoldMs: number) {}

  /** A press at a point of the VM's screen (x, y), seen at a point of the page (cx, cy). right: a mouse's right button. */
  down(at: { x: number; y: number; cx: number; cy: number }, right = false) {
    this.cancel();
    if (right) return this.host.send({ kind: "click", x: at.x, y: at.y, button: "right" });
    const p: NonNullable<HandoffGesture["press"]> = { ...at, held: false };
    p.timer = this.host.setTimer(() => {
      if (this.press !== p) return;
      p.held = true;
      this.host.send({ kind: "down", x: p.x, y: p.y, button: "left" });
      this.host.holding?.(true);
      p.limit = this.host.setTimer(() => this.press === p && this.letGo(), this.maxHoldMs);
    }, HOLD_AFTER_MS);
    this.press = p;
  }

  move(cx: number, cy: number) {
    const p = this.press;
    if (p && Math.hypot(cx - p.cx, cy - p.cy) >= SLIP_PX) this.cancel();
  }

  up() {
    const p = this.press;
    if (!p) return;
    if (p.held) return this.letGo();
    this.host.clearTimer(p.timer);
    this.press = undefined;
    this.host.send({ kind: "click", x: p.x, y: p.y, button: "left" });
  }

  /** Anything that ends a press without a tap: a slip, the pointer lost, the page hidden. A hold is let go; a tap sends nothing. */
  cancel() {
    const p = this.press;
    if (!p) return;
    if (p.held) return this.letGo();
    this.host.clearTimer(p.timer);
    this.press = undefined;
  }

  private letGo() {
    const p = this.press;
    if (!p) return;
    this.host.clearTimer(p.timer);
    this.host.clearTimer(p.limit);
    this.press = undefined;
    this.host.send({ kind: "up", button: "left" });
    this.host.holding?.(false);
  }
}
