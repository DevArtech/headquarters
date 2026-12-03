// The listening gesture on the Coworking Canvas (docs/canvas.md): a quick pinch tap of thumb and little finger does what the mic button in the
// command bar does, toggles voice listening. The gesture only asks: the command bar (components/Command.tsx) registers the one handler here
// and runs its own talk() path, so none of the speech code is duplicated and the mic button works exactly as before. The same rules as the
// button: the microphone is only open while listening, it stops after the silence timeout as today (stt.ts), and it is never opened while
// the page is hidden or with no command bar to hear it. Pure, so apps/hq/test/listen-toggle.test.ts runs it.
import { FingerTap } from "./pen";

export type ListenResult = "started" | "stopped" | "hidden" | "unsupported" | "busy" | "no-command";

/** What the canvas says about each outcome, briefly and plainly. */
export const LISTEN_WORDS: Record<ListenResult, string> = {
  started: "Listening",
  stopped: "Stopped listening",
  hidden: "Not listening: this page is hidden",
  unsupported: "Voice isn't available here: the microphone needs https or localhost, and a speech model on Headquarters",
  busy: "Still transcribing: try again in a moment",
  "no-command": "Not listening: there is no command bar to hear you",
};

export interface ListenFacts { hidden: boolean; supported: boolean; available: boolean; /** stt's MicState: "off" and "idle" both mean the mic is closed. */ state: "off" | "idle" | "listening" | "transcribing" }

/** What a listening tap should do, from the same facts the mic button goes by (it is disabled when unsupported or transcribing). */
export function listenDecision(f: ListenFacts): ListenResult {
  if (f.hidden) return "hidden";
  if (!f.supported || !f.available) return "unsupported";
  if (f.state === "transcribing") return "busy";
  return f.state === "listening" ? "stopped" : "started";
}

type Handler = () => ListenResult;
let handler: Handler | null = null;

/** The command bar registers here while it is mounted. Returns the way to unregister. */
export function registerListenToggle(h: Handler): () => void {
  handler = h;
  return () => {
    if (handler === h) handler = null;
  };
}

/** Asked by the gesture. With no command bar mounted, nothing happens and it says so. */
export function toggleListening(): ListenResult {
  return handler ? handler() : "no-command";
}

/** The thumb tip to the little fingertip, a quick tap: same classification, hysteresis and debounce as every pinch (FingerTap). */
export class PinkyTap extends FingerTap {
  update(hands: ReadonlyArray<{ key: string; pinky: number }>, now: number, busy: boolean): boolean {
    return this.tap(hands.map((h) => ({ key: h.key, value: h.pinky })), now, busy);
  }
}
