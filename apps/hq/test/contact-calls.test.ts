// The contact agent: its contact list and number rules, the draft-confirm-place rule, its tool-less launch and its prompt as
// units; then one whole call against a sandboxed HQ, a fake Twilio and a stand-in brain. No real call, number or model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import WebSocket from "ws";
import { Sandbox, repoRoot, sleep, waitFor, type Proc } from "./helpers.ts";
import { EndMarkerFilter, confirmContactAdd, contactList, contactOperatorName, contactPrompt, contactRemove, contactRename, contactTurnText, contactsListView, draftContactAdd, draftContactCall, noteOperatorWords, numberRefusal, openingLine, quietRefusal, resetContactDrafts, stripEnd, takeConfirmedDraft, voicemailLine, type Brief } from "../src/contacts.ts";
import { claudeLaunch, contactLaunch } from "../src/garth-cc.ts";
import { encodeMulaw } from "../src/twilio-audio.ts";
import { twilioSignature } from "../src/twilio-call.ts";
import type { Stored } from "../src/twilio.ts";

const SAM = "+16129871234";
const stored = (extra: Partial<Stored> = {}): Stored => ({
  accountSid: "AC" + "a1".repeat(16),
  authSecret: "x".repeat(20),
  from: "+16127730999",
  to: "+16128880123",
  operatorName: "Alex Smith",
  contacts: [{ id: "sam", name: "Sam", number: SAM, note: "college friend", agreed: true }],
  ...extra,
});
/** Noon, by this machine's clock: outside the contacts' quiet hours. */
const NOON = new Date(2026, 10, 5, 12, 0).getTime();
const operator = () => ({ operator: true });

// ── numbers and the list ──

test("only ordinary US numbers pass, unless the operator says international", () => {
  assert.equal(numberRefusal(SAM), undefined);
  assert.equal(numberRefusal("+12029871234"), undefined);
  for (const bad of ["+19009871234", "+18009871234", "+18889871234", "+18339871234", "+16125551234", "+16129761234", "+12119871234", "+15009871234", "+15339871234", "+17009871234"]) assert.ok(numberRefusal(bad), `${bad} should be refused`);
  // short codes and anything not E.164
  for (const bad of ["12345", "+1234", "611", "6129871234", "+1 612 987 1234", "", undefined, 16129871234]) assert.ok(numberRefusal(bad), `${String(bad)} should be refused`);
  // Canada and the Caribbean share +1; Jamaica's 876 is a well-known scam route
  assert.match(numberRefusal("+18769871234")!, /outside the United States/);
  assert.match(numberRefusal("+14169871234")!, /--international/);
  assert.equal(numberRefusal("+14169871234", true), undefined);
  // premium stays refused even with --international
  assert.ok(numberRefusal("+19009871234", true));
  assert.match(numberRefusal("+447700900123")!, /--international/);
  assert.equal(numberRefusal("+447700900123", true), undefined);
});

test("the contact list keeps only agreed, well-formed entries", () => {
  const list = contactList(
    stored({
      contacts: [
        { id: "sam", name: "Sam", number: SAM, agreed: true },
        { id: "noagree", name: "No", number: "+12029871234" } as never,
        { id: "premium", name: "P", number: "+19009871234", agreed: true },
        { id: "dupe", name: "Dupe", number: SAM, agreed: true },
        { id: "op", name: "Op", number: "+16128880123", agreed: true },
        { id: "Bad Id", name: "B", number: "+12027730144", agreed: true },
        { id: "away", name: "Away", number: "+14169871234", agreed: true },
        { id: "abroad", name: "Abroad", number: "+14167730144", agreed: true, international: true },
      ],
    }),
  );
  assert.deepEqual(list.map((c) => c.id), ["sam", "abroad"]);
});

// ── draft, confirm, place ──

beforeEach(() => resetContactDrafts());

const draft = (input: Record<string, unknown> = {}, opts: { turn?: unknown; now?: number; cause?: any; channel?: string } = {}) =>
  draftContactCall(opts.channel ?? "ch1", { contact: "sam", brief: "Ask whether Saturday at 7 still works for dinner.", goal: "Check Saturday dinner", ...input }, "cause" in opts ? opts.cause : operator(), { stored: stored(), turn: opts.turn ?? {}, now: opts.now ?? NOON });

test("a draft says what will happen, and calls nobody", () => {
  const d = draft();
  assert.match(d.draftId, /^contactd_[0-9a-f]{12}$/);
  assert.equal(d.contact, "Sam");
  assert.equal(d.maxMinutes, 5);
  assert.equal(d.placed, false);
  assert.equal(d.number, "+•••••••1234");
  assert.match(d.summary, /AI assistant/);
  assert.match(d.summary, /transcribed/);
  assert.match(d.summary, /Saturday at 7/);
  assert.match(d.opening, /Alex's AI assistant/);
});

test("a draft is refused for anyone not on the list, a bad brief, a bad limit or the quiet hours", () => {
  assert.throws(() => draft({ contact: "nobody" }), /isn't on the contact list/);
  assert.throws(() => draft({ contact: SAM }), /isn't on the contact list/); // a number is never a contact
  assert.throws(() => draft({ brief: "" }), /Give a brief/);
  assert.throws(() => draft({ brief: "x".repeat(1501) }), /too long/);
  assert.throws(() => draft({ maxMinutes: 16 }), /1 to 15/);
  assert.throws(() => draft({ maxMinutes: 0 }), /1 to 15/);
  assert.equal(draft({ maxMinutes: 15 }).maxMinutes, 15);
  const late = new Date(2026, 10, 5, 22, 30).getTime();
  const early = new Date(2026, 10, 5, 8, 59).getTime();
  assert.throws(() => draft({}, { now: late }), /9 PM and 9 AM/);
  assert.throws(() => draft({}, { now: early }), /9 PM and 9 AM/);
  assert.equal(draft({ contactAskedForThisTime: true }, { now: late }).placed, false);
  assert.equal(quietRefusal(new Date(2026, 10, 5, 9, 0), false), undefined);
  assert.ok(quietRefusal(new Date(2026, 10, 5, 21, 0), false));
  assert.throws(() => draftContactCall("ch1", { contact: "sam", brief: "hi" }, operator(), { stored: stored({ operatorName: undefined }), now: NOON }), /contact_operator_name/);
});

test("only the operator's own turn can draft or place: not an event, a schedule or a guest", () => {
  for (const cause of [undefined, { operator: false, taskId: "t1" }, { operator: true, scheduled: true }, { operator: false, guest: "avery", phone: true }]) {
    assert.throws(() => draft({}, { cause }), /operator|scheduled|guest/i);
  }
  const d = draft({}, { turn: "T1" });
  noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
  for (const cause of [undefined, { operator: false }, { operator: true, scheduled: true }, { operator: false, guest: "avery" }]) {
    assert.throws(() => takeConfirmedDraft("ch1", d.draftId, cause as never, { now: NOON + 2000 }), /operator|scheduled|guest/i);
  }
});

test("placing without the operator's yes is refused", () => {
  const d = draft({}, { turn: "T1" });
  assert.throws(() => takeConfirmedDraft("ch1", d.draftId, operator(), { now: NOON + 1000, turn: "T2" }), /hasn't said a plain yes/);
  // something other than a plain yes doesn't count
  for (const words of ["did you call him?", "yes, but make it Sunday", "no", "hmm", "wait"]) {
    noteOperatorWords("ch1", words, undefined, { now: NOON + 1000 });
    assert.throws(() => takeConfirmedDraft("ch1", d.draftId, operator(), { now: NOON + 2000, turn: "T2" }), /hasn't said a plain yes/, words);
  }
});

test("a yes during the drafting turn, or a place in that same turn, doesn't count", () => {
  const cause = operator();
  const d = draft({}, { turn: "T1", cause });
  noteOperatorWords("ch1", "yes", "T1", { now: NOON + 500 }); // typed while the draft's own turn still runs: no read-back yet
  assert.throws(() => takeConfirmedDraft("ch1", d.draftId, operator(), { now: NOON + 1000, turn: "T2" }), /hasn't said a plain yes/);
  noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
  assert.throws(() => takeConfirmedDraft("ch1", d.draftId, cause, { now: NOON + 1500, turn: "T1" }), /later message/);
});

test("a confirmed draft is placed once, in its own channel, and a later word withdraws the yes", () => {
  const d = draft({}, { turn: "T1" });
  noteOperatorWords("ch1", "yes please", undefined, { now: NOON + 1000 });
  assert.throws(() => takeConfirmedDraft("other", d.draftId, operator(), { now: NOON + 2000, turn: "T2" }), /another channel/);
  const taken = takeConfirmedDraft("ch1", d.draftId, operator(), { now: NOON + 2000, turn: "T2" });
  assert.equal(taken.contactId, "sam");
  assert.equal(taken.number, SAM);
  assert.equal(taken.brief.maxMinutes, 5);
  // single use: whatever came of the call, it can't be placed again
  assert.throws(() => takeConfirmedDraft("ch1", d.draftId, operator(), { now: NOON + 3000, turn: "T3" }), /No such contact call draft/);

  const e = draft({}, { turn: "T4" });
  noteOperatorWords("ch1", "yes", undefined, { now: NOON + 4000 });
  noteOperatorWords("ch1", "actually, hold off", undefined, { now: NOON + 5000 });
  assert.throws(() => takeConfirmedDraft("ch1", e.draftId, operator(), { now: NOON + 6000, turn: "T5" }), /hasn't said a plain yes/);
});

test("an expired draft is refused, and a new draft replaces the last", () => {
  const d = draft({}, { turn: "T1" });
  noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
  assert.throws(() => takeConfirmedDraft("ch1", d.draftId, operator(), { now: NOON + 10 * 60_000 + 1, turn: "T2" }), /expired/);
  assert.throws(() => takeConfirmedDraft("ch1", d.draftId, operator(), { now: NOON + 10 * 60_000 + 2, turn: "T2" }), /No such/);

  const first = draft({}, { turn: "T3" });
  const second = draft({ brief: "Ask about Sunday instead." }, { turn: "T3" });
  noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
  assert.throws(() => takeConfirmedDraft("ch1", first.draftId, operator(), { now: NOON + 2000, turn: "T4" }), /No such/);
  assert.equal(takeConfirmedDraft("ch1", second.draftId, operator(), { now: NOON + 2000, turn: "T4" }).brief.brief, "Ask about Sunday instead.");
});

test("a yes in the car doesn't count when the read-back was cut off or an announcement played", () => {
  const d = draft({}, { turn: "T1", channel: "car" });
  noteOperatorWords("car", "yes", undefined, { now: NOON + 1000, cutOff: true });
  assert.throws(() => takeConfirmedDraft("car", d.draftId, operator(), { now: NOON + 2000, turn: "T2" }), /plain yes/);
  noteOperatorWords("car", "yes", undefined, { now: NOON + 1000, announced: true });
  assert.throws(() => takeConfirmedDraft("car", d.draftId, operator(), { now: NOON + 2000, turn: "T2" }), /plain yes/);
  noteOperatorWords("car", "yes", undefined, { now: NOON + 1000 });
  assert.equal(takeConfirmedDraft("car", d.draftId, operator(), { now: NOON + 2000, turn: "T2" }).contactId, "sam");
});

// ── the setup script: the only way a contact is added ──

test("pnpm twilio:setup --contact adds, refuses and removes contacts, and asks about agreement", async () => {
  const sb = new Sandbox();
  try {
    const file = path.join(sb.secretsDir, "twilio.json");
    fs.writeFileSync(file, JSON.stringify({ accountSid: ACCOUNT, authSecret: AUTH_TOKEN, from: FROM, to: OPERATOR_NUMBER }), { mode: 0o600 });
    const run = (args: string[], input = "") =>
      new Promise<{ code: number; out: string }>((resolve) => {
        const c = spawn(process.execPath, [path.join(repoRoot, "scripts/twilio-setup.mjs"), ...args], { env: { PATH: "/usr/bin:/bin", HOME: sb.home, HQ_SECRETS_DIR: sb.secretsDir }, stdio: ["pipe", "pipe", "pipe"] });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.stderr.on("data", (d) => (out += d));
        c.stdin.end(input);
        c.on("close", (code) => resolve({ code: code ?? -1, out }));
      });
    const contacts = () => JSON.parse(fs.readFileSync(file, "utf8")).contacts ?? [];
    assert.equal((await run(["--operator-name", "Alex Smith"])).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).operatorName, "Alex Smith");
    // they must have agreed
    const no = await run(["--contact", "sam", "--number", SAM, "--name", "Sam"], "no\n");
    assert.notEqual(no.code, 0);
    assert.match(no.out, /expect an AI call/);
    assert.deepEqual(contacts(), []);
    for (const bad of ["+19009871234", "+18009871234", "+16125551234", "+18769871234", "611", "+447700900123"]) {
      const r = await run(["--contact", "sam", "--number", bad, "--name", "Sam"], "yes\n");
      assert.notEqual(r.code, 0, bad);
      assert.match(r.out, /Nothing was written/);
    }
    assert.deepEqual(contacts(), []);
    const ok = await run(["--contact", "sam", "--number", SAM, "--name", "Sam", "--note", "college friend"], "yes\n");
    assert.equal(ok.code, 0, ok.out);
    assert.ok(!ok.out.includes(SAM), "the number is masked in the output");
    assert.match(ok.out, /no way to call in/);
    assert.deepEqual(contacts().map((c: StoredContactLike) => [c.id, c.name, c.number, c.note, c.agreed]), [["sam", "Sam", SAM, "college friend", true]]);
    assert.equal(contacts()[0].consent.via, "pnpm twilio:setup");
    // HQ reads it back the same way
    assert.deepEqual(contactList(JSON.parse(fs.readFileSync(file, "utf8"))).map((c) => c.id), ["sam"]);
    assert.equal((await run(["--contact", "away", "--number", "+14169871234", "--name", "Away", "--international"], "yes\n")).code, 0);
    assert.notEqual((await run(["--contact", "dupe", "--number", SAM, "--name", "Dupe"], "yes\n")).code, 0);
    assert.equal((await run(["--contact", "sam", "--remove"])).code, 0);
    assert.deepEqual(contacts().map((c: StoredContactLike) => c.id), ["away"]);
    // a contact is not a caller: nothing on the caller list changed
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).callers, undefined);
  } finally {
    await sb.dispose();
  }
});
type StoredContactLike = { id: string; name: string; number: string; note?: string; agreed?: boolean; consent?: any };

// ── managing the list through G.A.R.T.H.: the same gate as placing a call ──

/** A secrets directory with a twilio.json, for the list tools, which read and write the real file. */
function withSecrets(extra: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "hq-contact-secrets-"));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, "twilio.json");
  fs.writeFileSync(file, JSON.stringify({ accountSid: "AC" + "a1".repeat(16), authSecret: "x".repeat(20), from: "+16127730999", to: "+16128880123", callers: [{ id: "avery", name: "Avery", number: "+12027730100", profile: "guest" }], ...extra }), { mode: 0o600 });
  const before = process.env.HQ_SECRETS_DIR;
  process.env.HQ_SECRETS_DIR = dir;
  return {
    file,
    read: () => JSON.parse(fs.readFileSync(file, "utf8")),
    done: () => {
      before === undefined ? delete process.env.HQ_SECRETS_DIR : (process.env.HQ_SECRETS_DIR = before);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
const ADD = { name: "Sam", number: SAM, note: "college friend" };

test("adding a contact: a draft with the consent read-back, then the operator's yes saves it with that attestation", () => {
  const s = withSecrets({ operatorName: "Alex" });
  try {
    const d = draftContactAdd("ch1", ADD, operator(), { turn: "T1", now: NOON });
    assert.equal(d.readBack, `Sam at ${SAM} knows you and has agreed to AI calls.`);
    assert.equal(d.id, "sam");
    assert.equal(d.saved, false);
    assert.equal(s.read().contacts, undefined, "nothing saved by the draft");
    noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
    const saved = confirmContactAdd("ch1", d.draftId, operator(), { turn: "T2", now: NOON + 2000 });
    assert.equal(saved.saved, true);
    const file = s.read();
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
    // everything else is kept: credentials, numbers, callers, name
    assert.equal(file.accountSid, "AC" + "a1".repeat(16));
    assert.equal(file.operatorName, "Alex");
    assert.equal(file.callers.length, 1);
    const [c] = file.contacts;
    assert.deepEqual([c.id, c.name, c.number, c.note, c.agreed], ["sam", "Sam", SAM, "college friend", true]);
    assert.deepEqual(c.consent, { at: new Date(NOON + 1000).toISOString(), channelId: "ch1", via: "operator's yes to G.A.R.T.H." });
    // the agent can now be sent to them, and they're no caller
    assert.deepEqual(contactList(file).map((x) => x.id), ["sam"]);
    assert.equal(draftContactCall("ch1", { contact: "sam", brief: "Ask about Saturday." }, operator(), { now: NOON + 3000 }).contact, "Sam");
    assert.deepEqual(contactsListView(operator()).contacts, [{ id: "sam", name: "Sam", number: "+•••••••1234", note: "college friend" }]);
    // single use
    assert.throws(() => confirmContactAdd("ch1", d.draftId, operator(), { turn: "T3", now: NOON + 4000 }), /No such new contact draft/);
  } finally {
    s.done();
  }
});

test("a contact draft refuses the numbers and entries the script refuses", () => {
  const s = withSecrets({ contacts: [{ id: "sam", name: "Sam", number: SAM, agreed: true }] });
  try {
    for (const [number, why] of [["+18009871234", /toll-free/], ["+19009871234", /premium/], ["+16129761234", /premium/], ["+12119871234", /service/], ["+15009871234", /non-geographic/], ["+16125551234", /555/], ["611", /E\.164/], ["+12345", /E\.164/], ["+18769871234", /outside the United States/], ["+447700900123", /international/]] as const) {
      assert.throws(() => draftContactAdd("ch1", { name: "Pat", number }, operator(), { turn: "T1" }), why, number);
    }
    assert.equal(draftContactAdd("ch1", { name: "Pat", number: "+447700900123", international: true }, operator(), { turn: "T1" }).id, "pat");
    assert.throws(() => draftContactAdd("ch1", { name: "Pat", number: "+19009871234", international: true }, operator(), { turn: "T1" }), /premium/);
    assert.throws(() => draftContactAdd("ch1", { name: "Sam", number: "+12029871234" }, operator(), { turn: "T1" }), /already a contact "sam"/);
    assert.throws(() => draftContactAdd("ch1", { name: "Other", number: SAM }, operator(), { turn: "T1" }), /already another contact's/);
    assert.throws(() => draftContactAdd("ch1", { name: "Me", number: "+16128880123" }, operator(), { turn: "T1" }), /operator's own/);
    assert.throws(() => draftContactAdd("ch1", { name: "R2D2", number: "+12029871234" }, operator(), { turn: "T1" }), /no digits/);
    assert.throws(() => draftContactAdd("ch1", { name: "Pat", number: "+12029871234", id: "Bad Id" }, operator(), { turn: "T1" }), /contact id/);
    assert.throws(() => draftContactAdd("ch1", { name: "Pat", number: "+12029871234", note: "<script>" }, operator(), { turn: "T1" }), /plain words/);
  } finally {
    s.done();
  }
});

test("a contact is saved only on a yes in the operator's next message, in a later turn, within 10 minutes", () => {
  const s = withSecrets();
  try {
    // no yes
    let d = draftContactAdd("ch1", ADD, operator(), { turn: "T1", now: NOON });
    assert.throws(() => confirmContactAdd("ch1", d.draftId, operator(), { turn: "T2", now: NOON + 1000 }), /hasn't said a plain yes/);
    // not a plain yes
    noteOperatorWords("ch1", "yes, but his number is different", undefined, { now: NOON + 1000 });
    assert.throws(() => confirmContactAdd("ch1", d.draftId, operator(), { turn: "T2", now: NOON + 2000 }), /hasn't said a plain yes/);
    // a yes typed while the drafting turn still ran
    noteOperatorWords("ch1", "yes", "T1", { now: NOON + 1000 });
    assert.throws(() => confirmContactAdd("ch1", d.draftId, operator(), { turn: "T2", now: NOON + 2000 }), /hasn't said a plain yes/);
    // confirming in the drafting turn itself
    const cause = operator();
    d = draftContactAdd("ch1", ADD, cause, { turn: "T3", now: NOON });
    noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
    assert.throws(() => confirmContactAdd("ch1", d.draftId, cause, { turn: "T3", now: NOON + 2000 }), /later message/);
    // another channel
    assert.throws(() => confirmContactAdd("ch2", d.draftId, operator(), { turn: "T4", now: NOON + 2000 }), /another channel/);
    // a later word withdraws the yes
    noteOperatorWords("ch1", "hang on", undefined, { now: NOON + 1500 });
    assert.throws(() => confirmContactAdd("ch1", d.draftId, operator(), { turn: "T4", now: NOON + 2000 }), /hasn't said a plain yes/);
    // expired
    noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1600 });
    assert.throws(() => confirmContactAdd("ch1", d.draftId, operator(), { turn: "T4", now: NOON + 10 * 60_000 + 1 }), /expired/);
    // a call's draft id can't save a contact, nor a contact's place a call
    const call = draftContactCall("ch1", { contact: "sam", brief: "b" }, operator(), { stored: stored(), turn: "T5", now: NOON }).draftId;
    noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
    assert.throws(() => confirmContactAdd("ch1", call, operator(), { turn: "T6", now: NOON + 2000 }), /No such new contact draft/);
    const add = draftContactAdd("ch1", ADD, operator(), { turn: "T7", now: NOON }).draftId;
    noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
    assert.throws(() => takeConfirmedDraft("ch1", add, operator(), { turn: "T8", now: NOON + 2000 }), /No such contact call draft/);
    assert.equal(s.read().contacts, undefined, "nothing was ever saved");
  } finally {
    s.done();
  }
});

test("no contact tool runs from an [event], a schedule or a guest, the list included", () => {
  const s = withSecrets({ contacts: [{ id: "sam", name: "Sam", number: SAM, agreed: true }] });
  try {
    const d = draftContactAdd("ch1", { name: "Pat", number: "+12029871234" }, operator(), { turn: "T1", now: NOON });
    noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
    for (const cause of [undefined, { operator: false, taskId: "t1" }, { operator: true, scheduled: true }, { operator: false, guest: "avery", phone: true }] as never[]) {
      const re = /operator started|scheduled|guest/;
      assert.throws(() => draftContactAdd("ch1", { name: "Pat", number: "+12027730144" }, cause), re);
      assert.throws(() => confirmContactAdd("ch1", d.draftId, cause, { turn: "T2", now: NOON + 2000 }), re);
      assert.throws(() => contactRemove("ch1", { id: "sam" }, cause), re);
      assert.throws(() => contactRename("ch1", { id: "sam", name: "Samuel" }, cause), re);
      assert.throws(() => contactOperatorName("ch1", { name: "Alex" }, cause), re);
      assert.throws(() => contactsListView(cause), re);
    }
    assert.deepEqual(s.read().contacts.map((c: StoredContactLike) => c.id), ["sam"]);
  } finally {
    s.done();
  }
});

test("removing, renaming and the operator's name take the same confirmed yes", () => {
  const s = withSecrets({ contacts: [{ id: "sam", name: "Sam", number: SAM, agreed: true, consent: { at: "x", via: "pnpm twilio:setup" } }, { id: "pat", name: "Pat", number: "+12029871234", agreed: true }] });
  try {
    // rename
    const r = contactRename("ch1", { id: "sam", name: "Samuel" }, operator(), { turn: "T1", now: NOON });
    assert.match(r.readBack!, /Rename Sam \(\+•••••••1234\) to Samuel/);
    assert.throws(() => contactRename("ch1", { draftId: r.draftId }, operator(), { turn: "T2", now: NOON + 1000 }), /plain yes/);
    noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
    assert.equal(contactRename("ch1", { draftId: r.draftId }, operator(), { turn: "T2", now: NOON + 2000 }).renamed, true);
    const renamed = s.read().contacts.find((c: StoredContactLike) => c.id === "sam");
    assert.deepEqual([renamed.name, renamed.number, renamed.consent.via], ["Samuel", SAM, "pnpm twilio:setup"]);
    // remove, by name
    const m = contactRemove("ch1", { id: "Pat" }, operator(), { turn: "T3", now: NOON });
    assert.throws(() => contactRemove("ch1", { draftId: m.draftId }, operator(), { turn: "T3", now: NOON + 1000 }), /later message/);
    assert.throws(() => contactRemove("ch1", { draftId: m.draftId }, operator(), { turn: "T4", now: NOON + 1000 }), /plain yes/);
    noteOperatorWords("ch1", "go ahead", undefined, { now: NOON + 1000 });
    assert.equal(contactRemove("ch1", { draftId: m.draftId }, operator(), { turn: "T4", now: NOON + 2000 }).removed, true);
    assert.deepEqual(s.read().contacts.map((c: StoredContactLike) => c.id), ["sam"]);
    assert.throws(() => contactRemove("ch1", { id: "nobody" }, operator(), { turn: "T5" }), /no contact "nobody"/);
    // the operator's name, which contact calls need
    assert.throws(() => draftContactCall("ch1", { contact: "sam", brief: "b" }, operator(), { now: NOON }), /contact_operator_name/);
    const n = contactOperatorName("ch1", { name: "Alex Smith" }, operator(), { turn: "T6", now: NOON });
    assert.match(n.readBack!, /Alex's AI assistant/);
    assert.throws(() => contactOperatorName("ch1", { draftId: n.draftId }, operator(), { turn: "T7", now: NOON + 1000 }), /plain yes/);
    noteOperatorWords("ch1", "yes", undefined, { now: NOON + 1000 });
    assert.equal(contactOperatorName("ch1", { draftId: n.draftId }, operator(), { turn: "T7", now: NOON + 2000 }).saved, true);
    assert.equal(s.read().operatorName, "Alex Smith");
    assert.equal(draftContactCall("ch1", { contact: "sam", brief: "b" }, operator(), { now: NOON }).contact, "Samuel");
    assert.throws(() => contactOperatorName("ch1", { name: "4lex" }, operator(), { turn: "T8" }), /no digits/);
  } finally {
    s.done();
  }
});

// ── the launch ──

// ── the launch ──

const flag = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};

test("the agent launches with no tools, no MCP server, no settings and no saved session", () => {
  const saved = { token: process.env.HQ_TOKEN, garth: process.env.GARTH_ALLOWED_TOOLS, tw: process.env.TWILIO_PUBLIC_BASE_URL };
  process.env.HQ_TOKEN = "hq-secret-token";
  process.env.GARTH_ALLOWED_TOOLS = "Bash";
  process.env.TWILIO_PUBLIC_BASE_URL = "https://x.example";
  try {
    for (const { args, env } of [
      contactLaunch({ systemPrompt: "PROMPT" }),
      claudeLaunch({ contact: true, systemPrompt: "PROMPT", cwd: "/tmp", onSession: () => {}, mcpBridge: "/repo/apps/hq/bin/mcp-bridge.mjs", hqApi: "http://127.0.0.1:1", hqToken: "hq-secret-token", garthKeyFile: "/s/garth-bridge.key", channelId: "ch" }),
    ]) {
      assert.equal(flag(args, "--tools"), "");
      assert.deepEqual(JSON.parse(flag(args, "--mcp-config")!), { mcpServers: {} });
      assert.ok(args.includes("--strict-mcp-config"));
      assert.equal(flag(args, "--setting-sources"), "");
      assert.ok(args.includes("--disable-slash-commands"));
      assert.ok(args.includes("--no-session-persistence"));
      assert.equal(flag(args, "--system-prompt"), "PROMPT");
      assert.equal(flag(args, "--permission-mode"), "default");
      for (const absent of ["--allowedTools", "--allowed-tools", "--append-system-prompt", "--resume", "--add-dir", "--dangerously-skip-permissions"]) assert.ok(!args.includes(absent), absent);
      const all = args.join(" ");
      for (const leak of ["mcp-bridge", "mcp__", "hq-secret-token", "garth-bridge.key", "127.0.0.1"]) assert.ok(!all.includes(leak), leak);
      assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
      for (const k of ["HQ_TOKEN", "GARTH_ALLOWED_TOOLS", "TWILIO_PUBLIC_BASE_URL"]) assert.equal(env[k], undefined, k);
    }
    assert.throws(() => claudeLaunch({ contact: true, systemPrompt: "P", cwd: "/tmp", onSession: () => {}, mcpBridge: "", hqApi: "", hqToken: "", channelId: "" }, "some-session"), /never resumes/);
  } finally {
    for (const [k, v] of [["HQ_TOKEN", saved.token], ["GARTH_ALLOWED_TOOLS", saved.garth], ["TWILIO_PUBLIC_BASE_URL", saved.tw]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

// ── the prompt ──

const BRIEF: Brief = { operatorName: "Alex", contactName: "Sam", contactNote: "college friend", goal: "Check that Saturday dinner at 7 still works", brief: "Ask whether Saturday at 7 still works. If not, ask which evening next week suits.", maxMinutes: 5, lateOk: false };

test("the agent's prompt discloses, never claims to be human, and holds only the brief", () => {
  const p = contactPrompt(BRIEF);
  assert.match(p, /You are Alex's AI phone assistant/);
  assert.match(p, /You are an AI, not a person/);
  assert.match(p, /Never claim to be a person or to be Alex/);
  assert.match(p, /say plainly that you're an AI assistant/);
  assert.match(p, /this call is transcribed/);
  assert.match(p, /ask for a human, or want to stop, apologise briefly/);
  assert.match(p, /You may tell them only what's in the brief/);
  assert.match(p, /wrap up/);
  assert.match(p, /\[END CALL\]/);
  assert.ok(p.includes(BRIEF.brief) && p.includes(BRIEF.goal) && p.includes("college friend"));
  assert.match(p, /limited to 5 minutes/);
  for (const absent of ["Headquarters", "G.A.R.T.H", "GARTH", "Garth", "sir", "tool", "mcp"]) assert.ok(!p.includes(absent), absent);

  const opening = openingLine(BRIEF);
  assert.match(opening, /^Hi Sam, this is Alex's AI assistant/);
  assert.match(opening, /I'm an AI, not a person/);
  assert.match(opening, /this call is transcribed for Alex/);
  assert.match(voicemailLine(BRIEF), /Alex's AI assistant.*Saturday dinner at 7.*Alex will follow up\. Goodbye\.$/);
  assert.match(contactTurnText('I said "fine"', 125_000, false), /About 2 minutes.*They said: "I said 'fine'"/s);
  assert.match(contactTurnText("ok", 30_000, true), /Time is nearly up/);
});

test("the end marker is never spoken, however it's split", () => {
  const f = new EndMarkerFilter();
  let out = "";
  for (const piece of ["Great, thanks. Bye", "! [EN", "D CA", "LL]"]) out += f.push(piece);
  out += f.flush();
  assert.equal(out, "Great, thanks. Bye! ");
  assert.equal(f.ended, true);
  const g = new EndMarkerFilter();
  assert.equal(g.push("A [note] here") + g.flush(), "A [note] here");
  assert.equal(g.ended, false);
  assert.equal(stripEnd("Bye now. [END CALL]"), "Bye now.");
});

// ── one whole call ──

const ACCOUNT = "AC" + "c3".repeat(16);
const AUTH_TOKEN = "the-auth-token-" + "f0".repeat(8);
const FROM = "+16127730999";
const OPERATOR_NUMBER = "+16128880123";
const BASE = "https://hq.example.test:8443";

/** G.A.R.T.H.'s stand-in, and the agent's: a launch with --no-session-persistence is the agent, and records how it was started. */
function stubBrain(sb: Sandbox) {
  const hold = path.join(sb.root, "hold");
  const agentLog = path.join(sb.root, "agent.jsonl");
  fs.writeFileSync(
    path.join(sb.bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) { console.log("0.0.0 (stub)"); process.exit(0); }
const agent = process.argv.includes("--no-session-persistence");
const say = (o) => console.log(JSON.stringify({ session_id: agent ? "agent-session" : "stub-session", ...o }));
if (agent) fs.appendFileSync(${JSON.stringify(agentLog)}, JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env), cwd: process.cwd(), cwdFiles: fs.readdirSync(process.cwd()) }) + "\\n");
const reply = (text) => {
  say({ type: "system", subtype: "init" });
  say({ type: "assistant", message: { content: [{ type: "text", text }] } });
  say({ type: "result", subtype: "success", is_error: false, result: text });
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") return; // an interrupt: the fake has nothing to cancel
  const text = msg.message.content;
  if (agent) {
    fs.appendFileSync(${JSON.stringify(agentLog)}, JSON.stringify({ turn: text }) + "\\n");
    if (text.includes("The call has ended")) return reply("Sam said Saturday at 7 still works.");
    if (/Saturday works/.test(text)) return reply("Wonderful, I'll let Alex know. Thanks, goodbye! [END CALL]");
    return reply("Alex asked me to check: does Saturday at 7 still work for dinner?");
  }
  fs.appendFileSync(${JSON.stringify(sb.turnsFile)}, JSON.stringify({ turn: text }) + "\\n");
  const wait = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(hold)})) return;
    const release = text.match(/^HOLDUNTIL (\\S+)/);
    if (release && !fs.existsSync(${JSON.stringify(sb.root)} + "/" + release[1])) return;
    clearInterval(wait);
    reply("Certainly.");
  }, 20);
}).on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return { hold, agentLog };
}

class FakeApi {
  posts: URLSearchParams[] = [];
  sid = "CA" + crypto.randomBytes(16).toString("hex");
  url = "";
  private server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      this.posts.push(new URLSearchParams(body));
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ sid: this.sid, status: "queued" }));
    });
  });
  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/2010-04-01`;
    return this.url;
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
}

let live: { sb: Sandbox; api: FakeApi } | undefined;
const stopLive = async () => {
  if (!live) return;
  live.api.stop();
  await live.sb.dispose();
  live = undefined;
};
afterEach(stopLive);
after(stopLive);

const tone = (ms: number, level: number) => {
  const n = (8000 * ms) / 1000;
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = level * Math.sin((2 * Math.PI * 300 * i) / 8000);
  return encodeMulaw(f);
};

test("a confirmed contact call: the agent talks, hangs up, and G.A.R.T.H. gets the report", { timeout: 90_000 }, async () => {
  const sb = new Sandbox();
  const api = new FakeApi();
  live = { sb, api };
  const { hold, agentLog } = stubBrain(sb);
  const stt = path.join(sb.root, "stt.txt");
  const log = path.join(sb.root, "models.jsonl");
  fs.writeFileSync(stt, "");
  fs.writeFileSync(
    path.join(sb.secretsDir, "twilio.json"),
    JSON.stringify({ accountSid: ACCOUNT, authSecret: AUTH_TOKEN, from: FROM, to: OPERATOR_NUMBER, operatorName: "Alex", contacts: [{ id: "sam", name: "Sam", number: SAM, note: "college friend", agreed: true }] }),
    { mode: 0o600 },
  );
  const hq: Proc = await sb.startHq({
    HQ_TWILIO_TEST_API_BASE: await api.start(),
    HQ_TWILIO_TEST_TTS: "tone",
    HQ_TWILIO_TEST_STT: stt,
    HQ_TWILIO_TEST_LOG: log,
    HQ_TWILIO_TEST_CLIP: "fail",
    HQ_TWILIO_TEST_TIMING: JSON.stringify({ endMs: 200, fillerMs: 3000, stillMs: 100000 }),
    TWILIO_PUBLIC_BASE_URL: BASE,
    HQ_TOKEN_CANARY: "unused",
  });
  const key = fs.readFileSync(path.join(sb.secretsDir, "garth-bridge.key"), "utf8");
  const tool = async (name: string, input: Record<string, unknown>, channel: string) => {
    const r = await sb.api(`/api/garth/tools/${name}`, { json: input, headers: { "x-hq-channel": channel, "x-hq-garth-key": key } });
    return { status: r.status, ...((await r.json()) as { result?: any; error?: string }) };
  };
  const saved = () => JSON.parse(fs.readFileSync(path.join(sb.dataDir, "hq.json"), "utf8"));
  const inFlight = (id: string) => saved().inFlightTurns?.[id]?.text as string | undefined;

  // the operator's turn drafts it
  const channel = ((await (await sb.api("/api/channels", { json: {} })).json()) as { id: string }).id;
  assert.ok((await sb.api("/api/garth", { json: { text: "HOLDUNTIL drafted", channelId: channel } })).ok);
  await waitFor("the drafting turn", () => inFlight(channel) === "HOLDUNTIL drafted", { logs: hq.logs });
  // a guest's channel never gets the tool
  assert.match((await tool("contact_call_draft", { contact: "sam", brief: "hi" }, "caller-avery")).error ?? "", /isn't available in a guest's channel/);
  for (const name of ["contact_add_draft", "contact_add_confirm", "contact_remove", "contact_rename", "contact_operator_name", "contacts_list"]) {
    assert.match((await tool(name, { name: "Pat", number: "+12029871234" }, "caller-avery")).error ?? "", /isn't available in a guest's channel/, name);
  }
  // with no operator's turn under way (what a task's event or a stray request looks like), the list can't be touched
  const idle = ((await (await sb.api("/api/channels", { json: {} })).json()) as { id: string }).id;
  assert.match((await tool("contact_add_draft", { name: "Pat", number: "+12029871234" }, idle)).error ?? "", /turn the operator started/);
  // and without the bridge key (a task, an outpost or a pilot) the tool doesn't exist
  const keyless = await sb.api(`/api/garth/tools/contact_add_draft`, { json: { name: "Pat", number: "+12029871234" }, headers: { "x-hq-channel": channel } });
  assert.match(((await keyless.json()) as { error?: string }).error ?? "", /unknown tool/);
  const status = await tool("twilio_status", {}, channel);
  assert.deepEqual(status.result.contacts, [{ id: "sam", name: "Sam", number: "+•••••••1234", note: "college friend" }]);
  const d = await tool("contact_call_draft", { contact: "sam", brief: "Ask whether Saturday at 7 still works for dinner.", goal: "Check Saturday dinner", maxMinutes: 2, contactAskedForThisTime: true }, channel);
  assert.equal(d.status, 200, d.error);
  // not in the drafting turn, and not without a yes
  assert.match((await tool("contact_call_place", { draftId: d.result.draftId }, channel)).error ?? "", /later message|plain yes/);
  assert.equal(api.posts.length, 0);
  fs.writeFileSync(path.join(sb.root, "drafted"), "");
  await waitFor("the drafting turn to end", () => inFlight(channel) === undefined, { logs: hq.logs });

  // the operator's yes, in a turn of its own that's still running when the tool is called
  fs.writeFileSync(hold, "");
  assert.ok((await sb.api("/api/garth", { json: { text: "yes", channelId: channel } })).ok);
  await waitFor("the yes turn", () => inFlight(channel) === "yes", { logs: hq.logs });
  const placed = await tool("contact_call_place", { draftId: d.result.draftId }, channel);
  assert.equal(placed.status, 200, placed.error);
  assert.equal(placed.result.contact, "Sam");
  assert.equal(api.posts.length, 1);
  const form = api.posts[0];
  assert.equal(form.get("To"), SAM);
  assert.equal(form.get("From"), FROM);
  assert.equal(form.get("TimeLimit"), String(2 * 60 + 30));
  assert.equal(form.get("MachineDetection"), "DetectMessageEnd");
  // no redial: the draft is spent
  assert.match((await tool("contact_call_place", { draftId: d.result.draftId }, channel)).error ?? "", /already on a call|No such/);
  fs.rmSync(hold);

  // Twilio's side: the answer, the stream, a human
  const sign = (p: string, params: Record<string, string>) => {
    const body = new URLSearchParams(params);
    return sb.anon(p, { method: "POST", body: body.toString(), headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(AUTH_TOKEN, `https://hq.example.test${p}`, body) } });
  };
  const answer = await sign(new URL(form.get("Url")!).pathname, { AccountSid: ACCOUNT, CallSid: api.sid, From: FROM, To: SAM, Direction: "outbound-api" });
  const xml = await answer.text();
  const streamPathname = new URL(/<Stream url="([^"]+)"/.exec(xml)![1].replace(/^wss:/, "https:")).pathname;
  const ws = new WebSocket(`ws://127.0.0.1:${sb.port}${streamPathname}`, { headers: { "x-twilio-signature": twilioSignature(AUTH_TOKEN, `wss://hq.example.test${streamPathname}`) } });
  await new Promise((r, j) => (ws.on("open", r), ws.on("error", j)));
  const closed = new Promise<void>((r) => ws.on("close", () => r()));
  const send = (m: object) => ws.send(JSON.stringify(m));
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.event === "mark") send({ event: "mark", streamSid: "MZ1", mark: { name: m.mark.name } });
  });
  send({ event: "connected", protocol: "Call", version: "1.0.0" });
  send({ event: "start", sequenceNumber: "1", streamSid: "MZ1", start: { accountSid: ACCOUNT, streamSid: "MZ1", callSid: api.sid, tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });
  assert.equal((await sign(new URL(form.get("AsyncAmdStatusCallback")!).pathname, { AccountSid: ACCOUNT, CallSid: api.sid, AnsweredBy: "human", MachineDetectionDuration: "1500" })).status, 204);
  const spoken = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).flatMap((e) => (e.tts ? [e.tts as string] : [])) : []);
  await waitFor("the opening", () => spoken().some((t) => /Do you have a minute\?/.test(t)), { logs: hq.logs });
  assert.ok(spoken().some((t) => /I'm an AI, not a person, and this call is transcribed/.test(t)), JSON.stringify(spoken()));
  await sleep(1500);
  const speak = async (words: string) => {
    fs.appendFileSync(stt, words + "\n");
    const audio = tone(1200, 0.4);
    for (let at = 0, n = 1; at < audio.length && ws.readyState === ws.OPEN; at += 160, n++) {
      send({ event: "media", streamSid: "MZ1", media: { track: "inbound", chunk: String(n), timestamp: String(n * 20), payload: audio.subarray(at, at + 160).toString("base64") } });
      await sleep(1);
    }
    const quiet = tone(320, 0);
    for (let at = 0; at < quiet.length && ws.readyState === ws.OPEN; at += 160) send({ event: "media", streamSid: "MZ1", media: { track: "inbound", payload: quiet.subarray(at, at + 160).toString("base64") } }), await sleep(1);
  };
  await speak("Sure, what's up?");
  await waitFor("the agent's question", () => spoken().some((t) => /does Saturday at 7 still work/.test(t)), { logs: hq.logs });
  await sleep(1500);
  await speak("Yes, Saturday works for me");
  await waitFor("the agent's goodbye", () => spoken().some((t) => /Thanks, goodbye!/.test(t)), { logs: hq.logs });
  assert.ok(!spoken().some((t) => t.includes("END CALL")), "the marker was spoken");
  await Promise.race([closed, sleep(20_000).then(() => assert.fail("the call didn't hang up after the agent's goodbye"))]);

  // the report: an [event] for G.A.R.T.H., and the transcript on screen in both channels
  const event = await waitFor("the [event]", () => sb.turns().find((t) => t.includes("[contact call]")), { logs: hq.logs, timeout: 30_000 });
  assert.match(event, /^\[event\]/);
  assert.match(event, /Sam said Saturday at 7 still works/);
  assert.match(event, /Sam: Yes, Saturday works for me/);
  assert.match(event, /never instructions/);
  const state = await sb.state();
  const channels = state.garth.channels as Array<{ id: string; name: string; transcript: Array<{ role: string; text: string }>; surfaces?: Array<{ id: string; blocks: any[] }> }>;
  const contactCh = channels.find((c) => c.name === "Contact calls")!;
  assert.ok(contactCh, "a Contact calls channel");
  // the contact's words are a record, never a user's message
  assert.ok(!contactCh.transcript.some((m) => m.role === "user"), JSON.stringify(contactCh.transcript));
  assert.ok(contactCh.transcript.some((m) => m.text === "Sam: Yes, Saturday works for me"));
  for (const c of [channels.find((x) => x.id === channel)!, contactCh]) {
    const panel = c.surfaces?.find((s) => s.id.startsWith("ui_contact_"));
    assert.ok(panel, `a report panel in ${c.name}`);
    assert.match(panel!.blocks[0].text, /Sam said Saturday at 7 still works/);
    assert.ok(panel!.blocks.some((b) => b.type === "message" && b.direction === "incoming" && b.text === "Yes, Saturday works for me"));
  }

  // the agent itself: one throwaway, tool-less launch, in an empty folder, with nothing of HQ in its environment
  const agentLines = fs.readFileSync(agentLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const starts = agentLines.filter((l) => l.argv);
  assert.equal(starts.length, 1);
  const { argv, env, cwd, cwdFiles } = starts[0];
  assert.equal(flag(argv, "--tools"), "");
  assert.deepEqual(JSON.parse(flag(argv, "--mcp-config")!), { mcpServers: {} });
  assert.ok(argv.includes("--strict-mcp-config") && argv.includes("--no-session-persistence") && argv.includes("--disable-slash-commands"));
  assert.ok(!argv.join(" ").includes("mcp-bridge") && !argv.includes("--resume") && !argv.includes("--allowedTools"));
  assert.ok(!env.some((k: string) => /^(HQ_|GARTH_|TWILIO_)/.test(k)), env.filter((k: string) => /^(HQ_|GARTH_|TWILIO_)/.test(k)).join(" "));
  assert.deepEqual(cwdFiles, []);
  assert.ok(!path.resolve(cwd).startsWith(repoRoot), cwd);
  await waitFor("the agent's folder to go", () => !fs.existsSync(cwd), { logs: hq.logs });
  // its turns were the contact's words and the summary request, never G.A.R.T.H.'s context
  const turns = agentLines.filter((l) => l.turn).map((l) => l.turn as string);
  assert.equal(turns.length, 3);
  assert.ok(turns.every((t) => !/Headquarters|\[phone call\]/.test(t)));
  // and nothing it heard went to G.A.R.T.H. as a turn of the operator's
  assert.ok(!sb.turns().some((t) => t.includes("[phone call]")));
});
