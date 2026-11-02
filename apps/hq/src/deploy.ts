import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codeHash, codeManifest, isWatchedPath } from "@hq/outpost";
import { newId, type Outpost } from "@hq/protocol";
import type { Fleet } from "./fleet.js";
import type { World } from "./world.js";

/**
 * update_outpost: bring a remote outpost's code in line with HQ's own working tree (uncommitted changes included),
 * for outposts that are plain copies without git as much as for clones. The file set and hash are shared with the
 * outpost (apps/outpost/src/code.ts). Order: dependency files, then pnpm install if they changed, then source files
 * last, all in one write, so the outpost's supervisor restarts it once, on new code with its dependencies in place.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const TOO_OLD =
  "outpost too old: update it manually once (git pull in its checkout, or copy apps/outpost, packages/protocol and scripts/supervise.mjs over from Headquarters); after that update_outpost works";

/** Files whose change means dependencies must be reinstalled. */
const isDepsFile = (rel: string) => rel === "package.json" || rel.endsWith("/package.json") || rel === "pnpm-lock.yaml" || rel === "pnpm-workspace.yaml";

const sha1 = (b: Buffer) => crypto.createHash("sha1").update(b).digest("hex");

/** HQ's own code hash, comparable with the codeHash outposts report in hello. */
export async function hqCodeHash(): Promise<string> {
  return codeHash(await codeManifest(repoRoot));
}

/** Outposts with an update or rollback in flight. */
const busy = new Set<string>();

/** Checks shared by update and rollback. Returns the outpost and its checkout root. */
function target(world: World, outpostId: string): Outpost & { root: string } {
  const o = world.outposts.get(outpostId);
  if (!o) throw new Error(`no outpost ${outpostId}; see fleet_status`);
  if (o.embedded || o.id === "hq-local" || (o.root === repoRoot && o.hostname === os.hostname()))
    throw new Error("refusing: this outpost runs from Headquarters' own checkout, so it already has HQ's code and its supervisor (or HQ, when embedded) restarts it on code changes");
  if (o.status !== "online") throw new Error(`outpost ${o.name} is offline`);
  if (!o.root) throw new Error(TOO_OLD);
  return o as Outpost & { root: string };
}

/** An old outpost can't even parse a request for an op it doesn't know, so it never answers. */
const tooOld = (e: unknown) => {
  const msg = (e as Error).message;
  return new Error(/timed out|unsupported op/.test(msg) ? TOO_OLD : msg);
};

/** pnpm install on the outpost. pnpm may not be on the service's PATH (on the Spark it's in ~/.local/node/bin). */
async function install(fleet: Fleet, o: Outpost & { root: string }) {
  const pnpm = process.env.OUTPOST_PNPM || "pnpm";
  const cmd = `PATH="$HOME/.local/node/bin:$HOME/.local/share/pnpm:$PATH"; export PATH; CI=true ${pnpm} install --frozen-lockfile`;
  const r = (await fleet.request(o.id, "exec", { cmd, cwd: o.root, timeoutMs: 600_000 }, 610_000)) as { code: number; stdout: string; stderr: string };
  return { ok: r.code === 0, cmd, output: `${r.stdout}\n${r.stderr}`.trim().split("\n").slice(-25).join("\n") };
}

async function guarded<T>(outpostId: string, run: () => Promise<T>): Promise<T> {
  if (busy.has(outpostId)) throw new Error(`an update of ${outpostId} is already in progress`);
  busy.add(outpostId);
  try {
    return await run();
  } finally {
    busy.delete(outpostId);
  }
}

export async function updateOutpost(world: World, fleet: Fleet, outpostId: string, opts: { dryRun?: boolean } = {}) {
  const o = target(world, outpostId);
  return guarded(o.id, async () => {
    const remote = (await fleet.request(o.id, "files.manifest", {}, 20_000).catch((e) => Promise.reject(tooOld(e)))) as Record<string, string>;
    const local = await codeManifest(repoRoot);
    const added = Object.keys(local).filter((p) => !(p in remote)).sort();
    const modified = Object.keys(local).filter((p) => p in remote && remote[p] !== local[p]).sort();
    const extra = Object.keys(remote).filter((p) => !(p in local));
    const removed = extra.filter(isWatchedPath).sort();
    const kept = extra.filter((p) => !isWatchedPath(p)).sort(); // only on the outpost, outside the dirs a deploy deletes from
    const changed = [...added, ...modified];
    const installNeeded = changed.some(isDepsFile);
    const base = {
      outpost: `${o.name} (${o.id})`,
      root: o.root,
      oldHash: codeHash(remote),
      hqHash: codeHash(local),
      added,
      modified,
      removed,
      ...(kept.length ? { keptOnOutpost: kept } : {}),
    };
    if (!changed.length && !removed.length) return { ...base, upToDate: true, newHash: base.oldHash };
    if (opts.dryRun) return { ...base, dryRun: true, filesToChange: changed.length + removed.length, installWouldRun: installNeeded };

    const deployId = newId("d_");
    const after = { ...remote };
    const write = async (paths: string[], remove: string[] = []) => {
      if (!paths.length && !remove.length) return;
      const files = await Promise.all(
        paths.map(async (p) => {
          const buf = await fs.readFile(path.join(repoRoot, p));
          const h = sha1(buf); // what is actually sent, even if the file changed since the manifest
          after[p] = h;
          return { path: p, content: buf.toString("base64"), sha1: h };
        }),
      );
      await fleet.request(o.id, "files.write", { deployId, files, remove }, 120_000);
      for (const r of remove) delete after[r];
    };

    // 1. everything outside the watched dirs (package.json, lockfile, tsconfig, supervise.mjs): no restart yet
    await write(changed.filter((p) => !isWatchedPath(p)));
    // 2. dependencies, while the outpost still runs its current code
    let installRan = false;
    if (installNeeded) {
      const r = await install(fleet, o);
      installRan = true;
      if (!r.ok)
        return {
          ...base,
          ok: false,
          installRan,
          error: `${r.cmd} failed on the outpost; source files were NOT written, so it keeps running its current code. Fix the cause and run update_outpost again, or update_outpost with rollback: true to restore the dependency files.`,
          installOutput: r.output,
        };
    }
    // 3. source files and deletions in one write: the supervisor restarts the outpost once
    const source = changed.filter(isWatchedPath);
    await write(source, removed);

    const newHash = codeHash(after);
    const live = world.outposts.get(o.id);
    if (live) (live.codeHash = newHash), world.changed();
    return {
      ...base,
      ok: true,
      newHash,
      matchesHq: newHash === base.hqHash,
      filesChanged: changed.length + removed.length,
      installRan,
      restart: source.length || removed.length ? "the outpost restarts on the new code within a few seconds (it waits for its running agents)" : "no source file changed, so no restart",
      ...(changed.includes("scripts/supervise.mjs") ? { note: "scripts/supervise.mjs changed: it takes effect when the outpost's service is restarted (e.g. systemctl --user restart <service>)" } : {}),
      rollback: "update_outpost with rollback: true restores the replaced files from their .bak copies",
    };
  });
}

/** Undo the last update: dependency files first (reinstalling if they change), then source in one write, as for an update. */
export async function rollbackOutpost(world: World, fleet: Fleet, outpostId: string, opts: { dryRun?: boolean } = {}) {
  const o = target(world, outpostId);
  return guarded(o.id, async () => {
    type R = { deployId: string | null; at: number | null; restored: string[]; deleted: string[] };
    const rb = (scope: "deps" | "source" | "all", dryRun?: boolean) =>
      fleet.request(o.id, "files.rollback", { scope, dryRun }, 120_000).catch((e) => Promise.reject(tooOld(e))) as Promise<R>;
    const plan = await rb("all", true);
    if (!plan.deployId || !(plan.restored.length + plan.deleted.length)) return { outpost: `${o.name} (${o.id})`, nothingToRollBack: true };
    const base = { outpost: `${o.name} (${o.id})`, deployId: plan.deployId, deployedAt: plan.at ? new Date(plan.at).toISOString() : undefined };
    if (opts.dryRun) return { ...base, dryRun: true, wouldRestore: plan.restored, wouldDelete: plan.deleted };

    const deps = await rb("deps");
    let installRan = false;
    if ([...deps.restored, ...deps.deleted].some(isDepsFile)) {
      const r = await install(fleet, o);
      installRan = true;
      if (!r.ok) return { ...base, ok: false, restored: deps.restored, deleted: deps.deleted, installRan, error: `${r.cmd} failed after restoring the dependency files; source files were left as they are`, installOutput: r.output };
    }
    const src = await rb("source");
    const manifest = (await fleet.request(o.id, "files.manifest", {}, 20_000).catch(() => null)) as Record<string, string> | null;
    const live = world.outposts.get(o.id);
    if (manifest && live) (live.codeHash = codeHash(manifest)), world.changed();
    return {
      ...base,
      ok: true,
      restored: [...deps.restored, ...src.restored],
      deleted: [...deps.deleted, ...src.deleted],
      installRan,
      ...(manifest ? { codeHash: codeHash(manifest) } : {}),
      restart: src.restored.length || src.deleted.length ? "the outpost restarts on the restored code within a few seconds" : "no source file changed, so no restart",
    };
  });
}
