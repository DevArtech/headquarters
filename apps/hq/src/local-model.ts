import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

/**
 * The Local brain's model, its server and where they live (docs/local-brain.md).
 *
 * What is served is pinned in one file in the repo, apps/hq/local-model.json: the llama.cpp release archives and the
 * GGUF files, each by the SHA-256 its publisher gives (GitHub's asset digest, Hugging Face's LFS oid at a pinned
 * revision), and the server's arguments. The files themselves sit in a store in this distro (STORE below), written
 * only by `pnpm -C apps/hq local-model install`, which accepts nothing whose hash doesn't match. hq-lab, where the
 * research agent runs, can see F:\local-models but not this distro's home, so it can't touch what's served.
 */

export const CONFIG_FILE = process.env.GARTH_LOCAL_CONFIG ?? path.join(import.meta.dirname, "..", "local-model.json");
export const STORE = process.env.GARTH_LOCAL_STORE ?? path.join(os.homedir(), ".local", "share", "hq-local-model");
/** The research run benchmarks on this port: never ours. */
export const RESEARCH_PORT = 8765;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 is 64 lowercase hex digits");
const GH_RELEASE = /^https:\/\/github\.com\/ggml-org\/llama\.cpp\/releases\/download\/(b\d+)\/([A-Za-z0-9._-]+\.tar\.gz)$/;

/** Flags the code sets itself: the config must not move the model files, the address or the port. */
const OWN_FLAGS = new Set(["-m", "--model", "-md", "--model-draft", "--spec-draft-model", "--host", "--port", "-mu", "--model-url", "-hf", "-hfr", "--hf-repo", "-hfd", "--hf-repo-draft", "--hf-file", "--api-key", "--api-key-file", "--path", "--webui", "--no-webui"]);

const Archive = z.object({ url: z.string().regex(GH_RELEASE, "an official llama.cpp release asset URL"), sha256, size: z.number().int().positive() });
const HfFile = z.object({
  repo: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
  revision: z.string().regex(/^[0-9a-f]{40}$/, "a pinned commit, not a branch"),
  path: z.string().regex(/^[A-Za-z0-9._/-]+\.gguf$/).refine((p) => !p.split("/").includes(".."), "no .. in a path"),
  sha256,
  size: z.number().int().positive(),
});

/** A llama.cpp release serving a GGUF (the earlier Local brain, Gemma). */
export const LocalModelConfig = z
  .object({
    kind: z.literal("llama").default("llama"),
    id: z.string().min(1),
    note: z.string().optional(),
    engine: z.object({ release: z.string().regex(/^b\d+$/), commit: z.string().regex(/^[0-9a-f]{40}$/), archives: z.array(Archive).min(1) }),
    model: HfFile,
    draft: HfFile.optional(),
    args: z.array(z.string()),
    env: z.record(z.string()).default({}),
    /** "append": Claude Code's own prompt plus ours, as on the claude-code brain. "replace": ours alone. */
    systemPrompt: z.enum(["append", "replace"]).default("append"),
    /** Free GPU memory the server needs to start, in MiB. */
    vramMb: z.number().int().positive(),
  })
  .superRefine((c, ctx) => {
    for (const a of c.engine.archives) if (GH_RELEASE.exec(a.url) && GH_RELEASE.exec(a.url)![1] !== c.engine.release) ctx.addIssue({ code: "custom", message: `${a.url} isn't from release ${c.engine.release}` });
    for (const a of c.args) if (OWN_FLAGS.has(a.split("=")[0])) ctx.addIssue({ code: "custom", message: `args may not set ${a}: the model files, host and port are set by Headquarters` });
    if (c.args.includes(String(RESEARCH_PORT))) ctx.addIssue({ code: "custom", message: `args mention ${RESEARCH_PORT}, the research run's port` });
    const ctxAt = c.args.findIndex((a) => a === "-c" || a === "--ctx-size");
    if (ctxAt < 0 || !(Number(c.args[ctxAt + 1]) > 0)) ctx.addIssue({ code: "custom", message: "args need a context size (-c N)" });
    if ("GGML_CUDA_GRAPH_OPT" in c.env && c.env.GGML_CUDA_GRAPH_OPT !== "0") ctx.addIssue({ code: "custom", message: "GGML_CUDA_GRAPH_OPT garbled a sibling model's output; leave it off unless measured otherwise" });
  });
export type LocalModelConfig = z.infer<typeof LocalModelConfig>;

const sha40 = z.string().regex(/^[0-9a-f]{40}$/, "a pinned commit, not a branch");
/** Engine flags Headquarters sets itself from the store, and the server's address. */
const STRATA_OWN_FLAGS = new Set(["--pack", "--native", "--ple-gguf", "--expert-profile", "--mtp", "--host", "--port", "--api-key", "--serve", "--config", "--control-vector", "--control-vector-scaled", "--control-vector-layer-range", "--cvec-mode"]);

/**
 * Strata (github.com/Niko1221/Strata) built from a pinned commit, with our patches, serving a GGUF it has repacked, and
 * an MTP head it has fetched from the BF16 checkpoint's shards. Its Python server (serve/server.py) answers the API
 * and runs the engine (build/strata) as its child.
 */
export const StrataConfig = z
  .object({
    kind: z.literal("strata"),
    id: z.string().min(1),
    note: z.string().optional(),
    engine: z.object({
      repo: z.literal("https://github.com/Niko1221/Strata.git"),
      commit: sha40,
      ggml: z.object({ repo: z.literal("https://github.com/ggml-org/llama.cpp.git"), commit: sha40 }),
      cudaArch: z.string().regex(/^\d+$/),
      /** Our source patches, in apps/hq/strata-patches, each by its hash so an edit can't slip in unrecorded. */
      patches: z.array(z.object({ file: z.string().regex(/^[a-z0-9._-]+\.patch$/), sha256 })).default([]),
      /** pip's own version, bootstrapped from its PyPI wheel (this distro's Python has no ensurepip). */
      pip: z.string().regex(/^[0-9.]+$/),
      /** The build tools and CUDA 13 wheels, each pinned "name==version"; Strata's requirements.txt adds its own. */
      wheels: z.array(z.string().regex(/^[A-Za-z0-9._-]+==[0-9][0-9A-Za-z.]*$/, "a wheel pinned as name==version")),
    }),
    model: HfFile,
    mtp: z.object({ repo: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/), revision: sha40, experts: z.string().regex(/^[a-z0-9_]+$/) }).optional(),
    args: z.array(z.string()),
    /**
     * A control vector on the residual stream (docs/local-steering.md): a file in the store's vectors/ folder, used only
     * if its sha256 matches. It is tied to this exact model and build.
     */
    controlVector: z
      .object({
        file: z.string().regex(/^[A-Za-z0-9._-]+\.gguf$/, "a plain file name in the store's vectors/ folder"),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        scale: z.number().positive().max(2),
        layers: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
        mode: z.enum(["add", "project"]).default("add"),
      })
      .optional(),
    server: z.object({ modelName: z.string().min(1), reasoningEffort: z.string().default("none"), sampling: z.record(z.number()).default({}) }),
    env: z.record(z.string()).default({}),
    systemPrompt: z.enum(["append", "replace"]).default("append"),
    vramMb: z.number().int().positive(),
    /** MemAvailable the engine needs to start, in MiB: the resident experts are page-locked in RAM. */
    ramMb: z.number().int().positive(),
    startTimeoutSec: z.number().int().positive().default(600),
  })
  .superRefine((c, ctx) => {
    for (const a of c.args) if (STRATA_OWN_FLAGS.has(a.split("=")[0])) ctx.addIssue({ code: "custom", message: `args may not set ${a}: the model files, host and port are set by Headquarters` });
    if (c.args.includes(String(RESEARCH_PORT))) ctx.addIssue({ code: "custom", message: `args mention ${RESEARCH_PORT}, the research run's port` });
    const at = c.args.indexOf("--max-context");
    if (at < 0 || !(Number(c.args[at + 1]) > 0)) ctx.addIssue({ code: "custom", message: "args need a context size (--max-context N)" });
    if (c.args.includes("--spec") && !c.mtp) ctx.addIssue({ code: "custom", message: "--spec needs an MTP head (mtp)" });
  });
export type StrataConfig = z.infer<typeof StrataConfig>;

/** A plain command line run through the outpost's shell: no quotes, pipes, redirections or substitutions to slip in. */
const outpostCmd = z.string().regex(/^[A-Za-z0-9~._/ =-]+$/, "a plain command: letters, digits, ~ . _ / - = and spaces");

/**
 * A server on another machine, run through its HQ outpost (docs/local-brain.md, "On the DGX Spark"): Headquarters
 * starts, checks, warms and stops it with the commands below, run by the outpost's exec op, and reads its key from a
 * file there. Nothing of it runs on this PC but a small proxy in Headquarters on loopback, which swaps in the real key
 * and keeps the first request's prompt for warming.
 */
export const RemoteConfig = z.object({
  kind: z.literal("remote"),
  id: z.string().min(1),
  note: z.string().optional(),
  /** The outpost on the machine that serves it, and what to call that machine in messages to the operator. */
  outpost: z.string().regex(/^op_[A-Za-z0-9]+$/),
  machine: z.string().min(1).default("the outpost's machine"),
  /** Its Anthropic-style API, on the tailnet. */
  baseUrl: z.string().regex(/^http:\/\/(100\.\d+\.\d+\.\d+|[a-z0-9-]+\.[a-z0-9.-]+\.ts\.net)(:\d+)?$/, "a tailnet http:// address (100.x.y.z or *.ts.net)"),
  /** The name the server answers to: Claude Code's model, and its small model too. */
  modelName: z.string().min(1),
  /** The server's max length in tokens (vLLM's --max-model-len). */
  contextTokens: z.number().int().positive(),
  /** Claude Code's reply cap and thinking cap (MAX_THINKING_TOKENS): the model overthinks without one. */
  maxOutputTokens: z.number().int().positive().default(16_384),
  maxThinkingTokens: z.number().int().nonnegative().default(8_000),
  /** The reasoning efforts its chat template accepts, when that isn't Claude Code's set: any other level is sent as "medium". */
  reasoningEfforts: z.array(z.string().min(1)).optional(),
  commands: z.object({
    /** Starts it; may block until it's up (Headquarters polls `health` meanwhile anyway). A no-op if it's up. */
    start: outpostCmd,
    stop: outpostCmd,
    /** Exit 0 when it can serve. */
    health: outpostCmd,
    /** One JSON line: {"state":"running"|"stopped","ready":bool,"base_url":…,"model":…}. Exit 1 when stopped. */
    status: outpostCmd,
    /** Replays a saved request to prime the prompt cache; the file's path is added at the end. */
    warm: outpostCmd,
  }),
  /** Where the server's key is on that machine: read through the outpost, held in memory only. */
  keyFile: z.string().regex(/^[A-Za-z0-9~._/-]+$/),
  /** The folder there for the saved warm-up request, one file per config. */
  warmDir: z.string().regex(/^[A-Za-z0-9~._/-]+$/),
  /** Docker containers on that machine that must never be harmed: each one up before a start or stop is checked after it. */
  protectContainers: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)).default([]),
  startTimeoutSec: z.number().int().positive().default(180),
  stopTimeoutSec: z.number().int().positive().default(90),
  systemPrompt: z.enum(["append", "replace"]).default("append"),
});
export type RemoteConfig = z.infer<typeof RemoteConfig>;

export type AnyConfig = LocalModelConfig | StrataConfig | RemoteConfig;
/** The configs served on this PC, from its own store. */
export type PcConfig = LocalModelConfig | StrataConfig;

/** A config served on this PC, or an error saying the one picked runs elsewhere. */
export function pcOnly(c: AnyConfig): PcConfig {
  if (c.kind === "remote") throw new Error(`${c.id} runs on ${c.machine}, set up and run there (docs/local-brain.md): nothing of it is installed on this PC`);
  return c;
}

const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "(top)"}: ${i.message}`).join("; ");

function parseOne(raw: unknown): AnyConfig {
  const kind = (raw as { kind?: string })?.kind;
  const r = kind === "strata" ? StrataConfig.safeParse(raw) : kind === "remote" ? RemoteConfig.safeParse(raw) : LocalModelConfig.safeParse(raw);
  if (!r.success) throw new Error(`local-model config: ${issues(r.error)}`);
  return r.data;
}

/**
 * The file holds either one config (the older form, llama.cpp) or `{ default, configs: { name: config } }`. pick names
 * the entry; without it, GARTH_LOCAL_MODEL, then `default`.
 */
export function parseConfig(text: string, pick?: string): AnyConfig {
  return parseConfigNamed(text, pick).config;
}

export function parseConfigNamed(text: string, pick?: string): { config: AnyConfig; name: string } {
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== "object" || !("configs" in raw)) return { config: parseOne(raw), name: "" };
  const names = Object.keys(raw.configs ?? {});
  const name = pick || process.env.GARTH_LOCAL_MODEL?.trim() || raw.default;
  if (typeof name !== "string" || !names.includes(name)) throw new Error(`local-model config: no entry "${name}" (entries: ${names.join(", ")})`);
  return { config: parseOne(raw.configs[name]), name };
}

export function loadConfig(file = CONFIG_FILE, pick?: string): { config: AnyConfig; text: string; name: string } {
  const text = fs.readFileSync(file, "utf8");
  return { ...parseConfigNamed(text, pick), text };
}

/** A llama.cpp config, or an error saying the one picked is another engine's. */
export function llamaOnly(c: AnyConfig): LocalModelConfig {
  if (c.kind !== "llama") throw new Error(`${c.id} runs on ${c.kind}, not llama.cpp`);
  return c;
}

export const contextSize = (c: AnyConfig) =>
  c.kind === "remote" ? c.contextTokens : c.kind === "strata" ?Number(c.args[c.args.indexOf("--max-context") + 1]) : Number(c.args[c.args.findIndex((a) => a === "-c" || a === "--ctx-size") + 1]);

// ---------- the store ----------

export const modelPath = (store: string, sha: string) => path.join(store, "models", `${sha}.gguf`);
export const archiveName = (url: string) => GH_RELEASE.exec(url)![2];
export const engineDir = (store: string, c: LocalModelConfig) => path.join(store, "engine", `${c.engine.release}-${c.engine.archives.map((a) => a.sha256.slice(0, 8)).join("-")}`);

/** What `install` verified, written beside the files. The runtime trusts nothing here that the config doesn't also say. */
export interface Manifest {
  files: Record<string, { source: string; repo?: string; revision?: string; path?: string; sha256: string; size: number; verifiedAt: string; local: string }>;
  /** tree: one hash over every extracted file, so `verify` can tell if the engine changed after it was installed. */
  engines: Record<string, { release: string; commit: string; dir: string; server: string; libDirs: string[]; archives: string[]; urls: string[]; tree: string; verifiedAt: string }>;
  /** Strata builds, by directory: the commits checked out, the patches applied, the wheels installed, the binary built. */
  strata?: Record<string, StrataBuild>;
  /** Packs Strata's own tools made from a verified GGUF, by directory. */
  prepared?: Record<string, StrataPrepared>;
}

export interface StrataBuild {
  dir: string;
  repo: string;
  commit: string;
  ggml: { repo: string; commit: string };
  /** Each patch applied: its file, its hash, and why (the first line of the patch). */
  patches: { file: string; sha256: string; about: string }[];
  cudaArch: string;
  /** Every wheel installed into the venv, with the sha256 PyPI publishes for it, matched before install. */
  wheels: { file: string; sha256: string; url: string }[];
  python: string;
  exe: string;
  exeSha256: string;
  /** One hash over the patched source tree, so `verify` can tell if it changed after the build. */
  srcTree: string;
  builtAt: string;
}

export interface StrataPrepared {
  dir: string;
  model: string; // the GGUF's sha256
  strataCommit: string;
  mtp?: { repo: string; revision: string; experts: string };
  /** Hashes over pack/ and mtp/rt/, which verify recomputes. */
  packTree: string;
  mtpTree?: string;
  steps: string[];
  preparedAt: string;
}

export const MANIFEST = (store: string) => path.join(store, "manifest.json");

export function readManifest(store: string): Manifest {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST(store), "utf8"));
  } catch {
    return { files: {}, engines: {} };
  }
}

export interface Install {
  server: string;
  libDirs: string[];
  model: string;
  draft?: string;
}

/** Not ours alone if anyone else can write to it. */
function private_(p: string) {
  const s = fs.statSync(p);
  if (s.uid !== process.getuid?.()) throw new Error(`${p} isn't owned by this user`);
  if (s.mode & 0o022) throw new Error(`${p} can be written by others (mode ${(s.mode & 0o777).toString(8)})`);
}

/**
 * Where the config's files are in the store, if they're all there as verified. A cheap check for each start (sizes and
 * permissions, not hashes): `local-model verify` rehashes everything.
 */
export function resolveInstall(c: LocalModelConfig, store = STORE): Install {
  const m = readManifest(store);
  const fix = "run `pnpm -C apps/hq local-model install` (docs/local-brain.md)";
  for (const p of [store, path.join(store, "models"), path.join(store, "engine")]) {
    if (!fs.existsSync(p)) throw new Error(`the local model isn't installed: ${p} is missing; ${fix}`);
    private_(p);
  }
  const file = (f: { sha256: string; size: number }, what: string) => {
    const local = modelPath(store, f.sha256);
    const rec = m.files[f.sha256];
    if (!rec || rec.sha256 !== f.sha256 || rec.local !== local) throw new Error(`the ${what} (${f.sha256.slice(0, 12)}) hasn't been verified into the store; ${fix}`);
    const s = fs.statSync(local, { throwIfNoEntry: false });
    if (!s || s.size !== f.size) throw new Error(`the ${what} in the store isn't the size the config gives; ${fix}`);
    private_(local);
    return local;
  };
  const dir = engineDir(store, c);
  const e = m.engines[dir];
  if (!e || e.release !== c.engine.release || e.commit !== c.engine.commit || e.archives.join() !== c.engine.archives.map((a) => a.sha256).join()) throw new Error(`llama.cpp ${c.engine.release} hasn't been verified into the store; ${fix}`);
  if (!e.server.startsWith(dir + path.sep) || !fs.existsSync(e.server)) throw new Error(`the store's llama-server is missing; ${fix}`);
  private_(e.server);
  return { server: e.server, libDirs: e.libDirs, model: file(c.model, "model"), draft: c.draft && file(c.draft, "draft model") };
}

/** The server's command line: the config's arguments, with the files, address and port that only Headquarters sets. */
export function serverArgs(c: LocalModelConfig, install: Install, port: number): string[] {
  if (port === RESEARCH_PORT) throw new Error(`port ${RESEARCH_PORT} belongs to the research run`);
  return ["-m", install.model, ...(install.draft ? ["--spec-draft-model", install.draft] : []), ...c.args, "--host", "127.0.0.1", "--port", String(port)];
}

export function serverEnv(c: LocalModelConfig, install: Install): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: process.env.HOME, ...c.env };
  env.LD_LIBRARY_PATH = ["/usr/lib/wsl/lib", ...install.libDirs].join(":"); // the GPU driver WSL provides, then the release's own libraries
  return env;
}

// ---------- Strata in the store ----------

export const PATCH_DIR = path.join(import.meta.dirname, "..", "strata-patches");
const short = (s: string, n = 12) => s.slice(0, n);
/** strata/<commit>-<patches>-sm<arch>: a build is named for everything that went into it. */
export const strataDir = (store: string, c: StrataConfig) =>
  path.join(store, "strata", `${short(c.engine.commit)}-${short(crypto.createHash("sha256").update(c.engine.patches.map((p) => p.sha256).join()).digest("hex"), 8)}-sm${c.engine.cudaArch}`);
/** prepared/<gguf>-<strata>[-mtp<rev>-<experts>]: what Strata's tools made from that GGUF. */
export const preparedDir = (store: string, c: StrataConfig) =>
  path.join(store, "prepared", `${short(c.model.sha256, 16)}-${short(c.engine.commit)}${c.mtp ? `-mtp${short(c.mtp.revision, 8)}-${c.mtp.experts}` : ""}`);
export const strataCuda = (venv: string) => path.join(venv, "lib", `python3.${pyMinor(venv)}`, "site-packages", "nvidia", "cu13");

/** The venv's Python minor version, from its lib/python3.N folder. */
function pyMinor(venv: string): string {
  try {
    const d = fs.readdirSync(path.join(venv, "lib")).find((n) => /^python3\.\d+$/.test(n));
    if (d) return d.slice("python3.".length);
  } catch {
    /* not there yet */
  }
  return "13";
}

export interface StrataInstall {
  dir: string;
  src: string;
  python: string;
  exe: string;
  libDirs: string[];
  gguf: string;
  pack: string;
  tokenizer: string;
  expertProfile: string;
  mtpRt?: string;
}

/** Where the Strata config's build, model and pack are, if all are there as verified. Cheap, as resolveInstall. */
export function resolveStrata(c: StrataConfig, store = STORE): StrataInstall {
  const m = readManifest(store);
  const fix = "run `pnpm -C apps/hq local-model install` (docs/local-brain.md)";
  for (const p of [store, path.join(store, "models"), path.join(store, "strata"), path.join(store, "prepared")]) {
    if (!fs.existsSync(p)) throw new Error(`Strata isn't installed: ${p} is missing; ${fix}`);
    private_(p);
  }
  const dir = strataDir(store, c);
  const b = m.strata?.[dir];
  if (!b || b.commit !== c.engine.commit || b.ggml.commit !== c.engine.ggml.commit || b.cudaArch !== c.engine.cudaArch || b.patches.map((p) => p.sha256).join() !== c.engine.patches.map((p) => p.sha256).join())
    throw new Error(`Strata ${short(c.engine.commit)} with its patches hasn't been built into the store; ${fix}`);
  for (const p of [b.exe, b.python]) {
    if (!p.startsWith(dir + path.sep) || !fs.existsSync(p)) throw new Error(`the store's Strata build is missing ${path.basename(p)}; ${fix}`);
  }
  private_(dir);
  private_(b.exe);
  const rec = m.files[c.model.sha256];
  const gguf = modelPath(store, c.model.sha256);
  if (!rec || rec.local !== gguf) throw new Error(`the model (${short(c.model.sha256)}) hasn't been verified into the store; ${fix}`);
  const s = fs.statSync(gguf, { throwIfNoEntry: false });
  if (!s || s.size !== c.model.size) throw new Error(`the model in the store isn't the size the config gives; ${fix}`);
  private_(gguf);
  const pdir = preparedDir(store, c);
  const p = m.prepared?.[pdir];
  if (!p || p.model !== c.model.sha256 || p.strataCommit !== c.engine.commit || (!!c.mtp !== !!p.mtp)) throw new Error(`the model hasn't been prepared for this Strata build; ${fix}`);
  private_(pdir);
  const src = path.join(dir, "src");
  const cuda = strataCuda(path.join(dir, "venv"));
  return {
    dir,
    src,
    python: b.python,
    exe: b.exe,
    libDirs: [path.join(cuda, "lib")],
    gguf,
    pack: path.join(pdir, "pack"),
    tokenizer: path.join(pdir, "pack", "tokenizer"),
    expertProfile: path.join(src, "data", "expert-profile.bin"),
    mtpRt: c.mtp ? path.join(pdir, "mtp", "rt") : undefined,
  };
}

export interface Launch {
  cmd: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  /** The API key this start answers to: Claude Code sends it, nothing else on loopback knows it. */
  key: string;
  /** The engine's own log, if it keeps one apart from the server's output. */
  log?: string;
  /** Files whose page cache is given back once it has stopped. */
  files: string[];
  /** Why this start isn't what was asked for, from its log once it's up; nothing if it is. */
  refuse?(log: string): string | undefined;
  /**
   * Strata only: the saved conversation (POST /slots/0?action=save|restore) kept between starts, so the first turn after
   * a cold start resumes from the system prompt instead of reading it all again. `dir` is the server's slot save path;
   * `name` is tied to this config's text (engine, patches, model, args), so a file from another build is never offered.
   */
  session?: { dir: string; name: string };
}

/** The slot file name for a config: a plain name (Strata accepts nothing else), changed by any edit to the config. */
export function sessionName(configText: string): string {
  return `garth-${crypto.createHash("sha256").update(configText).digest("hex").slice(0, 16)}.bin`;
}

/**
 * What a Strata start runs: serve/server.py from the build's venv, with a run config naming the store's files, on
 * 127.0.0.1:port, with a key of its own. setpriv ties it to Headquarters: if Headquarters dies, even by SIGKILL, the
 * server gets SIGKILL, and Strata's lifeline then ends its engine.
 */
/** The control vector's flags, once its file in the store matches its pinned hash; throws (a failed start) if it doesn't. */
export function controlVectorArgs(c: StrataConfig, store = STORE): string[] {
  const v = c.controlVector;
  if (!v) return [];
  const file = path.join(store, "vectors", v.file);
  let got = "";
  try {
    got = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (e) {
    throw new Error(`the control vector ${file} can't be read (${(e as Error).message})`);
  }
  if (got !== v.sha256) throw new Error(`the control vector ${file} has sha256 ${got}, not the pinned ${v.sha256}: not used`);
  return ["--control-vector-scaled", `${file}:${v.scale}`, "--control-vector-layer-range", String(v.layers[0]), String(v.layers[1]), "--cvec-mode", v.mode];
}

export function strataLaunch(c: StrataConfig, i: StrataInstall, port: number, key: string, runDir = path.join(STORE, "run"), configText?: string): Launch {
  if (port === RESEARCH_PORT) throw new Error(`port ${RESEARCH_PORT} belongs to the research run`);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const log = path.join(runDir, `strata-engine.log`);
  fs.writeFileSync(log, "", { mode: 0o600 }); // this start's alone, so its readiness is read from this start's lines
  const args = ["--pack", i.pack, "--native", i.gguf, "--ple-gguf", i.gguf, "--expert-profile", i.expertProfile, ...c.args, ...(i.mtpRt ? ["--mtp", i.mtpRt] : []), ...controlVectorArgs(c)];
  const slots = path.join(runDir, "slots");
  fs.mkdirSync(slots, { recursive: true, mode: 0o700 });
  const run = {
    slot_save_path: slots,
    exe: i.exe,
    args,
    cwd: i.src,
    tokenizer: i.tokenizer,
    model_name: c.server.modelName,
    log,
    lib_dirs: ["/usr/lib/wsl/lib", ...i.libDirs],
    host: "127.0.0.1",
    port,
    reasoning_effort: c.server.reasoningEffort,
    open_browser: false,
    idle_unload_s: 0, // Headquarters decides when it stops
    sampling: c.server.sampling,
  };
  const file = path.join(runDir, "strata-run.json");
  fs.writeFileSync(file, JSON.stringify(run, null, 1) + "\n", { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: process.env.HOME,
    LANG: "C.UTF-8",
    ...c.env,
    LD_LIBRARY_PATH: run.lib_dirs.join(":"),
    STRATA_API_KEY: key, // in the environment, not on a command line
    STRATA_UPDATE_CHECK: "0",
    HF_HUB_OFFLINE: "1",
    STRATA_DROP_CACHE_ON_EXIT: "1", // the server gives the model files' page cache back when it stops cleanly; Headquarters does it again after
    PYTHONNOUSERSITE: "1",
  };
  const python = [i.python, "-I", "serve/server.py", "--engine", "strata", "--config", file, "--host", "127.0.0.1", "--port", String(port), "--offline"];
  const setpriv = fs.existsSync("/usr/bin/setpriv") ? ["/usr/bin/setpriv", "--pdeathsig", "KILL", "--"] : [];
  const [cmd, ...rest] = [...setpriv, ...python];
  return {
    cmd,
    args: rest,
    cwd: i.src,
    env,
    key,
    log,
    files: [i.gguf, i.pack, ...(i.mtpRt ? [i.mtpRt] : [])],
    session: { dir: slots, name: sessionName(configText ?? JSON.stringify(c)) },
    refuse: (text) => (c.args.includes("--resident-experts") && !/resident RAM mode: [\d.]+ GiB of experts in RAM/.test(text) ? `Strata didn't take its resident RAM mode${lastLine(text, /resident|cgroup|FileExpertSource/i)}` : undefined),
  };
}

function lastLine(text: string, re: RegExp) {
  const l = text.split("\n").filter((x) => re.test(x)).at(-1)?.trim();
  return l ? `: ${l.slice(0, 300)}` : "";
}

/** One line per request from Strata's engine log: the prompt, how much came from its cache, and the speed. */
export function strataStat(line: string): { prompt: number; reused: number; read: number; generated: number; ms: number; tokS: number } | undefined {
  const m = /prompt (\d+) tokens = (\d+) reused \+ (\d+) read in \d+ ms .*?, (\d+) generated in (\d+) ms \(([\d.]+) tok\/s\)/.exec(line);
  if (m) return { prompt: +m[1], reused: +m[2], read: +m[3], generated: +m[4], ms: +m[5], tokS: +m[6] };
}

// ---------- memory, processes and page cache ----------

/** MemAvailable in MiB, or NaN. */
export function ramAvailableMb(meminfo = "/proc/meminfo"): number {
  try {
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync(meminfo, "utf8"));
    return m ? Math.floor(Number(m[1]) / 1024) : NaN;
  } catch {
    return NaN;
  }
}

/** Why the RAM can't be had now, or nothing. All WSL distros share one VM, so hq-lab's use counts here too. */
export function ramRefusal(needMb: number, availableMb = ramAvailableMb()): string | undefined {
  if (!Number.isFinite(availableMb)) return "I can't read how much memory is free";
  if (availableMb < needMb) return `only ${(availableMb / 1024).toFixed(1)} GB of memory is free and the model needs about ${(needMb / 1024).toFixed(1)} GB`;
}

/**
 * Model servers still running from the store: Strata's engine or llama-server run from it, or Strata's server.py on a
 * run config in it. Not an install or verify in progress (git, cmake, nvcc, pip and Strata's pack tools name store
 * paths too), and not this process. Only this user's are readable, and only this user's are ours.
 */
export function storeProcesses(store = STORE, procRoot = "/proc"): { pid: number; cmd: string }[] {
  const out: { pid: number; cmd: string }[] = [];
  const prefix = store.endsWith(path.sep) ? store : store + path.sep;
  const run = path.join(store, "run") + path.sep;
  const server = (argv: string[]) => (argv[0].startsWith(prefix) && ["strata", "llama-server"].includes(path.basename(argv[0]))) || argv.some((a) => a.startsWith(run));
  let names: string[] = [];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    try {
      const argv = fs.readFileSync(path.join(procRoot, n, "cmdline"), "utf8").split("\0").filter(Boolean);
      if (argv.length && server(argv)) out.push({ pid: Number(n), cmd: argv.join(" ").slice(0, 200) });
    } catch {
      /* gone, or not ours */
    }
  }
  return out;
}

/** Give back the page cache of these files (or every file under a folder): dd's nocache advice, no root needed. */
export async function dropPageCache(paths: string[]): Promise<void> {
  const files: string[] = [];
  const walk = (p: string) => {
    const s = fs.statSync(p, { throwIfNoEntry: false });
    if (s?.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
    else if (s?.isFile()) files.push(p);
  };
  for (const p of paths) walk(p);
  for (const f of files) await new Promise<void>((resolve) => execFile("dd", [`if=${f}`, "iflag=nocache", "count=0", "status=none"], { timeout: 30_000 }, () => resolve()));
}

/** GPU memory in use in MiB, or NaN. */
export function gpuUsedMb(): Promise<number> {
  const bin = fs.existsSync("/usr/lib/wsl/lib/nvidia-smi") ? "/usr/lib/wsl/lib/nvidia-smi" : "nvidia-smi";
  return new Promise((resolve) => execFile(bin, ["--query-gpu=memory.used", "--format=csv,noheader,nounits"], { timeout: 15_000 }, (err, out) => resolve(err ? NaN : Number(String(out).split("\n")[0]))));
}

// ---------- the port and who holds it ----------

/** A free port on loopback, chosen by the kernel: a new one at each start, never the research run's. */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    if (port !== RESEARCH_PORT) return port;
  }
}

// /proc/net/tcp holds addresses as 32-bit words in host (little-endian) order
const V4_REACHES_LOOPBACK = new Set(["0100007F", "00000000"]); // 127.0.0.1, 0.0.0.0
const V6_REACHES_LOOPBACK = new Set(["00000000000000000000000000000000", "0000000000000000FFFF00000100007F"]); // ::, ::ffff:127.0.0.1
const LISTEN = "0A";

/**
 * Every listening socket that could take a connection to 127.0.0.1:port, by inode: bound to 127.0.0.1 or a wildcard,
 * over IPv4 or (dual-stack) IPv6. hq-lab shares this network namespace, so its sockets show here too.
 */
export function loopbackListeners(port: number, tables: { tcp: string; tcp6?: string }): string[] {
  const inodes: string[] = [];
  const scan = (text: string | undefined, reach: Set<string>) => {
    for (const line of (text ?? "").split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== LISTEN) continue;
      const [addr, hexPort] = f[1].split(":");
      if (parseInt(hexPort, 16) !== port || !reach.has(addr.toUpperCase())) continue;
      inodes.push(f[9]);
    }
  };
  scan(tables.tcp, V4_REACHES_LOOPBACK);
  scan(tables.tcp6, V6_REACHES_LOOPBACK);
  return inodes;
}

/** The socket inodes a process holds open. */
export function socketInodes(pid: number, procRoot = "/proc"): Set<string> {
  const dir = path.join(procRoot, String(pid), "fd");
  const out = new Set<string>();
  for (const fd of fs.readdirSync(dir)) {
    try {
      const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(path.join(dir, fd)));
      if (m) out.add(m[1]);
    } catch {
      /* closed while we looked */
    }
  }
  return out;
}

/**
 * Whether what answers on 127.0.0.1:port is the process `pid` and nothing else: at least one listener reaches it, and
 * every one that does is a socket that process holds. The reason if not.
 */
export function ownsPort(pid: number, port: number, procRoot = "/proc"): { ok: true } | { ok: false; why: string } {
  let tcp: string;
  try {
    tcp = fs.readFileSync(path.join(procRoot, "net", "tcp"), "utf8");
  } catch (e) {
    return { ok: false, why: `can't read the socket table (${(e as Error).message})` };
  }
  let tcp6: string | undefined;
  try {
    tcp6 = fs.readFileSync(path.join(procRoot, "net", "tcp6"), "utf8");
  } catch {
    /* no IPv6 */
  }
  const listeners = loopbackListeners(port, { tcp, tcp6 });
  if (!listeners.length) return { ok: false, why: `nothing is listening on 127.0.0.1:${port}` };
  let ours: Set<string>;
  try {
    ours = socketInodes(pid, procRoot);
  } catch (e) {
    return { ok: false, why: `our server (pid ${pid}) has gone (${(e as Error).message})` };
  }
  const foreign = listeners.filter((i) => i === "0" || !ours.has(i));
  if (foreign.length) return { ok: false, why: `port ${port} has ${foreign.length === listeners.length ? "a listener" : "another listener besides ours"} that isn't the server Headquarters started` };
  return { ok: true };
}

// ---------- the GPU ----------

/**
 * Looks for the research run in hq-lab: a python process with persist.py as an argument. It comes on stdin, so the
 * pattern is in no command line, and no wrapper (bash -c, the wsl.exe relay) can match itself.
 */
export const RESEARCH_PROBE = `
for d in /proc/[0-9]*; do
  p=\${d#/proc/}
  [ "$p" = "$$" ] && continue
  mapfile -d '' -t argv < "$d/cmdline" 2>/dev/null || continue
  [ \${#argv[@]} -ge 2 ] || continue
  case "\${argv[0]##*/}" in python|python3|python3.*) ;; *) continue ;; esac
  for a in "\${argv[@]:1}"; do
    if [ "\${a##*/}" = persist.py ]; then echo "RUNNING $p"; exit 0; fi
  done
done
echo IDLE
`;

/**
 * Looks for model servers in hq-lab (a tuning session's Strata or llama-server, say): Strata's engine, its server.py,
 * or llama-server, by argv. Like the research probe, it comes on stdin and matches no wrapper.
 */
export const LAB_SERVER_PROBE = `
for d in /proc/[0-9]*; do
  p=\${d#/proc/}
  [ "$p" = "$$" ] && continue
  mapfile -d '' -t argv < "$d/cmdline" 2>/dev/null || continue
  [ \${#argv[@]} -ge 1 ] || continue
  case "\${argv[0]##*/}" in strata|llama-server) echo "SERVER $p \${argv[0]##*/}"; continue ;; esac
  case "\${argv[0]##*/}" in python|python3|python3.*) ;; *) continue ;; esac
  for a in "\${argv[@]:1}"; do
    case "$a" in */serve/server.py|serve/server.py) echo "SERVER $p server.py"; break ;; esac
  done
done
echo DONE
`;

/** Model servers running in a shell's world (bash -s here, or wsl.exe ... bash -s for hq-lab): their "pid name"s, or undefined if that can't be told. */
export function probeServers(cmd: string, args: string[], timeoutMs = 20_000): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    let out = "";
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"] });
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout!.on("data", (d) => (out += d));
    p.stdin!.on("error", () => {});
    p.on("error", () => (clearTimeout(t), resolve(undefined)));
    p.on("close", () => {
      clearTimeout(t);
      const lines = out.replace(/\r/g, "").split("\n").map((l) => l.trim());
      if (!lines.includes("DONE")) return resolve(undefined);
      resolve(lines.filter((l) => /^SERVER \d+ /.test(l)).map((l) => l.slice("SERVER ".length)));
    });
    p.stdin!.end(LAB_SERVER_PROBE);
  });
}

export type Research = "running" | "idle" | "unknown";

/** Run the probe in a shell (bash -s locally, or wsl.exe ... bash -s for hq-lab) and read its answer. */
export function probeResearch(cmd: string, args: string[], timeoutMs = 20_000): Promise<Research> {
  return new Promise((resolve) => {
    let out = "";
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"] });
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout!.on("data", (d) => (out += d));
    p.stdin!.on("error", () => {});
    p.on("error", () => (clearTimeout(t), resolve("unknown")));
    p.on("close", () => {
      clearTimeout(t);
      const lines = out.replace(/\r/g, "").split("\n").map((l) => l.trim());
      resolve(lines.some((l) => /^RUNNING \d+$/.test(l)) ? "running" : lines.includes("IDLE") ? "idle" : "unknown");
    });
    p.stdin!.end(RESEARCH_PROBE);
  });
}

const WSL = process.env.GARTH_LOCAL_WSL ?? "/mnt/c/Windows/System32/wsl.exe";
const LAB = process.env.GARTH_LOCAL_DISTRO ?? "hq-lab";
export const researchInLab = () => probeResearch(WSL, ["-d", LAB, "--", "bash", "-s"]);

/** Free memory on the GPU in MiB, read in this distro (WSL puts the driver's tools in /usr/lib/wsl/lib). */
export function gpuFreeMb(): Promise<string> {
  const bin = fs.existsSync("/usr/lib/wsl/lib/nvidia-smi") ? "/usr/lib/wsl/lib/nvidia-smi" : "nvidia-smi";
  return new Promise((resolve) => execFile(bin, ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], { timeout: 15_000 }, (err, out) => resolve(err ? "" : String(out).trim())));
}

export const labServers = () => probeServers(WSL, ["-d", LAB, "--", "bash", "-s"]);

/**
 * GPU memory in use above which the card counts as taken by something else, in MiB. The Windows desktop alone holds
 * about 1 GB (the compositor, Phone Link, apps with GPU windows), so this only catches another model or a game; the
 * free-memory check below is what makes sure the model fits.
 */
export const GPU_IDLE_MB = Number(process.env.GARTH_LOCAL_GPU_IDLE_MB) || 2048;

export interface GpuProbe {
  research(): Promise<Research>;
  freeMb(): Promise<string>;
  /** hq-lab's model servers, or undefined if that can't be told. Without it (the CLI's --while-paused), not checked. */
  labServers?(): Promise<string[] | undefined>;
  /** GPU memory in use now, in MiB, or NaN. Without it, not checked. */
  usedMb?(): Promise<number>;
}

/**
 * Why the GPU can't be had now, or nothing if it can. The research run comes first: its benchmarks fail or lie if
 * anything else is on the card. Nor does the local model share the card with anything else: a model server in hq-lab
 * (a tuning session's own Strata, which the research probe doesn't see), or anything holding more than GPU_IDLE_MB.
 */
export async function gpuRefusal(needMb: number, probe: GpuProbe = { research: researchInLab, freeMb: gpuFreeMb, labServers, usedMb: gpuUsedMb }): Promise<string | undefined> {
  const r = await probe.research();
  if (r === "running") return "the research run is still going and has first call on the GPU, so the local model stays off until it stops";
  if (r !== "idle") return "I can't tell whether the research run in hq-lab is going, and it has first call on the GPU";
  if (probe.labServers) {
    const s = await probe.labServers();
    if (!s) return "I can't tell whether a model server is running in hq-lab";
    if (s.length) return `a model server is running in hq-lab (${s.slice(0, 3).join(", ")}), so the GPU and memory are taken`;
  }
  if (probe.usedMb) {
    const used = await probe.usedMb();
    if (!Number.isFinite(used)) return "I can't read the GPU's memory in use";
    if (used > GPU_IDLE_MB) return `the GPU isn't idle: ${(used / 1024).toFixed(1)} GB of its memory is already in use by something else`;
  }
  const free = Number((await probe.freeMb()).split("\n")[0]);
  if (!Number.isFinite(free) || free <= 0) return "I can't read the GPU's free memory";
  if (free < needMb) return `the GPU has ${(free / 1024).toFixed(1)} GB free and the local model needs about ${(needMb / 1024).toFixed(1)}`;
}

// ---------- what the server says about each prompt ----------

/**
 * From llama-server's log: a request's whole prompt (task.n_tokens, with the slot's context) and how much of it had to
 * be evaluated (prompt eval ... / N tokens): the rest came from the prompt cache.
 */
export function promptStat(line: string): { prompt: number; ctx?: number } | { evaluated: number } | undefined {
  const p = /n_ctx_slot = (\d+).*task\.n_tokens = (\d+)/.exec(line);
  if (p) return { prompt: Number(p[2]), ctx: Number(p[1]) };
  const q = /task\.n_tokens = (\d+)/.exec(line);
  if (q) return { prompt: Number(q[1]) };
  const e = /prompt eval time =.*\/\s*(\d+) tokens/.exec(line);
  if (e) return { evaluated: Number(e[1]) };
}

// ---------- hashing ----------

export function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file, { highWaterMark: 4 << 20 })
      .on("data", (d) => h.update(d))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}
