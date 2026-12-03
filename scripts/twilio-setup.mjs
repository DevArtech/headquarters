#!/usr/bin/env node
// pnpm twilio:setup: run by the operator in a terminal. Writes G.A.R.T.H.'s Twilio credentials and the one number it may
// call to twilio.json in the secrets directory (HQ_SECRETS_DIR, default ~/.hq-secrets; directory 700, file 600). Credentials
// are typed with no echo, and never go in argv, .env, the output or an error. Makes no network request: nothing here
// talks to Twilio. Piped input works too, one answer per line (the test suite uses this).
//   --pin          set the inbound PIN, on what's already saved: keypad digits, kept only as a salted scrypt hash
//   --pin --caller <id>   the same, for a guest on the caller list (their own PIN, never another caller's)
//   --caller <id> --number <+E164> [--name "<name>"] | --name "<name>" | --remove   add, change, rename or remove a guest
//   --auth-token   add the Auth Token Twilio's signatures are checked with, on what's already saved
//   --contact <id> --number <+1...> --name "<name>" [--note "..."] [--international] | --remove   people the contact agent may call
//   --operator-name "<first name>"   how the contact agent introduces itself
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

// ── the caller list: the operator (to and pin, as ever) and guests in `callers`, each with their own number, PIN and profile ──
//   --caller <id> --number <+E164> [--name "<name>"]   add a guest, or change their number or name. Their calls are refused until --pin
//   --caller <id> --name "<name>"                        rename them
//   --caller <id> --remove                               take them off the list
//   --pin --caller <id>                                  set that guest's PIN (without --caller: the operator's)
const flagValue = (name) => {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (v === undefined || v.startsWith("--")) fail(`${name} needs a value.`);
  return v;
};
const CALLER_ID = /^[a-z][a-z0-9-]{0,23}$/;
const callerId = flagValue("--caller");
if (callerId !== undefined && (!CALLER_ID.test(callerId) || callerId === "operator")) fail('A caller id is 1 to 24 lower-case letters, digits and dashes, starting with a letter, and not "operator".');
const scryptOf = (pin, rec) => crypto.scryptSync(pin, Buffer.from(rec.salt, "hex"), 32, { N: rec.N, r: rec.r, p: rec.p, maxmem: 256 * rec.N * rec.r }).toString("hex");
const stateFile = (id) => path.join(dir, id ? `twilio-pin-state-${id}.json` : "twilio-pin-state.json");

if (process.argv.includes("--pin")) {
  const current = saved();
  const callers = Array.isArray(current.callers) ? current.callers : [];
  const guest = callerId === undefined ? undefined : callers.find((c) => c.id === callerId);
  if (callerId !== undefined && !guest) fail(`There's no caller "${callerId}". Add them first: pnpm twilio:setup --caller ${callerId} --number +15551234567 --name "Their name".`);
  const number = guest ? guest.number : current.to;
  const who = guest ? `${guest.name} (${guest.id}, ${masked(guest.number)})` : "you, the operator";
  process.stdout.write(`The PIN for ${who} to call G.A.R.T.H. It's entered on the keypad on each inbound call, followed by #. At least 6 digits.\n`);
  if (guest) process.stdout.write("Give it to them yourself, privately. It isn't shown here, and nothing in Headquarters can read it back.\n");
  const pin = await ask("New PIN", true);
  if (!/^\d{6,32}$/.test(pin)) fail("The PIN must be 6 to 32 digits and nothing else.");
  const steps = [...pin].slice(1).map((d, i) => Number(d) - Number(pin[i]));
  if (new Set(pin).size === 1 || steps.every((x) => x === 1) || steps.every((x) => x === -1)) fail("That PIN is too easy to guess: no repeated digit or straight run.");
  if (typeof number === "string" && number.endsWith(pin)) fail("That PIN is the end of the caller's own phone number, which a caller would already know.");
  // nobody's PIN may be another's: a guest who knew the operator's could spoof the operator's number and get in as them
  const others = [...(guest ? [current.pin] : []), ...callers.filter((c) => c.id !== callerId).map((c) => c.pin)].filter((x) => x && x.alg === "scrypt");
  if (others.some((rec) => scryptOf(pin, rec) === rec.hash)) fail("That PIN is already someone else's on the caller list. Each caller needs their own.");
  if ((await ask("The same PIN again", true)) !== pin) fail("The two didn't match.");
  const N = 2 ** 15, r = 8, p = 1;
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pin, salt, 32, { N, r, p, maxmem: 256 * N * r });
  const record = { alg: "scrypt", N, r, p, salt: salt.toString("hex"), hash: hash.toString("hex") };
  save(guest ? { ...current, callers: callers.map((c) => (c.id === callerId ? { ...c, pin: record } : c)) } : { ...current, pin: record });
  fs.rmSync(stateFile(guest?.id), { force: true }); // a new PIN starts with a clean count
  finish(`\nSaved for ${guest ? guest.name : "you"}: only a salted hash of it is kept, and any lockout on that number is cleared. Headquarters reads this for each call, so it needs no restart.\n`);
}

if (callerId !== undefined) {
  const current = saved();
  const callers = Array.isArray(current.callers) ? current.callers : [];
  const existing = callers.find((c) => c.id === callerId);
  if (process.argv.includes("--remove")) {
    if (!existing) fail(`There's no caller "${callerId}".`);
    save({ ...current, callers: callers.filter((c) => c.id !== callerId) });
    fs.rmSync(stateFile(callerId), { force: true });
    finish(`\nRemoved ${existing.name} (${callerId}): calls from ${masked(existing.number)} are refused from now on, and G.A.R.T.H. can't call them.\n`);
  }
  const number = flagValue("--number");
  const rawName = flagValue("--name");
  if (number !== undefined && !E164.test(number)) fail("The number must be E.164: + then the country code and number, with no spaces.");
  if (number !== undefined && (number === current.to || number === current.from || callers.some((c) => c.id !== callerId && c.number === number))) fail("That number is already the operator's, Twilio's own, or another caller's.");
  const name = rawName === undefined ? undefined : rawName.replace(/\s+/g, " ").trim();
  if (name !== undefined && (!name || name.length > 40 || /[\d<>{}\[\]"`\\]/.test(name))) fail("A name is up to 40 characters, with no digits or symbols such as quotes and brackets.");
  if (!existing && number === undefined) fail(`To add ${callerId}, give their number: --number +15551234567 (and --name "Their name").`);
  if (existing && number === undefined && name === undefined) fail("Nothing to change: give --number, --name or --remove.");
  const entry = { ...(existing ?? { id: callerId, profile: "guest" }), ...(number !== undefined ? { number } : {}), ...(name !== undefined ? { name } : existing ? {} : { name: callerId }), profile: "guest" };
  // a new number means a new person may hold it: the old PIN doesn't carry over
  if (existing && number !== undefined && number !== existing.number) delete entry.pin;
  save({ ...current, callers: existing ? callers.map((c) => (c.id === callerId ? entry : c)) : [...callers, entry] });
  if (number !== undefined) fs.rmSync(stateFile(callerId), { force: true });
  finish(
    `\nSaved: ${entry.name} (${callerId}) at ${masked(entry.number)}, with a guest's limits: the gate, Spotify and computer use, nothing else.\n` +
      (entry.pin ? "Their PIN is unchanged.\n" : `Their calls are refused until they have a PIN: pnpm twilio:setup --pin --caller ${callerId}\n`) +
      "Headquarters reads this for each call, so it needs no restart.\n",
  );
}
// ── contacts: people the contact agent may ring for you, apart from callers. Being one gives no way to call in ──
//   --contact <id> --number <+1...> --name "<name>" [--note "..."] [--international]   add one, or change their details
//   --contact <id> --remove                                                         take them off the list
//   --operator-name "<first name>"                                                  how the agent introduces itself: "<name>'s AI assistant"
// The same number rule as apps/hq/src/contacts.ts (numberRefusal), which Headquarters applies again before any call.
const NANP = /^\+1([2-9]\d{2})([2-9]\d{2})(\d{4})$/;
const NON_US_AREA = new Set(
  ("204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 387 403 416 418 428 431 437 438 450 460 468 474 506 514 519 548 579 581 584 587 604 613 639 647 672 683 705 709 742 753 778 780 782 807 819 825 867 873 879 902 905 942 " +
    "242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876").split(" "),
);
const SPECIAL_AREA = /^(?:[2-9]11|8(\d)\1|5(\d)\2|52\d|53\d|600|700|900)$/;
const SPECIAL_EXCHANGE = /^(?:[2-9]11|555|976)$/;
function numberRefusal(number, international) {
  if (typeof number !== "string" || !E164.test(number)) return "The number must be E.164: + then the country code and number, with no spaces. Short codes aren't accepted.";
  const us = NANP.exec(number);
  if (number.startsWith("+1") && !us) return "That isn't a valid North American number: +1, a 3-digit area code and 7 digits.";
  if (us) {
    if (SPECIAL_AREA.test(us[1])) return `The area code ${us[1]} is a toll-free, premium, service or non-geographic code, not a person's ordinary line.`;
    if (SPECIAL_EXCHANGE.test(us[2])) return `The exchange ${us[2]} is a premium, directory or service number, not a person's ordinary line.`;
    if (NON_US_AREA.has(us[1]) && !international) return `The area code ${us[1]} is outside the United States (Canada or the Caribbean). Add --international if that's intended.`;
    return undefined;
  }
  if (!international) return "Only ordinary US numbers are accepted. Add --international for a number in another country.";
  return undefined;
}
const cleanName = (raw) => {
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name || name.length > 40 || /[\d<>{}\[\]"`\\]/.test(name)) fail("A name is up to 40 characters, with no digits or symbols such as quotes and brackets.");
  return name;
};

const operatorName = flagValue("--operator-name");
if (operatorName !== undefined) {
  const current = saved();
  const name = cleanName(operatorName);
  save({ ...current, operatorName: name });
  finish(`\nSaved: the contact agent introduces itself as ${name.split(" ")[0]}'s AI assistant. Headquarters reads this for each call, so it needs no restart.\n`);
}

const contactId = flagValue("--contact");
if (contactId !== undefined) {
  if (!CALLER_ID.test(contactId)) fail("A contact id is 1 to 24 lower-case letters, digits and dashes, starting with a letter.");
  const current = saved();
  const list = Array.isArray(current.contacts) ? current.contacts : [];
  const existing = list.find((c) => c.id === contactId);
  if (process.argv.includes("--remove")) {
    if (!existing) fail(`There's no contact "${contactId}".`);
    save({ ...current, contacts: list.filter((c) => c.id !== contactId) });
    finish(`\nRemoved ${existing.name} (${contactId}): the contact agent can't call them from now on.\n`);
  }
  const number = flagValue("--number") ?? existing?.number;
  const rawName = flagValue("--name");
  const rawNote = flagValue("--note");
  const international = process.argv.includes("--international") || (existing?.international === true && flagValue("--number") === undefined);
  if (number === undefined) fail(`To add ${contactId}, give their number: --number +16129871234 --name "Their name".`);
  const refusal = numberRefusal(number, international);
  if (refusal) fail(refusal);
  if (number === current.to || number === current.from || list.some((c) => c.id !== contactId && c.number === number)) fail("That number is already yours, Twilio's own, or another contact's.");
  const name = rawName !== undefined ? cleanName(rawName) : existing?.name;
  if (!name) fail(`Give their name: --name "Their name".`);
  const note = rawNote === undefined ? existing?.note : rawNote.replace(/\s+/g, " ").trim().slice(0, 200) || undefined;
  if (note && /[<>{}\[\]`\\]/.test(note)) fail("A note is plain words, with no brackets, braces or backslashes.");
  // asked every time a number is added or changed: the operator's limit is people who know them and expect an AI call
  if (!existing || existing.number !== number) {
    process.stdout.write(`\nThe contact agent is an AI that calls ${name} for you and holds a short conversation. It says it's your AI assistant and that the call is transcribed.\n`);
    const agreed = await ask(`Does ${name} know you and agree to calls from your AI assistant? (yes/no)`);
    if (!/^y(es)?$/i.test(agreed)) fail(`Only people who know you and expect an AI call can be contacts. Ask ${name} first.`);
  }
  // the same shape G.A.R.T.H.'s contact_add_confirm writes (apps/hq/src/contacts.ts): the consent kept unless the number changed
  const consent = existing && existing.number === number && existing.consent ? existing.consent : { at: new Date().toISOString(), via: "pnpm twilio:setup" };
  const entry = { id: contactId, name, number, ...(note ? { note } : {}), agreed: true, ...(international ? { international: true } : {}), consent, savedAt: Date.now() };
  save({ ...current, contacts: existing ? list.map((c) => (c.id === contactId ? entry : c)) : [...list, entry] });
  finish(
    `\nSaved: ${name} (${contactId}) at ${masked(number)} is a contact. G.A.R.T.H. can draft a call to them with the contact agent, and places it only after your yes.\n` +
      "Being a contact gives no way to call in: that's the caller list (--caller).\n" +
      (current.operatorName ? "" : 'Set how the agent introduces itself too: pnpm twilio:setup --operator-name "<your first name>"\n') +
      "Headquarters reads this for each call, so it needs no restart.\n",
  );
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
const to = await ask("The operator's number, E.164 (guests are added afterwards with --caller)");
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

save({ accountSid, ...(apiKeySid ? { apiKeySid } : {}), authSecret, ...(authToken ? { authToken } : {}), ...(previous.pin ? { pin: previous.pin } : {}), ...(Array.isArray(previous.callers) ? { callers: previous.callers } : {}), ...(Array.isArray(previous.contacts) ? { contacts: previous.contacts } : {}), ...(typeof previous.operatorName === "string" ? { operatorName: previous.operatorName } : {}), from, to, savedAt: Date.now() });

finish(
  `\nSaved, mode 600: calls go from ${masked(from)} to ${masked(to)}, using ${apiKeySid ? "the API key" : "the Auth Token"}. Nothing has been sent to Twilio yet.\n` +
    "Headquarters reads this for each call, so it needs no restart. Ask G.A.R.T.H. for twilio_status, then to call you.\n" +
    (previous.pin ? "" : "To call G.A.R.T.H. as well, set a PIN with pnpm twilio:setup --pin: inbound calls are refused until there is one.\n"),
);
