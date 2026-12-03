/**
 * Install, check, test and promote the Local brain's model: `pnpm -C apps/hq local-model <command>`. docs/local-brain.md.
 *
 *   check [config]                  do the config's hashes match what GitHub and Hugging Face publish? Downloads nothing.
 *   install [config] [--from DIR]   fetch into the store and verify; --from takes copies from DIR (e.g. the research's
 *                                   weights) but only those whose SHA-256 matches the publisher's, else downloads.
 *   verify [config]                 rehash everything installed for the config.
 *   test [config]                   start the server from the store on a fresh port, prove the port is ours, run a tool
 *                                   call and a plain question, report memory, and stop it.
 *   candidate --repo R --revision REV --model FILE [--draft FILE | --no-draft] [--release bN] [--variant V]
 *             [--args JSON] [--context N] --out FILE
 *                                   write a config for another model, with hashes from the publishers.
 *   promote FILE [--from DIR]       check, install, verify and test FILE, then make it the served config.
 *   status                          what's configured, whether it's installed, the research run and the GPU.
 *
 * Everything under the research's folders is data: nothing is taken from there unless its hash is the publisher's.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { terminate } from "./garth-cc.js";
import { download, hfRevision, installHfFile, json, mkPrivate, noWritesByOthers, saveManifest, say, treeHash, walk } from "./local-model-fetch.js";
import { installStrata, strataProblems, strataStatus, testStrata, verifyStrata } from "./local-model-strata.js";
import {
  CONFIG_FILE,
  STORE,
  archiveName,
  contextSize,
  engineDir,
  freePort,
  gpuFreeMb,
  gpuRefusal,
  hashFile,
  llamaOnly,
  loadConfig,
  ownsPort,
  parseConfig,
  promptStat,
  readManifest,
  researchInLab,
  resolveInstall,
  serverArgs,
  serverEnv,
  type LocalModelConfig,
  pcOnly,
} from "./local-model.js";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

// ---------- what the publishers say ----------

async function githubRelease(release: string) {
  const rel = await json(`https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${release}`);
  const ref = await json(`https://api.github.com/repos/ggml-org/llama.cpp/git/ref/tags/${release}`);
  let commit: string = ref.object?.sha;
  if (ref.object?.type === "tag") commit = (await json(ref.object.url)).object?.sha; // an annotated tag points at a tag object
  const assets = new Map<string, { sha256?: string; size: number; url: string }>();
  for (const a of rel.assets ?? []) assets.set(a.name, { sha256: String(a.digest ?? "").replace(/^sha256:/, "") || undefined, size: a.size, url: a.browser_download_url });
  return { commit, assets };
}

/** Every hash and size in the config, against its publisher. Problems, or none. */
async function upstreamProblems(c: LocalModelConfig): Promise<string[]> {
  const bad: string[] = [];
  const gh = await githubRelease(c.engine.release);
  if (gh.commit !== c.engine.commit) bad.push(`llama.cpp ${c.engine.release} is commit ${gh.commit}, the config says ${c.engine.commit}`);
  for (const a of c.engine.archives) {
    const name = archiveName(a.url);
    const up = gh.assets.get(name);
    if (!up) bad.push(`${name} isn't an asset of ${c.engine.release}`);
    else if (!up.sha256) bad.push(`GitHub publishes no digest for ${name}`);
    else if (up.sha256 !== a.sha256 || up.size !== a.size) bad.push(`${name}: GitHub says ${up.sha256} (${up.size} bytes), the config ${a.sha256} (${a.size})`);
    else say(`ok  ${name}  sha256 ${a.sha256}  (GitHub digest)`);
  }
  for (const f of [c.model, ...(c.draft ? [c.draft] : [])]) {
    const hf = await hfRevision(f.repo, f.revision);
    if (hf.commit !== f.revision) bad.push(`${f.repo}@${f.revision} resolves to ${hf.commit}: pin the commit`);
    const up = hf.files.get(f.path);
    if (!up) bad.push(`${f.repo}@${f.revision} has no ${f.path}`);
    else if (!up.sha256) bad.push(`Hugging Face publishes no LFS sha256 for ${f.path}`);
    else if (up.sha256 !== f.sha256 || up.size !== f.size) bad.push(`${f.path}: Hugging Face says ${up.sha256} (${up.size} bytes), the config ${f.sha256} (${f.size})`);
    else say(`ok  ${f.repo}@${f.revision.slice(0, 12)} ${f.path}  sha256 ${f.sha256}  (Hugging Face LFS oid)`);
  }
  return bad;
}

// ---------- fetching into the store ----------

function tar(file: string, dest: string) {
  return new Promise<void>((resolve, reject) =>
    execFile("tar", ["-xzf", file, "-C", dest, "--no-same-owner", "--no-same-permissions"], (err, _o, se) => (err ? reject(new Error(`tar: ${se || err.message}`)) : resolve())),
  );
}

async function install(c: LocalModelConfig, from?: string) {
  const bad = await upstreamProblems(c);
  if (bad.length) throw new Error(`not installing, the config doesn't match its publishers:\n- ${bad.join("\n- ")}`);
  for (const d of [STORE, path.join(STORE, "models"), path.join(STORE, "engine"), path.join(STORE, "archives"), path.join(STORE, "tmp")]) mkPrivate(d);
  const m = readManifest(STORE);
  const tmp = path.join(STORE, "tmp");

  // the engine: each archive kept by its hash, extracted into a directory named for them all
  const dir = engineDir(STORE, c);
  if (!m.engines[dir] || !fs.existsSync(dir)) {
    const work = dir + ".partial";
    fs.rmSync(work, { recursive: true, force: true });
    mkPrivate(work);
    for (const a of c.engine.archives) {
      const kept = path.join(STORE, "archives", `${a.sha256}.tar.gz`);
      if (!fs.existsSync(kept) || (await hashFile(kept)) !== a.sha256) {
        const part = path.join(tmp, `${a.sha256}.partial`);
        const got = await download(a.url, part, a.size, archiveName(a.url));
        if (got !== a.sha256) {
          fs.rmSync(part, { force: true });
          throw new Error(`${a.url} downloaded with sha256 ${got}, GitHub says ${a.sha256}: not used`);
        }
        fs.renameSync(part, kept);
        fs.chmodSync(kept, 0o400);
      }
      const sub = path.join(work, archiveName(a.url).replace(/\.tar\.gz$/, ""));
      mkPrivate(sub);
      await tar(kept, sub);
    }
    noWritesByOthers(work);
    const files = walk(work);
    const server = files.find((p) => path.basename(p) === "llama-server" && fs.statSync(p).mode & 0o100);
    if (!server) throw new Error(`no llama-server in ${c.engine.archives.map((a) => archiveName(a.url)).join(", ")}`);
    const libDirs = [...new Set(files.filter((p) => /\.so(\.\d+)*$/.test(p)).map((p) => path.dirname(p)))].sort();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(work, dir);
    const at = (p: string) => path.join(dir, path.relative(work, p));
    m.engines[dir] = {
      release: c.engine.release,
      commit: c.engine.commit,
      dir,
      server: at(server),
      libDirs: libDirs.map(at),
      archives: c.engine.archives.map((a) => a.sha256),
      urls: c.engine.archives.map((a) => a.url),
      tree: await treeHash(dir),
      verifiedAt: new Date().toISOString(),
    };
    saveManifest(m);
    say(`engine ${c.engine.release} in ${dir}`);
  } else say(`engine ${c.engine.release} already installed`);

  // the GGUFs, by hash
  for (const f of [c.model, ...(c.draft ? [c.draft] : [])]) await installHfFile(f, m, from);
  resolveInstall(c);
  say(`installed: ${c.id}`);
}

async function verify(c: LocalModelConfig) {
  const inst = resolveInstall(c);
  const bad: string[] = [];
  const pairs: [LocalModelConfig["model"], string][] = [[c.model, inst.model], ...(c.draft ? [[c.draft, inst.draft!] as [LocalModelConfig["model"], string]] : [])];
  for (const [f, p] of pairs) {
    const got = await hashFile(p);
    if (got === f.sha256) say(`ok  ${f.path}  ${got}`);
    else bad.push(`${p} has sha256 ${got}, the config ${f.sha256}`);
  }
  const e = readManifest(STORE).engines[engineDir(STORE, c)];
  for (const a of c.engine.archives) {
    const kept = path.join(STORE, "archives", `${a.sha256}.tar.gz`);
    const got = fs.existsSync(kept) ? await hashFile(kept) : "missing";
    if (got === a.sha256) say(`ok  ${archiveName(a.url)}  ${got}`);
    else bad.push(`${kept}: ${got}, the config ${a.sha256}`);
  }
  const tree = await treeHash(e.dir);
  if (tree === e.tree) say(`ok  extracted engine tree  ${tree}`);
  else bad.push(`the extracted engine in ${e.dir} has changed since it was installed`);
  if (bad.length) throw new Error(`verify failed:\n- ${bad.join("\n- ")}`);
  say("verified");
}

// ---------- a real start ----------

async function usedMb(): Promise<number> {
  const bin = fs.existsSync("/usr/lib/wsl/lib/nvidia-smi") ? "/usr/lib/wsl/lib/nvidia-smi" : "nvidia-smi";
  return new Promise((resolve) => execFile(bin, ["--query-gpu=memory.used", "--format=csv,noheader,nounits"], (err, out) => resolve(err ? NaN : Number(String(out).split("\n")[0]))));
}

/** Seconds until the research run's paused usage limit resets, from its log's last line; 0 if it isn't paused. */
function researchPausedFor(log = "/mnt/f/local-models/run.log"): number {
  try {
    const last = fs.readFileSync(log, "utf8").trimEnd().split("\n").pop() ?? "";
    const m = /PAUSED at the (5h|week) limit/.exec(last);
    const at = m && new RegExp(`'${m[1] === "5h" ? "reset5" : "resetw"}': (\\d+)`).exec(last);
    return at ? Math.max(0, Number(at[1]) - Date.now() / 1000) : 0;
  } catch {
    return 0;
  }
}

async function test(c: LocalModelConfig) {
  const inst = resolveInstall(c);
  // --while-paused: a test may borrow the GPU while the research run waits out a usage limit, if the card is idle and its
  // reset is more than 15 minutes off. The run's own log says so; a test lasts a few minutes. The brain itself never does this.
  const paused = process.argv.includes("--while-paused") ? researchPausedFor() : 0;
  const refused = await gpuRefusal(c.vramMb, paused > 15 * 60 ? { research: async () => "idle", freeMb: gpuFreeMb } : undefined);
  if (refused) throw new Error(`not testing: ${refused}${process.argv.includes("--while-paused") ? ` (the run's log ${paused > 0 ? `shows a pause with ${Math.round(paused / 60)} minutes left` : "shows no pause"})` : ""}`);
  const freeBefore = Number((await gpuFreeMb()).split("\n")[0]);
  const port = await freePort();
  let log = "";
  const proc = spawn(inst.server, serverArgs(c, inst, port), { env: serverEnv(c, inst), stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout!.on("data", (d) => (log += d));
  proc.stderr!.on("data", (d) => (log += d));
  const problems: string[] = [];
  const t0 = Date.now();
  try {
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`the server exited (${proc.exitCode}): ${log.trim().split("\n").slice(-5).join("\n")}`);
      if (Date.now() - t0 > 240_000) throw new Error("the server didn't come up in 4 minutes");
      const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    say(`up in ${((Date.now() - t0) / 1000).toFixed(0)} s on 127.0.0.1:${port}`);
    const own = ownsPort(proc.pid!, port);
    if (!own.ok) throw new Error(`the port isn't ours: ${own.why}`);
    say("the listener on the port is the server this started, and nothing else");
    const ask = async (body: object) => {
      const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "local", "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model: "local", max_tokens: 300, ...body }) });
      if (!r.ok) throw new Error(`/v1/messages: ${r.status} ${await r.text()}`);
      return r.json() as Promise<{ content: { type: string; text?: string; name?: string; input?: any }[] }>;
    };
    const tools = [{ name: "get_weather", description: "The weather in a city.", input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }];
    const a = await ask({ tools, messages: [{ role: "user", content: "What's the weather in Lisbon? Use the tool." }] });
    const call = a.content.find((b) => b.type === "tool_use");
    if (call?.name === "get_weather" && /lisbon/i.test(String(call.input?.city))) say(`tool call ok: ${JSON.stringify(call.input)}`);
    else problems.push(`no proper tool call: ${JSON.stringify(a.content).slice(0, 300)}`);
    const b = await ask({ messages: [{ role: "user", content: "What is 17 + 25? Reply with the number only." }] });
    const text = b.content.map((x) => x.text ?? "").join("").trim();
    if (/\b42\b/.test(text)) say(`plain answer ok: ${text}`);
    else problems.push(`wrong or garbled answer to 17 + 25: ${JSON.stringify(text).slice(0, 200)}`);
    const used = await usedMb();
    const free = Number((await gpuFreeMb()).split("\n")[0]);
    say(`GPU while serving: ${used} MiB used, ${free} MiB free (context ${contextSize(c)})`);
    if (!(free >= 1024)) problems.push(`under 1 GB of GPU memory left free (${free} MiB): lower -c or the KV cache type`);
    for (const l of log.split("\n")) {
      const s = promptStat(l);
      if (s && "prompt" in s) say(`server: prompt ${s.prompt} tokens${s.ctx ? ` of ${s.ctx}` : ""}`);
    }
  } finally {
    await terminate(proc);
  }
  await new Promise((r) => setTimeout(r, 3000));
  const freeAfter = Number((await gpuFreeMb()).split("\n")[0]);
  say(`stopped; GPU free ${freeAfter} MiB (was ${freeBefore} before the start)`);
  if (freeAfter < freeBefore - 512) problems.push("the GPU didn't get its memory back after the server stopped");
  if (problems.length) throw new Error(`test failed:\n- ${problems.join("\n- ")}`);
  say("test passed");
}

// ---------- another model ----------

async function candidate() {
  const repo = flag("--repo");
  const revision = flag("--revision");
  const modelFile = flag("--model");
  const out = flag("--out");
  if (!repo || !revision || !modelFile || !out) throw new Error("candidate needs --repo, --revision, --model and --out");
  // the llama.cpp entry to start from: --pick NAME, or the first one in the file
  const baseFile = flag("--base") ?? CONFIG_FILE;
  const raw = JSON.parse(fs.readFileSync(baseFile, "utf8"));
  const base = llamaOnly(loadConfig(baseFile, pick ?? (raw.configs ? Object.keys(raw.configs).find((n) => (raw.configs[n].kind ?? "llama") === "llama") : undefined)).config);
  const hf = await hfRevision(repo, revision);
  const pin = (p: string) => {
    const f = hf.files.get(p);
    if (!f?.sha256) throw new Error(`${repo}@${revision} has no LFS file ${p}`);
    return { repo, revision: hf.commit, path: p, sha256: f.sha256, size: f.size };
  };
  const release = flag("--release") ?? base.engine.release;
  const variant = flag("--variant") ?? "ubuntu-cuda-12.8-x64";
  const gh = await githubRelease(release);
  const names = [`llama-${release}-bin-${variant}.tar.gz`, ...(variant.includes("cuda") ? [`cudart-llama-${release}-bin-${variant}.tar.gz`] : [])];
  const archives = names.map((n) => {
    const a = gh.assets.get(n);
    if (!a?.sha256) throw new Error(`${release} has no asset ${n} with a digest`);
    return { url: a.url, sha256: a.sha256, size: a.size };
  });
  const draftFile = process.argv.includes("--no-draft") ? undefined : flag("--draft");
  let args = flag("--args") ? (JSON.parse(flag("--args")!) as string[]) : [...base.args];
  if (!draftFile) args = dropFlags(args, ["--spec-type", "--spec-draft-ngl", "--spec-draft-n-max"]);
  const ctx = flag("--context");
  if (ctx) args = [...dropFlags(args, ["-c", "--ctx-size"]), "-c", ctx];
  const next = parseConfig(
    JSON.stringify({
      ...base,
      id: `${repo}/${modelFile}${draftFile ? "+draft" : ""}@${release}`,
      engine: { release, commit: gh.commit, archives },
      model: pin(modelFile),
      draft: draftFile ? pin(draftFile) : undefined,
      args,
    }),
  );
  fs.writeFileSync(out, JSON.stringify(next, null, 2) + "\n");
  say(`wrote ${out}: ${next.id}`);
}

/** Without these flags and their values. */
function dropFlags(args: string[], names: string[]) {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i])) i++;
    else out.push(args[i]);
  }
  return out;
}

/**
 * A candidate (one llama.cpp config) through install, verify and test, then into the config file: as the whole file in
 * the older one-config form, or as the entry --as NAME (default: the entry it replaces, by kind) in the newer one. The
 * default entry is left as it is unless --default.
 */
async function promote(file: string, from?: string) {
  const text = fs.readFileSync(file, "utf8");
  const config = llamaOnly(parseConfig(text));
  await install(config, from);
  await verify(config);
  await test(config);
  const keep = path.join(STORE, "previous-configs");
  mkPrivate(keep);
  if (fs.existsSync(CONFIG_FILE)) fs.copyFileSync(CONFIG_FILE, path.join(keep, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
  const current = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  if (!current.configs) fs.writeFileSync(CONFIG_FILE, text);
  else {
    const name = flag("--as") ?? Object.keys(current.configs).find((n) => (current.configs[n].kind ?? "llama") === "llama");
    if (!name) throw new Error("promote: name the entry with --as NAME");
    current.configs[name] = { kind: "llama", ...JSON.parse(text) };
    if (process.argv.includes("--default")) current.default = name;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(current, null, 2) + "\n");
  }
  say(`promoted ${config.id} into ${CONFIG_FILE}. A running local server restarts on it at its next idle turn; commit the config so it's on record.`);
}

async function status() {
  const { config, name } = loadConfig(CONFIG_FILE, pick);
  say(`config ${CONFIG_FILE}${name ? ` [${name}]` : ""}: ${config.id} on ${config.kind}, context ${contextSize(config)}`);
  if (config.kind === "remote") return say(`runs on ${config.machine} through outpost ${config.outpost}, at ${config.baseUrl} as ${config.modelName}; its status: ${config.commands.status} there`);
  if (config.kind === "strata") strataStatus(config);
  else
    try {
      const i = resolveInstall(config);
      say(`installed: ${i.server}\n  model ${i.model}${i.draft ? `\n  draft ${i.draft}` : ""}`);
    } catch (e) {
      say(`not installed: ${(e as Error).message}`);
    }
  say(`research run in hq-lab: ${await researchInLab()}`);
  say(`GPU free: ${(await gpuFreeMb()) || "unknown"} MiB`);
}

const cmd = process.argv[2];
const file = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : CONFIG_FILE;
const from = flag("--from");
const pick = flag("--pick"); // an entry of the config file other than its default
const picked = () => pcOnly(loadConfig(file, pick).config);
const jobs: Record<string, () => Promise<void>> = {
  check: async () => {
    const c = picked();
    const bad = c.kind === "strata" ? await strataProblems(c) : await upstreamProblems(c);
    if (bad.length) throw new Error(`- ${bad.join("\n- ")}`);
    say("every hash matches its publisher");
  },
  install: () => {
    const c = picked();
    return c.kind === "strata" ? installStrata(c, from) : install(c, from);
  },
  verify: () => {
    const c = picked();
    return c.kind === "strata" ? verifyStrata(c) : verify(c);
  },
  test: () => {
    const c = picked();
    return c.kind === "strata" ? testStrata(c) : test(c);
  },
  candidate,
  promote: () => {
    if (file === CONFIG_FILE) throw new Error("promote takes a candidate config file (see candidate)");
    return promote(file, from);
  },
  status,
};

const job = jobs[cmd];
if (!job) {
  console.error(`usage: local-model ${Object.keys(jobs).join("|")} ... (docs/local-brain.md)`);
  process.exit(2);
}

/**
 * An install builds CUDA code for an hour and fetches tens of GB. Started from inside headquarters.service (as
 * G.A.R.T.H.'s shell is), it would share HQ's cgroup: it competes with HQ for memory and dies whenever the
 * service stops. So it re-runs itself in its own user scope, at low CPU and IO priority, and HQ is untouched.
 */
function leaveHqService(): boolean {
  if (cmd !== "install" || process.env.HQ_LOCAL_MODEL_SCOPED) return false;
  let cg = "";
  try {
    cg = fs.readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    return false;
  }
  if (!/headquarters\.service/.test(cg)) return false;
  const env = { ...process.env, HQ_LOCAL_MODEL_SCOPED: "1", XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid!()}` };
  const r = spawnSync(
    "systemd-run",
    ["--user", "--scope", "--quiet", "--unit", `hq-local-model-install-${Date.now()}`, "nice", "-n", "15", "ionice", "-c", "3", process.execPath, ...process.execArgv, ...process.argv.slice(1)],
    { stdio: "inherit", env },
  );
  if (r.error || r.status === null) throw new Error(`could not leave headquarters.service: ${r.error?.message ?? r.signal}; run the install from a normal terminal`);
  process.exit(r.status);
}
leaveHqService();

job().then(
  () => process.exit(0),
  (e) => {
    console.error(`\n${(e as Error).message}`);
    process.exit(1);
  },
);
