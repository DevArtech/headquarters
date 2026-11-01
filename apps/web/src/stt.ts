/**
 * The operator's voice in: the mic is recorded here and transcribed on Headquarters by a local speech model
 * (Parakeet, /api/stt), and the text goes to G.A.R.T.H. like anything typed. Recording ends on its own after
 * a pause once the operator has started talking, or when stop() is called. Starting to talk silences G.A.R.T.H.
 *
 * Browsers only give pages the mic in a secure context: localhost, or HTTPS when reached from another device.
 */
import { tts } from "./tts";

export type MicState = "off" | "idle" | "listening" | "transcribing";

const RATE = 16_000; // what the model expects
const CHUNK = 2048; // samples per message from the audio thread (~40 ms)
const SPEECH_RMS = 0.012; // louder than this is speech (with the browser's noise suppression on)
const END_PAUSE_MS = 1300; // this much quiet after speech ends the utterance
const NO_SPEECH_MS = 10_000; // give up if nothing is said
const MAX_MS = 110_000; // HQ accepts two minutes

const WORKLET = `registerProcessor("garth-mic", class extends AudioWorkletProcessor {
  buf = new Float32Array(${CHUNK}); n = 0;
  process(inputs) {
    const ch = inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice()); this.n = 0; }
    }
    return true;
  }
});`;

let server: "unknown" | "on" | "off" = "unknown";
let state: MicState = "off";
let session: { finish: (keep: boolean) => void } | null = null;
const stateListeners = new Set<(s: MicState) => void>();
const levelListeners = new Set<(level: number) => void>();

function setState(s: MicState) {
  state = s;
  for (const l of stateListeners) l(s);
}
const supported = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

if (typeof window !== "undefined") {
  fetch("/api/stt")
    .then((r) => r.json())
    .then((s: { engine: string }) => {
      server = s.engine === "off" ? "off" : "on";
      if (server === "on") setState("idle");
    })
    .catch(() => {});
}

/** Resample to 16 kHz with the browser's own resampler. */
async function to16k(pcm: Float32Array<ArrayBuffer>, rate: number) {
  if (rate === RATE) return pcm;
  const off = new OfflineAudioContext(1, Math.ceil((pcm.length * RATE) / rate), RATE);
  const buf = off.createBuffer(1, pcm.length, rate);
  buf.copyToChannel(pcm, 0);
  const src = off.createBufferSource();
  src.buffer = buf;
  src.connect(off.destination);
  src.start();
  return (await off.startRendering()).getChannelData(0).slice();
}

/** Record one utterance and return its text ("" if nothing was said or it was cancelled). */
async function listen(): Promise<string> {
  if (state !== "idle") return "";
  tts.stop();
  setState("listening");
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    setState("idle");
    throw new Error(`No microphone: ${(e as Error).message}`);
  }
  const ctx = new AudioContext();
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
  await ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
  const tap = new AudioWorkletNode(ctx, "garth-mic");
  const mute = ctx.createGain();
  mute.gain.value = 0;
  ctx.createMediaStreamSource(stream).connect(tap).connect(mute).connect(ctx.destination);

  const chunks: Float32Array[] = [];
  const begun = performance.now();
  let voiced = 0; // chunks above the speech threshold
  let lastVoice = 0;
  const keep = await new Promise<boolean>((resolve) => {
    session = { finish: resolve };
    tap.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      chunks.push(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      for (const l of levelListeners) l(Math.min(1, rms * 12));
      const now = performance.now();
      if (rms > SPEECH_RMS) (voiced++, (lastVoice = now));
      const heard = voiced >= 3;
      if (heard && now - lastVoice > END_PAUSE_MS) resolve(true);
      else if (!heard && now - begun > NO_SPEECH_MS) resolve(false);
      else if (now - begun > MAX_MS) resolve(true);
    };
  });
  session = null;
  tap.port.onmessage = null;
  for (const t of stream.getTracks()) t.stop();
  for (const l of levelListeners) l(0);
  const rate = ctx.sampleRate;
  ctx.close().catch(() => {});
  if (!keep || voiced < 3) return setState("idle"), "";

  setState("transcribing");
  try {
    const pcm = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    chunks.reduce((at, c) => (pcm.set(c, at), at + c.length), 0);
    const r = await fetch("/api/stt", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: await to16k(pcm, rate) });
    const out = (await r.json()) as { text?: string; error?: string };
    if (!r.ok) throw new Error(out.error ?? `stt ${r.status}`);
    return out.text ?? "";
  } finally {
    setState("idle");
  }
}

export const stt = {
  /** HQ has a speech model; supported says whether this page may use the mic. */
  get available() {
    return server === "on";
  },
  supported,
  get state() {
    return state;
  },
  listen,
  /** End the utterance now and transcribe what was said. */
  stop: () => session?.finish(true),
  /** Drop the utterance. */
  cancel: () => session?.finish(false),
  onState(l: (s: MicState) => void) {
    stateListeners.add(l);
    return () => void stateListeners.delete(l);
  },
  /** Mic loudness 0–1 while listening, about 25 times a second. */
  onLevel(l: (level: number) => void) {
    levelListeners.add(l);
    return () => void levelListeners.delete(l);
  },
};
