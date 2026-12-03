import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The repository this HQ runs from. */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** HQ's .env files, in the order the server loads them: the repository's, then apps/hq's. */
export const hqEnvFiles = (root = repoRoot) => [path.join(root, ".env"), path.join(root, "apps/hq/.env")];

/**
 * Loads HQ's .env files into process.env exactly as the server does at boot (index.ts), so anything else that opens HQ's state, such as
 * the credential store and its key, resolves the same places. Values already in the environment win. HQ_NO_DOTENV=1: the environment
 * alone decides (the test suite must never pick up this machine's real settings). Returns the files it loaded.
 */
export function loadHqEnv(root = repoRoot): string[] {
  if (process.env.HQ_NO_DOTENV === "1") return [];
  const loaded: string[] = [];
  for (const f of hqEnvFiles(root)) {
    if (fs.existsSync(f)) {
      process.loadEnvFile(f);
      loaded.push(f);
    }
  }
  return loaded;
}
