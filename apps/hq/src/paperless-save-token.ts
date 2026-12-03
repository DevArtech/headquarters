import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { Credentials, PAPERLESS_HOSTS, checkCredentialStore, hasLoginFor, openLoginFor } from "./credentials.js";
import { loadHqEnv, repoRoot } from "./env.js";
import { Paperless, realPaperlessDeps } from "./paperless.js";

/**
 * scripts/paperless-setup.sh's work: G.A.R.T.H.'s Paperless account, its permissions and its API token (docs/credentials.md,
 * "Paperless"). There is no automatic rotation, so no ordering between HQ's store and Paperless's database can go wrong. Three cases, by
 * what HQ holds now:
 *
 *   - A token: it isn't touched. First the account step runs in the pod (scripts/paperless-setup.py, as Paperless's admin through
 *     manage.py shell), so a permission the tools need, such as "view user", is put back before anything is checked. The pod asks
 *     HQTOKEN?, and this answers KEEP: no key is offered and no token changes. Then the token is checked through HQ's own path (read back
 *     from the store, sent by HQ's Paperless client; only a 401 counts as refused, a 403 is a missing permission), and garth's access
 *     through HQ's client (checkAccess: a search and the user lookups an upload needs).
 *   - A token Paperless refuses, or a Paperless login HQ can't open: it says so and fails, changing no token. The fix is the manual
 *     procedure in docs/credentials.md: delete garth's token in Paperless and HQ's Paperless login, then run the setup again.
 *   - No token: HQ's sealed store is opened with HQ's own settings (its .env files, loaded exactly as the server does) and proven
 *     writable (checkCredentialStore); if that fails, nothing is started or changed. Then the pod makes or keeps the account, asks
 *     HQTOKEN?, gets NEW and offers a new key; this saves it in HQ's store (never over an existing login) and only then tells the pod
 *     SAVED, upon which garth's token becomes that key. Last, the saved token and garth's access are checked through HQ's own path. HQ had
 *     no working token, so replacing garth's in Paperless can't break HQ.
 *
 * The token travels only over the pod's stdout pipe into this process's memory and into the sealed store: never printed, never in argv,
 * the environment, a shell variable or a trace. Every other line the pod prints is shown. `--env-root <dir>` reads another checkout's
 * .env files (the tests use it).
 */
const MARK = "HQTOKEN:";
const TOKEN = /^[0-9a-f]{40}$/;
export const MANUAL = "follow \"Rotating the token by hand\" in docs/credentials.md: delete garth's token in Paperless and HQ's \"Paperless\" login, then run scripts/paperless-setup.sh again";

export interface Pod {
  lines: AsyncIterable<string>;
  send(line: string): void;
  end(): void;
  exited: Promise<number | null>;
}

export interface SetupDeps {
  /** The token HQ holds now; undefined if none. Throws if HQ holds a Paperless login it can't open. */
  current(): string | undefined;
  /** Throws if HQ's store can't be opened and written. */
  checkStore(): void;
  /** Saves a new login; throws rather than replace one. */
  save(token: string): void;
  /** Throws unless the token HQ reads from its store is `token` and Paperless takes it. */
  verify(token: string): Promise<void>;
  /** Throws unless garth, with `token`, can do what the tools need (search, and look up users for an upload). */
  checkAccess(token: string): Promise<void>;
  startPod(): Pod;
  show(line: string): void;
  warn(line: string): void;
}

const scrub = (e: unknown, ...secrets: Array<string | undefined>) => {
  let m = e instanceof Error ? e.message : "it failed";
  for (const s of secrets) if (s && s.length >= 8) m = m.split(s).join("…");
  return m.slice(0, 300);
};

/** The whole run. True when HQ ends up holding a token Paperless was just seen to take. */
export async function runSetup(d: SetupDeps): Promise<boolean> {
  let current: string | undefined;
  try {
    current = d.current();
  } catch (e) {
    d.warn(`HQ holds a Paperless login it can't open (${scrub(e)}). Nothing was changed; to fix it, ${MANUAL}`);
    return false;
  }

  if (current) {
    // the account step runs first, as Paperless's admin in the pod, so a permission garth lacks (a 403 on the token's own check) is put
    // back before anything is checked; the pod is told KEEP, so this changes no token
    d.show("HQ holds a Paperless token: it's kept; garth's account and permissions are repaired in Paperless first, then the token is checked");
  } else {
    // HQ has no token: one will be made, so the store must take it
    try {
      d.checkStore();
    } catch (e) {
      d.warn(`not started: ${scrub(e)}. No Paperless token was made or changed`);
      return false;
    }
  }

  const pod = d.startPod();
  let offered: string | undefined;
  let saved = false;
  let ended = false;
  let answered = false;
  for await (const line of pod.lines) {
    if (line.startsWith(MARK)) {
      // one token per run, and none when HQ keeps its own; anything else is a broken setup script
      offered = offered === undefined && !current ? line.slice(MARK.length).trim() : "";
      continue;
    }
    if (offered && line.includes(offered)) continue;
    if (current && line.includes(current)) continue;
    if (line === "HQTOKEN?") {
      pod.send(current || answered ? "KEEP" : "NEW");
      answered = true;
      continue;
    }
    if (line === "HQSAVE?") {
      if (current || saved || !offered || !TOKEN.test(offered)) {
        d.warn("not saved: the Paperless setup didn't hand over exactly one token");
        pod.send("ABORT");
        continue;
      }
      try {
        d.save(offered);
        saved = true;
        d.show("saved in HQ's credential store as \"Paperless\" (use paperless)");
        pod.send("SAVED");
      } catch (e) {
        d.warn(`not saved: ${scrub(e, offered)}. Telling Paperless to change nothing`);
        pod.send("ABORT");
      }
      continue;
    }
    if (line === "HQEND") {
      ended = true;
      pod.end();
      continue;
    }
    if (!line.trim() || /objects imported automatically/.test(line)) continue;
    d.show(line);
  }
  const code = await pod.exited.catch(() => null);

  if (current) {
    try {
      await d.verify(current);
    } catch (e) {
      d.warn(`HQ's saved Paperless token doesn't work (${scrub(e, current)}). The token wasn't changed; to fix it, ${MANUAL}`);
      return false;
    }
    d.show("checked: Paperless takes the token HQ holds");
    if (!ended || code !== 0) {
      d.warn("the Paperless account step failed, so garth's permissions may be incomplete (see above). HQ's token wasn't changed");
      return false;
    }
    try {
      await d.checkAccess(current);
    } catch (e) {
      d.warn(`garth's account still lacks something the tools need (${scrub(e, current)}). HQ's token wasn't changed`);
      return false;
    }
    d.show("ok: HQ's saved Paperless token works and garth has what the tools need; the token wasn't changed");
    return true;
  }

  if (!saved) {
    d.warn(code === 0 && ended ? "nothing changed: no token was saved in HQ or made in Paperless" : "the Paperless setup failed before any token changed");
    return false;
  }
  try {
    await d.verify(offered!);
  } catch (e) {
    d.warn(`the new token is saved in HQ, but HQ's check of it failed (${scrub(e, offered)}). Nothing more was changed; ${MANUAL}`);
    return false;
  }
  d.show("checked: Paperless takes the token HQ now reads from its store");
  if (!ended || code !== 0) d.warn("the Paperless setup ended oddly after the save, but HQ's token works, so it's kept");
  try {
    await d.checkAccess(offered!);
  } catch (e) {
    d.warn(`the new token works, but garth's account lacks something the tools need (${scrub(e, offered)}). Run scripts/paperless-setup.sh again once it's fixed`);
    return false;
  }
  d.show("checked: garth has what the tools need");
  return true;
}

/** The pod's side: scripts/paperless-setup.py run by kubectl, talked to over its stdin and stdout. stderr goes straight to ours. */
export function kubectlPod(o: { kubectl: string; script?: string }): Pod {
  const script = fs.readFileSync(o.script ?? path.join(repoRoot, "scripts/paperless-setup.py"), "utf8");
  const child = spawn(o.kubectl, ["-n", "paperless", "exec", "-i", "deploy/paperless", "--", "python3", "manage.py", "shell", "-c", script], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (c) => resolve(c));
  });
  child.stdin.on("error", () => undefined);
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  return {
    lines: rl,
    send: (line) => void (child.stdin.writable && child.stdin.write(`${line}\n`)),
    end: () => child.stdin.end(),
    exited,
  };
}

export function savePaperlessToken(token: string) {
  return new Credentials().addLogin({ name: "Paperless", label: "Paperless API token", sites: PAPERLESS_HOSTS, payHosts: [], username: "garth", password: token, use: "paperless" });
}

/** HQ's own path: the token read back from the store as the server does, used by HQ's Paperless client. */
export async function verifyThroughHq(token: string) {
  let saved: string | undefined;
  try {
    saved = openLoginFor("paperless")?.password;
  } catch {
    throw new Error("HQ's saved Paperless token can't be opened");
  }
  if (saved !== token) throw new Error("the Paperless token HQ reads back isn't the one being checked");
  // only whether the token is taken: a 403 (a permission garth lacks) is checkAccess's to report, never a reason to stop here
  await new Paperless({ ...realPaperlessDeps(), log: () => {} }).checkToken();
}

/** HQ's own path again: what the tools need of garth (Paperless.checkAccess), with the token HQ reads back from its store. */
export async function checkAccessThroughHq(token: string) {
  let saved: string | undefined;
  try {
    saved = openLoginFor("paperless")?.password;
  } catch {
    throw new Error("HQ's saved Paperless token can't be opened");
  }
  if (saved !== token) throw new Error("the Paperless token HQ reads back isn't the one being checked");
  await new Paperless({ ...realPaperlessDeps(), log: () => {} }).checkAccess();
}

export const realSetupDeps = (o: { kubectl: string }): SetupDeps => ({
  current: () => {
    const login = openLoginFor("paperless");
    if (!login && hasLoginFor("paperless")) throw new Error("its username or token is empty");
    return login?.password;
  },
  checkStore: checkCredentialStore,
  save: (t) => void savePaperlessToken(t),
  verify: verifyThroughHq,
  checkAccess: checkAccessThroughHq,
  startPod: () => kubectlPod(o),
  show: (l) => console.log(l),
  warn: (l) => console.error(l),
});

async function main() {
  const at = process.argv.indexOf("--env-root");
  loadHqEnv(at > 0 && process.argv[at + 1] ? process.argv[at + 1] : undefined);
  const kubectl = process.env.KUBECTL?.trim() || path.join(os.homedir(), ".local/share/artzima-tools/bin/kubectl");
  const ok = await runSetup(realSetupDeps({ kubectl }));
  if (!ok) {
    console.error("Paperless setup failed (see above)");
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
