// The real pinned search models (src/experts/models.ts) on a made-up corpus: index time and query latency.
// Opt-in and heavy (a model load and real embedding on the CPU), so run it outside HQ's service:
//   XDG_RUNTIME_DIR=/run/user/1000 systemd-run --user --unit hqexp-experts-modeltest --working-directory=$PWD \
//     nice -n 5 env HQ_EXPERTS_REAL_MODELS=1 node --import tsx --test test/experts-models.test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { models, modelsPresent } from "../src/experts/models.ts";
import { indexExpert, search } from "../src/experts/search.ts";
import { makeCorpus, makeExpert } from "./experts-fixture.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir();
after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.HQ_EXPERTS_DIR = dir;
process.env.HQ_EXPERTS_MODELS_DIR ||= path.join(os.homedir(), ".local/share/hq-experts/.models");
const skip = process.env.HQ_EXPERTS_REAL_MODELS !== "1" ? "opt-in: HQ_EXPERTS_REAL_MODELS=1" : !modelsPresent() ? "the models aren't fetched" : false;

before(() => {
  makeExpert(dir);
  makeCorpus(dir, "timing", 20, 40);
});

test("real models: a question phrased unlike the text finds the passage, and the rerank reorders", { skip }, async (t) => {
  const s = await indexExpert("robo");
  t.diagnostic(`robo: ${s.chunks} chunks in ${s.ms} ms (includes the model load)`);
  const r = await search("robo", "How far can the second joint rotate?");
  t.diagnostic(`top: ${r.hits.slice(0, 3).map((h) => `${h.kind} ${h.ref}${h.anchor ? "#" + h.anchor : ""} (${h.rerank?.toFixed(2)})`).join(", ")}; ${JSON.stringify(r.ms)}`);
  assert.ok(["arm-manual", "joint-limits"].includes(r.hits[0].ref), `top hit ${r.hits[0].ref}`);
  const plain = await search("robo", "How far can the second joint rotate?", { rerank: false, k: 50 });
  const re = await search("robo", "How far can the second joint rotate?", { k: 50 });
  assert.equal(plain.hits.length, re.hits.length);
  assert.notDeepEqual(re.hits.map((h) => h.ref + h.anchor + h.header), plain.hits.map((h) => h.ref + h.anchor + h.header), "the rerank changes the order");
  assert.ok(models().id.startsWith("Xenova/bge-small-en-v1.5@"));
});

test("real models: index time and query latency on a made-up corpus", { skip }, async (t) => {
  const s = await indexExpert("timing");
  const times: number[] = [];
  let last;
  for (const q of ["kalman filter odometry", "how much torque does the gripper need", "joint limit", "estimating pose with lidar", "friction and damping"]) {
    last = await search("timing", q);
    times.push(last.ms.total);
  }
  t.diagnostic(`index: ${s.added} docs, ${s.chunks} chunks in ${s.ms} ms (${((s.chunks / s.ms) * 1000).toFixed(1)} chunks/s); query ms: ${times.join(", ")}; last breakdown ${JSON.stringify(last!.ms)}`);
  assert.ok(Math.max(...times) < 30_000);
});
