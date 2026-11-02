/**
 * "No response requested" is what a harness writes when a model ends a turn with nothing to say. It is never an answer,
 * so a reply that is only that, in any case and with any trailing punctuation, is dropped before anyone sees or hears it.
 * A longer reply that merely contains those words is left alone.
 */
const PHRASE = "no response requested";

const normal = (s: string) => s.trimStart().toLowerCase().replace(/\s+/g, " ");
const isPhrase = (n: string) => n.startsWith(PHRASE) && /^[\p{P}\s]*$/u.test(n.slice(PHRASE.length));

export const isNoResponse = (s: string) => isPhrase(normal(s));

/** Whether more text could still make this the whole phrase: only then is it worth holding back. */
export function couldBeNoResponse(s: string) {
  const n = normal(s);
  return PHRASE.startsWith(n) || isPhrase(n);
}

/**
 * Stands between a brain and whoever hears it. Every brain streams a block as deltas and then sends it whole as a message,
 * or sends only the message, so a block's deltas are held only while they could still be the phrase, and go out in one
 * piece as soon as they can't. A reply starting "No, " waits for three characters, and any other for none.
 */
export class ReplyFilter {
  private held = "";
  private open = false; // this block has already been let through

  constructor(private out: { delta(text: string): void; message(text: string): void }) {}

  delta(text: string) {
    if (this.open) return this.out.delta(text);
    this.held += text;
    if (couldBeNoResponse(this.held)) return;
    const release = this.held;
    this.held = "";
    this.open = true;
    this.out.delta(release);
  }

  /** The block is complete. Anything still held is part of it, so this replaces it rather than following it. */
  message(text: string) {
    this.held = "";
    this.open = false;
    if (!isNoResponse(text)) this.out.message(text);
  }

  /** The brain's turn is over: what's held has no message coming, so it goes out unless it's the phrase. */
  end() {
    const rest = this.held;
    this.held = "";
    this.open = false;
    if (rest.trim() && !isNoResponse(rest)) this.out.delta(rest);
  }
}
