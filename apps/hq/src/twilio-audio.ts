import { speechChunks } from "./speech-chunks.js";

/**
 * The audio and text pieces of a live call (twilio-call.ts), free of any I/O: mu-law to and from float samples, the step
 * up to Parakeet's rate, voice activity detection, and cutting a streaming reply into sentences Kokoro can say.
 */
export const PHONE_RATE = 8000;
export const FRAME_MS = 20;
export const FRAME_SAMPLES = (PHONE_RATE * FRAME_MS) / 1000; // 160, and one mu-law byte per sample

// ── G.711 mu-law ──

const BIAS = 0x84;
const CLIP = 32635;

const DECODE = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const u = ~i & 0xff;
    const magnitude = (((u & 0x0f) << 3) + BIAS) << ((u & 0x70) >> 4);
    table[i] = (u & 0x80 ? BIAS - magnitude : magnitude - BIAS) / 32768;
  }
  return table;
})();

export function decodeMulaw(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = DECODE[bytes[i]];
  return out;
}

export function encodeMulaw(samples: Float32Array): Buffer {
  const out = Buffer.alloc(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let pcm = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767);
    const sign = pcm < 0 ? 0x80 : 0;
    if (pcm < 0) pcm = -pcm;
    pcm = Math.min(pcm, CLIP) + BIAS;
    let exponent = 7;
    for (let mask = 0x4000; exponent > 0 && !(pcm & mask); mask >>= 1) exponent--;
    out[i] = ~(sign | (exponent << 4) | ((pcm >> (exponent + 3)) & 0x0f)) & 0xff;
  }
  return out;
}

/** Twice the rate, by straight-line interpolation: telephone audio has nothing above 4 kHz to lose. */
export function upsampleTo16k(samples: Float32Array): Float32Array {
  const out = new Float32Array(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    out[i * 2] = samples[i];
    out[i * 2 + 1] = i + 1 < samples.length ? (samples[i] + samples[i + 1]) / 2 : samples[i];
  }
  return out;
}

/** Whole 20 ms frames, the last padded with mu-law silence so that nothing Twilio plays is cut short. */
export function toFrames(mulaw: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let at = 0; at < mulaw.length; at += FRAME_SAMPLES) {
    const f = mulaw.subarray(at, at + FRAME_SAMPLES);
    frames.push(f.length === FRAME_SAMPLES ? f : Buffer.concat([f, Buffer.alloc(FRAME_SAMPLES - f.length, 0xff)]));
  }
  return frames;
}

const SPOKEN_LEVEL = 0.003; // below this, a clip is the silence Kokoro wraps it in
const KEEP_BEFORE_MS = 60;
const KEEP_AFTER_MS = 200;

/**
 * Kokoro wraps each clip in about 360 ms of silence before and 500 ms after, so between sentences the line went dead for
 * 0.9 s, and a quick "yep" after a question landed while G.A.R.T.H. still counted as talking. This leaves a natural pause.
 */
export function trimSilence(samples: Float32Array, rate: number): Float32Array {
  const first = samples.findIndex((x) => Math.abs(x) >= SPOKEN_LEVEL);
  if (first < 0) return samples;
  let last = samples.length - 1;
  while (Math.abs(samples[last]) < SPOKEN_LEVEL) last--;
  return samples.subarray(Math.max(0, first - Math.round((rate * KEEP_BEFORE_MS) / 1000)), Math.min(samples.length, last + 1 + Math.round((rate * KEEP_AFTER_MS) / 1000)));
}

// ── sending it ──

export const LEAD_MS = 500;

/**
 * Sends 20 ms frames ahead of real time, keeping this much queued at Twilio. The network path, a Tailscale Funnel over TCP,
 * can stall for longer than a frame, and Twilio plays what it has through a stall. A barge-in's clear empties Twilio's side
 * and clear() here empties this side, so the lead doesn't delay stopping. active stays true until what was sent should have
 * finished playing, not just until it was sent: until then G.A.R.T.H. is still talking, as far as the operator can tell.
 */
export class FramePacer {
  private queue: Buffer[] = [];
  private playedUntil = 0; // when what has been sent runs out at Twilio, on this clock
  private timer?: NodeJS.Timeout;

  constructor(private send: (frame: Buffer) => void, private idle: () => void, private leadMs = LEAD_MS) {}

  get active() {
    return this.timer !== undefined;
  }

  push(frames: Buffer[]) {
    this.queue.push(...frames);
    this.timer ??= setInterval(() => this.tick(), FRAME_MS);
    this.tick();
  }

  /** Forget what hasn't gone yet. What has already gone plays out. */
  drop() {
    this.queue = [];
  }

  /** Stop outright: the caller clears Twilio's side. */
  clear() {
    this.queue = [];
    clearInterval(this.timer);
    this.timer = undefined;
    this.playedUntil = 0;
  }

  private tick() {
    const now = performance.now();
    this.playedUntil = Math.max(this.playedUntil, now); // a stall that outran the lead left a gap. It isn't made up for
    while (this.queue.length && this.playedUntil - now < this.leadMs) {
      this.send(this.queue.shift()!);
      this.playedUntil += FRAME_MS;
    }
    if (!this.queue.length && now >= this.playedUntil) {
      this.clear();
      this.idle();
    }
  }
}

// ── voice activity detection ──

export interface VadOptions {
  endMs?: number; // silence that ends an utterance
  maxMs?: number; // an utterance is cut here, so a noisy line can't grow one without limit
  speechOnly?: boolean; // 200 ms of voice or nothing: no short answers
  sustainedMs?: number; // when to fire sustained, once per utterance. Without it, it never fires
}
const MIN_LEVEL = 0.012; // RMS: below this it's line noise, however quiet the line
const NOISE_MARGIN = 3; // this far above the noise floor is voice
const STRICT_MARGIN = 2; // while G.A.R.T.H. talks, its own echo mustn't count as the operator
const START_FRAMES = 4; // 80 ms of voice opens an utterance
const SPEECH_FRAMES = 10; // 200 ms of voice is speech whatever it sounds like, and it's what a barge-in takes
// A one-syllable answer often has less than 200 ms above the threshold: "yep" said curtly has 120 to 180 ms. That much
// counts as well, if it has a voice's pitch and G.A.R.T.H. wasn't talking over it. Clicks, crackle and hiss have no pitch.
const SHORT_FRAMES = 6;
const PITCHED_FRAMES = 4;
const PITCH = 0.5; // the correlation with itself one pitch period later that makes a frame pitched
const PITCH_LAGS = [16, 100]; // 500 Hz down to 80 Hz, at 8 kHz
const PREROLL_FRAMES = 15; // 300 ms kept from before it opened, or first syllables are lost

/** How strongly this and the frame before repeat at a voice's pitch, from 0 to 1. The line cuts the fundamental, not the period. */
function pitchStrength(before: Float32Array | undefined, f: Float32Array) {
  const x = new Float32Array((before?.length ?? 0) + f.length);
  if (before) x.set(before);
  x.set(f, before?.length ?? 0);
  let best = 0;
  for (let lag = PITCH_LAGS[0]; lag <= PITCH_LAGS[1]; lag++) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = 0; i + lag < x.length; i++) {
      ab += x[i] * x[i + lag];
      aa += x[i] * x[i];
      bb += x[i + lag] * x[i + lag];
    }
    if (aa > 0 && bb > 0) best = Math.max(best, ab / Math.sqrt(aa * bb));
  }
  return best;
}

/** Energy-based, a frame at a time, with a floor that follows the line's noise. speech fires once per utterance. */
export class VoiceDetector {
  private floor = 0.002;
  private pending: number[] = [];
  private preroll: Float32Array[] = [];
  private frames: Float32Array[] = [];
  private active = false;
  private run = 0;
  private voiced = 0;
  private pitched = 0;
  private overVoice = false; // some of it came while G.A.R.T.H. was talking, so it could be an echo, which has a pitch too
  private previous?: Float32Array;
  private silent = 0;
  private announced = false;
  private sustainedNoted = false;
  private sustainedFrames: number;
  private endFrames: number;
  private maxFrames: number;
  private speechOnly: boolean;

  constructor(private on: { speech(): void; utterance(samples: Float32Array): void; sustained?(): void }, opts: VadOptions = {}) {
    this.sustainedFrames = opts.sustainedMs ? Math.round(opts.sustainedMs / FRAME_MS) : Infinity;
    this.endFrames = Math.round((opts.endMs ?? 700) / FRAME_MS);
    this.maxFrames = Math.round((opts.maxMs ?? 30_000) / FRAME_MS);
    this.speechOnly = opts.speechOnly ?? false;
  }

  /** No more audio is coming: what it holds ends here, and counts if it would have. */
  flush() {
    if (this.active) this.finish();
  }

  /** strict: G.A.R.T.H. is speaking, so it takes a louder voice to count. */
  feed(samples: Float32Array, strict = false) {
    for (const x of samples) {
      this.pending.push(x);
      if (this.pending.length === FRAME_SAMPLES) {
        this.frame(Float32Array.from(this.pending), strict);
        this.pending.length = 0;
      }
    }
  }

  private frame(f: Float32Array, strict: boolean) {
    let sum = 0;
    for (const x of f) sum += x * x;
    const rms = Math.sqrt(sum / f.length);
    const threshold = Math.max(MIN_LEVEL, this.floor * NOISE_MARGIN) * (strict ? STRICT_MARGIN : 1);
    const voice = rms >= threshold;
    // not while G.A.R.T.H. talks: its echo isn't the line's noise, and would raise the bar for the answer to its question
    if (!voice && !strict) this.floor = this.floor * 0.98 + rms * 0.02;
    if (voice && this.voiced < SPEECH_FRAMES) {
      if (pitchStrength(this.previous, f) >= PITCH) this.pitched++;
      if (strict) this.overVoice = true;
    }
    this.previous = f;
    if (!this.active) {
      this.preroll.push(f);
      this.run = voice ? this.run + 1 : 0;
      if (!voice) {
        this.pitched = 0;
        this.overVoice = false;
      }
      if (this.run >= START_FRAMES) {
        this.active = true;
        this.frames = this.preroll;
        this.preroll = [];
        this.voiced = this.run;
        this.silent = 0;
        this.announced = false;
        this.sustainedNoted = false;
      } else if (this.preroll.length > PREROLL_FRAMES) this.preroll.shift();
      return;
    }
    this.frames.push(f);
    if (voice) {
      this.voiced++;
      this.silent = 0;
      if (!this.announced && this.voiced >= SPEECH_FRAMES) {
        this.announced = true;
        this.on.speech();
      }
      if (!this.sustainedNoted && this.voiced >= this.sustainedFrames) {
        this.sustainedNoted = true;
        this.on.sustained?.();
      }
    } else this.silent++;
    if (this.silent >= this.endFrames || this.frames.length >= this.maxFrames) this.finish();
  }

  private finish() {
    const counted = this.voiced >= SPEECH_FRAMES || (!this.speechOnly && this.voiced >= SHORT_FRAMES && this.pitched >= PITCHED_FRAMES && !this.overVoice);
    const out = new Float32Array(this.frames.length * FRAME_SAMPLES);
    this.frames.forEach((f, i) => out.set(f, i * FRAME_SAMPLES));
    this.active = false;
    this.frames = [];
    this.run = 0;
    this.voiced = 0;
    this.pitched = 0;
    this.overVoice = false;
    if (counted) this.on.utterance(out);
  }
}

/**
 * Where the sound was in finished audio, by VoiceDetector's own levels, so what a measurement calls speech is what a live call
 * would. It judges level alone: a beep or hold music counts as well as a voice. For measuring; no call depends on it.
 */
export function speechSpans(samples: Float32Array, endMs = 700): Array<{ startMs: number; endMs: number; voicedMs: number }> {
  const spans: Array<{ startMs: number; endMs: number; voicedMs: number }> = [];
  const endFrames = Math.round(endMs / FRAME_MS);
  let floor = 0.002, run = 0, voiced = 0, silent = 0, start = -1, last = 0;
  const close = () => {
    if (voiced >= SPEECH_FRAMES) spans.push({ startMs: start * FRAME_MS, endMs: (last + 1) * FRAME_MS, voicedMs: voiced * FRAME_MS });
    start = -1;
    run = voiced = silent = 0;
  };
  for (let i = 0; (i + 1) * FRAME_SAMPLES <= samples.length; i++) {
    let sum = 0;
    for (let j = i * FRAME_SAMPLES; j < (i + 1) * FRAME_SAMPLES; j++) sum += samples[j] * samples[j];
    const rms = Math.sqrt(sum / FRAME_SAMPLES);
    const voice = rms >= Math.max(MIN_LEVEL, floor * NOISE_MARGIN);
    if (!voice) floor = floor * 0.98 + rms * 0.02;
    if (start < 0) {
      run = voice ? run + 1 : 0;
      if (run >= START_FRAMES) {
        start = i - run + 1;
        voiced = run;
        last = i;
      }
      continue;
    }
    if (voice) {
      voiced++;
      silent = 0;
      last = i;
    } else if (++silent >= endFrames) close();
  }
  if (start >= 0) close();
  return spans;
}

// ── a spoken yes ──

const YES = /^\W*(?:(?:ok|okay|alright|right)\W+)?(?:yes|yeah|yep|yup|correct|confirm(?:ed)?|send it|send that|go ahead|do it|place it|call them|please do)\b/i;
const NOT_YES = /\?|\b(?:no|nope|not|don't|dont|never|wait|stop|cancel|hold on|change|but)\b/i;

/**
 * Whether what was heard is plainly a yes to the question just read back. Speech recognition can get this wrong, so anything
 * less than a plain yes counts as no: "did you send it" isn't one, nor is "yes, but change the time". G.A.R.T.H. then asks again.
 */
export const spokenYes = (heard: string) => YES.test(heard) && !NOT_YES.test(heard);

// ── a reply, sentence by sentence ──

/** Text the voice shouldn't read out as symbols. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/[*_`#>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const MIN_SENTENCE = 16; // "G.A.R.T.H." and "e.g." aren't sentences

/** Takes streamed text; hands back what's ready to speak, in pieces Kokoro won't truncate (speech-chunks.ts). */
export class SentenceSplitter {
  private buffer = "";

  push(delta: string): string[] {
    this.buffer += delta;
    const out: string[] = [];
    const end = /[.!?…]["')\]]*\s+|\n+/g;
    let from = 0;
    for (let m = end.exec(this.buffer); m; m = end.exec(this.buffer)) {
      const stop = m.index + m[0].length;
      if (stop - from < MIN_SENTENCE) continue;
      out.push(...this.pieces(this.buffer.slice(from, stop)));
      from = stop;
    }
    this.buffer = this.buffer.slice(from);
    return out;
  }

  flush(): string[] {
    const rest = this.buffer;
    this.buffer = "";
    return this.pieces(rest);
  }

  private pieces = (text: string) => speechChunks(speakable(text));
}
