/**
 * Fetching into the Local brain's store, shared by the llama.cpp and Strata installs (local-model-cli.ts,
 * local-model-strata.ts). Every byte is hashed as it is written, and nothing is kept unless that hash is the publisher's.
 */
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MANIFEST, STORE, hashFile, modelPath, type Manifest } from "./local-model.js";

export const UA = { "user-agent": "headquarters-local-model" };
const LAB_WSL = process.env.GARTH_LOCAL_WSL ?? "/mnt/c/Windows/System32/wsl.exe";
const LAB_DISTRO = process.env.GARTH_LOCAL_DISTRO ?? "hq-lab";
export const say = (s: string) => console.log(s);

export async function json(url: string): Promise<any> {
  const r = await fetch(url, { headers: { ...UA, accept: "application/json" } });
  if (!r.ok) throw new Error(`${url}: ${r.status} ${r.statusText}`);
  return r.json();
}

export async function hfRevision(repo: string, revision: string) {
  const j = await json(`https://huggingface.co/api/models/${repo}/revision/${encodeURIComponent(revision)}?blobs=true`);
  const files = new Map<string, { sha256?: string; size: number }>();
  for (const s of j.siblings ?? []) files.set(s.rfilename, { sha256: s.lfs?.sha256, size: s.lfs?.size ?? s.size });
  return { commit: String(j.sha), files };
}

export function mkPrivate(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/** Write a stream to `dest`, hashing exactly the bytes written. The hash is the copy's, whatever the source does meanwhile. */
export async function writeHashed(src: Readable, dest: string, size: number, label: string): Promise<string> {
  const h = crypto.createHash("sha256");
  let done = 0;
  let shown = -1;
  const tap = new Transform({
    transform(chunk: Buffer, _e, cb) {
      h.update(chunk);
      done += chunk.length;
      const pct = Math.floor((done / size) * 20) * 5;
      if (pct !== shown) process.stdout.write(`\r${label}: ${(shown = pct)}%   `);
      cb(null, chunk);
    },
  });
  await pipeline(src, tap, fs.createWriteStream(dest, { mode: 0o600 }));
  process.stdout.write("\n");
  return h.digest("hex");
}

export async function download(url: string, dest: string, size: number, label: string) {
  const r = await fetch(url, { headers: UA, redirect: "follow" });
  if (!r.ok || !r.body) throw new Error(`${url}: ${r.status} ${r.statusText}`);
  return writeHashed(Readable.fromWeb(r.body as any), dest, size, label);
}

export function walk(dir: string, out: string[] = [], skip: (name: string) => boolean = () => false): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out, skip);
    else out.push(p);
  }
  return out;
}

/** One hash for a tree: every regular file's path and hash, and every symlink's target. skip leaves names out (".git"). */
export async function treeHash(dir: string, skip?: (name: string) => boolean): Promise<string> {
  const lines: string[] = [];
  for (const p of walk(dir, [], skip).sort()) {
    const rel = path.relative(dir, p);
    const s = fs.lstatSync(p);
    lines.push(s.isSymbolicLink() ? `${rel}\0-> ${fs.readlinkSync(p)}` : `${rel}\0${await hashFile(p)}`);
  }
  return crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** Nothing in the tree writable by group or others, whatever the archive or build said. */
export function noWritesByOthers(p: string) {
  const s = fs.lstatSync(p);
  if (s.isSymbolicLink()) return;
  if (s.mode & 0o022) fs.chmodSync(p, s.mode & 0o7777 & ~0o022);
  if (s.isDirectory()) for (const e of fs.readdirSync(p)) noWritesByOthers(path.join(p, e));
}

export function saveManifest(m: Manifest) {
  const tmp = MANIFEST(STORE) + ".partial";
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, MANIFEST(STORE));
}

/** Room to keep free on the Windows drive after a write: Windows and WSL both misbehave close to full. */
const HOST_MARGIN = 30 * 2 ** 30;

/**
 * In WSL the distro's disk is a growing ext4.vhdx on a Windows drive. df inside shows the virtual disk (about 1 TB
 * free) while the Windows drive under it may be nearly full; when Windows can't grow the file, the whole WSL VM
 * dies, HQ with it (2026-11-06: a 58 GB model copy filled C: and took WSL down). So refuse a big write unless the
 * Windows drive has room for it plus a margin. HQ_WSL_HOST_DRIVE names the drive's mount (default:
 * the drive holding this distro, read from WSL's registry entry); "off" turns the check off.
 */
/** The mount of the Windows drive holding this distro's ext4.vhdx, from WSL's registry entry (the distro can be moved). */
function distroDrive(): string | undefined {
  const name = (process.env.WSL_DISTRO_NAME || "Debian").replace(/'/g, "");
  const ps = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
  const cmd = `Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss | % { Get-ItemProperty $_.PSPath } | ? { $_.DistributionName -eq '${name}' } | % { $_.BasePath }`;
  try {
    const out = execFileSync(ps, ["-NoProfile", "-Command", cmd], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
    const m = /([A-Za-z]):\\/.exec(out);
    return m ? `/mnt/${m[1].toLowerCase()}` : undefined;
  } catch {
    return undefined;
  }
}

export function hostRoomFor(bytes: number, what: string) {
  if (process.env.HQ_WSL_HOST_DRIVE === "off") return;
  let wsl = false;
  try {
    wsl = /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    /* not Linux */
  }
  if (!wsl) return;
  const mount = process.env.HQ_WSL_HOST_DRIVE || distroDrive() || "/mnt/c";
  if (!fs.existsSync(mount)) return;
  const s = fs.statfsSync(mount);
  const free = s.bavail * s.bsize;
  const need = bytes + HOST_MARGIN;
  const gb = (n: number) => `${Math.round(n / 2 ** 30)} GB`;
  if (free < need)
    throw new Error(
      `${what} needs ${gb(bytes)}, but the Windows drive under WSL (${mount}) has only ${gb(free)} free, and ${gb(HOST_MARGIN)} must stay free. ` +
        `Filling it crashes WSL and Headquarters. Free space there, or move the distro to a bigger drive (wsl --manage <distro> --move), then set HQ_WSL_HOST_DRIVE to that drive's mount.`,
    );
}

export interface HfPin {
  repo: string;
  revision: string;
  path: string;
  sha256: string;
  size: number;
}

/**
 * A Hugging Face file into models/<sha256>.gguf. With `from`, a file of the same name there is copied and kept only if
 * the copy's sha256 is the publisher's; otherwise it's downloaded from huggingface.co, and kept only if that matches.
 */
export async function installHfFile(f: HfPin, m: Manifest, from?: string) {
  const dest = modelPath(STORE, f.sha256);
  if (m.files[f.sha256] && fs.existsSync(dest) && fs.statSync(dest).size === f.size) {
    say(`${f.path} already installed`);
    return dest;
  }
  const tmp = path.join(STORE, "tmp");
  mkPrivate(tmp);
  const part = path.join(tmp, `${f.sha256}.partial`);
  fs.rmSync(part, { force: true }); // a partial from a killed run would count twice against the disk
  hostRoomFor(f.size, f.path);
  const url = `https://huggingface.co/${f.repo}/resolve/${f.revision}/${f.path}`;
  let got = "";
  let source = url;
  const local = from && path.join(from.replace(/^lab:/, ""), path.basename(f.path));
  if (local && from!.startsWith("lab:")) {
    // hq-lab's copy, streamed out by its cat through wsl.exe: data only, hashed here as it lands
    const p = spawn(LAB_WSL, ["-d", LAB_DISTRO, "--", "cat", "--", local], { stdio: ["ignore", "pipe", "ignore"] });
    got = await writeHashed(p.stdout!, part, f.size, `${f.path} (copy from hq-lab ${local})`).catch(() => "");
    const bytes = fs.statSync(part, { throwIfNoEntry: false })?.size ?? 0;
    if (got === f.sha256 && bytes === f.size) source = `copy of hq-lab:${local}, matching ${url}`;
    else {
      got = "";
      say(`hq-lab's copy didn't match Hugging Face's sha256 ${f.sha256}: not used, downloading instead`);
    }
  } else if (local && fs.existsSync(local) && fs.statSync(local).size === f.size) {
    got = await writeHashed(fs.createReadStream(local, { highWaterMark: 8 << 20 }), part, f.size, `${f.path} (copy from ${from})`);
    if (got === f.sha256) source = `copy of ${local}, matching ${url}`;
    else say(`the copy in ${from} has sha256 ${got}, not Hugging Face's ${f.sha256}: not used, downloading instead`);
  }
  if (got !== f.sha256) got = await download(url, part, f.size, f.path);
  if (got !== f.sha256) {
    fs.rmSync(part, { force: true });
    throw new Error(`${url} downloaded with sha256 ${got}, Hugging Face says ${f.sha256}: not used`);
  }
  fs.renameSync(part, dest);
  fs.chmodSync(dest, 0o400);
  m.files[f.sha256] = { source, repo: f.repo, revision: f.revision, path: f.path, sha256: f.sha256, size: f.size, verifiedAt: new Date().toISOString(), local: dest };
  saveManifest(m);
  say(`${f.path} verified into ${dest}`);
  return dest;
}
