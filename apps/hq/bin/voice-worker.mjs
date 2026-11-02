/**
 * Kokoro, on its own thread (src/voice.ts). onnxruntime-node runs inference synchronously, so on HQ's main thread every
 * sentence froze the event loop for as long as it took to synthesize, around 1.8 s for a long one: a live call's audio
 * pacing, what the operator was saying and every other request all waited. Plain .mjs so it needs no TypeScript loader.
 */
import { parentPort, workerData } from "node:worker_threads";
import { KokoroTTS } from "kokoro-js";

const tts = await KokoroTTS.from_pretrained(workerData.model, { dtype: workerData.dtype, device: "cpu" });

parentPort.on("message", async ({ id, chunks, voice, speed }) => {
  try {
    const clips = [];
    for (const chunk of chunks) clips.push(await tts.generate(chunk, { voice, speed }));
    let clip = clips[0];
    if (clips.length > 1) {
      const joined = new Float32Array(clips.reduce((n, c) => n + c.audio.length, 0));
      let at = 0;
      for (const c of clips) joined.set(c.audio, at), (at += c.audio.length);
      clip = new clip.constructor(joined, clip.sampling_rate);
    }
    const wav = clip.toWav();
    parentPort.postMessage({ id, wav }, [wav]);
  } catch (e) {
    parentPort.postMessage({ id, error: e?.message ?? String(e) });
  }
});

const voices = Object.fromEntries(Object.entries(tts.voices).map(([id, { name, language, gender, overallGrade }]) => [id, { name, language, gender, overallGrade }]));
parentPort.postMessage({ ready: true, voices });
