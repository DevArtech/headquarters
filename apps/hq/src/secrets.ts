import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * HQ's private secrets directory (Spotify and Signal credentials, G.A.R.T.H.'s bridge key), kept outside the repo
 * and outside data/hq.json, which agents can read. Default ~/.hq-secrets, or HQ_SECRETS_DIR. The directory is
 * mode 700 and every file in it 600. Nothing read from here is ever logged, put in a snapshot, a notification or a
 * tool result, or sent over a websocket. Any process running as the same macOS user can still read it: see README.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export function secretsDir(): string {
  const raw = process.env.HQ_SECRETS_DIR?.trim() || path.join(os.homedir(), ".hq-secrets");
  const dir = path.resolve(raw.replace(/^~(?=\/|$)/, os.homedir()));
  const rel = path.relative(repoRoot, dir);
  // agents work in this repo (and read data/): the secrets must never live in it
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) throw new Error("HQ_SECRETS_DIR must be outside the Headquarters repository");
  return dir;
}

/** The secrets directory (or a subdirectory), created mode 700 and tightened to 700 if it already exists. */
export function ensureSecretsDir(sub?: string): string {
  const root = secretsDir();
  const dir = sub ? path.join(root, sub) : root;
  for (const d of sub ? [root, dir] : [root]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
  return dir;
}

/** Read a JSON file from the secrets directory; undefined when absent or unreadable. */
export function readSecret<T>(name: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(secretsDir(), name), "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Write a file (JSON, or a string as is) into the secrets directory: mode 600, atomically. */
export function writeSecret(name: string, value: unknown) {
  const dir = ensureSecretsDir();
  const file = path.join(dir, name);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, typeof value === "string" ? value : JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function removeSecret(name: string) {
  try {
    fs.unlinkSync(path.join(secretsDir(), name));
  } catch {
    /* already gone */
  }
}

/**
 * G.A.R.T.H.'s bridge key: a random value made at each HQ boot and written to the secrets directory. Only the MCP
 * bridges HQ spawns for G.A.R.T.H.'s brains are told where it is (HQ_GARTH_KEY_FILE); they send it with each tool
 * call, and HQ serves the Spotify and Signal tools only to callers that present it. HQ_TOKEN alone, which every
 * outpost holds, is not enough. The key goes through a file rather than the environment or argv because some
 * harnesses take their MCP config on the command line, which `ps` shows to every user.
 */
export function makeBridgeKey(): { key: string; file: string } {
  const key = crypto.randomBytes(32).toString("base64url");
  writeSecret("garth-bridge.key", key);
  return { key, file: path.join(secretsDir(), "garth-bridge.key") };
}

/** Constant-time comparison. */
export function sameSecret(a: string | undefined | null, b: string) {
  if (!a) return false;
  const h = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}
