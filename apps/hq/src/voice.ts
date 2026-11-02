import { Worker } from "node:worker_threads";
import { speakName } from "@hq/protocol";
import { speechChunks } from "./speech-chunks.js";

/**
 * G.A.R.T.H.'s voice: Kokoro-82M, an open-weight neural TTS model, running locally on the HQ machine
 * (no API key, nothing leaves the machine). Loaded once in the background at boot; requests are
 * synthesised one at a time in arrival order, which keeps sentences in order for the browser.
 * It runs on a worker thread (bin/voice-worker.mjs), because inference would otherwise block the event loop.
 *
 * GARTH_TTS=browser disables it (the UI falls back to the browser's built-in voice).
 */
const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
// On Apple Silicon CPU, fp32 is faster than the quantised variants (measured: 1.9x vs 1.2x realtime).
const DTYPE = (process.env.GARTH_VOICE_DTYPE ?? "fp32") as "fp32" | "fp16" | "q8" | "q4" | "q4f16";

export const voiceConfig = {
  enabled: process.env.GARTH_TTS !== "browser",
  voice: process.env.GARTH_VOICE ?? "am_michael",
  speed: Number(process.env.GARTH_VOICE_SPEED ?? 1.05),
};

type Voices = Record<string, { name: string; language: string; gender: string; overallGrade: string }>;
type Job = { resolve(wav: ArrayBuffer): void; reject(e: Error): void };

let worker: Worker | null = null;
let model: Promise<Voices> | null = null;
let state: "off" | "loading" | "ready" | "error" = voiceConfig.enabled ? "off" : "off";
let lastError = "";
let queue: Promise<unknown> = Promise.resolve();
let nextJob = 0;
const jobs = new Map<number, Job>();

/** Starts the worker once. If it dies, whatever it was doing fails, and the next request starts another. */
export function loadVoice(): Promise<Voices> {
  if (!voiceConfig.enabled) return Promise.reject(new Error("neural voice disabled (GARTH_TTS=browser)"));
  if (!model) {
    state = "loading";
    const t = Date.now();
    model = new Promise<Voices>((resolve, reject) => {
      const w = new Worker(new URL("../bin/voice-worker.mjs", import.meta.url), { workerData: { model: MODEL, dtype: DTYPE }, execArgv: [] });
      worker = w;
      w.on("message", (m: { ready?: boolean; voices?: Voices; id?: number; wav?: ArrayBuffer; error?: string }) => {
        if (m.ready) {
          state = "ready";
          console.log(`[voice] Kokoro ready in ${Date.now() - t}ms (voice ${voiceConfig.voice})`);
          w.unref(); // only while it's doing something does it keep a process alive
          return resolve(m.voices!);
        }
        const job = jobs.get(m.id!);
        jobs.delete(m.id!);
        if (!jobs.size) w.unref();
        if (m.error !== undefined) job?.reject(new Error(m.error));
        else job?.resolve(m.wav!);
      });
      const gone = (e: Error) => {
        if (worker !== w) return;
        worker = null;
        model = null;
        state = "error";
        lastError = e.message;
        console.error("[voice] could not load Kokoro:", lastError);
        reject(e);
        for (const job of jobs.values()) job.reject(e);
        jobs.clear();
      };
      w.on("error", gone);
      w.on("exit", (code) => gone(new Error(`the voice worker exited (${code})`)));
    });
  }
  return model;
}

function generate(chunks: string[], voice: string): Promise<ArrayBuffer> {
  const w = worker;
  if (!w) return Promise.reject(new Error("the voice worker has stopped"));
  return new Promise((resolve, reject) => {
    const id = ++nextJob;
    jobs.set(id, { resolve, reject });
    w.ref();
    w.postMessage({ id, chunks, voice, speed: voiceConfig.speed });
  });
}

export function voiceStatus() {
  return { engine: voiceConfig.enabled ? "kokoro" : "browser", state, voice: voiceConfig.voice, error: lastError || undefined };
}

/** Synthesise text of any length to one WAV file, in pieces short enough that Kokoro doesn't truncate them (speech-chunks.ts). */
export async function synthesize(text: string, voice = voiceConfig.voice): Promise<ArrayBuffer> {
  await loadVoice();
  const chunks = speechChunks(speakName(text));
  const job = queue.then(() => generate(chunks, voice));
  queue = job.catch(() => {});
  return job;
}

/** Voices the model offers, best first, so G.A.R.T.H. can describe the options. */
export async function listVoices() {
  const voices = await loadVoice();
  const order = ["A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D+", "D", "D-", "F+", "F"];
  return Object.entries(voices)
    .map(([id, v]) => ({ id, name: v.name, accent: v.language === "en-gb" ? "British" : "American", gender: v.gender, grade: v.overallGrade }))
    .sort((a, b) => order.indexOf(a.grade) - order.indexOf(b.grade));
}

/** Change the voice and/or speed live; the next sentence spoken uses it. */
export async function setVoice(change: { voice?: string; speed?: number }) {
  if (change.voice) {
    const voices = await loadVoice();
    if (!(change.voice in voices)) throw new Error(`unknown voice "${change.voice}"; call list_voices for the options`);
    voiceConfig.voice = change.voice;
  }
  if (change.speed !== undefined) {
    if (!(change.speed >= 0.5 && change.speed <= 2)) throw new Error("speed must be between 0.5 and 2");
    voiceConfig.speed = change.speed;
  }
  return { voice: voiceConfig.voice, speed: voiceConfig.speed };
}
