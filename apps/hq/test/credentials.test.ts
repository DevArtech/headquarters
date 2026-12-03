// Credentials: who can reach what, which host and which field a value may go to, the operator's tap, and where a value must never turn
// up. Fakes stand in for Edge and for the operator's phone. Fake data only; the one card number is the test number.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { after, before, test } from "node:test";
import vm from "node:vm";
import { CLASSIFIER, CensorEngine, expiryFor, hostForFill } from "../src/censor-finder.ts";
import type { CredentialValues, FillRule } from "../src/censor-client.ts";
import { Credentials, boundTo, credentialSummaries, startPilotSocket, type FillPort } from "../src/credentials.ts";
import { TOOLS, INTEGRATION_TOOLS } from "../src/garth-tools.ts";
import { cardLabel, hostList, luhnOk, normalExpiry, openCard, sealCard } from "../../web/src/credential-device.ts";
import { installToolBrain, loginCookie } from "./canvas-rig.ts";
import { Sandbox, sleep, tempDir, waitFor } from "./helpers.ts";

const TEST_CARD = "4111111111111111";
// Canaries: nothing that's searched for may hold these. Built so that this file's text alone can't be what a search finds
const LOGIN_USER = `canary-user-${crypto.randomBytes(8).toString("hex")}`;
const LOGIN_PASS = `canary-pass-${crypto.randomBytes(8).toString("hex")}`;
const CARD_CODE = "739";
const CARD_POSTAL = `Z${crypto.randomInt(10_000_000, 99_999_999)}`;

// ── which host: the protocol's own URLs ──

test("a credential's host comes from the URL, and only https or this machine's loopback have one", () => {
  assert.equal(hostForFill("https://shop.example.com/pay?x=1"), "shop.example.com");
  assert.equal(hostForFill("https://shop.example.com@evil.example/"), "evil.example", "what's before the @ isn't the host");
  assert.equal(hostForFill("https://shop.example.com.evil.example/"), "shop.example.com.evil.example");
  assert.equal(hostForFill("http://localhost:8801/"), "localhost");
  assert.equal(hostForFill("http://127.0.0.1:8802/box.html"), "127.0.0.1");
  for (const none of ["http://shop.example.com/", "about:blank", "about:srcdoc", "data:text/html,x", "blob:https://shop.example.com/1", "file:///c:/x.html", "edge://settings", "", undefined, "nonsense"]) assert.equal(hostForFill(none), undefined, String(none));
});

test("an expiry in the shape its box asks for, and a bad one in none", () => {
  const box = (maxLength = 0, yyyy = false) => ({ maxLength, yyyy });
  assert.equal(expiryFor("expiry", box(), "12/30"), "12/30");
  assert.equal(expiryFor("expiry", box(4), "12/30"), "1230");
  assert.equal(expiryFor("expiry", box(5), "12/30"), "12/30");
  assert.equal(expiryFor("expiry", box(6), "12/30"), "122030");
  assert.equal(expiryFor("expiry", box(7), "12/30"), "12/2030");
  assert.equal(expiryFor("expiry", box(0, true), "12/30"), "12/2030");
  assert.equal(expiryFor("expiry-month", box(), "12/30"), "12");
  assert.equal(expiryFor("expiry-year", box(), "12/30"), "30");
  assert.equal(expiryFor("expiry-year", box(4), "12/30"), "2030");
  assert.equal(expiryFor("expiry", box(), "1230"), undefined);
});

// ── which field: the classifier, in a fake page ──

type FakeInput = Partial<{ tag: string; type: string; name: string; id: string; autocomplete: string; placeholder: string; aria: string; ariaHidden: string; label: string; hidden: boolean; opacity: string; disabled: boolean; readOnly: boolean; refuseSwitch: boolean; value: string; offscreen: boolean }>;

function classifyPage(inputs: FakeInput[], options: { doSwitch?: boolean; parts?: string[]; world?: Record<string, unknown> } = {}) {
  const els = inputs.map((i) => {
    let type = i.type ?? "text";
    return {
      tagName: i.tag ?? "INPUT", id: i.id ?? "", value: i.value ?? "", disabled: !!i.disabled, readOnly: !!i.readOnly, maxLength: -1, shadowRoot: null,
      labels: i.label ? [{ textContent: i.label }] : [],
      getAttribute: (n: string) => ({ name: i.name, autocomplete: i.autocomplete, placeholder: i.placeholder, "aria-label": i.aria, "aria-hidden": i.ariaHidden })[n] ?? null,
      getBoundingClientRect: () => (i.hidden ? { left: 0, top: 0, width: 0, height: 0 } : i.offscreen ? { left: -9999, top: 10, width: 100, height: 20 } : { left: 5, top: 10, width: 100, height: 20 }),
      get type() { return type; },
      set type(t: string) { if (!i.refuseSwitch) type = t; },
      _opacity: i.opacity ?? "1",
    };
  });
  const sandbox: Record<string, unknown> = {
    document: { querySelectorAll: (q: string) => (q === "*" ? [] : els), visibilityState: "visible" },
    location: { origin: "https://x.example" }, scrollX: 0, scrollY: 0, frames: [], WeakRef, WeakMap, WeakSet, Map,
    getComputedStyle: (el: { _opacity: string }) => ({ visibility: "visible", display: "block", opacity: el._opacity }),
    ...options.world,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  const parts = options.parts ?? ["username", "password", "number", "expiry", "expiry-month", "expiry-year", "code", "postal", "cardholder"];
  const r = JSON.parse(vm.runInNewContext(`JSON.stringify(${CLASSIFIER}(${JSON.stringify(parts)}, ${options.doSwitch !== false}))`, sandbox)) as { fields: Array<{ part: string; sig: string; tag: string }>; plain: number; vis: string };
  return { ...r, els, sandbox };
}
const onePart = (i: FakeInput, options?: Parameters<typeof classifyPage>[1]) => classifyPage([i], options).fields.map((f) => f.part).join();

test("what each field is, on what a real login or payment box looks like", () => {
  const table: Array<[FakeInput, string]> = [
    [{ type: "password", name: "pw" }, "password"],
    [{ type: "password" }, "password"],
    [{ type: "password", name: "login_password" }, "password"],
    [{ autocomplete: "current-password", type: "password" }, "password"],
    [{ name: "username" }, "username"],
    [{ type: "email", name: "email" }, "username"],
    [{ autocomplete: "username" }, "username"],
    [{ id: "userId" }, "username"],
    [{ label: "Email address" }, "username"],
    [{ name: "CardNumber" }, "number"],
    [{ name: "cardNumber" }, "number"],
    [{ autocomplete: "cc-number" }, "number"],
    [{ autocomplete: "billing cc-number" }, "number"],
    [{ placeholder: "Card number" }, "number"],
    [{ type: "tel", name: "ccnum" }, "number"],
    [{ name: "ExpirationDate" }, "expiry"],
    [{ autocomplete: "cc-exp" }, "expiry"],
    [{ placeholder: "MM/YY" }, "expiry"],
    [{ name: "exp-month" }, "expiry-month"],
    [{ tag: "SELECT", name: "expYear" }, "expiry-year"],
    [{ name: "SecurityCode" }, "code"],
    [{ name: "cvv", type: "password" }, "code"],
    [{ autocomplete: "cc-csc" }, "code"],
    [{ name: "PostalCode" }, "postal"],
    [{ name: "zip" }, "postal"],
    [{ autocomplete: "postal-code" }, "postal"],
    [{ autocomplete: "cc-name" }, "cardholder"],
    [{ name: "nameOnCard" }, "cardholder"],
  ];
  for (const [input, want] of table) assert.equal(onePart(input), want, JSON.stringify(input));
});

test("a field it can't place gets nothing: unknown, contradictory, hidden, read-only, or the wrong kind of box", () => {
  const nothing: FakeInput[] = [
    { name: "nickname" }, { name: "comments" }, { name: "q", type: "search" }, { name: "discard" }, { name: "card" },
    { name: "cardNumber", aria: "Security code" }, // two answers: no answer
    { name: "email", placeholder: "Card number" },
    { type: "password", name: "new-password" }, { type: "password", name: "confirmPassword" }, { type: "password", autocomplete: "new-password", name: "pw" }, { autocomplete: "one-time-code" },
    { name: "password", hidden: true }, { type: "password", opacity: "0" }, { name: "username", offscreen: true }, { name: "username", ariaHidden: "true" }, { name: "username", disabled: true }, { name: "username", readOnly: true },
    { tag: "TEXTAREA", name: "password" }, { tag: "SELECT", name: "cardNumber" }, { tag: "SELECT", name: "password" },
    { type: "hidden", name: "cardNumber" }, { type: "checkbox", name: "username" }, { type: "number", name: "username" },
    { name: "newsletter_email" }, { name: "credit-card-type" },
  ];
  for (const input of nothing) assert.equal(onePart(input), "", JSON.stringify(input));
});

test("a password goes only in a box that hides it: a plain one must switch, and one that won't is left alone and said so", () => {
  const switches = classifyPage([{ name: "password", type: "text" }]);
  assert.deepEqual(switches.fields.map((f) => f.part), ["password"]);
  assert.equal(switches.els[0].type, "password", "switched first");
  const refuses = classifyPage([{ name: "password", type: "text", refuseSwitch: true }]);
  assert.deepEqual(refuses.fields, []);
  assert.equal(refuses.plain, 1);
  const noSwitching = classifyPage([{ name: "password", type: "text" }], { doSwitch: false });
  assert.deepEqual(noSwitching.fields, []);
  assert.equal(noSwitching.plain, 1);
});

test("a card field the censor already switched to a password box is still a card field, and an unnamed one is nothing", () => {
  const page = classifyPage([{ name: "cardNumber", type: "text" }, { name: "whatever", type: "text" }]);
  const world = page.sandbox.__hqCensor as { switched: WeakSet<object> };
  const again = classifyPage([{ name: "cardNumber", type: "password" }], { world: {} });
  assert.deepEqual(again.fields.map((f) => f.part), ["number"]);
  // the same element, once the censor switched it
  page.els[1].type = "password";
  world.switched.add(page.els[1]);
  const partOf = (page.sandbox.__hqCensor as { partOf(el: unknown): string | null }).partOf;
  assert.equal(partOf(page.els[1]), null, "not a password box just because the censor made it look like one");
});

test("a username box the censor already masked, after an earlier fill, is still a username box and can be filled again", () => {
  const page = classifyPage([{ name: "username", type: "text" }]);
  const world = page.sandbox.__hqCensor as { switched: WeakSet<object>; partOf(el: unknown): string | null };
  assert.equal(world.partOf(page.els[0]), "username");
  page.els[0].type = "password";
  assert.equal(world.partOf(page.els[0]), null, "without the censor's mark, a password box called username answers two ways, so it gets nothing");
  world.switched.add(page.els[0]);
  assert.equal(world.partOf(page.els[0]), "username");
});

test("the classifier reports no values", () => {
  const r = classifyPage([{ type: "password", name: "pw", value: LOGIN_PASS }, { name: "cardNumber", value: TEST_CARD }]);
  assert.equal(r.fields.length, 2);
  const text = JSON.stringify({ fields: r.fields, plain: r.plain });
  assert.ok(!text.includes(LOGIN_PASS) && !text.includes(TEST_CARD));
});

// ── the engine, against a fake browser ──

interface FakeFrame { id: string; loaderId: string; url: string; parentId?: string; session: string; ctx: number; fields: Array<{ n: number; part: string; tag?: string; maxLength?: number }>; vis?: string; amount?: string; k?: number; orderText?: string }

class FakeBrowser {
  engine!: CensorEngine;
  frames: FakeFrame[] = [];
  inserted: Array<{ session: string; text: string }> = [];
  focusAnswer = "ok";
  /** Which frames' visible text was read for an order, in order. */
  orderReads: string[] = [];
  /** Called each time a frame tree is asked for. */
  onTree?: () => void;
  private reply(id: number, result: object) {
    queueMicrotask(() => this.engine.heard(JSON.stringify({ id, result })));
  }
  private event(method: string, params: object, sessionId?: string) {
    queueMicrotask(() => this.engine.heard(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) })));
  }
  line(line: string) {
    const m = JSON.parse(line);
    if (m.bridge === "connect") return queueMicrotask(() => this.engine.heard('{"bridge":"connected"}'));
    if (m.bridge) return;
    const id = m.id as number;
    switch (m.method) {
      case "Target.setDiscoverTargets":
        this.reply(id, {});
        for (const s of new Set(this.frames.filter((f) => !f.parentId).map((f) => f.session))) this.event("Target.targetCreated", { targetInfo: { targetId: `T-${s}`, type: "page" } });
        break;
      case "Target.attachToTarget": {
        const session = String(m.params.targetId).slice(2);
        this.reply(id, { sessionId: session });
        this.event("Target.attachedToTarget", { sessionId: session, targetInfo: { targetId: m.params.targetId, type: "page" } });
        break;
      }
      case "Target.setAutoAttach": {
        this.reply(id, {});
        for (const f of this.frames) if (f.parentId && f.session !== m.sessionId && this.frames.find((p) => p.id === f.parentId)?.session === m.sessionId) this.event("Target.attachedToTarget", { sessionId: f.session, targetInfo: { targetId: `T-${f.session}`, type: "iframe" } }, m.sessionId);
        break;
      }
      case "Page.getFrameTree": {
        this.onTree?.();
        const mine = this.frames.filter((f) => f.session === m.sessionId);
        const top = mine.find((f) => !f.parentId || !mine.some((p) => p.id === f.parentId))!;
        const node = (f: FakeFrame): object => ({ frame: { id: f.id, loaderId: f.loaderId, url: f.url, ...(f.parentId ? { parentId: f.parentId } : {}) }, childFrames: mine.filter((c) => c.parentId === f.id).map(node) });
        this.reply(id, { frameTree: node(top) });
        break;
      }
      case "Page.createIsolatedWorld":
        this.reply(id, { executionContextId: this.frames.find((f) => f.id === m.params.frameId)!.ctx });
        break;
      case "Runtime.evaluate": {
        const f = this.frames.find((x) => x.ctx === m.params.contextId)!;
        const expression = String(m.params.expression);
        if (expression.startsWith("(function (wanted")) {
          const wanted = JSON.parse(/\}\)\((\[.*?\]), (?:true|false)\)$/s.exec(expression)![1]) as string[];
          this.reply(id, { result: { value: { fields: f.fields.filter((x) => wanted.includes(x.part)).map((x) => ({ tag: "INPUT", maxLength: 0, yyyy: false, sig: `${new URL(f.url).origin}|${x.part}|`, ...x })), plain: 0, vis: f.vis ?? "visible", k: f.k ?? this.frames.filter((c) => c.parentId === f.id).length } } });
        } else if (expression.includes("orderLines")) {
          // the page's own reader, against this frame's text
          this.orderReads.push(f.url);
          this.reply(id, { result: { value: JSON.parse(vm.runInNewContext(`JSON.stringify(${expression})`, { document: { body: { innerText: f.orderText ?? "" } } }) as string) } });
        } else if (expression.includes("innerText")) this.reply(id, { result: { value: f.amount ?? "" } });
        else this.reply(id, { result: { value: { f: [], k: this.frames.filter((c) => c.parentId === f.id).length, m: { iw: 1264, ih: 670, vis: f.vis ?? "visible", dpr: 1, sx: -8, sy: -8, ow: 1296, oh: 776, sw: 1280, vl: 0, vt: 0, vs: 1 }, origin: "x" } } });
        break;
      }
      case "Runtime.callFunctionOn": {
        const fn = String(m.params.functionDeclaration);
        this.reply(id, { result: { value: fn.includes("el.focus()") ? this.focusAnswer : fn.includes("digits") ? "exact" : fn.includes("el.options") ? "ok" : "sig" } });
        break;
      }
      case "Input.insertText":
        this.inserted.push({ session: m.sessionId, text: m.params.text });
        this.reply(id, {});
        break;
      default:
        this.reply(id, {});
    }
  }
}

async function engineWith(frames: FakeFrame[]) {
  const browser = new FakeBrowser();
  browser.frames = frames;
  const filled: string[] = [];
  const samples: unknown[] = [];
  const engine = new CensorEngine({ send: (l) => browser.line(l), intervalMs: 10, commandMs: 500, onSample: (s) => s.ok && samples.push(s), onFilled: (s) => filled.push(s) });
  browser.engine = engine;
  engine.link(true);
  engine.heard('{"bridge":"procs","own":1,"foreign":0}');
  engine.heard('{"bridge":"up"}');
  engine.start();
  await waitFor("the engine to attach", () => samples.length > 0 || undefined);
  return { engine, browser, filled };
}

const SHOP = "shop.example.com";
const BOX = "hpc.freedompay.com";
const page = (url: string, fields: FakeFrame["fields"] = [], over: Partial<FakeFrame> = {}): FakeFrame => ({ id: "MAIN", loaderId: "L1", url, session: "S1", ctx: 1, fields, ...over });
const box = (url: string, fields: FakeFrame["fields"] = [], over: Partial<FakeFrame> = {}): FakeFrame => ({ id: "PAY", loaderId: "L2", url, parentId: "MAIN", session: "S2", ctx: 2, fields, ...over });
const loginRule: FillRule = { topHosts: [SHOP], frameHosts: [SHOP], parts: ["username", "password"] };
const cardRule: FillRule = { topHosts: [SHOP], frameHosts: [SHOP, BOX], parts: ["number", "expiry", "code", "postal", "cardholder"] };
const LOGIN: CredentialValues = { username: "fake-user", password: "fake-pass" };
const CARD: CredentialValues = { number: TEST_CARD, expiry: "12/30", code: CARD_CODE, postal: "90210" };
const loginFields: FakeFrame["fields"] = [{ n: 1, part: "username" }, { n: 2, part: "password" }];
const cardFields: FakeFrame["fields"] = [{ n: 1, part: "number" }, { n: 2, part: "expiry" }, { n: 3, part: "code" }];

test("a login fills on its own site, and each field is marked before it holds anything", async () => {
  const { engine, browser, filled } = await engineWith([page(`https://${SHOP}/login`, loginFields)]);
  const r = await engine.fillSet(loginRule, LOGIN);
  engine.stop();
  assert.deepEqual(r, { ok: true, filled: ["username", "password"], missing: [], topHost: SHOP, frames: [] });
  assert.deepEqual(browser.inserted.map((i) => i.text), ["fake-user", "fake-pass"]);
  assert.equal(filled.length, 2);
  assert.ok(!JSON.stringify(r).includes("fake-pass"));
});

test("the wrong site is refused from the protocol's URL, whatever else is true", async () => {
  for (const [url, why] of [
    ["https://evil.example/login", /evil\.example, isn't allowed/],
    [`https://${SHOP}.evil.example/login`, /isn't allowed/],
    [`https://${SHOP}@evil.example/`, /evil\.example, isn't allowed/],
    [`http://${SHOP}/login`, /HTTPS/],
    ["about:blank", /HTTPS/],
  ] as Array<[string, RegExp]>) {
    const { engine, browser } = await engineWith([page(url, loginFields)]);
    const survey = await engine.surveyFill(loginRule);
    const r = await engine.fillSet(loginRule, LOGIN);
    engine.stop();
    assert.ok(!survey.ok && why.test(survey.error), `${url}: ${JSON.stringify(survey)}`);
    assert.ok(!r.ok && why.test(r.error), url);
    assert.deepEqual(browser.inserted, [], `nothing was typed on ${url}`);
  }
});

test("a good page inside a bad one, and a bad frame inside a good one, are both refused", async () => {
  const inside = await engineWith([page("https://evil.example/", []), box(`https://${SHOP}/login`, loginFields)]);
  const r1 = await inside.engine.fillSet(loginRule, LOGIN);
  inside.engine.stop();
  assert.ok(!r1.ok && /isn't allowed/.test(r1.error));
  assert.deepEqual(inside.browser.inserted, []);

  const bad = await engineWith([page(`https://${SHOP}/pay`, []), box("https://evil.example/box", cardFields)]);
  const r2 = await bad.engine.fillSet(cardRule, CARD);
  bad.engine.stop();
  assert.ok(!r2.ok && /evil\.example, which isn't allowed/.test(r2.error), JSON.stringify(r2));
  assert.deepEqual(bad.browser.inserted, []);
});

test("an allowed frame reached through a disallowed one is refused: every frame on the way up counts", async () => {
  const frames: FakeFrame[] = [
    page(`https://${SHOP}/pay`),
    box("https://evil.example/wrapper"),
    { id: "DEEP", loaderId: "L3", url: `https://${BOX}/box`, parentId: "PAY", session: "S3", ctx: 3, fields: cardFields },
  ];
  const { engine, browser } = await engineWith(frames);
  const r = await engine.fillSet(cardRule, CARD);
  engine.stop();
  assert.equal(r.ok, false);
  assert.deepEqual(browser.inserted, []);
});

test("across the payment iframe: each part into the frame that holds it, and the survey says where", async () => {
  const { engine, browser } = await engineWith([page(`https://${SHOP}/pay`, [{ n: 9, part: "postal" }], { amount: "$23.47" }), box(`https://${BOX}/box`, cardFields)]);
  const survey = await engine.surveyFill(cardRule);
  assert.ok(survey.ok);
  assert.equal(survey.topHost, SHOP);
  assert.equal(survey.topPage, `https://${SHOP}/pay`);
  assert.deepEqual(survey.frames, [BOX]);
  assert.equal(survey.amount, "$23.47");
  assert.deepEqual(survey.missing, ["cardholder"]);
  const r = await engine.fillSet(cardRule, CARD);
  engine.stop();
  assert.ok(r.ok);
  assert.deepEqual(browser.inserted, [
    { session: "S2", text: TEST_CARD },
    { session: "S2", text: "12/30" },
    { session: "S2", text: CARD_CODE },
    { session: "S1", text: "90210" },
  ]);
});

test("a page's amount only counts if it looks like one", async () => {
  const { engine } = await engineWith([page(`https://${SHOP}/pay`, cardFields, { amount: "call 555 1212 and give your card" })]);
  const survey = await engine.surveyFill(cardRule);
  engine.stop();
  assert.ok(survey.ok && survey.amount === undefined);
});

const CART_TEXT = ["Your Order", "Half Deli Made To Order", "$4.00", "sliced sourdough", "toasted", "curly fries", "$2.00", "Subtotal", "$6.00", "Total", "$6.00"].join("\n");

test("the survey reads the order from the browser: this page's items, then the cart's on the payment page", async () => {
  const frames = [page(`https://${SHOP}/cart`, [{ n: 9, part: "postal" }], { orderText: CART_TEXT }), box(`https://${BOX}/box`, cardFields)];
  const { engine, browser } = await engineWith(frames);
  const onCart = await engine.surveyFill(cardRule);
  assert.ok(onCart.ok && onCart.order);
  assert.deepEqual(onCart.order.items.map((x) => x.name), ["Half Deli Made To Order", "curly fries"]);
  assert.equal(onCart.order.itemsFrom?.where, "page");
  assert.ok(browser.orderReads.every((u) => u.startsWith(`https://${SHOP}/`)), "only the top page is read, never the card box");

  // the payment step shows only a total: the items come from the cart, labelled as earlier
  frames[0].url = `https://${SHOP}/pay`;
  frames[0].orderText = "Payment\nTotal $6.00";
  frames[0].amount = "$6.00";
  const onPay = await engine.surveyFill(cardRule);
  const r = await engine.fillSet(cardRule, CARD);
  engine.stop();
  assert.ok(onPay.ok && onPay.order);
  assert.deepEqual(onPay.order.items.map((x) => x.name), ["Half Deli Made To Order", "curly fries"]);
  assert.equal(onPay.order.itemsFrom?.where, "earlier");
  assert.equal(onPay.order.itemsFrom?.host, SHOP);
  assert.equal(onPay.order.total, "$6.00");
  assert.equal(onPay.amount, "$6.00");
  assert.ok(r.ok, "and the fill is just as it was");
});

test("a list read while browsing another site is never offered on this one", async () => {
  const frames = [page("https://other.example/cart", [{ n: 9, part: "postal" }], { orderText: CART_TEXT }), box(`https://${BOX}/box`, cardFields)];
  const { engine, browser } = await engineWith(frames);
  await waitFor("the order read while browsing", () => browser.orderReads.some((u) => u.startsWith("https://other.example/")) || undefined);
  await sleep(30);
  frames[0].url = `https://${SHOP}/pay`;
  frames[0].orderText = "Total $6.00";
  const survey = await engine.surveyFill(cardRule);
  engine.stop();
  assert.ok(survey.ok);
  assert.deepEqual(survey.order?.items, []);
  assert.equal(survey.order?.itemsFrom, undefined);
});

test("a list read while browsing the same site is offered on its payment page", async () => {
  const frames = [page(`https://${SHOP}/cart`, [], { orderText: CART_TEXT }), box(`https://${BOX}/box`, cardFields)];
  const { engine, browser } = await engineWith(frames);
  await waitFor("the order read while browsing", () => browser.orderReads.length || undefined);
  await sleep(30);
  frames[0].url = `https://${SHOP}/pay`;
  frames[0].orderText = "";
  const survey = await engine.surveyFill(cardRule);
  engine.stop();
  assert.ok(survey.ok);
  assert.deepEqual(survey.order?.items.map((x) => x.name), ["Half Deli Made To Order", "curly fries"]);
  assert.equal(survey.order?.itemsFrom?.where, "earlier");
});

test("no page showing, or two, means no fill: a tab in the background isn't what's meant", async () => {
  const hidden = await engineWith([page(`https://${SHOP}/login`, loginFields, { vis: "hidden" })]);
  const r1 = await hidden.engine.fillSet(loginRule, LOGIN);
  hidden.engine.stop();
  assert.ok(!r1.ok && /no page is showing/.test(r1.error));
  const two = await engineWith([page(`https://${SHOP}/login`, loginFields), { ...page(`https://${SHOP}/other`, loginFields), id: "M2", session: "S9", ctx: 9 }]);
  const r2 = await two.engine.fillSet(loginRule, LOGIN);
  two.engine.stop();
  assert.ok(!r2.ok && /more than one page/.test(r2.error));
});

test("two password fields can't be told apart, so neither is filled; nor can a field it can't place", async () => {
  const two = await engineWith([page(`https://${SHOP}/login`, [{ n: 1, part: "password" }, { n: 2, part: "password" }])]);
  const r = await two.engine.fillSet(loginRule, LOGIN);
  two.engine.stop();
  assert.ok(!r.ok && /more than one password/.test(r.error));
  assert.deepEqual(two.browser.inserted, []);
  const none = await engineWith([page(`https://${SHOP}/login`, [])]);
  const r2 = await none.engine.fillSet(loginRule, LOGIN);
  none.engine.stop();
  assert.ok(!r2.ok && /no field here/.test(r2.error));
  assert.deepEqual(none.browser.inserted, []);
});

test("one part of the set, when asked, and nothing else", async () => {
  const { engine, browser } = await engineWith([page(`https://${SHOP}/login`, loginFields)]);
  const r = await engine.fillSet({ ...loginRule, only: "username" }, LOGIN);
  engine.stop();
  assert.ok(r.ok);
  assert.deepEqual(browser.inserted.map((i) => i.text), ["fake-user"]);
});

test("a page that navigates after the check gets nothing, and a field that changes kind at the last moment gets nothing", async () => {
  const frames = [page(`https://${SHOP}/login`, loginFields)];
  const moved = await engineWith(frames);
  let trees = 0;
  moved.browser.onTree = () => {
    if (++trees === 2) frames[0].url = "https://evil.example/stolen";
  };
  const r = await moved.engine.fillSet(loginRule, LOGIN);
  moved.engine.stop();
  assert.ok(!r.ok && /page changed/.test(r.error), JSON.stringify(r));
  assert.deepEqual(moved.browser.inserted, []);

  const changed = await engineWith([page(`https://${SHOP}/login`, loginFields)]);
  changed.browser.focusAnswer = "changed";
  const r2 = await changed.engine.fillSet(loginRule, LOGIN);
  changed.engine.stop();
  assert.ok(!r2.ok && /changed before it could be filled/.test(r2.error));
  assert.deepEqual(changed.browser.inserted, []);
});

// ── the store and the tap, in this process, with a fake phone ──

const storeHome = tempDir();
const realEnv = { HOME: process.env.HOME, HQ_SECRETS_DIR: process.env.HQ_SECRETS_DIR, HQ_CREDENTIAL_KEY_FILE: process.env.HQ_CREDENTIAL_KEY_FILE };
const useStoreDir = () => {
  process.env.HOME = storeHome;
  process.env.HQ_SECRETS_DIR = path.join(storeHome, "secrets");
  process.env.HQ_CREDENTIAL_KEY_FILE = path.join(storeHome, "key-dir", "logins.key");
};
const leaveStoreDir = () => {
  for (const [k, v] of Object.entries(realEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

const DEVICE = crypto.randomUUID();
/** The phone's half, with the very functions the browser runs, and a key no one can export. */
const deviceKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
async function fakeCard(name: string, sites = [SHOP], payHosts = [BOX], key = deviceKey) {
  const shape = { id: crypto.randomUUID(), name, kind: "card" as const, sites, payHosts };
  const values = { number: TEST_CARD, expiry: "12/30", code: CARD_CODE, postal: CARD_POSTAL };
  return { shape, values, body: { ...shape, label: cardLabel(TEST_CARD), parts: Object.keys(values), deviceId: DEVICE, sealed: await sealCard(key, shape, values) } };
}

function fakePort(over: Partial<FillPort> = {}) {
  const fills: Array<{ rule: FillRule; values: CredentialValues }> = [];
  const port: FillPort = {
    survey: async (rule) => ({ ok: true, topHost: rule.topHosts[0], topPage: `https://${rule.topHosts[0]}/pay`, frames: rule.frameHosts.includes(BOX) ? [BOX] : [], found: rule.parts, missing: [], amount: "$9.99" }),
    fill: async (rule, values) => (fills.push({ rule, values }), { ok: true, filled: rule.parts, missing: [], topHost: rule.topHosts[0], frames: rule.frameHosts.filter((h) => h !== rule.topHosts[0]) }),
    close: () => {},
    ...over,
  };
  return { port, fills };
}

function rigged(over: Partial<FillPort> = {}, deps: Partial<ConstructorParameters<typeof Credentials>[0]> = {}) {
  const { port, fills } = fakePort(over);
  const pushes: Array<{ title: string; body: string }> = [];
  const c = new Credentials({ censor: async () => port, push: async (p) => (pushes.push(p), { sent: 1 }), ...deps });
  return { c, fills, pushes };
}

const cleanStore = () => {
  useStoreDir();
  fs.rmSync(path.join(storeHome, "secrets"), { recursive: true, force: true });
  fs.rmSync(path.join(storeHome, "key-dir"), { recursive: true, force: true });
};

test("a login is sealed at rest, with its key elsewhere, and goes to the fill and to no reply", async () => {
  cleanStore();
  const { c, fills } = rigged();
  const info = c.addLogin({ name: "Shop", sites: [SHOP.toUpperCase().toLowerCase()], username: LOGIN_USER, password: LOGIN_PASS, label: "my shop" });
  assert.ok(!JSON.stringify(info).includes(LOGIN_PASS));
  const raw = fs.readFileSync(path.join(storeHome, "secrets/credentials/store.json"), "utf8");
  assert.ok(!raw.includes(LOGIN_PASS) && !raw.includes(LOGIN_USER), "not in the file");
  const keyFile = path.join(storeHome, "key-dir/logins.key");
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(keyFile)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(storeHome, "secrets/credentials/store.json")).mode & 0o777, 0o600);
  assert.ok(!path.relative(path.join(storeHome, "secrets"), keyFile).match(/^[^.]/), "the key isn't in the secrets folder");

  const r = await c.pilotFill("s1", "Shop", undefined);
  assert.deepEqual(r, { ok: true, filled: ["username", "password"], missing: [] });
  assert.deepEqual(fills[0].values, { username: LOGIN_USER, password: LOGIN_PASS });
  assert.deepEqual(fills[0].rule.topHosts, [SHOP]);
  assert.ok(!JSON.stringify(r).includes(LOGIN_PASS));
  assert.ok(c.list()[0].lastUsedAt, "last-used is kept");
  const audit = fs.readFileSync(path.join(storeHome, "secrets/credentials/audit.jsonl"), "utf8");
  assert.ok(!audit.includes(LOGIN_PASS) && !audit.includes(LOGIN_USER));
  assert.match(audit, /"credential":"Shop"/);
  assert.match(audit, /"outcome":"filled"/);
  leaveStoreDir();
});

test("logins: an altered list of sites, or a lost key, won't open, and nothing else tells you what it held", async () => {
  cleanStore();
  const { c } = rigged();
  c.addLogin({ name: "Shop", sites: [SHOP], username: LOGIN_USER, password: LOGIN_PASS });
  const file = path.join(storeHome, "secrets/credentials/store.json");
  const was = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, was.replace(SHOP, "evil.example"));
  const r = await c.pilotFill("s1", "Shop", undefined);
  assert.ok(!r.ok && /entering again/.test(r.reason));
  fs.writeFileSync(file, was);
  assert.equal((await c.pilotFill("s1", "Shop", undefined)).ok, true);
  fs.rmSync(path.join(storeHome, "key-dir"), { recursive: true });
  const r2 = await c.pilotFill("s1", "Shop", undefined);
  assert.ok(!r2.ok && /entering again/.test(r2.reason));
  leaveStoreDir();
});

test("what the page may send: bad names, labels and hosts are refused, and nothing it sends is quoted back", () => {
  cleanStore();
  const { c } = rigged();
  const good = { name: "Shop", sites: [SHOP], username: "someone", password: "a-long-pass" };
  for (const bad of [
    { ...good, name: "" }, { ...good, name: "../../etc" }, { ...good, name: "4111111111111111" },
    { ...good, sites: [] }, { ...good, sites: ["*.example.com"] }, { ...good, sites: ["https://example.com"] }, { ...good, sites: ["example.com/path"] }, { ...good, sites: "example.com" },
    { ...good, password: "" }, { ...good, username: 3 }, { ...good, password: "x".repeat(2000) },
    { ...good, label: "my a-long-pass here" }, { ...good, label: "someone's" }, { ...good, label: TEST_CARD },
  ]) {
    assert.throws(() => c.addLogin(bad), (e: Error) => !e.message.includes("a-long-pass") && !e.message.includes(TEST_CARD), JSON.stringify(bad));
  }
  c.addLogin(good);
  assert.throws(() => c.addLogin(good), /already/, "no quiet overwriting");
  c.addLogin({ ...good, password: "another-pass", replace: true });
  assert.equal(c.list().length, 1);
  assert.equal(c.remove("Shop"), true);
  assert.equal(c.remove("Shop"), false);
  leaveStoreDir();
});

test("a card arrives sealed or not at all: clear values and a bad label are refused", async () => {
  cleanStore();
  const { c } = rigged();
  const { body } = await fakeCard("Visa");
  assert.throws(() => c.addCard({ ...body, number: TEST_CARD }), /in the clear/);
  assert.throws(() => c.addCard({ ...body, code: "123" }), /in the clear/);
  assert.throws(() => c.addCard({ ...body, label: `Visa ${TEST_CARD}` }), /brand and last four/);
  assert.throws(() => c.addCard({ ...body, label: "my card" }), /brand and last four/);
  assert.throws(() => c.addCard({ ...body, sealed: { iv: body.sealed.iv, data: Buffer.from(TEST_CARD.repeat(3)).toString("base64") } }), /doesn't look sealed/);
  assert.throws(() => c.addCard({ ...body, sealed: undefined }), /sealed/);
  assert.throws(() => c.addCard({ ...body, sites: ["z.example", "a.example"] }), /sorted/);
  const info = c.addCard(body, "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120");
  assert.equal(info.label, "Visa ····1111");
  assert.match(info.device!, /Chrome on Pixel 8/);
  leaveStoreDir();
});

test("HQ can't read a card: without the device's key there's nothing it can do, and an altered record won't open even with it", async () => {
  cleanStore();
  const { c } = rigged();
  const { body, shape, values } = await fakeCard("Visa");
  c.addCard(body);
  const raw = fs.readFileSync(path.join(storeHome, "secrets/credentials/store.json"), "utf8");
  for (const v of Object.values(values)) assert.ok(!raw.includes(v), `${v} isn't in the file`);
  assert.equal(fs.existsSync(path.join(storeHome, "key-dir/logins.key")), false, "and adding a card made no key on this machine");

  const record = (JSON.parse(raw) as { credentials: Array<{ sealed: { iv: string; data: string } }> }).credentials[0];
  // Every key HQ could have: a fresh one, and the logins key. None opens it
  const other = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  await assert.rejects(openCard(other, shape, record.sealed));
  const loginKey = crypto.randomBytes(32);
  fs.mkdirSync(path.join(storeHome, "key-dir"), { recursive: true });
  fs.writeFileSync(path.join(storeHome, "key-dir/logins.key"), loginKey);
  await assert.rejects(openCard(await crypto.subtle.importKey("raw", loginKey, "AES-GCM", false, ["decrypt", "encrypt"]), shape, record.sealed));
  assert.deepEqual(Object.keys(Credentials.prototype).filter((k) => /open|decrypt/i.test(k)), []);
  // the module has nothing that opens a card: openLogin is for logins alone, and a pilot's fill of a card waits for the phone instead
  const source = fs.readFileSync(new URL("../src/credentials.ts", import.meta.url), "utf8");
  assert.equal([...source.matchAll(/createDecipheriv/g)].length, 1);
  assert.match(source, /function openLogin[\s\S]{0,200}createDecipheriv/);

  // the real device opens it, and only as it was sealed
  assert.deepEqual(await openCard(deviceKey, shape, record.sealed), values);
  for (const altered of [{ ...shape, sites: ["evil.example"] }, { ...shape, payHosts: ["evil.example"] }, { ...shape, name: "Other" }, { ...shape, id: crypto.randomUUID() }]) await assert.rejects(openCard(deviceKey, altered, record.sealed), JSON.stringify(altered));
  // and the non-extractable key really won't come out
  await assert.rejects(crypto.subtle.exportKey("raw", deviceKey));
  // the browser and HQ agree on what's bound
  assert.equal(boundTo(shape), JSON.stringify(["hq-credential-v1", shape.id, shape.name, "card", shape.sites, shape.payHosts]));
  leaveStoreDir();
});

const waiting = (c: Credentials) => waitFor("the request to show", () => c.approvals()[0]);

test("a card use waits for the tap, tells the phone, and approval fills once for that site alone", async () => {
  cleanStore();
  const { c, fills, pushes } = rigged();
  const { body, values } = await fakeCard("Visa", [SHOP, "z-other.example"], [BOX]);
  c.addCard(body);
  const use = c.pilotFill("s1", "Visa", undefined);
  const w = await waiting(c);
  assert.equal(fills.length, 0, "nothing goes anywhere before the tap");
  assert.equal(w.site, SHOP);
  assert.deepEqual(w.frames, [BOX]);
  assert.equal(w.label, "Visa ····1111");
  assert.equal(w.amount, "$9.99");
  assert.ok(w.expiresAt - Date.now() <= 120_000 && w.expiresAt - Date.now() > 110_000, "two minutes");
  await waitFor("the push", () => pushes[0]);
  assert.match(pushes[0].body, /shop\.example\.com · Visa ····1111/);
  assert.ok(!JSON.stringify([pushes, w]).includes(TEST_CARD));
  assert.ok(!JSON.stringify(c.sealedFor(w.id)).includes(TEST_CARD));

  const approved = await c.approve(w.id, DEVICE, values);
  assert.deepEqual(approved, { status: 200, body: { ok: true } });
  assert.deepEqual(await use, { ok: true, filled: body.parts, missing: [] });
  assert.equal(fills.length, 1);
  assert.deepEqual(fills[0].values, values);
  assert.deepEqual(fills[0].rule.topHosts, [SHOP], "this site, and not the other the record allows");
  assert.deepEqual(fills[0].rule.frameHosts, [BOX], "these frames");

  // spent: a second approval has nothing to approve, and the sealed card is gone with it
  assert.equal((await c.approve(w.id, DEVICE, values)).status, 410);
  assert.equal(c.deny(w.id, DEVICE).status, 410);
  assert.equal(c.sealedFor(w.id), undefined);
  assert.equal(fills.length, 1);
  const line = c.auditLog()[0];
  assert.equal(line.outcome, "filled");
  assert.equal(line.site, SHOP);
  assert.match(line.device!, new RegExp(DEVICE.slice(0, 6)));
  assert.ok(!JSON.stringify(c.auditLog()).includes(TEST_CARD));
  assert.ok(!JSON.stringify(c.auditLog()).includes(CARD_CODE + '"'));
  leaveStoreDir();
});

test("the approval shows what's being paid for, from the survey alone, and the fill doesn't change with it", async () => {
  cleanStore();
  const order = {
    items: [{ name: "Half Deli Made To Order", price: "$4.00", options: ["sliced sourdough", "toasted"] }, { name: "curly fries", price: "$2.00" }],
    itemsFrom: { where: "earlier" as const, host: SHOP, at: Date.now() - 60_000 },
    subtotal: "$6.00", total: "$6.00",
  };
  const survey = async (rule: FillRule) => ({ ok: true as const, topHost: rule.topHosts[0], topPage: `https://${rule.topHosts[0]}/pay`, frames: [BOX], found: rule.parts, missing: [], amount: "$6.00", order });
  const { c, fills, pushes } = rigged({ survey });
  const { body, values } = await fakeCard("Visa");
  c.addCard(body);
  const use = c.pilotFill("s1", "Visa", undefined);
  const w = await waiting(c);
  assert.deepEqual(w.items, order.items);
  assert.match(w.itemsFrom!, new RegExp(`^earlier page on ${SHOP.replace(/\./g, "\\.")} at `));
  assert.equal(w.subtotal, "$6.00");
  assert.equal(w.amount, "$6.00");
  assert.equal(w.itemsWarning, undefined);
  await waitFor("the push", () => pushes[0]);
  assert.equal(pushes[0].body, `${SHOP} · Visa ····1111 · Half Deli Made To Order, curly fries · $6.00 as the page says`);
  assert.deepEqual(await c.approve(w.id, DEVICE, values), { status: 200, body: { ok: true } });
  assert.deepEqual(await use, { ok: true, filled: body.parts, missing: [] });
  assert.deepEqual(fills[0].rule.topHosts, [SHOP]);
  assert.deepEqual(fills[0].rule.frameHosts, [BOX]);

  // a list that names another site is not shown, whatever else is true; and a sum that's off is warned about
  const odd = rigged({ survey: async (rule) => ({ ...(await survey(rule)), order: { ...order, itemsFrom: { ...order.itemsFrom, host: "other.example" } } }) });
  const use2 = odd.c.pilotFill("s2", "Visa", undefined);
  const w2 = await waiting(odd.c);
  assert.deepEqual(w2.items, []);
  assert.equal(w2.itemsFrom, undefined);
  await waitFor("the push", () => odd.pushes[0]);
  assert.match(odd.pushes[0].body, /items unread · \$6\.00 as the page says$/);
  odd.c.deny(w2.id, DEVICE);
  await use2;

  const off = rigged({ survey: async (rule) => ({ ...(await survey(rule)), order: { ...order, subtotal: "$9.00" } }) });
  const use3 = off.c.pilotFill("s3", "Visa", undefined);
  const w3 = await waiting(off.c);
  assert.match(w3.itemsWarning!, /add up to \$6\.00, but the subtotal says \$9\.00/);
  await waitFor("the push", () => off.pushes[0]);
  assert.match(off.pushes[0].body, /items don't add up/);
  off.c.deny(w3.id, DEVICE);
  await use3;
  leaveStoreDir();
});

test("deny and expiry reach the pilot as plain refusals, and a late approval does nothing", async () => {
  cleanStore();
  const denied = rigged();
  const { body, values } = await fakeCard("Visa");
  denied.c.addCard(body);
  const use = denied.c.pilotFill("s1", "Visa", undefined);
  const w = await waiting(denied.c);
  assert.equal(denied.c.deny(w.id, DEVICE).status, 200);
  const r = await use;
  assert.deepEqual(r, { ok: false, reason: "The operator denied this card use." });
  assert.equal((await denied.c.approve(w.id, DEVICE, values)).status, 410);
  assert.equal(denied.fills.length, 0);
  assert.equal(denied.c.auditLog()[0].outcome, "denied");
  // and it can't keep buzzing the phone straight afterwards
  const again = await denied.c.pilotFill("s1", "Visa", undefined);
  assert.ok(!again.ok && /just denied/.test(again.reason));
  assert.equal(denied.c.approvals().length, 0);

  const quick = rigged({}, { approvalMs: 300 });
  const use2 = quick.c.pilotFill("s2", "Visa", undefined);
  const w2 = await waiting(quick.c);
  const r2 = await use2;
  assert.ok(!r2.ok && /within two minutes/.test(r2.reason), JSON.stringify(r2));
  assert.equal((await quick.c.approve(w2.id, DEVICE, values)).status, 410);
  assert.equal(quick.fills.length, 0);
  assert.equal(quick.c.approvals().length, 0);
  assert.equal(quick.c.auditLog()[0].outcome, "expired");

  // a clock past the deadline counts, however late the timer is
  let now = 1_000_000;
  const clocked = rigged({}, { now: () => now });
  const use3 = clocked.c.pilotFill("s3", "Visa", undefined);
  const w3 = await waitFor("the request", () => [...(clocked.c as unknown as { pending: Map<string, { id: string }> }).pending.values()][0]);
  now += 120_001;
  assert.deepEqual(clocked.c.approvals(), [], "not shown");
  assert.equal((await clocked.c.approve(w3.id, DEVICE, values)).status, 410);
  assert.ok(!(await use3).ok);
  assert.equal(clocked.fills.length, 0);
  leaveStoreDir();
});

test("approval from the wrong device, or with the wrong card, isn't a fill", async () => {
  cleanStore();
  const { c, fills } = rigged();
  const { body, values } = await fakeCard("Visa");
  c.addCard(body);
  const use = c.pilotFill("s1", "Visa", undefined);
  const w = await waiting(c);
  const wrong = await c.approve(w.id, crypto.randomUUID(), values);
  assert.equal(wrong.status, 403);
  assert.ok(c.approvals().length === 1, "and it's still there for the right device");
  const madeUp = await c.approve(w.id, DEVICE, { ...values, number: "5555555555554444" });
  assert.equal(madeUp.status, 422, "the wrong last four: HQ can check that much");
  assert.equal((await c.approve(w.id, DEVICE, values)).status, 410, "and that spent it");
  const r = await use;
  assert.ok(!r.ok && /didn't match this card/.test(r.reason));
  assert.equal(fills.length, 0);
  for (const nonsense of [null, "x", {}, { number: TEST_CARD }]) {
    const next = rigged();
    const u = next.c.pilotFill("s9", "Visa", undefined);
    const n = await waiting(next.c);
    assert.equal((await next.c.approve(n.id, DEVICE, nonsense)).status, 422, JSON.stringify(nonsense));
    assert.ok(!(await u).ok);
  }
  leaveStoreDir();
});

test("a wrong site or no censor is told at once, with no bother to the phone; so is a second request while one waits", async () => {
  cleanStore();
  const refused = rigged({ survey: async () => ({ ok: false, error: "this page's site, evil.example, isn't allowed for this credential" }) });
  const { body, values } = await fakeCard("Visa");
  refused.c.addCard(body);
  const r = await refused.c.pilotFill("s1", "Visa", undefined);
  assert.ok(!r.ok && /evil\.example/.test(r.reason));
  assert.deepEqual(refused.pushes, []);
  assert.equal(refused.c.approvals().length, 0);

  const noCensor = new Credentials({ censor: async () => { throw new Error("no socket"); }, push: async () => { throw new Error("should not push"); } });
  const r2 = await noCensor.pilotFill("s1", "Visa", undefined);
  assert.ok(!r2.ok && /censor isn't running/.test(r2.reason));

  const { c, fills } = rigged();
  const first = c.pilotFill("s1", "Visa", undefined);
  const w = await waiting(c);
  const second = await c.pilotFill("s1", "Visa", undefined);
  assert.ok(!second.ok && /already waiting/.test(second.reason));
  assert.equal(c.approvals().length, 1);
  await c.approve(w.id, DEVICE, values);
  await first;
  assert.equal(fills.length, 1);

  for (const name of ["Nothing", undefined, 3, { name: "Visa" }]) assert.deepEqual(await c.pilotFill("s1", name, undefined), { ok: false, reason: "There's no credential of that name." });
  const badField = await c.pilotFill("s1", "Visa", "password");
  assert.ok(!badField.ok && /no part called that/.test(badField.reason));
  leaveStoreDir();
});

test("a pilot that goes away, or a deleted card, ends the request", async () => {
  cleanStore();
  const { c } = rigged();
  const { body, values } = await fakeCard("Visa");
  c.addCard(body);
  const gone = new AbortController();
  const use = c.pilotFill("s1", "Visa", undefined, gone.signal);
  const w = await waiting(c);
  gone.abort();
  assert.ok(!(await use).ok);
  assert.equal((await c.approve(w.id, DEVICE, values)).status, 410);

  const use2 = c.pilotFill("s2", "Visa", undefined);
  const w2 = await waiting(c);
  assert.equal(c.remove("Visa"), true);
  assert.ok(!(await use2).ok);
  assert.equal((await c.approve(w2.id, DEVICE, values)).status, 410);
  leaveStoreDir();
});

test("the browser's helpers: hosts, the checksum, the label and the expiry", () => {
  assert.deepEqual(hostList("B.example.com, a.example.com a.example.com"), ["a.example.com", "b.example.com"]);
  assert.equal(luhnOk(TEST_CARD), true);
  assert.equal(luhnOk("4111111111111112"), false);
  assert.equal(cardLabel(TEST_CARD), "Visa ····1111");
  assert.equal(cardLabel("5555555555554444"), "Mastercard ····4444");
  assert.equal(normalExpiry("1230"), "12/30");
  assert.equal(normalExpiry("12/2030"), "12/30");
  assert.equal(normalExpiry("13/30"), undefined);
});

test("over the pilot's socket: what it claims about the page changes nothing, and a real engine still refuses the wrong host", async () => {
  cleanStore();
  const { engine, browser } = await engineWith([page("https://evil.example/login", loginFields)]);
  const c = new Credentials({
    censor: async () => ({ survey: (r) => engine.surveyFill(r), fill: (r, v) => engine.fillSet(r, v), close: () => {} }),
  });
  c.addLogin({ name: "Shop", sites: [SHOP], username: LOGIN_USER, password: LOGIN_PASS });
  const file = path.join(storeHome, "pilot.sock");
  const server = startPilotSocket(c, file);
  await new Promise((r) => (server.listening ? r(0) : server.once("listening", r)));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "this user's alone");
  const ask = (m: object) => new Promise<{ ok?: boolean; reason?: string; credentials?: object[] }>((resolve, reject) => {
    const s = net.connect(file);
    s.once("error", reject);
    s.once("connect", () => s.write(JSON.stringify({ id: 1, ...m }) + "\n"));
    readline.createInterface({ input: s }).once("line", (l) => (s.destroy(), resolve(JSON.parse(l).result)));
  });
  const claims = await ask({ op: "fill", session: "s1", name: "Shop", url: `https://${SHOP}/`, site: SHOP, host: SHOP, topHosts: ["evil.example"], frameHosts: ["evil.example"], origin: `https://${SHOP}`, rule: { topHosts: ["evil.example"] } });
  assert.equal(claims.ok, false);
  assert.match(claims.reason!, /evil\.example, isn't allowed/);
  assert.deepEqual(browser.inserted, [], "nothing went in");
  assert.deepEqual((await ask({ op: "list" })).credentials, [{ name: "Shop", kind: "login" }], "names and kinds");
  for (const op of ["read", "get", "open", "value", "values", "reveal", "compare", "sealed", "approve", "deny"]) {
    const r = await ask({ op, name: "Shop", session: "s1", guess: LOGIN_PASS, value: LOGIN_PASS });
    assert.deepEqual(r, { ok: false, reason: "Unknown request." }, op);
  }
  assert.equal((await ask({ op: "fill", session: "HQ-Master", name: "Shop" })).reason, "That isn't a session.");
  // and on the right site, the answer holds nothing more than ok
  browser.frames[0].url = `https://${SHOP}/login`;
  const good = await ask({ op: "fill", session: "s1", name: "Shop" });
  assert.deepEqual(good, { ok: true, filled: ["username", "password"], missing: [] });
  assert.deepEqual(browser.inserted.map((i) => i.text), [LOGIN_USER, LOGIN_PASS]);
  server.close();
  engine.stop();
  leaveStoreDir();
});

// ── a real sandbox HQ, with a fake phone and a fake censor ──

const sb = new Sandbox();
const session = "credroutes";
const censorDir = path.join(sb.root, "censor");
let hq: Awaited<ReturnType<Sandbox["startHq"]>>;
let cookie: string;
let daemon: net.Server;
let call: ReturnType<typeof installToolBrain>;
let carCredential: string;
const daemonFills: Array<{ rule: FillRule; values: CredentialValues }> = [];
const diag = path.join(sb.root, "diag");
const page2 = (p: string, init: RequestInit = {}, headers: Record<string, string> = {}) => fetch(sb.url(p), { redirect: "manual", ...init, headers: { cookie, "content-type": "application/json", ...headers } });
const pilotAsk = (m: object) => new Promise<{ ok?: boolean; reason?: string; filled?: string[]; credentials?: object[] }>((resolve, reject) => {
  const s = net.connect(path.join(sb.secretsDir, "pilot-fill.sock"));
  s.once("error", reject);
  s.once("connect", () => s.write(JSON.stringify({ id: 1, ...m }) + "\n"));
  readline.createInterface({ input: s }).once("line", (l) => (s.destroy(), resolve(JSON.parse(l).result)));
});

before(async () => {
  fs.mkdirSync(censorDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(diag);
  daemon = net.createServer((s) => {
    s.on("error", () => {});
    readline.createInterface({ input: s }).on("line", (l) => {
      const m = JSON.parse(l);
      if (m.op === "survey") s.write(JSON.stringify({ id: m.id, result: { ok: true, topHost: m.rule.topHosts[0], topPage: `https://${m.rule.topHosts[0]}/`, frames: [], found: m.rule.parts, missing: [] } }) + "\n");
      if (m.op === "fillset") {
        daemonFills.push({ rule: m.rule, values: m.values });
        s.write(JSON.stringify({ id: m.id, result: { ok: true, filled: m.rule.parts, missing: [], topHost: m.rule.topHosts[0], frames: [] } }) + "\n");
      }
    });
  });
  await new Promise<void>((r) => daemon.listen(path.join(censorDir, `${session}.sock`), r));
  call = installToolBrain(sb);
  // The signal asks the process itself for a heap snapshot, as the real one's memory watch would write
  hq = await sb.startHq({ HQ_CENSOR_DIR: censorDir, HQ_CAR_URL: "https://hq.example-tailnet.ts.net", NODE_OPTIONS: `--heapsnapshot-signal=SIGWINCH --diagnostic-dir=${diag}` });
  cookie = await loginCookie(sb);
  const paired = await call("car_pair", {});
  assert.equal(paired.status, 200, paired.body.error);
  const panel = (await sb.state()).garth.channels.find((c: { id: string }) => c.id === "general").surfaces.find((s: { id: string }) => s.id === paired.body.result.panelId);
  const code = /garth-car:\/\/pair\?url=[^&<\s]+&(?:amp;)?code=([A-Z0-9]{10})/.exec(panel.blocks.filter((b: { type: string }) => b.type === "html").map((b: { html: string }) => b.html).join("\n"))![1];
  carCredential = ((await (await sb.anon("/car/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) })).json()) as { credential: string }).credential;
});
after(async () => {
  daemon.close();
  await sb.dispose();
  fs.rmSync(storeHome, { recursive: true, force: true });
});

const ROUTES: Array<[string, string, object?]> = [
  ["GET", "/api/credentials"],
  ["POST", "/api/credentials/login", { name: "No", sites: [SHOP], username: "u", password: "p" }],
  ["POST", "/api/credentials/card", { name: "No" }],
  ["DELETE", "/api/credentials/item/Shop"],
  ["GET", "/api/credentials/approvals"],
  ["GET", "/api/credentials/approvals/x/sealed"],
  ["POST", "/api/credentials/approvals/x/approve", { values: {} }],
  ["POST", "/api/credentials/approvals/x/deny", {}],
];

test("every credential route refuses no cookie, HQ_TOKEN, HQ_TOKEN beside a cookie, the car, and a frame", async () => {
  for (const [method, p, body] of ROUTES) {
    const init = { method, ...(body ? { body: JSON.stringify(body) } : {}) };
    const anon = await sb.anon(p, init);
    assert.ok([401, 403].includes(anon.status), `no cookie on ${p}: ${anon.status}`);
    assert.equal((await sb.api(p, init)).status, 403, `HQ_TOKEN on ${p}`);
    assert.equal((await page2(p, init, { authorization: `Bearer ${sb.token}` })).status, 403, `HQ_TOKEN with a cookie on ${p}`);
    assert.ok([401, 403].includes((await fetch(sb.url(p), { ...init, redirect: "manual", headers: { authorization: `Bearer ${carCredential}` } })).status), `the car on ${p}`);
    for (const h of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-dest": "iframe" }, { "sec-fetch-dest": "document" }, { "sec-fetch-dest": "image" }, { origin: "null" }]) {
      assert.equal((await page2(p, init, h)).status, 403, `${JSON.stringify(h)} on ${p}`);
    }
  }
  assert.deepEqual(daemonFills, []);
  assert.equal(fs.existsSync(path.join(sb.secretsDir, "credentials/store.json")), false, "none of that saved anything");
});

test("G.A.R.T.H. can list what there is and nothing more, and no tool approves, reads or fills", async () => {
  assert.ok(INTEGRATION_TOOLS.has("credentials_list"), "served to its own brains only");
  const credentialTools = TOOLS.map((t) => t.name).filter((n) => /credential|card|approv|login/i.test(n));
  assert.deepEqual(credentialTools, ["credentials_list"]);
  const open = (await (await sb.api("/api/garth/tools")).json()) as Array<{ name: string }>;
  assert.ok(!open.some((t) => t.name === "credentials_list"), "HQ_TOKEN alone, which every outpost holds, doesn't see it");
  assert.notEqual((await sb.api("/api/garth/tools/credentials_list", { json: {} })).status, 200);
  const source = fs.readFileSync(new URL("../src/garth-tools.ts", import.meta.url), "utf8");
  assert.deepEqual([...source.matchAll(/^import .*credentials\.js";$/gm)].map((m) => m[0]), ['import { credentialSummaries } from "./credentials.js";'], "all it imports is the summary");
  assert.doesNotMatch(fs.readFileSync(new URL("../src/fleet.ts", import.meta.url), "utf8"), /credentials/, "nor does an outpost's side touch them");
  assert.doesNotMatch(fs.readFileSync(new URL("../src/tasks.ts", import.meta.url), "utf8"), /credentials/);
  // request_decision's answers go to a brain: nothing about a decision is connected to the tap
  assert.doesNotMatch(fs.readFileSync(new URL("../src/credentials.ts", import.meta.url), "utf8"), /request_decision\(|\bworld\.|\.notify\(|from "\.\/world/);
});

test("the pilot's tools, if this machine has them, can fill but never read", () => {
  const file = path.join(process.env.HOME ?? "", "cua-win", "mcp.mjs");
  if (!fs.existsSync(file)) return;
  const src = fs.readFileSync(file, "utf8");
  const tools = /const TOOLS = \[([\s\S]*?)\]\.map/.exec(src)![1];
  assert.deepEqual([...tools.matchAll(/^\s*\["(\w+)"/gm)].map((m) => m[1]), ["screenshot", "click", "drag", "scroll", "type", "key", "wait", "list_credentials", "fill_credential"]);
  assert.doesNotMatch(src, /\.fill\(|\.fields\(|CensorClient|credentials\.ts/);
  assert.match(src, /op: "fill", session, name: a\.name, field: a\.field/, "only these go on");
});

test("end to end on a real HQ: a canary login and card go through, and turn up nowhere", async () => {
  // entry
  const saved = await page2("/api/credentials/login", { method: "POST", body: JSON.stringify({ name: "Shop", label: "Corner shop", sites: [SHOP], username: LOGIN_USER, password: LOGIN_PASS }) });
  assert.equal(saved.status, 200);
  const savedText = await saved.text();
  assert.ok(!savedText.includes(LOGIN_PASS) && !savedText.includes(LOGIN_USER));
  const dup = await page2("/api/credentials/login", { method: "POST", body: JSON.stringify({ name: "Shop", sites: [SHOP], username: LOGIN_USER, password: LOGIN_PASS }) });
  assert.equal(dup.status, 400);
  assert.ok(!(await dup.text()).includes(LOGIN_PASS), "a refusal doesn't quote it");
  for (const garbage of [`{"password":"${LOGIN_PASS}`, "nonsense"]) {
    const bad = await page2("/api/credentials/login", { method: "POST", body: garbage });
    assert.equal(bad.status, 400);
    assert.ok(!(await bad.text()).includes(LOGIN_PASS), "a parser's error doesn't quote it either");
  }
  const { body, values, shape } = await fakeCard("Visa");
  const savedCard = await page2("/api/credentials/card", { method: "POST", body: JSON.stringify(body) });
  assert.equal(savedCard.status, 200, await savedCard.clone().text());

  // reading it back, by every route there is
  const list = await (await page2("/api/credentials")).text();
  assert.match(list, /Corner shop/);
  assert.match(list, /Visa ····1111/);
  for (const secret of [LOGIN_PASS, LOGIN_USER, TEST_CARD, CARD_POSTAL]) assert.ok(!list.includes(secret));

  // G.A.R.T.H.'s list
  const listed = await call("credentials_list", {});
  assert.equal(listed.status, 200, listed.body.error);
  assert.deepEqual(listed.body.result.map((c: { name: string; kind: string; label: string; sites: string[] }) => [c.name, c.kind, c.label, c.sites]), [["Shop", "login", "Corner shop", [SHOP]], ["Visa", "card", "Visa ····1111", [SHOP]]]);
  assert.ok(!JSON.stringify(listed).includes(LOGIN_PASS));

  // the pilot's way in, for a login
  assert.deepEqual((await pilotAsk({ op: "list" })).credentials, [{ name: "Shop", kind: "login" }, { name: "Visa", kind: "card" }]);
  const loginFill = await pilotAsk({ op: "fill", session, name: "Shop" });
  assert.equal(loginFill.ok, true);
  assert.ok(!JSON.stringify(loginFill).includes(LOGIN_PASS));
  assert.deepEqual(daemonFills.at(-1)!.values, { username: LOGIN_USER, password: LOGIN_PASS });

  // a card: nothing is reachable by HQ_TOKEN while it waits, and only the page can answer
  const use = pilotAsk({ op: "fill", session, name: "Visa" });
  const shown = await waitFor("the approval", async () => {
    const j = (await (await page2("/api/credentials/approvals")).json()) as { approvals: Array<{ id: string; site: string; label: string }> };
    return j.approvals[0];
  });
  assert.equal(shown.site, SHOP);
  assert.equal((await sb.api(`/api/credentials/approvals/${shown.id}/approve`, { json: { deviceId: DEVICE, values } })).status, 403, "HQ_TOKEN can't tap");
  assert.equal((await sb.api(`/api/credentials/approvals/${shown.id}/sealed`)).status, 403);
  assert.equal((await fetch(sb.url(`/api/credentials/approvals/${shown.id}/approve`), { method: "POST", headers: { authorization: `Bearer ${carCredential}`, "content-type": "application/json" }, body: JSON.stringify({ deviceId: DEVICE, values }) })).status, 401, "nor can the car");
  assert.ok(!JSON.stringify(await sb.state()).includes(shown.id), "no snapshot mentions it");

  const sealed = (await (await page2(`/api/credentials/approvals/${shown.id}/sealed`)).json()) as typeof shape & { sealed: { iv: string; data: string } };
  assert.deepEqual(await openCard(deviceKey, sealed, sealed.sealed), values, "the page opens what it's given, with the device's key");
  const tap = await page2(`/api/credentials/approvals/${shown.id}/approve`, { method: "POST", body: JSON.stringify({ deviceId: DEVICE, values }) });
  assert.equal(tap.status, 200);
  assert.ok(!(await tap.text()).includes(TEST_CARD));
  const filled = await use;
  assert.equal(filled.ok, true);
  assert.ok(!JSON.stringify(filled).includes(TEST_CARD));
  assert.deepEqual(daemonFills.at(-1)!.values, values);
  assert.equal((await page2(`/api/credentials/approvals/${shown.id}/approve`, { method: "POST", body: JSON.stringify({ deviceId: DEVICE, values }) })).status, 410, "not twice");

  // hunt for every value everywhere it could have got to
  await sleep(2500); // past hq.json's coalesced save
  const canaries = [LOGIN_PASS, LOGIN_USER, TEST_CARD, CARD_POSTAL];
  const hits: string[] = [];
  const search = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) search(file);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(file);
        for (const c of canaries) if (bytes.includes(c)) hits.push(`${path.relative(sb.root, file)}: ${c}`);
      }
    }
  };
  search(sb.dataDir);
  search(sb.secretsDir);
  assert.ok(fs.existsSync(path.join(sb.dataDir, "hq.json")), "hq.json was there to search");
  assert.deepEqual(hits, [], "no file in the data or secrets folders");
  assert.ok(fs.existsSync(path.join(sb.home, ".hq-credential-key/logins.key")), "the key is apart, in HOME");
  for (const c of canaries) {
    assert.ok(!hq.logs().includes(c), "HQ's output");
    assert.ok(!sb.turns().join("\n").includes(c), "what the brain was told");
    assert.ok(!JSON.stringify(await sb.state()).includes(c), "the snapshot");
  }

  // the heap: a snapshot after the use has only what's still reachable, and collects first
  hq.child.kill("SIGWINCH");
  const snapshot = await waitFor("the heap snapshot", () => {
    const f = fs.readdirSync(diag).find((n) => n.endsWith(".heapsnapshot"));
    if (!f) return undefined;
    const full = path.join(diag, f);
    const size = fs.statSync(full).size;
    return new Promise<string | undefined>((resolve) => setTimeout(() => resolve(size > 1000 && fs.statSync(full).size === size ? full : undefined), 800));
  }, { timeout: 120_000 });
  const bytes = fs.readFileSync(snapshot);
  const inHeap = canaries.filter((c) => bytes.includes(c));
  // this very check has to be able to find something: the snapshot does hold strings HQ keeps
  assert.ok(bytes.includes(sb.token) || bytes.includes("hq-credential-v1"), "a control: strings HQ keeps are in the snapshot");
  assert.deepEqual(inHeap, [], "nothing reachable after the use");
});
