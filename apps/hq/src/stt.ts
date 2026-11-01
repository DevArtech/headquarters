import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

/**
 * G.A.R.T.H.'s ears: NVIDIA Parakeet TDT 0.6B, an open-weight speech recognition model (punctuated, cased text),
 * running locally on the HQ machine through sherpa-onnx (no API key, nothing leaves the machine). The int8 model
 * (~660 MB) downloads once into data/models on first start and loads in about a second; on Apple Silicon CPU a
 * few seconds of speech transcribes in ~200 ms.
 *
 * GARTH_STT=off disables it (the UI hides the mic). GARTH_STT_MODEL=v3 uses the multilingual model (25 European
 * languages, detected automatically) instead of the English one.
 */
const MODELS = {
  v2: "csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8",
  v3: "csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
} as const;
const FILES = ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"];
const SAMPLE_RATE = 16_000;
const modelsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../data/models");

export const sttConfig = {
  enabled: process.env.GARTH_STT !== "off",
  model: (process.env.GARTH_STT_MODEL === "v3" ? "v3" : "v2") as keyof typeof MODELS,
  // 4 threads was fastest on an M4 (8 was slower)
  threads: Number(process.env.GARTH_STT_THREADS ?? 4),
};

// sherpa-onnx-node ships no type declarations: just the parts used here
interface Recognizer {
  createStream(): { acceptWaveform(w: { sampleRate: number; samples: Float32Array }): void };
  decodeAsync(stream: ReturnType<Recognizer["createStream"]>): Promise<{ text: string }>;
}

let model: Promise<Recognizer> | null = null;
let state: "off" | "downloading" | "loading" | "ready" | "error" = "off";
let lastError = "";
let queue: Promise<unknown> = Promise.resolve();

/** Fetch any model files not already on disk (written to .part first, so an interrupted download is retried). */
async function download(repo: string, dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of FILES) {
    const dest = path.join(dir, f);
    if (fs.existsSync(dest)) continue;
    state = "downloading";
    console.log(`[stt] downloading ${repo}/${f}`);
    const res = await fetch(`https://huggingface.co/${repo}/resolve/main/${f}`);
    if (!res.ok || !res.body) throw new Error(`download ${f}: HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(dest + ".part"));
    fs.renameSync(dest + ".part", dest);
  }
}

export function loadStt(): Promise<Recognizer> {
  if (!sttConfig.enabled) return Promise.reject(new Error("speech recognition disabled (GARTH_STT=off)"));
  if (!model) {
    const repo = MODELS[sttConfig.model];
    const dir = path.join(modelsDir, repo.split("/")[1]);
    const t = Date.now();
    model = download(repo, dir)
      .then(() => {
        state = "loading";
        const { OfflineRecognizer } = createRequire(import.meta.url)("sherpa-onnx-node");
        const file = (f: string) => path.join(dir, f);
        return new OfflineRecognizer({
          featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
          modelConfig: {
            transducer: { encoder: file(FILES[0]), decoder: file(FILES[1]), joiner: file(FILES[2]) },
            tokens: file(FILES[3]),
            modelType: "nemo_transducer",
            numThreads: sttConfig.threads,
            provider: "cpu",
            debug: 0,
          },
          decodingMethod: "greedy_search",
        }) as Recognizer;
      })
      .then(
        (r) => {
          state = "ready";
          console.log(`[stt] Parakeet ${sttConfig.model} ready in ${Date.now() - t}ms`);
          return r;
        },
        (e) => {
          state = "error";
          lastError = (e as Error).message;
          model = null;
          console.error("[stt] could not load Parakeet:", lastError);
          throw e;
        },
      );
  }
  return model;
}

export function sttStatus() {
  return { engine: sttConfig.enabled ? "parakeet" : "off", model: sttConfig.model, state, sampleRate: SAMPLE_RATE, error: lastError || undefined };
}

/** Transcribe 16 kHz mono PCM. Requests run one at a time, in arrival order. */
export async function transcribe(samples: Float32Array): Promise<string> {
  const rec = await loadStt();
  const job = queue.then(() => {
    const stream = rec.createStream();
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
    return rec.decodeAsync(stream);
  });
  queue = job.catch(() => {});
  return (await job).text.trim();
}
