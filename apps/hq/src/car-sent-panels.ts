import type { Surface } from "@hq/protocol";

/**
 * A sent-message panel on the car screen stays up while G.A.R.T.H. says it was sent, and goes once that reply has finished
 * playing (the operator's wish, 2026-11-06). The app doesn't report a reply finishing, but it fetches each sentence's audio
 * from POST /api/tts in order, one after another, with exactly the words of the reply frame, and plays them back to back.
 * So HQ knows when each clip reached the phone and how long it lasts, and from that when the last one ends.
 *
 * Fallbacks, whichever comes first: the next car turn arriving (the operator spoke again, Talk tapped mid-reply included),
 * a turn that finished without saying anything, and FALLBACK_MS after sending when the end can't be worked out: the app
 * isn't connected, the reply was cut short so its last sentences were never fetched, or the turn never finished. Once the
 * end is known that wins, so a long reply isn't cut off at the fallback, though never past MAX_MS after sending.
 *
 * Only a panel that is still a sent message is closed: one turned back into a draft, or anything else, stays.
 */
export const FALLBACK_MS = 60_000;
export const MAX_MS = 180_000;
/** The app's lead-in before the first clip, the track draining, and Android Auto's own delay. */
export const GRACE_MS = 2_000;
/** What a sentence the phone said in its own voice, because HQ couldn't voice it, is reckoned to take. */
const MS_PER_CHAR = 70;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

interface Turn { id: string; said: string[]; voiced: number; endsAt: number; done: boolean; spoke: boolean }
interface Pending { panelId: string; turnId?: string; sentAt: number; timer: unknown; settled: boolean }

/** Whether a panel is a sent message and nothing else: never a draft awaiting a yes, never messages read out. */
export function isSentMessagePanel(s: Pick<Surface, "id" | "blocks">): boolean {
  if (!s.id.startsWith("ui_msg_")) return false;
  const messages = s.blocks.filter((b) => b.type === "message");
  return messages.length > 0 && messages.every((b) => (b as { direction?: string }).direction === "sent");
}

/** How long a WAV lasts, from its header, or undefined if it isn't one. */
export function wavMs(wav: ArrayBuffer | Uint8Array): number | undefined {
  const bytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined;
  let byteRate = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt " && body + 12 <= bytes.length) byteRate = view.getUint32(body + 8, true);
    if (id === "data") {
      if (!byteRate) return undefined;
      // a streamed WAV may give its size as unknown, so never more than is really there
      return (Math.min(size, bytes.length - body) * 1000) / byteRate;
    }
    at = body + size + (size % 2);
  }
  return undefined;
}

export class CarSentPanels {
  private turn: Turn | undefined;
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly close: (panelId: string) => void, private readonly clock: Clock = realClock) {}

  /** A car turn arrived: whatever was sent before is done with, and this turn's reply is the one to follow. */
  turnArrived(turnId: string) {
    for (const p of [...this.pending.values()]) this.closeNow(p);
    this.turn = { id: turnId, said: [], voiced: 0, endsAt: 0, done: false, spoke: false };
  }

  /** A sentence of the turn's reply, as the app is sent it. */
  said(turnId: string, sentence: string) {
    if (this.turn?.id === turnId) this.turn.said.push(sentence);
  }

  /** The turn's reply stream ended. */
  finished(turnId: string, spoke: boolean) {
    if (this.turn?.id !== turnId) return;
    this.turn.done = true;
    this.turn.spoke = spoke;
    this.check();
  }

  /**
   * The car app was given audio for these words (POST /api/tts from the car credential), lasting `ms`, or undefined if HQ
   * couldn't voice them and the phone says them itself. Counts only if they're the reply's next sentence, so an
   * announcement's audio doesn't.
   */
  voiced(text: string, ms: number | undefined) {
    const t = this.turn;
    if (!t || t.voiced >= t.said.length || t.said[t.voiced] !== text) return;
    t.voiced++;
    t.endsAt = Math.max(t.endsAt, this.clock.now()) + (ms ?? text.length * MS_PER_CHAR);
    this.check();
  }

  /** HQ turned a draft's panel into a sent one during the turn `turnId` (undefined if no car turn is running). */
  sent(panelId: string, turnId: string | undefined) {
    const old = this.pending.get(panelId);
    if (old) this.clock.clearTimeout(old.timer);
    const p: Pending = { panelId, turnId, sentAt: this.clock.now(), timer: undefined, settled: false };
    p.timer = this.clock.setTimeout(() => this.closeNow(p), FALLBACK_MS);
    this.pending.set(panelId, p);
    this.check();
  }

  /** Panels waiting to be cleared, for tests and status. */
  waiting(): string[] {
    return [...this.pending.keys()];
  }

  private check() {
    const t = this.turn;
    if (!t?.done) return;
    for (const p of [...this.pending.values()]) {
      if (p.settled || p.turnId !== t.id) continue;
      if (!t.spoke) {
        this.closeNow(p);
        continue;
      }
      if (t.voiced < t.said.length) continue; // still being fetched, or cut short: the fallback stands
      p.settled = true;
      this.clock.clearTimeout(p.timer);
      const now = this.clock.now();
      const at = Math.min(t.endsAt + GRACE_MS, p.sentAt + MAX_MS);
      p.timer = this.clock.setTimeout(() => this.closeNow(p), Math.max(0, at - now));
    }
  }

  private closeNow(p: Pending) {
    if (this.pending.get(p.panelId) !== p) return;
    this.clock.clearTimeout(p.timer);
    this.pending.delete(p.panelId);
    this.close(p.panelId);
  }
}
