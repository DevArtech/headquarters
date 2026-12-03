/**
 * The dependency guard for task worktrees (docs/isolation.md). A worktree's node_modules are links into the main
 * checkout's, and its .pnpm store is the main checkout's own, so a `pnpm install` there rewrites, or prunes, the
 * packages the live checkout runs on. Every claude or codex process whose cwd is inside a worktree gets a folder first
 * on its PATH holding `pnpm`, `npm` and `npx` wrappers. They refuse the commands that change the dependency tree and
 * hand everything else to the real binary, unchanged.
 *
 * The decision is made from the cwd at every launch (first run, follow-up, restart), not from a step done when the
 * worktree was made, so no worktree goes without it. The wrappers are written once per outpost process into
 * <worktrees root>/.guard/bin, and again if they go missing. If they can't be written, the task still starts and the
 * outpost logs a warning on every launch.
 *
 * A guard against accidents, not a sandbox: the real binary by its full path, `corepack pnpm` or `npx -c` still work.
 */
import fs from "node:fs";
import path from "node:path";
import { worktreesRoot } from "./worktree.js";

export const guardDir = () => path.join(worktreesRoot(), ".guard", "bin");

export const REFUSAL =
  "is refused in an HQ task worktree. Its node_modules are linked to the main checkout's, so changing dependencies here " +
  "would change the live checkout too. Edit package.json (and pnpm-lock.yaml if you can) and say so in your summary: " +
  "the install happens in the main checkout after the merge (HQ or G.A.R.T.H. runs it). Every other pnpm command " +
  "(run, exec, test, typecheck, ...) works as usual. See docs/isolation.md.";

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The wrapper, one script for all three names: it picks its rules from the name it was run by. */
export function wrapperScript(dir: string): string {
  return `#!/bin/sh
# Written by the HQ outpost (apps/outpost/src/pnpm-guard.ts). Refuses commands that change dependencies in a task
# worktree; runs everything else with the real binary, unchanged.
GUARD=${q(dir)}
tool=\${0##*/}
in_list() { case " $1 " in *" $2 "*) return 0;; esac; return 1; }
rules() {
  case $1 in
  pnpm)
    bad="install i install-test it add remove rm uninstall un update up upgrade prune dedupe link ln unlink import rebuild rb fetch patch-commit patch-remove"
    stop="run run-script exec test t tst start create help"
    runners="dlx"
    vals="-C --dir -F --filter --filter-prod --reporter --loglevel --workspace-concurrency --test-pattern --changed-files-ignore-pattern";;
  npm)
    bad="install i in ins inst insta instal isnt isnta isntal isntall add ci clean-install ic install-clean isntall-clean uninstall un unlink remove rm r update up upgrade udpate prune dedupe ddp link ln rebuild rb install-test it install-ci-test cit"
    stop="run run-script rum urn test tst t start stop restart help"
    runners="exec x"
    vals="--prefix -w --workspace --loglevel --registry --cache --userconfig";;
  *)
    bad=""; stop=""; runners=""
    vals="-p --package";;
  esac
}
# check <pnpm|npm|runner> args...: sets hit and succeeds if the args would change dependencies.
# The first word that isn't an option (or an option's value) decides; an unknown word (a script name) looks further.
check() {
  t=$1; shift; rules "$t"
  while [ $# -gt 0 ]; do
    a=$1; shift
    if in_list "$vals" "$a"; then [ $# -gt 0 ] && shift; continue; fi
    case $a in -*) continue;; esac
    if [ "$t" = runner ]; then
      case $a in pnpm|pnpm@*) check pnpm "$@"; return;; npm|npm@*) check npm "$@"; return;; esac
      return 1
    fi
    if in_list "$bad" "$a"; then hit="$t $a"; return 0; fi
    if in_list "$runners" "$a"; then check runner "$@"; return; fi
    in_list "$stop" "$a" && return 1
  done
  return 1
}
case $tool in
  npx) check runner "$@" ;;
  *) check "$tool" "$@" ;;
esac && { printf 'HQ: \`%s\` %s\\n' "$hit" ${q(REFUSAL)} >&2; exit 1; }
# the real one: the same name on PATH with this folder left out (PATH itself is kept, so nested calls are guarded too)
rest=; set -f; old=$IFS; IFS=:
for d in $PATH; do [ "$d" = "$GUARD" ] || rest="\${rest:+$rest:}$d"; done
IFS=$old; set +f
real=$(PATH=$rest command -v "$tool") || { echo "HQ guard: no $tool on PATH" >&2; exit 127; }
exec "$real" "$@"
`;
}

const NAMES = ["pnpm", "npm", "npx"];
let written: string | undefined; // the folder written this process
let warned = 0;

/** Writes the wrappers (atomically) if this process hasn't, or one has gone. The folder, or undefined if it failed. */
export function ensureGuard(): string | undefined {
  const dir = guardDir();
  try {
    if (written === dir && NAMES.every((n) => fs.existsSync(path.join(dir, n)))) return dir;
    fs.mkdirSync(dir, { recursive: true });
    const script = wrapperScript(dir);
    for (const n of NAMES) {
      const tmp = path.join(dir, `.${n}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, script, { mode: 0o755 });
      fs.renameSync(tmp, path.join(dir, n));
    }
    written = dir;
    return dir;
  } catch (e) {
    written = undefined;
    if (warned++ < 50) console.error(`[outpost] WARNING: could not write the pnpm guard in ${dir}: ${(e as Error).message}. Tasks in worktrees can now change the main checkout's node_modules`);
    return undefined;
  }
}

function real(p: string) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** True when cwd is inside the worktrees root (a task's worktree), whether or not the task was dispatched isolated. */
export function inWorktree(cwd: string | undefined): boolean {
  if (!cwd) return false;
  const root = real(worktreesRoot());
  const at = real(cwd);
  return at.startsWith(root + path.sep) && !at.startsWith(path.join(root, ".guard") + path.sep);
}

/** Env additions for a harness process at cwd: the guard first on PATH inside a worktree, nothing anywhere else. */
export function guardEnv(cwd: string | undefined, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!inWorktree(cwd)) return {};
  const dir = ensureGuard();
  if (!dir) return {};
  const rest = (base.PATH ?? "").split(path.delimiter).filter((d) => d && d !== dir);
  return { PATH: [dir, ...rest].join(path.delimiter) };
}
