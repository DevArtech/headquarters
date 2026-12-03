#!/usr/bin/env node
/**
 * Mint, list and revoke consult tokens (docs/consult.md). A token opens HQ's /api/consult* and nothing else.
 *
 *   node scripts/consult-token.mjs mint [label] [--print]   make a token; HQ needs no restart
 *   node scripts/consult-token.mjs list                      ids, labels, dates (never a secret)
 *   node scripts/consult-token.mjs revoke <id|all>           stop a token (or every token) working at once
 *
 * Only a hash of each token is kept, in <secrets>/consult-tokens.json. The token itself is written once to
 * <secrets>/consult-token (mode 600; <secrets> is ~/.hq-secrets or HQ_SECRETS_DIR, outside the repo) and is NOT printed,
 * so it can't end up in a transcript or log; --print also writes it to stdout, for piping straight to its destination.
 * Minting again makes another token and leaves the earlier ones working until revoked: rotate by mint, deploy, revoke.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = path.resolve((process.env.HQ_SECRETS_DIR?.trim() || path.join(os.homedir(), ".hq-secrets")).replace(/^~(?=\/|$)/, os.homedir()));
const file = path.join(dir, "consult-tokens.json");
const plain = path.join(dir, "consult-token");

const read = () => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { tokens: [] };
  }
};
const write = (name, text) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = `${name}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, name);
};

const [cmd, ...rest] = process.argv.slice(2);
const args = rest.filter((a) => !a.startsWith("--"));
if (cmd === "mint") {
  const id = crypto.randomBytes(4).toString("hex");
  const secret = crypto.randomBytes(32).toString("base64url");
  const token = `hqc.${id}.${secret}`;
  const f = read();
  f.tokens.push({ id, label: (args[0] ?? "consult").replace(/[^\w .@-]/g, "").slice(0, 40) || "consult", hash: crypto.createHash("sha256").update(secret).digest("hex"), created: Date.now() });
  write(file, JSON.stringify(f, null, 1));
  write(plain, token + "\n");
  if (rest.includes("--print")) process.stdout.write(token + "\n");
  else console.error(`minted token ${id}; its text is in ${plain} (mode 600), not printed`);
} else if (cmd === "list") {
  for (const t of read().tokens) console.log(`${t.id}  ${t.label}  ${new Date(t.created).toISOString()}`);
} else if (cmd === "revoke" && args[0]) {
  const f = read();
  const left = args[0] === "all" ? [] : f.tokens.filter((t) => t.id !== args[0]);
  write(file, JSON.stringify({ tokens: left }, null, 1));
  console.error(`revoked ${f.tokens.length - left.length} token(s)`);
  if (!left.length) fs.rmSync(plain, { force: true });
} else {
  console.error("usage: consult-token.mjs mint [label] [--print] | list | revoke <id|all>");
  process.exit(2);
}
