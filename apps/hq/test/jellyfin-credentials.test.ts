// The sealed Jellyfin login, in a temp folder: only Jellyfin's hosts, hex ids, nothing in the clear on disk.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Credentials, JELLYFIN_HOSTS, checkCredentialStore, credentialSummaries, hasLoginFor, openLoginFor } from "../src/credentials.ts";
import { tempDir } from "./helpers.ts";

const USER = "dfe96401fb7a44f4bf4d4ddb718a2357";
const KEY = "fedcba9876543210fedcba9876543210";

let dir = "";
const startEnv = { HOME: process.env.HOME, HQ_SECRETS_DIR: process.env.HQ_SECRETS_DIR, HQ_CREDENTIAL_KEY_FILE: process.env.HQ_CREDENTIAL_KEY_FILE };
before(() => {
  dir = tempDir();
  process.env.HOME = path.join(dir, "home");
  process.env.HQ_SECRETS_DIR = path.join(dir, "secrets");
  process.env.HQ_CREDENTIAL_KEY_FILE = path.join(dir, "key-dir", "logins.key");
  assert.ok(!process.env.HQ_SECRETS_DIR.includes(".hq-secrets"));
});
after(() => {
  for (const [k, v] of Object.entries(startEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a Jellyfin login is sealed, takes only Jellyfin's hosts and hex ids, and opens for HQ alone", () => {
  const creds = new Credentials();
  const base = { name: "Jellyfin", label: "Jellyfin API key", sites: [JELLYFIN_HOSTS[0]], payHosts: [], use: "jellyfin" };
  assert.throws(() => creds.addLogin({ ...base, sites: ["evil.example.com"], username: USER, password: KEY }), /can name only/);
  assert.throws(() => creds.addLogin({ ...base, username: "operator", password: KEY }), /user id/);
  assert.throws(() => creds.addLogin({ ...base, username: USER, password: "hunter2" }), /32 hex digits/);
  assert.equal(hasLoginFor("jellyfin"), false);
  creds.addLogin({ ...base, username: USER.toUpperCase(), password: ` ${KEY}\n` });
  assert.equal(hasLoginFor("jellyfin"), true);
  assert.deepEqual(openLoginFor("jellyfin"), { name: "Jellyfin", username: USER, password: KEY });
  const store = fs.readFileSync(path.join(process.env.HQ_SECRETS_DIR!, "credentials", "store.json"), "utf8");
  assert.ok(!store.includes(KEY) && !store.includes(USER), "nothing in the clear on disk");
  assert.ok(!JSON.stringify(credentialSummaries()).includes(KEY));
  assert.doesNotThrow(() => checkCredentialStore());
});
