import { fork, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expertsDir } from "./store.js";

/**
 * The two pinned CPU models behind Expert search (apps/hq/experts-models.json): an embedding model for the vector
 * half of hybrid search, and a cross-encoder that reranks the fused top 50. Both run through @huggingface/transformers
 * (onnxruntime-node) on the CPU, so the GPU stays free. Files are fetched once at the pinned revision, checked by
 * sha256, and loaded only from disk. They load on first use and are let go after ten idle minutes.
 *
 * HQ_EXPERTS_MODELS=fake swaps in tiny deterministic stand-ins (tests, and machines without the files).
 */

export interface Models {
  /** What the vectors in a search.db were made with: a change means rebuilding them. */
  id: string;
  embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]>;
  /** One relevance score per document, higher is better. */
  rerank(query: string, docs: string[]): Promise<number[]>;
}

interface Pin {
  repo: string;
  revision: string;
  dtype: string;
  files: Record<string, { size: number; sha256: string }>;
  pooling?: "cls" | "mean";
  queryPrefix?: string;
  dims?: number;
}
const here = path.dirname(fileURLToPath(import.meta.url));
export const PINS = JSON.parse(fs.readFileSync(path.resolve(here, "../../experts-models.json"), "utf8")) as { embedding: Pin; reranker: Pin };

export const modelsDir = () => process.env.HQ_EXPERTS_MODELS_DIR?.trim() || path.join(expertsDir(), ".models");

const sha256File = (p: string) =>
  new Promise<string>((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(p).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });

/** A file checked once is remembered by size and mtime, so a 280 MB model isn't hashed on every load. */
const markerOf = (p: string) => `${p}.verified`;
function verifiedBefore(p: string, sha: string) {
  try {
    const st = fs.statSync(p);
    return fs.readFileSync(markerOf(p), "utf8") === `${sha} ${st.size} ${st.mtimeMs}`;
  } catch {
    return false;
  }
}
function markVerified(p: string, sha: string) {
  const st = fs.statSync(p);
  fs.writeFileSync(markerOf(p), `${sha} ${st.size} ${st.mtimeMs}`);
}

/** Whether every pinned file is on disk and verified. */
export function modelsPresent(): boolean {
  return [PINS.embedding, PINS.reranker].every((pin) => Object.entries(pin.files).every(([f, { sha256 }]) => verifiedBefore(path.join(modelsDir(), pin.repo, f), sha256)));
}

/** Fetch every pinned file that isn't already here and verified. Heavy: run it outside HQ (index-cli.ts --fetch-models). */
export async function fetchModels(log: (s: string) => void = console.log) {
  for (const pin of [PINS.embedding, PINS.reranker]) {
    for (const [file, { size, sha256 }] of Object.entries(pin.files)) {
      const dest = path.join(modelsDir(), pin.repo, file);
      if (verifiedBefore(dest, sha256)) continue;
      if (fs.existsSync(dest) && (await sha256File(dest)) === sha256) {
        markVerified(dest, sha256);
        continue;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const url = `https://huggingface.co/${pin.repo}/resolve/${pin.revision}/${file}`;
      log(`fetching ${pin.repo} ${file} (${(size / 1e6).toFixed(1)} MB)`);
      const res = await fetch(url);
      if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
      const tmp = `${dest}.part`;
      const out = fs.createWriteStream(tmp);
      const h = crypto.createHash("sha256");
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        h.update(chunk);
        if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
      }
      await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
      const got = h.digest("hex");
      if (got !== sha256) {
        fs.rmSync(tmp, { force: true });
        throw new Error(`${pin.repo}/${file}: sha256 ${got} is not the pinned ${sha256}`);
      }
      fs.renameSync(tmp, dest);
      markVerified(dest, sha256);
    }
  }
}

// ── the real models ──────────────────────────────────────────────────────────────────────────────

const IDLE_MS = 10 * 60_000;
type Loaded = { embed: any; tokenizer: any; reranker: any; timer?: NodeJS.Timeout };
let loading: Promise<Loaded> | undefined;

async function load(): Promise<Loaded> {
  if (!modelsPresent()) throw new Error("the Expert search models aren't fetched yet: run `pnpm --filter @hq/hq expert-index --fetch-models` (a heavy job: in its own systemd-run unit)");
  const t = await import("@huggingface/transformers");
  // local files only, for these loads; the voice (kokoro-js) keeps its own cache and remote fallback
  t.env.localModelPath = modelsDir() + path.sep;
  t.env.allowLocalModels = true;
  const opts = { local_files_only: true, dtype: PINS.embedding.dtype as "q8", device: "cpu" as const };
  const embed = await t.pipeline("feature-extraction", PINS.embedding.repo, opts);
  const tokenizer = await t.AutoTokenizer.from_pretrained(PINS.reranker.repo, { local_files_only: true });
  const reranker = await t.AutoModelForSequenceClassification.from_pretrained(PINS.reranker.repo, { ...opts, dtype: PINS.reranker.dtype as "q8" });
  return { embed, tokenizer, reranker };
}

async function loaded(): Promise<Loaded> {
  loading ??= load().catch((e) => {
    loading = undefined;
    throw e;
  });
  const m = await loading;
  clearTimeout(m.timer);
  m.timer = setTimeout(() => {
    loading = undefined;
    void m.embed.dispose?.();
    void m.reranker.dispose?.();
  }, IDLE_MS);
  m.timer.unref();
  return m;
}

const BATCH = 16;
const RERANK_BATCH = 8;

/** The real models, run in THIS process. HQ itself never calls these directly: see `real` below. */
export const realInProcess: Models = {
  id: `${PINS.embedding.repo}@${PINS.embedding.revision}`,
  async embed(texts, kind) {
    const m = await loaded();
    const prefix = kind === "query" ? (PINS.embedding.queryPrefix ?? "") : "";
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const t = await m.embed(texts.slice(i, i + BATCH).map((x) => prefix + x), { pooling: PINS.embedding.pooling ?? "cls", normalize: true });
      const [n, d] = t.dims as [number, number];
      const data = t.data as Float32Array;
      for (let r = 0; r < n; r++) out.push(Float32Array.from(data.subarray(r * d, (r + 1) * d)));
    }
    return out;
  },
  async rerank(query, docs) {
    const m = await loaded();
    const scores: number[] = [];
    for (let i = 0; i < docs.length; i += RERANK_BATCH) {
      const part = docs.slice(i, i + RERANK_BATCH);
      const inputs = m.tokenizer(new Array(part.length).fill(query), { text_pair: part, padding: true, truncation: true, max_length: 512 });
      const { logits } = await m.reranker(inputs);
      scores.push(...Array.from(logits.data as Float32Array).slice(0, part.length));
    }
    return scores;
  },
};

// ── the real models, out of process ──────────────────────────────────────────────────────────────
//
// onnxruntime-node can abort the whole Node process (SIGABRT: "Cannot create a handle without a HandleScope") when two
// inference sessions run at once in one process, e.g. Expert search and the kokoro voice. That took HQ down in a loop on
// 2026-11-19. So the Expert models run in a child process of their own: a native crash there kills only the child, the
// call fails with an error, and the next call starts a fresh child. HQ_EXPERTS_IN_PROCESS=1 keeps the old behaviour.


type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };
let child: ChildProcess | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();
let idleTimer: NodeJS.Timeout | undefined;

function startChild(): ChildProcess {
  const c = fork(path.join(here, "models-child.ts"), [], {
    execArgv: process.execArgv,
    env: { ...process.env, HQ_EXPERTS_IS_CHILD: "1" },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  c.on("message", (m: { id: number; ok: boolean; result?: unknown; error?: string }) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.result);
    else p.reject(new Error(m.error ?? "Expert model error"));
  });
  c.on("exit", (code, signal) => {
    if (child === c) child = undefined;
    for (const [id, p] of pending) { pending.delete(id); p.reject(new Error(`the Expert model process stopped (${signal ?? code}); try again`)); }
  });
  idle(c); // HQ never waits on an idle child; a pending call holds it (see callChild), so a CLI waits for its answer
  return c;
}

/** Let the process exit while the child has nothing to do; hold it open while a call is pending. */
function idle(c: ChildProcess) {
  c.unref();
  (c.channel as { unref?: () => void } | undefined)?.unref?.();
}
function busy(c: ChildProcess) {
  c.ref();
  (c.channel as { ref?: () => void } | undefined)?.ref?.();
}

function callChild<T>(op: "embed" | "rerank", args: Record<string, unknown>): Promise<T> {
  child ??= startChild();
  const c = child;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (child === c && !pending.size) { child = undefined; c.kill(); } }, IDLE_MS);
  idleTimer.unref();
  const id = nextId++;
  busy(c);
  const settle = () => { if (!pending.size && child === c) idle(c); };
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: (v) => { resolve(v); settle(); }, reject: (e) => { reject(e); settle(); } });
    c.send({ id, op, ...args }, (err) => { if (err) { pending.delete(id); reject(err); settle(); } });
  });
}

const outOfProcess: Models = {
  id: realInProcess.id,
  async embed(texts, kind) {
    const rows = await callChild<number[][]>("embed", { texts, kind });
    return rows.map((r) => Float32Array.from(r));
  },
  async rerank(query, docs) {
    return callChild<number[]>("rerank", { query, docs });
  },
};

const real: Models = process.env.HQ_EXPERTS_IN_PROCESS === "1" || process.env.HQ_EXPERTS_IS_CHILD === "1" ? realInProcess : outOfProcess;

// ── stand-ins ────────────────────────────────────────────────────────────────────────────────────

const FAKE_DIMS = 64;
const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** Hashed bag of words, normalised: texts that share words point the same way. */
function fakeVector(text: string): Float32Array {
  const v = new Float32Array(FAKE_DIMS);
  for (const w of words(text)) v[crypto.createHash("md5").update(w).digest().readUInt32LE(0) % FAKE_DIMS] += 1;
  const n = Math.hypot(...v) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

/** Tiny deterministic models: rerank defaults to the share of the query's words a document contains. */
export function fakeModels(rerank?: (q: string, d: string) => number): Models {
  return {
    id: "fake-bow-64",
    async embed(texts) {
      return texts.map(fakeVector);
    },
    async rerank(q, docs) {
      const qs = new Set(words(q));
      return docs.map((d) => (rerank ? rerank(q, d) : words(d).filter((w) => qs.has(w)).length / Math.max(1, qs.size)));
    },
  };
}

let override: Models | undefined;
/** Tests: use these models in this process. */
export function setModels(m: Models | undefined) {
  override = m;
}

export function models(): Models {
  return override ?? (process.env.HQ_EXPERTS_MODELS === "fake" ? fakeModels() : real);
}
