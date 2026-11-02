/**
 * The operator's voice in: the mic is recorded here and transcribed on Headquarters by a local speech model
 * (Parakeet, /api/stt), and the text goes to G.A.R.T.H. like anything typed. Recording ends on its own after
 * a pause once the operator has started talking, or when stop() is called. Starting to talk silences G.A.R.T.H.
 *
 * Browsers only give pages the mic in a secure context: localhost, or HTTPS when reached from another device.
 */
import { newMessageId } from "./outbox";
import { tts } from "./tts";

export type MicState = "off" | "idle" | "listening" | "transcribing";

const RATE = 16_000; // what the model expects
const CHUNK = 2048; // samples per message from the audio thread (~40 ms)
const SPEECH_RMS = 0.012; // louder than this is speech (with the browser's noise suppression on)
const END_PAUSE_MS = 1300; // this much quiet after speech ends the utterance
const NO_SPEECH_MS = 10_000; // give up if nothing is said
const MAX_MS = 110_000; // HQ accepts two minutes
const STT_TIMEOUT_MS = 60_000; // a request that hangs must not hold the mic in "transcribing" for good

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
const failedListeners = new Set<(list: Recording[]) => void>();

/** An utterance waiting on transcription. Its id becomes the message's id, so retrying it twice can't send it twice. */
export interface Recording {
  id: string;
  pcm: Float32Array<ArrayBuffer>; // 16 kHz
  channelId?: string; // the channel it was meant for
  at: number;
}
/** What was heard, for the caller to queue before calling stt.discard(id). */
export interface Heard {
  id: string;
  text: string;
  channelId?: string;
}

let failed: Recording[] = [];
function setFailed(list: Recording[]) {
  failed = list;
  for (const l of failedListeners) l(list);
}

/**
 * Recordings live in IndexedDB until they've been transcribed. Memory alone isn't enough: when HQ restarts, Vite's
 * client reloads the page as soon as HQ is back, and a 401 leaves for /login. Without IndexedDB they last as long as the page.
 */
let dbOpen: Promise<IDBDatabase> | null = null;
function recordingsDb() {
  return (dbOpen ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("garth-recordings", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("recordings", { keyPath: "id" });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  }));
}
/** Resolves once the change has been committed. */
async function recordings<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await recordingsDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("recordings", mode);
    const request = fn(tx.objectStore("recordings"));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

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
  // anything an earlier page recorded and never got transcribed
  recordings<Recording[]>("readonly", (s) => s.getAll())
    .then((list) => list.length && setFailed([...list.filter((r) => !failed.some((f) => f.id === r.id)), ...failed]))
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

async function transcribe(pcm: Float32Array<ArrayBuffer>) {
  const r = await fetch("/api/stt", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: pcm, signal: AbortSignal.timeout(STT_TIMEOUT_MS) });
  const out = (await r.json()) as { text?: string; error?: string };
  if (!r.ok) throw new Error(out.error ?? `stt ${r.status}`);
  return out.text ?? "";
}

/** The recording's text; if there were no words, the recording is dropped and the answer is null. */
async function heard(rec: Recording): Promise<Heard | null> {
  const text = (await transcribe(rec.pcm)).trim();
  if (!text) return discard(rec.id), null;
  return { id: rec.id, text, ...(rec.channelId ? { channelId: rec.channelId } : {}) };
}

/** Forget a recording: the operator's Discard, or its text is safely queued. */
function discard(id: string) {
  if (failed.some((r) => r.id === id)) setFailed(failed.filter((r) => r.id !== id));
  recordings("readwrite", (s) => s.delete(id)).catch(() => {});
}

/** Transcribe a kept recording again. Throws if it fails again, and the recording stays. */
async function retry(id: string): Promise<Heard | null> {
  const rec = failed.find((r) => r.id === id);
  if (!rec || state === "listening" || state === "transcribing") return null;
  const before = state;
  setState("transcribing");
  try {
    return await heard(rec);
  } finally {
    setState(before);
  }
}

/**
 * Record one utterance and return what was said, or null if nothing was or it was cancelled. A failed
 * transcription keeps the recording (stt.failed) and also answers null; only a mic problem throws.
 */
async function listen(channelId?: string): Promise<Heard | null> {
  if (state !== "idle") return null;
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
  if (ctx.state === "suspended") ctx.resume().catch(() => {}); // opened by a follow-up, not a tap
  const url =URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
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
  if (!keep || voiced < 3) return setState("idle"), null;

  setState("transcribing");
  try {
    const pcm = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    chunks.reduce((at, c) => (pcm.set(c, at), at + c.length), 0);
    const rec: Recording = { id: newMessageId(), pcm: await to16k(pcm, rate), ...(channelId ? { channelId } : {}), at: Date.now() };
    await recordings("readwrite", (s) => s.put(rec)).catch(() => {}); // before the post, which a restart or a 401 can outrun
    try {
      return await heard(rec);
    } catch {
      setFailed([...failed, rec]);
      return null;
    }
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
  /** Recordings whose transcription failed, oldest first: retry or discard them. */
  get failed() {
    return failed;
  },
  retry,
  discard,
  onFailed(l: (list: Recording[]) => void) {
    failedListeners.add(l);
    return () => void failedListeners.delete(l);
  },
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
