/**
 * Strata for the Local brain (docs/local-brain.md): built here from a pinned commit with our patches, and Gyro-S
 * prepared by that build's own tools. Run through `pnpm -C apps/hq local-model install|verify|test|check`.
 *
 * Nothing comes from hq-lab but, optionally, the GGUF's bytes, kept only if their sha256 is Hugging Face's. The source
 * is git at a commit, checked after checkout; every wheel is checked against the sha256 PyPI publishes before pip
 * installs it, from the downloaded file with no index; the MTP tensors are checked by Strata's own fetch tool against
 * the hashes pinned in its source, at the revision the config names.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalServer, realDeps, type LocalFailure } from "./garth-local.js";
import { hfRevision, installHfFile, json, mkPrivate, noWritesByOthers, saveManifest, say, treeHash, UA } from "./local-model-fetch.js";
import {
  PATCH_DIR,
  STORE,
  gpuFreeMb,
  gpuUsedMb,
  hashFile,
  preparedDir,
  ramAvailableMb,
  readManifest,
  resolveStrata,
  strataCuda,
  strataDir,
  type Manifest,
  type StrataBuild,
  type StrataConfig,
} from "./local-model.js";

const noGit = (n: string) => n === ".git";

/** Run a command, its output shown, failing with its last lines. No shell. */
function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  say(`$ ${[cmd, ...args].join(" ")}`);
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? { PATH: "/usr/bin:/bin", HOME: process.env.HOME, LANG: "C.UTF-8" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const tee = (d: Buffer) => {
      process.stdout.write(d);
      out = (out + d.toString()).slice(-20_000);
    };
    p.stdout!.on("data", tee);
    p.stderr!.on("data", tee);
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(cmd)} exited ${code}: ${out.trim().split("\n").slice(-8).join("\n")}`))));
  });
}

const capture = (cmd: string, args: string[], cwd?: string) =>
  new Promise<string>((resolve, reject) => execFile(cmd, args, { cwd, env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME } }, (e, o) => (e ? reject(e) : resolve(String(o).trim()))));

// ---------- what the publishers say ----------

async function githubCommit(repoUrl: string, sha: string): Promise<boolean> {
  const repo = /github\.com\/([^/]+\/[^/.]+)/.exec(repoUrl)![1];
  try {
    return (await json(`https://api.github.com/repos/${repo}/commits/${sha}`)).sha === sha;
  } catch {
    return false;
  }
}

/** A pinned wheel's files on PyPI with their sha256. */
async function pypiFiles(name: string, version: string): Promise<Map<string, { sha256: string; url: string }>> {
  const j = await json(`https://pypi.org/pypi/${name}/${version}/json`);
  return new Map((j.urls ?? []).map((u: any) => [u.filename, { sha256: u.digests.sha256, url: u.url }]));
}

export async function strataProblems(c: StrataConfig): Promise<string[]> {
  const bad: string[] = [];
  if (await githubCommit(c.engine.repo, c.engine.commit)) say(`ok  Strata commit ${c.engine.commit} (GitHub)`);
  else bad.push(`GitHub has no commit ${c.engine.commit} in ${c.engine.repo}`);
  if (await githubCommit(c.engine.ggml.repo, c.engine.ggml.commit)) say(`ok  llama.cpp (ggml) commit ${c.engine.ggml.commit} (GitHub)`);
  else bad.push(`GitHub has no commit ${c.engine.ggml.commit} in ${c.engine.ggml.repo}`);
  const hf = await hfRevision(c.model.repo, c.model.revision);
  const up = hf.files.get(c.model.path);
  if (hf.commit !== c.model.revision) bad.push(`${c.model.repo}@${c.model.revision} resolves to ${hf.commit}: pin the commit`);
  else if (!up?.sha256) bad.push(`Hugging Face publishes no LFS sha256 for ${c.model.path}`);
  else if (up.sha256 !== c.model.sha256 || up.size !== c.model.size) bad.push(`${c.model.path}: Hugging Face says ${up.sha256} (${up.size} bytes), the config ${c.model.sha256} (${c.model.size})`);
  else say(`ok  ${c.model.repo}@${c.model.revision.slice(0, 12)} ${c.model.path}  sha256 ${c.model.sha256}  (Hugging Face LFS oid)`);
  if (c.mtp) {
    const q = await hfRevision(c.mtp.repo, c.mtp.revision);
    if (q.commit !== c.mtp.revision) bad.push(`${c.mtp.repo}@${c.mtp.revision} resolves to ${q.commit}`);
    else say(`ok  MTP source ${c.mtp.repo}@${c.mtp.revision.slice(0, 12)} (Hugging Face)`);
  }
  for (const w of [`pip==${c.engine.pip}`, ...c.engine.wheels]) {
    const [n, v] = w.split("==");
    const files = await pypiFiles(n, v).catch(() => new Map());
    if (!files.size) bad.push(`PyPI has no ${w}`);
  }
  for (const p of c.engine.patches) {
    const f = path.join(PATCH_DIR, p.file);
    const got = fs.existsSync(f) ? await hashFile(f) : "missing";
    if (got !== p.sha256) bad.push(`${f}: sha256 ${got}, the config ${p.sha256}`);
    else say(`ok  patch ${p.file}  ${got}`);
  }
  return bad;
}

// ---------- the build ----------

async function cloneAt(repo: string, commit: string, dest: string) {
  await run("git", ["clone", "--no-checkout", "--quiet", repo, dest]);
  await run("git", ["-C", dest, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit]);
  const head = await capture("git", ["-C", dest, "rev-parse", "HEAD"]);
  if (head !== commit) throw new Error(`${repo} checked out at ${head}, not ${commit}`);
  if (await capture("git", ["-C", dest, "status", "--porcelain"])) throw new Error(`${dest} isn't clean after checkout`);
}

/** pip itself, from its PyPI wheel (this distro's Python has no ensurepip), checked before it runs. */
async function bootstrapPip(c: StrataConfig, python: string, tmp: string) {
  const files = await pypiFiles("pip", c.engine.pip);
  const name = [...files.keys()].find((f) => f.endsWith("-py3-none-any.whl"));
  if (!name) throw new Error(`PyPI has no wheel for pip ${c.engine.pip}`);
  const whl = path.join(tmp, name);
  const r = await fetch(files.get(name)!.url, { headers: UA });
  if (!r.ok) throw new Error(`pip wheel: ${r.status}`);
  fs.writeFileSync(whl, Buffer.from(await r.arrayBuffer()), { mode: 0o600 });
  const got = await hashFile(whl);
  if (got !== files.get(name)!.sha256) throw new Error(`${name} has sha256 ${got}, PyPI says ${files.get(name)!.sha256}`);
  await run(python, ["-I", path.join(whl, "pip"), "install", "--quiet", "--no-index", "--no-deps", "--no-cache-dir", whl]);
  return { file: name, sha256: got, url: files.get(name)!.url };
}

/**
 * The runtime packages from Strata's requirements.txt (pinned there) and the config's build tools and CUDA wheels:
 * downloaded with no dependencies resolved behind our back, each file checked against PyPI's sha256, then installed
 * from those files alone.
 */
async function installWheels(c: StrataConfig, python: string, src: string, work: string) {
  const reqs = fs
    .readFileSync(path.join(src, "requirements.txt"), "utf8")
    .split("\n")
    .map((l) => l.replace(/#.*$/, "").trim())
    .filter(Boolean);
  for (const r of reqs) if (!/^[A-Za-z0-9._-]+==[^\s;]+(\s*;.*)?$/.test(r)) throw new Error(`Strata's requirements.txt has an unpinned line: ${r}`);
  const file = path.join(work, "requirements-hq.txt");
  fs.writeFileSync(file, [...reqs, ...c.engine.wheels].join("\n") + "\n", { mode: 0o600 });
  const dir = path.join(work, "wheels");
  mkPrivate(dir);
  await run(python, ["-I", "-m", "pip", "download", "--quiet", "--no-deps", "--only-binary=:all:", "--no-cache-dir", "-d", dir, "-r", file]);
  const out: { file: string; sha256: string; url: string }[] = [];
  for (const f of fs.readdirSync(dir).sort()) {
    const m = /^([A-Za-z0-9_.]+?)-([0-9][^-]*)-/.exec(f);
    if (!m || !f.endsWith(".whl")) throw new Error(`pip downloaded ${f}, which isn't a wheel`);
    const pub = (await pypiFiles(m[1].replace(/_/g, "-"), m[2])).get(f);
    const got = await hashFile(path.join(dir, f));
    if (!pub) throw new Error(`${f} isn't a file PyPI publishes for ${m[1]} ${m[2]}`);
    if (pub.sha256 !== got) throw new Error(`${f} has sha256 ${got}, PyPI says ${pub.sha256}`);
    say(`ok  ${f}  ${got}  (PyPI)`);
    out.push({ file: f, sha256: got, url: pub.url });
  }
  await run(python, ["-I", "-m", "pip", "install", "--quiet", "--no-index", "--no-deps", "--no-cache-dir", ...out.map((w) => path.join(dir, w.file))]);
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

async function buildStrata(c: StrataConfig, dir: string, m: Manifest) {
  // built where it will run (CMake records absolute paths), and used only once the manifest records it
  fs.rmSync(dir, { recursive: true, force: true });
  mkPrivate(dir);
  const src = path.join(dir, "src");
  const ggml = path.join(dir, "deps", "llama.cpp");
  await cloneAt(c.engine.repo, c.engine.commit, src);
  const tag = /strata_llamacpp[\s\S]*?GIT_TAG\s+([0-9a-f]{40})/.exec(fs.readFileSync(path.join(src, "CMakeLists.txt"), "utf8"))?.[1];
  if (tag !== c.engine.ggml.commit) throw new Error(`Strata ${c.engine.commit.slice(0, 12)} pins llama.cpp ${tag}, the config ${c.engine.ggml.commit}`);
  mkPrivate(path.dirname(ggml));
  await cloneAt(c.engine.ggml.repo, c.engine.ggml.commit, ggml);
  const patches: StrataBuild["patches"] = [];
  for (const p of c.engine.patches) {
    const f = path.join(PATCH_DIR, p.file);
    if ((await hashFile(f)) !== p.sha256) throw new Error(`${f} isn't the patch the config names`);
    await run("git", ["-C", src, "apply", "--check", f]);
    await run("git", ["-C", src, "apply", f]);
    patches.push({ file: p.file, sha256: p.sha256, about: fs.readFileSync(f, "utf8").split("\n")[0] });
  }
  const venv = path.join(dir, "venv");
  await run("/usr/bin/python3", ["-I", "-m", "venv", "--without-pip", venv]);
  const python = path.join(venv, "bin", "python");
  const work = path.join(dir, "work");
  mkPrivate(work);
  const pip = await bootstrapPip(c, python, work);
  const wheels = [pip, ...(await installWheels(c, python, src, work))];
  const cu = strataCuda(venv);
  if (!fs.existsSync(path.join(cu, "bin", "nvcc"))) throw new Error(`the CUDA wheels gave no nvcc in ${cu}`);
  // the wheels put the toolkit's libraries in lib/, and nvcc links against lib64/ (libcudart_static, libcudadevrt):
  // the same link a toolkit install has, and the one hq-lab's build had by hand
  if (!fs.existsSync(path.join(cu, "lib64"))) fs.symlinkSync("lib", path.join(cu, "lib64"));
  // and only versioned names (libcudart.so.13): CMake's FindCUDAToolkit looks for the plain libcudart.so, libcublas.so
  // and so on, as a toolkit install provides them
  for (const f of fs.readdirSync(path.join(cu, "lib"))) {
    const m = /^(lib[\w.+-]+?\.so)\.\d+$/.exec(f);
    if (m && !fs.existsSync(path.join(cu, "lib", m[1]))) fs.symlinkSync(f, path.join(cu, "lib", m[1]));
  }
  const env = { PATH: [path.join(cu, "bin"), path.join(venv, "bin"), "/usr/bin", "/bin"].join(":"), HOME: process.env.HOME, LANG: "C.UTF-8" };
  const build = path.join(dir, "build");
  await run(
    path.join(venv, "bin", "cmake"),
    [
      "-S", src, "-B", build, "-G", "Ninja", `-DCMAKE_MAKE_PROGRAM=${path.join(venv, "bin", "ninja")}`,
      "-DCMAKE_BUILD_TYPE=Release", "-DSTRATA_ENABLE_CUDA=ON", `-DCMAKE_CUDA_ARCHITECTURES=${c.engine.cudaArch}`,
      `-DCMAKE_CUDA_COMPILER=${path.join(cu, "bin", "nvcc")}`, `-DCUDAToolkit_ROOT=${cu}`, `-DSTRATA_GGML_DIR=${ggml}`, "-DSTRATA_BUILD_TESTS=OFF",
    ],
    { env },
  );
  await run(path.join(venv, "bin", "cmake"), ["--build", build, "--target", "strata", "-j", String(Math.max(1, Math.min(4, Math.floor(os.cpus().length / 4))))], { env });
  const exe = path.join(build, "strata");
  if (!fs.existsSync(exe)) throw new Error(`the build made no ${exe}`);
  fs.rmSync(work, { recursive: true, force: true });
  noWritesByOthers(dir);
  m.strata ??= {};
  m.strata[dir] = {
    dir,
    repo: c.engine.repo,
    commit: c.engine.commit,
    ggml: c.engine.ggml,
    patches,
    cudaArch: c.engine.cudaArch,
    wheels,
    python,
    exe,
    exeSha256: await hashFile(exe),
    srcTree: await treeHash(src, noGit),
    builtAt: new Date().toISOString(),
  };
  saveManifest(m);
  say(`Strata ${c.engine.commit.slice(0, 12)} built: ${exe}`);
}

// ---------- preparing the model ----------

/** What Strata's setup.py does for Gyro on Linux (its --family gyro path): the pack, its experts, and the MTP head. */
async function prepareModel(c: StrataConfig, dir: string, pdir: string, gguf: string, m: Manifest) {
  const src = path.join(dir, "src");
  const python = m.strata![dir].python;
  if (c.mtp) {
    const fetcher = fs.readFileSync(path.join(src, "tools", "mtp_fetch.py"), "utf8");
    if (!fetcher.includes(`PINNED_REVISION = "${c.mtp.revision}"`)) throw new Error(`Strata's tools/mtp_fetch.py doesn't pin ${c.mtp.repo}@${c.mtp.revision}`);
    if (!fetcher.includes(c.mtp.repo)) throw new Error(`Strata's tools/mtp_fetch.py doesn't read ${c.mtp.repo}`);
  }
  fs.rmSync(pdir, { recursive: true, force: true });
  mkPrivate(pdir);
  const env = {
    PATH: [path.join(dir, "venv", "bin"), "/usr/bin", "/bin"].join(":"),
    HOME: process.env.HOME,
    LANG: "C.UTF-8",
    PYTHONNOUSERSITE: "1",
    STRATA_UPDATE_CHECK: "0",
    STRATA_GGUF_PY: path.join(dir, "deps", "llama.cpp", "gguf-py"),
  };
  const pack = path.join(pdir, "pack");
  const mtp = path.join(pdir, "mtp");
  const steps: string[][] = [
    ["tools/iq_pack.py", "--gguf", gguf, "--out", pack, "--compat-bf16"],
    ["tools/iq_pack.py", "--gguf", gguf, "--out", pack, "--experts-bin", "--compat-bf16"],
    ...(c.mtp
      ? [
          ["tools/mtp_fetch.py", "inventory", "--out", mtp],
          ["tools/mtp_fetch.py", "fetch", "--out", mtp],
          ["tools/mtp_fetch.py", "verify", "--out", mtp],
          ["tools/mtp_pack.py", "--src", mtp, "--experts", c.mtp.experts, "--out", path.join(mtp, `mtp-${c.mtp.experts}.gguf`)],
          ["tools/mtp_rt.py", "--gguf", path.join(mtp, `mtp-${c.mtp.experts}.gguf`), "--out", path.join(mtp, "rt")],
        ]
      : []),
  ];
  for (const s of steps) await run(python, ["-I", "-B", ...s], { cwd: src, env });
  if (c.mtp) fs.copyFileSync(path.join(src, "data", "draft_vocab.bin"), path.join(mtp, "rt", "draft_vocab.bin"));
  noWritesByOthers(pdir);
  m.prepared ??= {};
  m.prepared[pdir] = {
    dir: pdir,
    model: c.model.sha256,
    strataCommit: c.engine.commit,
    mtp: c.mtp,
    packTree: await treeHash(pack),
    mtpTree: c.mtp ? await treeHash(path.join(mtp, "rt")) : undefined,
    steps: steps.map((s) => s.join(" ")),
    preparedAt: new Date().toISOString(),
  };
  saveManifest(m);
  say(`prepared ${pdir}`);
}

export async function installStrata(c: StrataConfig, from?: string) {
  const bad = await strataProblems(c);
  if (bad.length) throw new Error(`not installing, the config doesn't match its publishers:\n- ${bad.join("\n- ")}`);
  for (const d of [STORE, path.join(STORE, "models"), path.join(STORE, "strata"), path.join(STORE, "prepared"), path.join(STORE, "tmp"), path.join(STORE, "run")]) mkPrivate(d);
  const m = readManifest(STORE);
  const dir = strataDir(STORE, c);
  if (!m.strata?.[dir] || !fs.existsSync(m.strata[dir].exe)) await buildStrata(c, dir, m);
  else say(`Strata ${c.engine.commit.slice(0, 12)} already built`);
  const gguf = await installHfFile(c.model, m, from);
  const pdir = preparedDir(STORE, c);
  if (!m.prepared?.[pdir]) await prepareModel(c, dir, pdir, gguf, m);
  else say("the model is already prepared");
  resolveStrata(c);
  say(`installed: ${c.id}`);
}

export async function verifyStrata(c: StrataConfig) {
  const i = resolveStrata(c);
  const m = readManifest(STORE);
  const b = m.strata![i.dir];
  const p = m.prepared![preparedDir(STORE, c)];
  const bad: string[] = [];
  const check = async (what: string, got: Promise<string>, want: string) => {
    const g = await got;
    if (g === want) say(`ok  ${what}  ${g}`);
    else bad.push(`${what}: ${g}, recorded ${want}`);
  };
  await check(c.model.path, hashFile(i.gguf), c.model.sha256);
  await check("Strata binary", hashFile(b.exe), b.exeSha256);
  await check("patched source tree", treeHash(i.src, noGit), b.srcTree);
  await check("source commit", capture("git", ["-C", i.src, "rev-parse", "HEAD"]), c.engine.commit);
  await check("pack", treeHash(i.pack), p.packTree);
  if (i.mtpRt && p.mtpTree) await check("MTP head", treeHash(i.mtpRt), p.mtpTree);
  if (bad.length) throw new Error(`verify failed:\n- ${bad.join("\n- ")}`);
  say("verified");
}

/**
 * A real start, as the brain does one: cold, through the brain's own server code, on a fresh port with a fresh key,
 * the port checked. Then a tool call (streamed, as Claude Code asks) and a plain question, the speed from the engine's
 * log, and a stop that has to clear: no process left, the GPU back where it was.
 */
export async function testStrata(c: StrataConfig) {
  const failures: LocalFailure[] = [];
  const srv = new LocalServer({ ...realDeps(), loadConfig: () => ({ config: c, text: JSON.stringify(c) }) });
  srv.onFailure = (f) => failures.push(f);
  const before = await gpuUsedMb();
  const ramBefore = ramAvailableMb();
  say(`GPU before: ${before} MiB in use, ${await gpuFreeMb()} MiB free; ${(ramBefore / 1024).toFixed(1)} GB of memory free`);
  const t0 = Date.now();
  const up = await srv.acquire("local-model-test");
  if (!up) throw new Error(`it didn't start: ${failures.map((f) => f.why).join("; ")}`);
  say(`up in ${((Date.now() - t0) / 1000).toFixed(0)} s on ${srv.url()}; the listener on the port is the server this started, and nothing else`);
  const problems: string[] = [];
  try {
    const headers = { "content-type": "application/json", authorization: `Bearer ${srv.apiKey()}`, "anthropic-version": "2023-06-01" };
    const denied = await fetch(`${srv.url()}/v1/messages`, { method: "POST", headers: { ...headers, authorization: "Bearer wrong" }, body: "{}" });
    if (denied.status === 401) say("a request without its key is refused (401)");
    else problems.push(`a request with the wrong key got ${denied.status}, not 401`);
    const tools = [{ name: "get_weather", description: "The weather in a city.", input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }];
    const t1 = Date.now();
    const r = await fetch(`${srv.url()}/v1/messages`, { method: "POST", headers, body: JSON.stringify({ model: "local", max_tokens: 300, stream: true, tools, messages: [{ role: "user", content: "What's the weather in Lisbon? Use the tool." }] }) });
    const sse = await r.text();
    const started = /"content_block_start".*?"type":\s*"tool_use".*?"name":\s*"get_weather"/s.test(sse);
    const args = [...sse.matchAll(/"partial_json":\s*"((?:[^"\\]|\\.)*)"/g)].map((x) => JSON.parse(`"${x[1]}"`)).join("");
    if (started && /lisbon/i.test(args)) say(`streamed tool call ok in ${((Date.now() - t1) / 1000).toFixed(1)} s: get_weather ${args}`);
    else problems.push(`no proper streamed tool call: ${sse.slice(0, 400)}`);
    if (!/"stop_reason":\s*"tool_use"/.test(sse)) problems.push("the stream didn't end with stop_reason tool_use");
    const t2 = Date.now();
    const b = (await (await fetch(`${srv.url()}/v1/messages`, { method: "POST", headers, body: JSON.stringify({ model: "local", max_tokens: 50, messages: [{ role: "user", content: "What is 17 + 25? Reply with the number only." }] }) })).json()) as { content: { text?: string }[] };
    const text = b.content?.map((x) => x.text ?? "").join("").trim();
    if (/\b42\b/.test(text)) say(`plain answer ok in ${((Date.now() - t2) / 1000).toFixed(1)} s: ${text}`);
    else problems.push(`wrong or garbled answer to 17 + 25: ${JSON.stringify(text).slice(0, 200)}`);
    say(`GPU while serving: ${await gpuUsedMb()} MiB in use; ${(ramAvailableMb() / 1024).toFixed(1)} GB of memory free`);
    srv.end(); // reads the engine's per-request lines into the log
  } finally {
    const r = await srv.release("local-model-test");
    say(`stopped: ${r.detail ?? ""}`);
    if (!r.ok) problems.push(`the stop didn't clear: ${r.why}`);
  }
  say(`GPU after: ${await gpuUsedMb()} MiB in use (was ${before}); ${(ramAvailableMb() / 1024).toFixed(1)} GB of memory free (was ${(ramBefore / 1024).toFixed(1)})`);
  if (problems.length) throw new Error(`test failed:\n- ${problems.join("\n- ")}`);
  say("test passed");
}

export function strataStatus(c: StrataConfig) {
  try {
    const i = resolveStrata(c);
    say(`installed: ${i.exe}\n  model ${i.gguf}\n  pack ${i.pack}${i.mtpRt ? `\n  MTP ${i.mtpRt}` : ""}`);
    const b = readManifest(STORE).strata![i.dir];
    say(`  built ${b.builtAt} from ${b.commit}, patches: ${b.patches.map((p) => `${p.file} (${p.about})`).join(", ") || "none"}`);
  } catch (e) {
    say(`not installed: ${(e as Error).message}`);
  }
  say(`memory free: ${(ramAvailableMb() / 1024).toFixed(1)} GB; the model needs about ${(c.ramMb / 1024).toFixed(1)}`);
}
