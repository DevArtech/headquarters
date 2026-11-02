#!/usr/bin/env node
// pnpm twilio:setup: run by the operator in a terminal. Writes G.A.R.T.H.'s Twilio credentials and the one number it may
// call to twilio.json in the secrets directory (HQ_SECRETS_DIR, default ~/.hq-secrets; directory 700, file 600). Credentials
// are typed with no echo, and never go in argv, .env, the output or an error. Makes no network request: nothing here
// talks to Twilio. Piped input works too, one answer per line (the test suite uses this).
//   --pin          set the inbound PIN, on what's already saved: keypad digits, kept only as a salted scrypt hash
//   --auth-token   add the Auth Token Twilio's signatures are checked with, on what's already saved
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const E164 = /^\+[1-9]\d{7,14}$/;
const masked = (n) => n.replace(/\d(?=\d{4})/g, "•");
const fail = (message) => {
  process.stderr.write(`\n${message}\nNothing was written.\n`);
  process.exit(1);
};

// ── answers, a line at a time, without echo on a terminal ──

const tty = !!process.stdin.isTTY;
let buffered = "";
let ended = false;
let wake = () => {};
process.stdin.on("data", (d) => {
  buffered += d.toString();
  wake();
});
process.stdin.on("end", () => {
  ended = true;
  wake();
});
if (tty) process.stdin.setRawMode(true);
process.stdin.resume();

async function line(hidden, optional = false) {
  let shown = "";
  for (;;) {
    while (buffered.length) {
      const c = buffered[0];
      buffered = buffered.slice(1);
      if (c === "\r" || c === "\n") {
        if (c === "\r" && buffered[0] === "\n") buffered = buffered.slice(1);
        if (tty) process.stdout.write("\n");
        return shown;
      }
      if (c === "\u0003") {
        if (tty) process.stdin.setRawMode(false);
        fail("Cancelled.");
      }
      if (c === "\u007f" || c === "\b") {
        if (shown && tty && !hidden) process.stdout.write("\b \b");
        shown = shown.slice(0, -1);
        continue;
      }
      shown += c;
      if (tty && !hidden) process.stdout.write(c);
    }
    if (ended) {
      if (shown || optional) return shown;
      fail("Input ended before every answer was given.");
    }
    await new Promise((r) => (wake = r));
  }
}
const ask = async (prompt, hidden = false, optional = false) => {
  process.stdout.write(prompt + (hidden ? " (hidden): " : ": "));
  const answer = (await line(hidden, optional)).trim();
  if (!tty) process.stdout.write("\n");
  return answer;
};

// ── the secrets directory, by the same rule as apps/hq/src/secrets.ts ──

const raw = process.env.HQ_SECRETS_DIR?.trim() || path.join(os.homedir(), ".hq-secrets");
const dir = path.resolve(raw.replace(/^~(?=\/|$)/, os.homedir()));
const rel = path.relative(repoRoot, dir);
if (!rel.startsWith("..") && !path.isAbsolute(rel)) fail("HQ_SECRETS_DIR must be outside the Headquarters repository.");
const file = path.join(dir, "twilio.json");

/** Atomically, mode 600 in a mode 700 directory. */
function save(fields) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(fields, null, 1), { mode: 0o600, flag: "wx" });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}
const finish = (message) => {
  if (tty) process.stdin.setRawMode(false);
  process.stdout.write(message);
  process.exit(0);
};
const saved = () => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    fail(`There's no usable ${file} yet. Run pnpm twilio:setup first.`);
  }
};
const SIGNING = "Twilio signs its webhooks with the account's Auth Token, not an API key secret. Headquarters needs it to check that a call's\nrequests really come from Twilio. It's used for that alone and never sent anywhere: calls are still placed with your API key.";
const authTokenLooksRight = (t) => t.length >= 16 && !/\s/.test(t);

if (process.argv.includes("--pin")) {
  const current = saved();
  process.stdout.write("The PIN for calling G.A.R.T.H. It's entered on the keypad on each inbound call, followed by #. At least 6 digits.\n");
  const pin = await ask("New PIN", true);
  if (!/^\d{6,32}$/.test(pin)) fail("The PIN must be 6 to 32 digits and nothing else.");
  const steps = [...pin].slice(1).map((d, i) => Number(d) - Number(pin[i]));
  if (new Set(pin).size === 1 || steps.every((x) => x === 1) || steps.every((x) => x === -1)) fail("That PIN is too easy to guess: no repeated digit or straight run.");
  if (typeof current.to === "string" && current.to.endsWith(pin)) fail("That PIN is the end of your own phone number, which a caller would already know.");
  if ((await ask("The same PIN again", true)) !== pin) fail("The two didn't match.");
  const N = 2 ** 15, r = 8, p = 1;
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pin, salt, 32, { N, r, p, maxmem: 256 * N * r });
  save({ ...current, pin: { alg: "scrypt", N, r, p, salt: salt.toString("hex"), hash: hash.toString("hex") } });
  fs.rmSync(path.join(dir, "twilio-pin-state.json"), { force: true }); // a new PIN starts with a clean count
  finish("\nSaved: only a salted hash of it is kept, and any lockout is cleared. Headquarters reads this for each call, so it needs no restart.\n");
}
if (process.argv.includes("--auth-token")) {
  const current = saved();
  process.stdout.write(SIGNING + "\n\n");
  const authToken = await ask("Auth Token (Twilio Console, Account Info)", true);
  if (!authTokenLooksRight(authToken)) fail("That doesn't look like an Auth Token.");
  if (authToken === current.authSecret && current.apiKeySid) fail("That's the API key secret. Twilio doesn't sign with that: it has to be the account's Auth Token.");
  save({ ...current, authToken });
  finish("\nSaved, mode 600. Headquarters reads this for each call, so it needs no restart. If you rotate the Auth Token, run this again.\n");
}

process.stdout.write(
  [
    "G.A.R.T.H.'s Twilio number. Credentials stay on this Mac, in " + file + ".",
    "Better than the Auth Token, if you can: a restricted API key allowed only to create and read calls (Twilio Console,",
    "Account, API keys, Create API key, Restricted). Leave the key SID empty to use the Auth Token instead.",
    "",
    "",
  ].join("\n"),
);

let previous = {};
if (fs.existsSync(file)) {
  const replace = await ask(`${file} already exists. Replace it? (yes/no)`);
  if (!/^y(es)?$/i.test(replace)) fail("Keeping what's there.");
  try {
    previous = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* damaged: nothing to carry over */
  }
}

const accountSid = await ask("Account SID (AC...)", true);
if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid)) fail("That isn't an Account SID: it should be AC followed by 32 hexadecimal characters.");
const apiKeySid = await ask("Restricted API key SID (SK...), or empty to use the Auth Token", true);
if (apiKeySid && !/^SK[0-9a-fA-F]{32}$/.test(apiKeySid)) fail("That isn't an API key SID: it should be SK followed by 32 hexadecimal characters.");
const authSecret = await ask(apiKeySid ? "API key secret" : "Auth Token", true);
if (authSecret.length < 16 || /\s/.test(authSecret)) fail(`That doesn't look like ${apiKeySid ? "an API key secret" : "an Auth Token"}.`);
const from = await ask("G.A.R.T.H.'s Twilio number, E.164 (+15551234567)");
if (!E164.test(from)) fail("The Twilio number must be E.164: + then the country code and number, with no spaces.");
const to = await ask("The operator's number, the only one it may ever call, E.164");
if (!E164.test(to)) fail("The operator's number must be E.164: + then the country code and number, with no spaces.");
if (to === from) fail("The two numbers are the same: the Twilio number can't call itself.");

// live calls need the Auth Token too if calls go through a key. Skippable: one-way calls work without it
let authToken = "";
if (apiKeySid) {
  process.stdout.write("\n" + SIGNING + "\n");
  authToken = await ask("Auth Token, or empty to skip (live calls stay off until pnpm twilio:setup --auth-token)", true, true);
  if (authToken && !authTokenLooksRight(authToken)) fail("That doesn't look like an Auth Token.");
  if (authToken && authToken === authSecret) fail("That's the API key secret. Twilio doesn't sign with that: it has to be the account's Auth Token.");
  if (!authToken && previous.accountSid === accountSid) authToken = previous.authToken ?? "";
}

save({ accountSid, ...(apiKeySid ? { apiKeySid } : {}), authSecret, ...(authToken ? { authToken } : {}), ...(previous.pin ? { pin: previous.pin } : {}), from, to, savedAt: Date.now() });

finish(
  `\nSaved, mode 600: calls go from ${masked(from)} to ${masked(to)}, using ${apiKeySid ? "the API key" : "the Auth Token"}. Nothing has been sent to Twilio yet.\n` +
    "Headquarters reads this for each call, so it needs no restart. Ask G.A.R.T.H. for twilio_status, then to call you.\n" +
    (previous.pin ? "" : "To call G.A.R.T.H. as well, set a PIN with pnpm twilio:setup --pin: inbound calls are refused until there is one.\n"),
);
