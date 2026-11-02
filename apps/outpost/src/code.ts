import crypto from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The outpost's code, as update_outpost sees it (apps/hq/src/deploy.ts). HQ and the outpost both use this module,
 * so they hash exactly the same files the same way. Working-tree files, never git: a copy without .git works too.
 */

/** This checkout's root (the repo root above apps/outpost). */
export const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Directories whose whole tree is outpost code, minus node_modules, dist and dotfiles (so never a .env). */
const CODE_DIRS = ["apps/outpost", "packages/protocol"];
/** Single files outside them. Plus every root tsconfig*.json and every workspace package.json (workspacePackageFiles). */
const ROOT_FILES = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "scripts/supervise.mjs"];
/** A package.json two levels down, as a workspace package's is ("apps/hq/package.json"); see workspacePackageFiles. */
const PACKAGE_JSON = /^[^/]+\/[^/]+\/package\.json$/;
/** What the outpost's supervisor watches: written last in a deploy, and the only places a deploy deletes files. */
const WATCHED_DIRS = ["apps/outpost/src", "packages/protocol/src"];
const SKIP = new Set(["node_modules", "dist"]);
const TSCONFIG = /^tsconfig[\w.-]*\.json$/;
/** Deploy state on the outpost, outside the code and the watched dirs: backups of the last deploy and temp files. */
const STATE = ".hq-deploy";

const sha1 = (b: Buffer) => crypto.createHash("sha1").update(b).digest("hex");

/** Whether a relative path (forward slashes) is one of the code files. Rejects anything that could escape the root. */
export function isCodePath(rel: string): boolean {
  if (!rel || rel.includes("\\") || rel.includes("\0") || path.posix.isAbsolute(rel) || path.posix.normalize(rel) !== rel) return false;
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  if (ROOT_FILES.includes(rel) || (parts.length === 1 && TSCONFIG.test(rel))) return true;
  if (PACKAGE_JSON.test(rel) && !parts.some((p) => p.startsWith(".") || SKIP.has(p))) return true;
  const dir = CODE_DIRS.find((d) => rel.startsWith(d + "/"));
  if (!dir) return false;
  return !rel.slice(dir.length + 1).split("/").some((p) => p.startsWith(".") || SKIP.has(p)) && !rel.endsWith(".bak");
}

/** Whether a code file sits where the supervisor watches (so writing it restarts the outpost). */
export const isWatchedPath = (rel: string) => WATCHED_DIRS.some((d) => rel.startsWith(d + "/"));

/**
 * The package.json of every package pnpm-workspace.yaml lists ("dir/*" or "dir/name" entries). All of them, not just
 * the outpost's: pnpm install --frozen-lockfile checks the lockfile against every one, so a dependency added to
 * apps/hq alone would otherwise fail the install on the outpost.
 */
async function workspacePackageFiles(root: string, list: (rel: string) => Promise<Dirent[]>): Promise<string[]> {
  const yaml = await fs.readFile(path.join(root, "pnpm-workspace.yaml"), "utf8").catch(() => "");
  const out: string[] = [];
  for (const [, dir, glob] of yaml.matchAll(/^\s*-\s*["']?([\w./-]+?)(\/\*)?["']?\s*$/gm)) {
    if (!glob) out.push(`${dir}/package.json`);
    else for (const e of await list(dir)) if (e.isDirectory()) out.push(`${dir}/${e.name}/package.json`);
  }
  return out;
}

/** { relativePath: sha1 } for every code file under root. */
export async function codeManifest(root: string = codeRoot): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const list = (rel: string) => fs.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [] as Dirent[]);
  const add = async (rel: string) => {
    try {
      out[rel] = sha1(await fs.readFile(path.join(root, rel)));
    } catch {
      // missing or unreadable: not part of the code
    }
  };
  for (const e of await list("")) if (e.isFile() && TSCONFIG.test(e.name)) await add(e.name);
  for (const f of ROOT_FILES) await add(f);
  for (const f of await workspacePackageFiles(root, list)) if (isCodePath(f)) await add(f);
  const walk = async (rel: string): Promise<void> => {
    for (const e of await list(rel)) {
      if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(r);
      else if (e.isFile() && isCodePath(r)) await add(r);
    }
  };
  for (const d of CODE_DIRS) await walk(d);
  return out;
}

/** One short hash over a manifest: equal manifests, equal hashes. */
export function codeHash(manifest: Record<string, string>): string {
  const h = crypto.createHash("sha1");
  for (const k of Object.keys(manifest).sort()) h.update(`${k}\0${manifest[k]}\n`);
  return h.digest("hex").slice(0, 12);
}

/** What the last deploy did, so it can be undone: files it replaced or removed (backed up as .bak) and files it created. */
interface DeployLog {
  deployId: string;
  at: number;
  replaced: string[];
  created: string[];
  removed: string[];
}

const logFile = (root: string) => path.join(root, STATE, "last-deploy.json");
const bakFile = (root: string, rel: string) => path.join(root, STATE, "bak", rel + ".bak");

async function readLog(root: string): Promise<DeployLog | null> {
  try {
    return JSON.parse(await fs.readFile(logFile(root), "utf8")) as DeployLog;
  } catch {
    return null;
  }
}

async function saveLog(root: string, log: DeployLog) {
  await atomicWrite(root, path.relative(root, logFile(root)), Buffer.from(JSON.stringify(log, null, 1)));
}

async function exists(p: string) {
  return fs.access(p).then(() => true, () => false);
}

/** Write via a temp file and a rename, so a watcher (or a crash) never sees half a file. Keeps the old file's mode. */
async function atomicWrite(root: string, rel: string, data: Buffer) {
  const full = path.join(root, rel);
  const tmp = path.join(root, STATE, "tmp", crypto.randomBytes(8).toString("hex"));
  await fs.mkdir(path.dirname(tmp), { recursive: true });
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(tmp, data);
  try {
    await fs.chmod(tmp, (await fs.stat(full)).mode);
  } catch {
    // new file: default mode
  }
  await fs.rename(tmp, full);
}

/**
 * files.write: write code files (base64, checked against their sha1) and remove deleted ones, keeping a .bak of
 * every file replaced or removed. A deployId other than the last one's starts a fresh backup set.
 */
export async function writeCode(
  args: { deployId: string; files: Array<{ path: string; content: string; sha1: string }>; remove?: string[] },
  root: string = codeRoot,
) {
  const files = args.files.map((f) => {
    if (!isCodePath(f.path)) throw new Error(`refusing to write ${f.path}: not an outpost code file`);
    const data = Buffer.from(f.content, "base64");
    if (sha1(data) !== f.sha1) throw new Error(`${f.path} arrived corrupted (sha1 mismatch); nothing was written`);
    return { rel: f.path, data };
  });
  const remove = args.remove ?? [];
  for (const rel of remove) if (!isCodePath(rel) || !isWatchedPath(rel)) throw new Error(`refusing to delete ${rel}: deletes are limited to apps/outpost/src and packages/protocol/src`);

  let log = await readLog(root);
  if (!log || log.deployId !== args.deployId) {
    await fs.rm(path.join(root, STATE, "bak"), { recursive: true, force: true });
    log = { deployId: args.deployId, at: Date.now(), replaced: [], created: [], removed: [] };
  }
  // back everything up first and record it, then change files: an interrupted deploy can still be rolled back
  const seen = new Set([...log.replaced, ...log.created, ...log.removed]);
  const backup = async (rel: string, kind: "replaced" | "removed") => {
    if (seen.has(rel)) return true; // already backed up earlier in this deploy
    const full = path.join(root, rel);
    if (!(await exists(full))) return false;
    await fs.mkdir(path.dirname(bakFile(root, rel)), { recursive: true });
    await fs.copyFile(full, bakFile(root, rel));
    log!.at = Date.now();
    log![kind].push(rel);
    seen.add(rel);
    return true;
  };
  for (const f of files) if (!(await backup(f.rel, "replaced"))) (log.created.push(f.rel), seen.add(f.rel));
  const toRemove: string[] = [];
  for (const rel of remove) if (await backup(rel, "removed")) toRemove.push(rel);
  await saveLog(root, log);

  for (const f of files) await atomicWrite(root, f.rel, f.data);
  for (const rel of toRemove) await fs.rm(path.join(root, rel), { force: true });
  return { written: files.length, removed: toRemove.length };
}

/**
 * files.rollback: undo the last deploy (restore its .bak files, delete the files it created), limited to the
 * dependency side ("deps": everything outside the watched dirs), the source side ("source") or both.
 * What's rolled back is forgotten; once nothing is left the backups go.
 */
export async function rollbackCode(args: { scope: "deps" | "source" | "all"; dryRun?: boolean }, root: string = codeRoot) {
  const log = await readLog(root);
  if (!log) return { deployId: null, at: null, restored: [] as string[], deleted: [] as string[] };
  const inScope = (rel: string) => isCodePath(rel) && (args.scope === "all" || (args.scope === "source") === isWatchedPath(rel));
  const restore = [...log.replaced, ...log.removed].filter(inScope);
  const del = log.created.filter(inScope);
  if (!args.dryRun) {
    for (const rel of restore) await atomicWrite(root, rel, await fs.readFile(bakFile(root, rel)));
    for (const rel of del) await fs.rm(path.join(root, rel), { force: true });
    const keep = (xs: string[]) => xs.filter((x) => !inScope(x));
    const left = { ...log, replaced: keep(log.replaced), created: keep(log.created), removed: keep(log.removed) };
    if (left.replaced.length + left.created.length + left.removed.length) await saveLog(root, left);
    else await fs.rm(path.join(root, STATE), { recursive: true, force: true });
  }
  return { deployId: log.deployId, at: log.at, restored: restore, deleted: del };
}
