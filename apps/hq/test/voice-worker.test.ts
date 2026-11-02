// Kokoro on its worker thread, with the real model and on this machine only: nothing here downloads, and without the
// cached model (CI, a fresh checkout) it's skipped. The rest of the suite runs with GARTH_TTS=browser and never starts it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { repoRoot } from "./helpers.ts";

const cached = () => {
  const pnpm = path.join(repoRoot, "node_modules/.pnpm");
  return fs.readdirSync(pnpm).some((d) => d.startsWith("@huggingface+transformers@") && fs.existsSync(path.join(pnpm, d, "node_modules/@huggingface/transformers/.cache/onnx-community/Kokoro-82M-v1.0-ONNX/onnx/model.onnx")));
};

test("synthesis doesn't hold up the event loop, and comes back as the WAV the callers read", { skip: cached() ? false : "the Kokoro model isn't cached here" }, async () => {
  const { listVoices, loadVoice, setVoice, synthesize } = await import("../src/voice.ts");
  const { readWav } = await import("../src/twilio.ts");
  await loadVoice();

  let last = performance.now();
  let worst = 0;
  const lag = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 5);
  const long = "The message to Ava says you will be there at six o'clock tonight, and that you are bringing the documents.";
  const started = performance.now();
  const first = synthesize(long);
  const second = synthesize("Shall I send it now?"); // one at a time, in order
  const [a, b] = await Promise.all([first, second]);
  const took = performance.now() - started;
  clearInterval(lag);
  console.log(`two sentences in ${Math.round(took)} ms; worst event loop gap ${Math.round(worst)} ms`);

  const clip = readWav(a), short = readWav(b);
  assert.equal(clip.rate, 24000);
  assert.ok(clip.samples.length > short.samples.length, "each its own, in order");
  assert.ok(clip.samples.some((x) => Math.abs(x) > 0.05), "with something in it");
  assert.ok(worst < 250, `the event loop stalled for ${Math.round(worst)} ms`);

  // text past one chunk comes back joined
  const joined = readWav(await synthesize(`${long} ${long} ${long}`));
  assert.ok(joined.samples.length > clip.samples.length * 2);

  const voices = await listVoices();
  assert.ok(voices.some((v) => v.id === "am_michael" && v.accent === "American"));
  await assert.rejects(setVoice({ voice: "nobody" }), /unknown voice/);
});
