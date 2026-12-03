import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { Credentials, JELLYFIN_HOSTS, checkCredentialStore, hasLoginFor } from "./credentials.js";
import { loadHqEnv, repoRoot } from "./env.js";
import { Jellyfin, JellyfinError } from "./jellyfin.js";

/**
 * scripts/jellyfin-setup.sh's work (docs/jellyfin.md): one Jellyfin API key for Headquarters, kept as a sealed login with use
 * "jellyfin" whose username is the operator's Jellyfin user id.
 *
 *   - HQ already holds one: nothing is made; it's tried against Jellyfin (a session list through HQ's own client) and the result said.
 *   - HQ has none: the store is proven writable first; then scripts/jellyfin-setup.py runs in the lab's pod (kubectl exec, with the
 *     lab's own admin key in its environment), makes or finds the key named "Headquarters", and prints it on one line that only this
 *     process reads, over the pipe. It goes into the sealed store (never over an existing login) and is tried through HQ's client.
 *
 * The key is never printed, never in argv, the environment, a shell variable or a file. Revoking it in Jellyfin (Dashboard, API Keys)
 * and running this again makes a new one.
 */
const MARK = "HQTOKEN:";
const KEY = /^[0-9a-f]{32}$/i;
const USER = /^[0-9a-f]{32}$/i;

export interface SetupDeps {
  hasLogin(): boolean;
  checkStore(): void;
  save(key: string, userId: string): void;
  /** Runs the pod's script; resolves with its key line's key (never shown) and the lines to show. */
  fetchKey(userId: string): Promise<{ key?: string; lines: string[]; code: number | null }>;
  /** Through HQ's own client with what the store now holds: the operator's Jellyfin sessions, how many. */
  verify(): Promise<number>;
  show(line: string): void;
  warn(line: string): void;
}

const scrub = (e: unknown, ...secrets: Array<string | undefined>) => {
  let m = e instanceof Error ? e.message : "it failed";
  for (const s of secrets) if (s && s.length >= 8) m = m.split(s).join("…");
  return m.slice(0, 300);
};

export async function runSetup(d: SetupDeps, userId: string): Promise<boolean> {
  if (!USER.test(userId)) {
    d.warn("usage: scripts/jellyfin-setup.sh <your Jellyfin user id: 32 hex digits, from Dashboard > Users>");
    return false;
  }
  let madeKey: string | undefined;
  if (d.hasLogin()) d.show("HQ already holds a Jellyfin key: it's kept; checking it");
  else {
    try {
      d.checkStore();
    } catch (e) {
      d.warn(`not started: ${scrub(e)}. No Jellyfin key was made`);
      return false;
    }
    const got = await d.fetchKey(userId.toLowerCase());
    for (const l of got.lines) d.show(l);
    if (!got.key || !KEY.test(got.key) || got.code !== 0) {
      d.warn("no key was made or found in Jellyfin; nothing was saved");
      return false;
    }
    madeKey = got.key;
    try {
      d.save(got.key, userId);
    } catch (e) {
      d.warn(`not saved: ${scrub(e, got.key)}. The key stays in Jellyfin (Dashboard > API Keys)`);
      return false;
    }
    d.show('saved in HQ\'s credential store as "Jellyfin" (use jellyfin)');
  }
  try {
    const n = await d.verify();
    d.show(`checked: Jellyfin takes HQ's key; ${n} controllable session${n === 1 ? "" : "s"} for the operator right now${n ? "" : " (open the Jellyfin app on the phone to see it)"}`);
    return true;
  } catch (e) {
    d.warn(`HQ's Jellyfin key doesn't work: ${scrub(e, madeKey)}. To make a new one: delete the "Jellyfin" login in HQ (Settings, Credentials) and the key named Headquarters in Jellyfin (Dashboard > API Keys), then run this again`);
    return false;
  }
}

/** The pod's side: scripts/jellyfin-setup.py run by kubectl. Its lines are shown, except the key line, which only this reads. */
export async function kubectlFetch(o: { kubectl: string; script?: string }, userId: string) {
  const script = fs.readFileSync(o.script ?? path.join(repoRoot, "scripts/jellyfin-setup.py"));
  const child = spawn(o.kubectl, ["-n", "media", "exec", "-i", "deploy/recs", "--", "python3", "-I", "-", userId], { stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => undefined);
  child.stdin.end(script);
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (c) => resolve(c));
  });
  let key: string | undefined;
  const lines: string[] = [];
  for await (const line of readline.createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (line.startsWith(MARK)) key = line.slice(MARK.length).trim();
    else if (line.trim()) lines.push(key && line.includes(key) ? "…" : line);
  }
  return { key, lines, code: await exited };
}

export const realSetupDeps = (o: { kubectl: string }): SetupDeps => ({
  hasLogin: () => hasLoginFor("jellyfin"),
  checkStore: checkCredentialStore,
  save: (key, userId) => void new Credentials().addLogin({ name: "Jellyfin", label: "Jellyfin API key", sites: [JELLYFIN_HOSTS[0]], payHosts: [], username: userId, password: key, use: "jellyfin" }),
  fetchKey: (userId) => kubectlFetch(o, userId),
  verify: async () => {
    try {
      return (await new Jellyfin().sessions()).length;
    } catch (e) {
      throw e instanceof JellyfinError ? e : new Error("it couldn't be tried");
    }
  },
  show: (l) => console.log(l),
  warn: (l) => console.error(l),
});

async function main() {
  const rest = process.argv.slice(2);
  const at = rest.indexOf("--env-root");
  loadHqEnv(at >= 0 && rest[at + 1] ? rest[at + 1] : undefined);
  const userId = rest.filter((_, i) => at < 0 || (i !== at && i !== at + 1))[0] ?? "";
  const kubectl = process.env.KUBECTL?.trim() || path.join(os.homedir(), ".local/share/artzima-tools/bin/kubectl");
  if (!(await runSetup(realSetupDeps({ kubectl }), userId))) {
    console.error("Jellyfin setup failed (see above)");
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
