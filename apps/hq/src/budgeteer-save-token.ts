import path from "node:path";
import { pathToFileURL } from "node:url";
import { Budgeteer, BUDGETEER_TOKEN, realBudgeteerDeps } from "./budgeteer.js";
import { BUDGETEER_HOSTS, Credentials, checkCredentialStore, hasLoginFor, openLoginFor, type CredentialUse } from "./credentials.js";
import { loadHqEnv } from "./env.js";

/**
 * scripts/budgeteer-setup.sh's work (docs/budgeteer.md): saves the operator's Budgeteer API tokens in HQ's sealed credential store, the
 * Read token as use "budgeteer" and the Read-and-write one as use "budgeteer-write". The operator makes each in Budgeteer (Settings → API
 * tokens) and pastes it here; it is read from the terminal with echo off, so it is never printed, and never in argv, the environment, a
 * shell variable or a trace.
 *
 * For each token asked for: an empty answer keeps what HQ holds. Otherwise the token must look like one (bgt_ and 43 characters), HQ's
 * store must be writable, and Budgeteer, at the pinned tailnet address, must take it with the right scope: the read slot refuses a token
 * that can write (so read actions can never change anything), and the write slot refuses one that can only read. The check of the scope is
 * a write to bill 0, which can't exist: Budgeteer checks the scope first, so nothing changes. Only then is it saved, over the one before,
 * and read back from the store. `--env-root <dir>` reads another checkout's .env files.
 */

export type Slot = "read" | "write";
const USE: Record<Slot, CredentialUse> = { read: "budgeteer", write: "budgeteer-write" };
const NAME: Record<Slot, string> = { read: "Budgeteer read", write: "Budgeteer write" };

export interface SetupDeps {
  /** The token typed for `slot`, read hidden; "" keeps what HQ holds. */
  ask(slot: Slot): Promise<string>;
  current(slot: Slot): string | undefined;
  checkStore(): void;
  save(slot: Slot, token: string): void;
  probe(token: string): Promise<{ reads: boolean; writes: boolean | "unknown"; said?: string }>;
  show(line: string): void;
  warn(line: string): void;
}

const scrub = (e: unknown, token: string) => (e instanceof Error ? e.message : "it failed").split(token).join("…").replace(/bgt_[A-Za-z0-9_-]{4,}/g, "bgt_…").slice(0, 300);

/** One slot. True when HQ ends up holding a token for it that Budgeteer was just seen to take with the right scope. */
export async function setupSlot(d: SetupDeps, slot: Slot): Promise<boolean> {
  let had: string | undefined;
  try {
    had = d.current(slot);
  } catch {
    d.warn(`HQ holds a ${slot} token it can't open; type a new one to replace it`);
  }
  const token = (await d.ask(slot)).trim();
  if (!token) {
    if (!had) {
      d.warn(`no ${slot} token saved, and none typed`);
      return false;
    }
    const p = await d.probe(had);
    if (!p.reads) {
      d.warn(`HQ's saved ${slot} token doesn't work (${p.said ?? "refused"}); make a new one in Budgeteer and run this again`);
      return false;
    }
    d.show(`kept: HQ's ${slot} token works`);
    return true;
  }
  if (!BUDGETEER_TOKEN.test(token)) {
    d.warn("not saved: that isn't a Budgeteer API token (bgt_ and 43 more characters, from Budgeteer → Settings → API tokens)");
    return false;
  }
  const other = slot === "read" ? "write" : "read";
  let otherToken: string | undefined;
  try {
    otherToken = d.current(other);
  } catch {
    /* can't compare */
  }
  if (otherToken === token) {
    d.warn(`not saved: that is the token HQ holds as its ${other} token; make a separate ${slot === "read" ? "Read" : "Read and write"} token`);
    return false;
  }
  try {
    d.checkStore();
  } catch (e) {
    d.warn(`not saved: ${scrub(e, token)}`);
    return false;
  }
  const p = await d.probe(token);
  if (!p.reads) {
    d.warn(`not saved: Budgeteer didn't take it (${p.said ? scrub(new Error(p.said), token) : "refused"})`);
    return false;
  }
  if (slot === "read" && p.writes !== false) {
    d.warn(p.writes === true ? "not saved: that token can write. The read slot takes a Read token only, so reading can never change anything; make one with \"Read\" in Budgeteer" : `not saved: its scope couldn't be checked (${p.said ? scrub(new Error(p.said), token) : "no answer"})`);
    return false;
  }
  if (slot === "write" && p.writes !== true) {
    d.warn(p.writes === false ? "not saved: that token can only read. Make one with \"Read and write\" in Budgeteer" : `not saved: its scope couldn't be checked (${p.said ? scrub(new Error(p.said), token) : "no answer"})`);
    return false;
  }
  try {
    d.save(slot, token);
  } catch (e) {
    d.warn(`not saved: ${scrub(e, token)}`);
    return false;
  }
  let back: string | undefined;
  try {
    back = d.current(slot);
  } catch {
    /* said below */
  }
  if (back !== token) {
    d.warn(`the ${slot} token was written but doesn't read back from HQ's store; run this again`);
    return false;
  }
  d.show(`saved: the ${slot} token, sealed in HQ's credential store as "${NAME[slot]}", checked against Budgeteer`);
  return true;
}

export async function runSetup(d: SetupDeps, slots: Slot[]): Promise<boolean> {
  let ok = true;
  for (const s of slots) ok = (await setupSlot(d, s)) && ok;
  return ok;
}

export function saveBudgeteerToken(slot: Slot, token: string) {
  return new Credentials().addLogin({ name: NAME[slot], label: slot === "read" ? "Budgeteer API token, read" : "Budgeteer API token, read and write", sites: BUDGETEER_HOSTS, payHosts: [], username: "garth", password: token, use: USE[slot], replace: true });
}

/** A line typed with echo off: raw mode on a terminal, so nothing typed is shown; a plain line from a pipe (tests). */
export function askHidden(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string> {
  return new Promise((resolve, reject) => {
    output.write(prompt);
    let typed = "";
    const tty = !!input.isTTY;
    if (tty) input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const finish = (err?: Error) => {
      input.off("data", onData);
      input.off("end", onEnd);
      if (tty) input.setRawMode(false);
      input.pause();
      output.write("\n");
      if (err) reject(err);
      else resolve(typed);
    };
    const onEnd = () => finish();
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else if (ch >= " ") typed += ch;
      }
    };
    input.on("data", onData);
    input.on("end", onEnd);
  });
}

export const realSetupDeps = (): SetupDeps => {
  const client = new Budgeteer({ ...realBudgeteerDeps(), log: () => {} });
  return {
    ask: (slot) => askHidden(`Budgeteer ${slot === "read" ? "Read" : "Read and write"} token (hidden; Enter keeps HQ's${hasLoginFor(USE[slot]) ? "" : ", none saved yet"}): `),
    current: (slot) => openLoginFor(USE[slot])?.password,
    checkStore: checkCredentialStore,
    save: (slot, t) => void saveBudgeteerToken(slot, t),
    probe: (t) => client.probe(t),
    show: (l) => console.log(l),
    warn: (l) => console.error(l),
  };
};

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--env-root");
  const envRoot = at >= 0 ? args[at + 1] : undefined;
  const rest = at >= 0 ? args.filter((_, i) => i !== at && i !== at + 1) : args;
  loadHqEnv(envRoot);
  const which = rest[0] ?? "both";
  const slots: Slot[] = which === "read" ? ["read"] : which === "write" ? ["write"] : which === "both" ? ["read", "write"] : [];
  if (!slots.length || rest.length > 1) {
    console.error("usage: scripts/budgeteer-setup.sh [read|write|both] [--env-root <checkout>]");
    process.exit(2);
  }
  const ok = await runSetup(realSetupDeps(), slots).catch((e) => {
    console.error(e instanceof Error && e.message === "cancelled" ? "cancelled; nothing more was changed" : "the setup failed");
    return false;
  });
  if (!ok) {
    console.error("Budgeteer setup didn't finish (see above)");
    process.exit(1);
  }
  console.log("ok: G.A.R.T.H. can use Budgeteer");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
