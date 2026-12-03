import { ORDER_LINES, OrderMemory, orderForSurvey, readOrder } from "./order-items.js";
import type { CensorFieldInfo, CensorFillField, CensorFillResult, CensorRect, CensorSample, CredentialPart, CredentialValues, FillRule, FillSetResult, FillSurvey } from "./censor-client.js";

/**
 * Finds the sensitive fields in everything Edge is showing, over the DevTools Protocol, and works out where they are on the guest's
 * screen. It knows nothing of how it's connected: it's given a way to send one line and is told each line that comes back, so the
 * tests can drive it with a fake browser.
 *
 * Every target gets Target.setAutoAttach with flatten, so out-of-process iframes arrive as sessions of their own. Page code can't
 * touch the finder: it runs in an isolated world in each frame, where the page's own overrides of DOM methods don't apply.
 *
 * Nothing here ever reads a value out of a field, and a fill's value goes nowhere but the browser. No line is logged.
 */

// ── what runs in each frame ──

/** Word boundaries come from splitting camelCase first, so "CardNumber" counts and "discard" doesn't. */
export const SENSITIVE_WORDS = /\b(card|cardnumber|cardno|ccnum|ccnumber|cc|cvv|cvv2|cvc|cvc2|csc|pan|security code|securitycode|expiry|expires|expiration|expirationdate|expdate|exp date|exp month|exp year|expmonth|expyear)\b/;

/** This world's memory of the fields, shared by everything that runs in it. */
const WORLD_STATE = `globalThis.__hqCensor || (globalThis.__hqCensor = { ids: new WeakMap(), els: new Map(), next: 1, tried: new WeakSet(), switched: new WeakSet(), guarded: new WeakSet() })`;

/** The same words, as this page's own function needs them. Exported so tests can run the function in Node with a fake document. */
export const FINDER = `(function (sigs, doSwitch) {
  var W = ${WORLD_STATE};
  var WORDS = ${SENSITIVE_WORDS.toString()};
  var NOT_FIELDS = { hidden: 1, submit: 1, button: 1, reset: 1, image: 1, checkbox: 1, radio: 1, file: 1, range: 1, color: 1 };
  var SWITCHABLE = { text: 1, tel: 1, number: 1, email: 1, search: 1, url: 1 };
  var words = function (s) { return String(s || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase(); };
  var collect = function (root, into) {
    var found = root.querySelectorAll('input,textarea,select,[contenteditable=""],[contenteditable="true"]');
    for (var i = 0; i < found.length; i++) into.push(found[i]);
    var all = root.querySelectorAll("*");
    for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) collect(all[j].shadowRoot, into);
    return into;
  };
  var kindOf = function (el, sig) {
    var type = (el.type || "").toLowerCase();
    if (el.tagName === "INPUT" && NOT_FIELDS[type]) return null;
    if (sigs.indexOf(sig) >= 0) return "filled";
    if (type === "password") return "password";
    if (/^\\s*(section-\\S+\\s+)?((shipping|billing)\\s+)?cc-/i.test(el.getAttribute("autocomplete") || "")) return "cc-autocomplete";
    var names = [el.getAttribute("name"), el.id, el.getAttribute("aria-label"), el.getAttribute("placeholder")];
    for (var i = 0; i < names.length; i++) if (WORDS.test(words(names[i]))) return "name";
    return null;
  };
  var trySwitch = function (el) {
    if (W.switched.has(el)) return true;
    if (el.tagName !== "INPUT" || W.tried.has(el)) return false;
    W.tried.add(el);
    var was = (el.type || "").toLowerCase();
    if (!SWITCHABLE[was]) return false;
    var value = el.value;
    try {
      el.type = "password";
      if (el.value !== value || el.type !== "password") { el.type = was; if (el.value !== value) el.value = value; return false; }
      W.switched.add(el);
      return true;
    } catch (e) { return false; }
  };
  var fields = [];
  var els = collect(document, []);
  for (var i = 0; i < els.length; i++) {
    var el = els[i];
    var name = el.getAttribute("name") || el.id || "";
    var sig = location.origin + "|" + (el.getAttribute("name") || "") + "|" + (el.id || "");
    var kind = kindOf(el, sig);
    if (!kind) continue;
    var n = W.ids.get(el);
    if (!n) { n = W.next++; W.ids.set(el, n); W.els.set(n, new WeakRef(el)); }
    // Keystrokes could otherwise carry a value out to a field nobody is censoring. A password box refuses this by itself; other types don't
    if (!W.guarded.has(el)) {
      W.guarded.add(el);
      ["copy", "cut", "dragstart"].forEach(function (type) { el.addEventListener(type, function (e) { e.preventDefault(); e.stopPropagation(); }, true); });
    }
    var sw = doSwitch ? trySwitch(el) : W.switched.has(el);
    var r = el.getBoundingClientRect();
    fields.push({ n: n, kind: kind, name: name, sig: sig, x: r.left, y: r.top, w: r.width, h: r.height, sw: sw });
  }
  var v = window.visualViewport;
  return {
    f: fields,
    k: window.frames.length,
    m: { iw: innerWidth, ih: innerHeight, vis: document.visibilityState, dpr: devicePixelRatio, sx: screenX, sy: screenY, ow: outerWidth, oh: outerHeight, sw: screen.width,
         vl: v ? v.offsetLeft : 0, vt: v ? v.offsetTop : 0, vs: v ? v.scale : 1 },
    origin: location.origin
  };
})`;

/** Finds a field by name or id for a fill: it may not count as sensitive yet. */
const FIND_BY_NAME = `(function (name) {
  var W = globalThis.__hqCensor;
  if (!W) return 0;
  var walk = function (root) {
    var found = root.querySelector('input[name="' + CSS.escape(name) + '"],textarea[name="' + CSS.escape(name) + '"],#' + CSS.escape(name));
    if (found) return found;
    var all = root.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) if (all[i].shadowRoot) { var inner = walk(all[i].shadowRoot); if (inner) return inner; }
    return null;
  };
  var el = walk(document);
  if (!el) return 0;
  var n = W.ids.get(el);
  if (!n) { n = W.next++; W.ids.set(el, n); W.els.set(n, new WeakRef(el)); }
  return n;
})`;

const FOCUS_FIELD = `function (n) {
  var ref = globalThis.__hqCensor && globalThis.__hqCensor.els.get(n);
  var el = ref && ref.deref();
  if (!el) return "gone";
  el.scrollIntoView({ block: "center" });
  el.focus();
  var active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  if (active !== el) return "unfocused";
  if (el.select) el.select();
  return "ok";
}`;

/** How often a visible page's order is read while the session browses. */
const ORDER_READ_MS = 3000;

/** How long a filled field has to hold its value before the fill counts. */
const SETTLE_MS = 800;

/** The one place a value comes back into the page, and it only answers how it compares. */
const COMPARE_FIELD = `function (n, want) {
  var ref = globalThis.__hqCensor && globalThis.__hqCensor.els.get(n);
  var el = ref && ref.deref();
  if (!el) return "no";
  var got = "value" in el ? el.value : el.textContent;
  if (got === want) return "exact";
  var digits = function (s) { return s.replace(/\\D/g, ""); };
  return digits(want) && digits(got) === digits(want) ? "digits" : "no";
}`;

// ── which field is which, for a credential ──

/** What a credential's fill can aim at. An expiry may be one box, or a month and a year. */
export type FillTarget = "username" | "password" | "number" | "expiry" | "expiry-month" | "expiry-year" | "code" | "postal" | "cardholder";

const AUTOCOMPLETE_PARTS: Record<string, FillTarget> = {
  username: "username", email: "username", "current-password": "password",
  "cc-number": "number", "cc-exp": "expiry", "cc-exp-month": "expiry-month", "cc-exp-year": "expiry-year", "cc-csc": "code", "cc-name": "cardholder", "postal-code": "postal",
};
const NAMED_PARTS: Array<[FillTarget, RegExp]> = [
  ["code", /\b(cvv|cvv2|cvc|cvc2|csc|security code|securitycode|card code|cardcode|card verification)\b/],
  ["number", /\b(card number|cardnumber|card no|cardno|card num|ccnum|ccnumber|cc number|credit card|debit card|pan)\b/],
  ["expiry-month", /\b(exp month|expmonth|expiry month|expiration month|expires month|cc month|card month)\b/],
  ["expiry-year", /\b(exp year|expyear|expiry year|expiration year|expires year|cc year|card year)\b/],
  ["expiry", /\b(expiry|expires|expiration|expirationdate|exp date|expdate|expiry date|exp|mm yy|mm yyyy)\b/],
  ["cardholder", /\b(cardholder|card holder|cardholdername|name on card|nameoncard|cc name|card name|holder name)\b/],
  ["postal", /\b(postal|postalcode|postcode|post code|zip|zipcode|zip code)\b/],
  ["password", /\b(password|passwd|pwd|passcode)\b/],
  ["username", /\b(username|user name|userid|user id|login|loginid|login id|email|e mail|emailaddress|email address|user)\b/],
];
/** Words that say a field is something else, however the rest of it reads: a stored password never goes in "confirm password". */
const NOT_THIS_PART: Partial<Record<FillTarget, RegExp>> = {
  password: /\b(new|confirm|confirmation|repeat|retype|again|hint|old)\b/,
  username: /\b(newsletter|subscribe|search|friend|referral|query)\b/,
  number: /\b(type|brand|token|holder)\b/,
};
const ALLOWED_INPUT_TYPES: Partial<Record<FillTarget, string[]>> = {
  username: ["text", "email"],
  number: ["text", "tel", "number", "password"],
  expiry: ["text", "tel", "password"],
  "expiry-month": ["text", "tel", "number", "password"],
  "expiry-year": ["text", "tel", "number", "password"],
  code: ["text", "tel", "number", "password"],
  postal: ["text", "tel", "number", "password"],
  cardholder: ["text", "password"],
};

/**
 * Sorts a frame's fields into what a credential can fill, in that frame's isolated world. Anything it can't place with one answer
 * stays out, and so never gets a value. Returns nothing about what a field holds. Run with the wanted targets and whether a field
 * may be switched to type=password. Exported so tests can run it with a fake document.
 */
export const CLASSIFIER = `(function (wanted, doSwitch) {
  var W = ${WORLD_STATE};
  var AUTO = ${JSON.stringify(AUTOCOMPLETE_PARTS)};
  var NAMED = [${NAMED_PARTS.map(([part, re]) => `[${JSON.stringify(part)}, ${re.toString()}]`).join(", ")}];
  var NOT = { ${Object.entries(NOT_THIS_PART).map(([part, re]) => `${JSON.stringify(part)}: ${re!.toString()}`).join(", ")} };
  var TYPES = ${JSON.stringify(ALLOWED_INPUT_TYPES)};
  var NOT_FIELDS = { hidden: 1, submit: 1, button: 1, reset: 1, image: 1, checkbox: 1, radio: 1, file: 1, range: 1, color: 1, search: 1, url: 1, date: 1, month: 1 };
  var words = function (s) { return String(s || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\\-\\/.]+/g, " ").replace(/\\s+/g, " ").trim().toLowerCase(); };
  var collect = function (root, into) {
    var found = root.querySelectorAll("input,select");
    for (var i = 0; i < found.length; i++) into.push(found[i]);
    var all = root.querySelectorAll("*");
    for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) collect(all[j].shadowRoot, into);
    return into;
  };
  var labelOf = function (el) {
    var l = el.labels && el.labels[0];
    var t = l && l.textContent;
    return t && t.length <= 80 ? t : "";
  };
  var visible = function (el) {
    if (el.getAttribute("aria-hidden") === "true") return false;
    var r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    if (r.left + r.width + (window.scrollX || 0) <= 0 || r.top + r.height + (window.scrollY || 0) <= 0) return false;
    var c = getComputedStyle(el);
    return c.visibility !== "hidden" && c.display !== "none" && parseFloat(c.opacity) !== 0;
  };
  /** One target, "plain-password" for a password box that shows its text, or null. */
  var partOf = function (el) {
    var tag = el.tagName;
    if (tag !== "INPUT" && tag !== "SELECT") return null;
    var type = String(el.type || "text").toLowerCase();
    if (tag === "INPUT" && NOT_FIELDS[type]) return null;
    if (el.disabled || el.readOnly) return null;
    var switched = W.switched.has(el);
    var realPassword = tag === "INPUT" && type === "password" && !switched;
    var auto = String(el.getAttribute("autocomplete") || "").trim().toLowerCase().split(/\\s+/).pop();
    if (auto === "new-password" || auto === "one-time-code") return null;
    var attrs = [el.getAttribute("name"), el.id, el.getAttribute("aria-label"), el.getAttribute("placeholder"), labelOf(el)].map(words).filter(Boolean);
    var part = AUTO[auto];
    if (part === "username" && realPassword) part = undefined;
    if (!part) {
      var found = {};
      for (var a = 0; a < attrs.length; a++) for (var n = 0; n < NAMED.length; n++) if (NAMED[n][1].test(attrs[a])) found[NAMED[n][0]] = 1;
      if (found["expiry-month"] || found["expiry-year"]) delete found.expiry;
      var keys = Object.keys(found);
      if (realPassword && (found.password || !keys.length)) part = keys.length <= 1 || (keys.length === 2 && found.username) ? "password" : null;
      else part = keys.length === 1 ? keys[0] : null;
      if (!part) return null;
    }
    var not = NOT[part];
    if (not) for (var b = 0; b < attrs.length; b++) if (not.test(attrs[b])) return null;
    if (tag === "SELECT") return part === "expiry-month" || part === "expiry-year" ? part : null;
    if (part === "password") return type === "password" ? part : "plain-password";
    // A box the censor masked was a text box first, and only that kind gets switched
    return (TYPES[part] || []).indexOf(switched && type === "password" ? "text" : type) >= 0 ? part : null;
  };
  W.partOf = partOf;
  var trySwitch = function (el) {
    if (el.tagName !== "INPUT" || W.tried.has(el)) return false;
    W.tried.add(el);
    var was = String(el.type || "").toLowerCase(), value = el.value;
    if (was !== "text") return false;
    try {
      el.type = "password";
      if (el.value !== value || el.type !== "password") { el.type = was; if (el.value !== value) el.value = value; return false; }
      W.switched.add(el);
      return true;
    } catch (e) { return false; }
  };
  var fields = [], plain = 0;
  var els = collect(document, []);
  for (var i = 0; i < els.length; i++) {
    var el = els[i];
    if (!visible(el)) continue;
    var part = partOf(el);
    if (part === "plain-password" && wanted.indexOf("password") >= 0) {
      if (doSwitch && trySwitch(el)) part = partOf(el);
      if (part === "plain-password") { plain++; continue; }
    }
    if (!part || wanted.indexOf(part) < 0) continue;
    var id = W.ids.get(el);
    if (!id) { id = W.next++; W.ids.set(el, id); W.els.set(id, new WeakRef(el)); }
    var hint = String(el.getAttribute("placeholder") || "") + " " + String(el.getAttribute("name") || "");
    fields.push({ n: id, part: part, sig: location.origin + "|" + (el.getAttribute("name") || "") + "|" + (el.id || ""), tag: el.tagName, maxLength: el.maxLength > 0 ? el.maxLength : 0, yyyy: /yyyy/i.test(hint) });
  }
  return { fields: fields, plain: plain, k: window.frames.length, vis: document.visibilityState };
})`;

/** Checks again, in the same moment as the focus, that this is still the field it was: a page can turn a password box to text at any time. */
const FOCUS_TARGET = `function (n, part) {
  var W = globalThis.__hqCensor;
  var ref = W && W.els.get(n);
  var el = ref && ref.deref();
  if (!el) return "gone";
  if (!W.partOf || W.partOf(el) !== part) return "changed";
  if (!W.guarded.has(el)) {
    W.guarded.add(el);
    ["copy", "cut", "dragstart"].forEach(function (type) { el.addEventListener(type, function (e) { e.preventDefault(); e.stopPropagation(); }, true); });
  }
  el.scrollIntoView({ block: "center" });
  el.focus();
  var active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  if (active !== el) return "unfocused";
  if (el.select) el.select();
  return "ok";
}`;

/** A month or year box that's a list. Picks the option meaning this number, and says only whether there was one. */
const CHOOSE_OPTION = `function (n, part, want) {
  var W = globalThis.__hqCensor;
  var ref = W && W.els.get(n);
  var el = ref && ref.deref();
  if (!el) return "gone";
  if (!W.partOf || W.partOf(el) !== part || el.tagName !== "SELECT") return "changed";
  var number = function (s) { var d = String(s).replace(/\\D/g, ""); return d ? parseInt(part === "expiry-year" ? d.slice(-2) : d, 10) : -1; };
  var target = number(want);
  var pick = -1;
  for (var i = 0; i < el.options.length; i++) {
    var o = el.options[i];
    if (number(o.value) === target || number(o.textContent) === target) { pick = i; break; }
  }
  if (pick < 0) return "nooption";
  el.selectedIndex = pick;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return "ok";
}`;

/** What the page says it will charge, for the operator to weigh and no more: it comes from the page, so it can say anything. */
const PAGE_AMOUNT = `(function () {
  var text = String((document.body && document.body.innerText) || "").slice(0, 200000);
  var re = /(?:^|[^a-z])(?:order total|grand total|total due|amount due|total|amount|pay)[^0-9$\\u20ac\\u00a3]{0,30}([$\\u20ac\\u00a3] ?[0-9]{1,6}(?:[.,][0-9]{2})?)/gi;
  var m, last = "";
  while ((m = re.exec(text))) last = m[1];
  return last;
})()`;

/**
 * The host of a frame's URL as the protocol reports it, if a credential could ever go there: https only, except the machine's own
 * loopback, where a test page lives. about:blank, srcdoc, blob:, data: and the like have no host to allow.
 */
export function hostForFill(url: string | undefined): string | undefined {
  if (!url) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol === "https:") return u.hostname;
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) ? u.hostname : undefined;
}

/** An expiry of MM/YY in the shape one box asks for. */
export function expiryFor(target: FillTarget, field: { maxLength: number; yyyy: boolean }, mmYY: string): string | undefined {
  const m = /^(\d{2})\/(\d{2})$/.exec(mmYY);
  if (!m) return undefined;
  const [, month, year] = m;
  const fullYear = `20${year}`;
  if (target === "expiry-month") return month;
  if (target === "expiry-year") return field.yyyy || field.maxLength === 4 ? fullYear : year;
  if (field.maxLength === 4) return month + year;
  if (field.maxLength === 6) return month + fullYear;
  return field.yyyy || field.maxLength === 7 ? `${month}/${fullYear}` : mmYY;
}

const OWNER_BOX = `function () {
  var r = this.getBoundingClientRect(), c = getComputedStyle(this);
  var left = this.clientLeft + parseFloat(c.paddingLeft || 0), top = this.clientTop + parseFloat(c.paddingTop || 0);
  return { x: r.left + left, y: r.top + top, w: r.width - left - (r.right - r.left - this.clientLeft - this.clientWidth) - parseFloat(c.paddingRight || 0), h: r.height - top - (r.bottom - r.top - this.clientTop - this.clientHeight) - parseFloat(c.paddingBottom || 0) };
}`;

// ── from a frame's own pixels to the guest's screen ──

export interface FrameMetrics {
  iw: number;
  ih: number;
  vis: string;
  dpr: number;
  sx: number;
  sy: number;
  ow: number;
  oh: number;
  sw: number;
  vl: number;
  vt: number;
  vs: number;
}

export interface FoundField {
  n: number;
  kind: string;
  name: string;
  sig: string;
  x: number;
  y: number;
  w: number;
  h: number;
  sw: boolean;
}

export interface FrameFound {
  key: string;
  parent?: string;
  /** The iframe element's content box, in its parent frame's pixels. */
  owner?: { x: number; y: number; w: number; h: number };
  fields: FoundField[];
  m: FrameMetrics;
}

export const GUEST_WIDTH = 1280;
/** Black a little beyond each field: a focus ring and a blinking caret are outside its box, and a pixel rounded the wrong way shows a digit's edge. */
export const CENSOR_PAD = 3;
/** More than a window's border, on the left and right together, means something is beside the page, and which side it's on can't be told. */
const MAX_BORDER = 16;

interface Box {
  ox: number;
  oy: number;
  sx: number;
  sy: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Screen pixels for every field of one page's frames. `frames` includes the root, which has no parent.
 * Takes account of the window's position, its frame, scroll (rectangles are viewport-relative), page zoom, pinch zoom, the display's
 * scale, each iframe's offset and any CSS scale on it. A field scrolled out of its frame's box is dropped; an overflow:hidden box
 * doesn't count, which at worst blacks out a little too much.
 */
export function screenRects(frames: readonly FrameFound[], idOf: (frame: FrameFound, field: FoundField) => string, guestWidth = GUEST_WIDTH, whereEach?: Map<string, [number, number]>): CensorRect[] {
  const byKey = new Map(frames.map((f) => [f.key, f]));
  const root = frames.find((f) => !f.parent);
  if (!root) return [];
  const boxes = new Map<string, Box | null>();
  const boxOf = (f: FrameFound): Box | null => {
    const known = boxes.get(f.key);
    if (known !== undefined) return known;
    let box: Box | null;
    if (!f.parent) {
      box = { ox: 0, oy: 0, sx: 1, sy: 1, left: 0, top: 0, right: f.m.iw, bottom: f.m.ih };
    } else {
      const parent = byKey.get(f.parent);
      const up = parent ? boxOf(parent) : null;
      if (!up || !f.owner || f.owner.w <= 0 || f.owner.h <= 0) box = null;
      else {
        const ox = up.ox + f.owner.x * up.sx, oy = up.oy + f.owner.y * up.sy;
        const sx = up.sx * (f.m.iw > 0 ? f.owner.w / f.m.iw : 1), sy = up.sy * (f.m.ih > 0 ? f.owner.h / f.m.ih : 1);
        box = { ox, oy, sx, sy, left: Math.max(up.left, ox), top: Math.max(up.top, oy), right: Math.min(up.right, ox + f.owner.w * up.sx), bottom: Math.min(up.bottom, oy + f.owner.h * up.sy) };
      }
    }
    boxes.set(f.key, box);
    return box;
  };

  const m = root.m;
  const osScale = m.sw > 0 ? guestWidth / m.sw : 1;
  const zoom = m.dpr / osScale;
  const border = (m.ow - m.iw * zoom) / 2;
  // a maximized window's frame hangs outside the screen, and its size is the same on all three sides
  const sideOk = border >= -1 && border <= MAX_BORDER;
  const edge = sideOk ? Math.max(0, border) : 0;
  const vpLeft = m.sx + edge;
  const vpTop = m.sy + m.oh - m.ih * zoom - edge;

  const rects: CensorRect[] = [];
  for (const f of frames) {
    const box = boxOf(f);
    if (!box) continue;
    for (const field of f.fields) {
      if (field.w <= 0 || field.h <= 0) continue;
      // before any clipping, so a field that's off screen is still seen to move
      whereEach?.set(idOf(f, field), [m.sx + (box.ox + field.x * box.sx) * zoom, m.sy + (box.oy + field.y * box.sy) * zoom]);
      const l = Math.max(box.left, box.ox + field.x * box.sx), t = Math.max(box.top, box.oy + field.y * box.sy);
      const r = Math.min(box.right, box.ox + (field.x + field.w) * box.sx), b = Math.min(box.bottom, box.oy + (field.y + field.h) * box.sy);
      if (r <= l || b <= t) continue;
      const toScreenX = (v: number) => (vpLeft + (v - m.vl) * (m.vs || 1) * zoom) * osScale;
      const toScreenY = (v: number) => (vpTop + (v - m.vt) * (m.vs || 1) * zoom) * osScale;
      let x = toScreenX(l) - CENSOR_PAD, w = toScreenX(r) - toScreenX(l) + CENSOR_PAD * 2;
      const y = toScreenY(t) - CENSOR_PAD, h = toScreenY(b) - toScreenY(t) + CENSOR_PAD * 2;
      // something beside the page leaves its left edge unknown, so the field's whole row across the window goes
      if (!sideOk) {
        x = m.sx * osScale;
        w = m.ow * osScale;
      }
      rects.push({ id: idOf(f, field), x, y, w, h });
    }
  }
  return rects;
}

/** The page's whole area on the screen. */
export function viewportRect(m: FrameMetrics, id: string, guestWidth = GUEST_WIDTH): CensorRect {
  const osScale = m.sw > 0 ? guestWidth / m.sw : 1;
  const zoom = m.dpr / osScale;
  const border = (m.ow - m.iw * zoom) / 2;
  const edge = border >= -1 && border <= MAX_BORDER ? Math.max(0, border) : 0;
  const top = m.sy + m.oh - m.ih * zoom - edge;
  return { id, x: (m.sx + edge) * osScale - CENSOR_PAD, y: top * osScale - CENSOR_PAD, w: m.ow * osScale, h: m.ih * zoom * osScale + CENSOR_PAD * 2 };
}

/**
 * A sensitive field that moved further than this since the last sample has the page's whole area blacked out. Merging two positions
 * covers a steady move, but a page can scroll a field past, or wrap around, between two samples, and a field off screen in both has
 * no rectangle at all. What's left is a field that goes somewhere and comes back to the same place between two samples.
 */
export const MOVED_PX = 4;

// ── the protocol ──

const WORLD = "hq-censor";

export interface EngineOptions {
  send: (line: string) => void;
  now?: () => number;
  intervalMs?: number;
  commandMs?: number;
  guestWidth?: number;
  /** Turn fields to type=password as a first layer. For a site that breaks under it: the rectangles don't depend on this. */
  switchTypes?: boolean;
  seenBefore?: boolean;
  /** Told once, when the first sensitive field turns up. */
  onSeen?: () => void;
  /** Fields a value has already gone into, from before this process. */
  filledBefore?: readonly string[];
  /** Told each time a new field is about to hold a value, so that a restart doesn't forget to censor it. */
  onFilled?: (sig: string) => void;
  onSample?: (s: CensorSample) => void;
}

interface TargetSession {
  sessionId: string;
  targetId: string;
  type: string;
  parent?: string;
}

interface FrameRow {
  session: string;
  frameId: string;
  loaderId: string;
  parentFrameId?: string;
  /** The session the parent frame is in, when that's another. */
  parentSession?: string;
  key: string;
  /** The frame's URL as the protocol has it, and not as anything in the page or the pilot says. */
  url?: string;
}

interface FieldHome {
  session: string;
  context: number;
  n: number;
  rootSession: string;
  info: CensorFieldInfo;
}

class Disconnected extends Error {}

export class CensorEngine {
  private o: EngineOptions;
  private now: () => number;
  private intervalMs: number;
  private commandMs: number;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private sessions = new Map<string, TargetSession>();
  private pageTargets = new Map<string, string>();
  private contexts = new Map<string, number>();
  private owners = new Map<string, string>();
  private fieldsById = new Map<string, FieldHome>();
  private lastWhere = new Map<string, [number, number]>();
  private filledSigs = new Set<string>();
  private linkUp = false;
  private connected = false;
  private lastConnectTry = 0;
  private lastRelaunch = 0;
  private procs: { own: number; foreign: number; at: number; strikes: number } = { own: 0, foreign: 0, at: 0, strikes: 0 };
  private seq = 0;
  private seen: boolean;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private ticking = false;
  private waiters: Array<(s: CensorSample) => void> = [];
  private latest?: CensorSample;
  /** The visible top pages at the last sample, for reading what an order is for while the session browses. */
  private shownRoots: Array<{ row: FrameRow; context: number }> = [];
  private orders = new OrderMemory();
  private orderReadAt = 0;
  private orderBusy = false;
  /** How long the last few samples took, for the proof and for anyone asking. */
  readonly durations: number[] = [];

  constructor(options: EngineOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? 250;
    this.commandMs = options.commandMs ?? 1000;
    this.seen = !!options.seenBefore;
    for (const sig of options.filledBefore ?? []) this.filledSigs.add(sig);
  }

  private markFilled(sig: string) {
    if (!sig || this.filledSigs.has(sig)) return;
    this.filledSigs.add(sig);
    this.o.onFilled?.(sig);
  }

  start() {
    this.schedule(0);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.dropConnection();
  }

  get last() {
    return this.latest;
  }

  /** The way to the guest has opened or closed. */
  link(up: boolean) {
    this.linkUp = up;
    this.dropConnection();
    this.connected = false;
    this.procs = { own: 0, foreign: 0, at: 0, strikes: 0 };
  }

  private tryConnect(force = false) {
    if (!this.linkUp || this.connected) return;
    if (!force && this.now() - this.lastConnectTry < 1000) return;
    this.lastConnectTry = this.now();
    this.o.send('{"bridge":"connect"}');
  }

  private dropConnection() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Disconnected("the browser went away"));
    }
    this.pending.clear();
    this.sessions.clear();
    this.pageTargets.clear();
    this.contexts.clear();
    this.owners.clear();
    this.fieldsById.clear();
  }

  /** One line from the guest. */
  heard(line: string) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof m.bridge === "string") return this.bridgeMessage(m);
    if (typeof m.id === "number") {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(String((m.error as { message?: string }).message ?? "protocol error")));
      else p.resolve((m.result ?? {}) as Record<string, unknown>);
      return;
    }
    this.protocolEvent(String(m.method), m.params ?? {}, m.sessionId as string | undefined);
  }

  private bridgeMessage(m: Record<string, unknown>) {
    switch (m.bridge) {
      case "up":
        this.tryConnect(true);
        break;
      case "connected":
        this.connected = true;
        this.discover();
        break;
      case "closed":
      case "nobrowser":
        this.connected = false;
        this.dropConnection();
        break;
      case "procs": {
        const own = Number(m.own) || 0, foreign = Number(m.foreign) || 0;
        this.procs = { own, foreign, at: this.now(), strikes: foreign > 0 ? this.procs.strikes + 1 : 0 };
        // Edge closed altogether: start it again with the port, so that opening it from the Start menu can't bring up one without
        if (this.linkUp && !this.connected && own === 0 && foreign === 0 && this.now() - this.lastRelaunch > 5000) {
          this.lastRelaunch = this.now();
          this.o.send('{"bridge":"relaunch"}');
        }
        break;
      }
    }
  }

  private cdp(method: string, params: object = {}, sessionId?: string, timeoutMs = this.commandMs): Promise<Record<string, never>> {
    if (!this.connected) return Promise.reject(new Disconnected("the browser isn't connected"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: Record<string, unknown>) => void, reject, timer });
      this.o.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  private discover() {
    this.cdp("Target.setDiscoverTargets", { discover: true }).catch(() => {});
  }

  private protocolEvent(method: string, params: unknown, sessionId?: string) {
    switch (method) {
      case "Target.targetCreated":
      case "Target.targetInfoChanged": {
        const info = (params as { targetInfo: { targetId: string; type: string } }).targetInfo;
        if (info.type === "page" && !this.pageTargets.has(info.targetId)) {
          this.pageTargets.set(info.targetId, "");
          this.cdp("Target.attachToTarget", { targetId: info.targetId, flatten: true }).catch(() => this.pageTargets.delete(info.targetId));
        }
        break;
      }
      case "Target.targetDestroyed":
        this.pageTargets.delete((params as { targetId: string }).targetId);
        break;
      case "Target.attachedToTarget": {
        const { sessionId: child, targetInfo } = params as { sessionId: string; targetInfo: { targetId: string; type: string } };
        if (targetInfo.type !== "page" && targetInfo.type !== "iframe") {
          // nothing of ours: leave it running and let go of it
          this.cdp("Target.detachFromTarget", { sessionId: child }).catch(() => {});
          break;
        }
        this.sessions.set(child, { sessionId: child, targetId: targetInfo.targetId, type: targetInfo.type, parent: sessionId });
        if (targetInfo.type === "page") this.pageTargets.set(targetInfo.targetId, child);
        this.cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, child).catch(() => {});
        break;
      }
      case "Target.detachedFromTarget":
        this.forgetSession((params as { sessionId: string }).sessionId);
        break;
    }
  }

  private forgetSession(sessionId: string) {
    this.sessions.delete(sessionId);
    for (const k of this.contexts.keys()) if (k.startsWith(`${sessionId}|`)) this.contexts.delete(k);
    for (const k of this.owners.keys()) if (k.startsWith(`${sessionId}|`)) this.owners.delete(k);
  }

  // ── a sample ──

  private schedule(delay: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref?.();
  }

  private async tick() {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    const started = this.now();
    const waiting = this.waiters;
    this.waiters = [];
    let sample: CensorSample;
    try {
      sample = await this.takeSample(started);
    } catch (e) {
      sample = this.unsure(started, (e as Error).message);
    }
    this.latest = sample;
    this.durations.push(this.now() - started);
    if (this.durations.length > 400) this.durations.shift();
    for (const w of waiting) w(sample);
    this.o.onSample?.(sample);
    this.ticking = false;
    this.schedule(Math.max(0, this.intervalMs - (this.now() - started)));
  }

  /** A sample that begins after this call. */
  nextSample(): Promise<CensorSample> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private unsure(at: number, reason: string): CensorSample {
    return { seq: ++this.seq, at, ok: false, rects: [], seen: this.seen, browser: "unknown", reason };
  }

  private markSeen() {
    if (this.seen) return;
    this.seen = true;
    this.o.onSeen?.();
  }

  private async takeSample(at: number): Promise<CensorSample> {
    if (!this.linkUp) return this.unsure(at, "the way into the session is down");
    const procsOld = this.now() - this.procs.at > 3000;
    if (procsOld) return this.unsure(at, "the session has stopped reporting");
    // A launch that joins the running browser shows for a moment as a process without the port, so one sighting isn't enough while connected
    if (this.procs.foreign > 0 && (!this.connected || this.procs.strikes >= 2)) return this.unsure(at, "an Edge without the debugging port is running, so its fields can't be found");
    if (!this.connected) {
      this.tryConnect();
      if (this.procs.own > 0) return this.unsure(at, "Edge is running but its debugging port isn't answering");
      this.fieldsById.clear();
      return { seq: ++this.seq, at, ok: true, rects: [], seen: this.seen, browser: "absent" };
    }
    const pages = [...this.pageTargets.values()];
    if (pages.some((s) => !s || !this.sessions.has(s))) return this.unsure(at, "a new tab is still being attached");
    const { rects, fields } = await this.findAll();
    this.fieldsById = fields;
    if (fields.size) this.markSeen();
    this.watchOrder();
    return { seq: ++this.seq, at, ok: true, rects, seen: this.seen, browser: "up" };
  }

  /** Frames of a target, with the target's own frame's parent worked out from who attached it. */
  private async framesOf(t: TargetSession): Promise<FrameRow[]> {
    const { frameTree } = (await this.cdp("Page.getFrameTree", {}, t.sessionId)) as unknown as { frameTree: FrameTree };
    const rows: FrameRow[] = [];
    const walk = (node: FrameTree, parent?: string) => {
      rows.push({ session: t.sessionId, frameId: node.frame.id, loaderId: node.frame.loaderId, parentFrameId: parent ?? node.frame.parentId, parentSession: parent ? undefined : t.parent, key: node.frame.id, url: node.frame.url });
      for (const child of node.childFrames ?? []) walk(child, node.frame.id);
    };
    walk(frameTree);
    return rows;
  }

  private async contextFor(row: FrameRow): Promise<number> {
    const key = `${row.session}|${row.frameId}|${row.loaderId}`;
    const known = this.contexts.get(key);
    if (known !== undefined) return known;
    const { executionContextId } = (await this.cdp("Page.createIsolatedWorld", { frameId: row.frameId, worldName: WORLD, grantUniveralAccess: false }, row.session)) as unknown as { executionContextId: number };
    this.contexts.set(key, executionContextId);
    return executionContextId;
  }

  private async runFinder(row: FrameRow, sigs: string): Promise<{ result: FinderResult; context: number }> {
    const expression = `${FINDER}(${sigs}, ${this.o.switchTypes !== false})`;
    for (let attempt = 0; ; attempt++) {
      const context = await this.contextFor(row);
      try {
        const reply = (await this.cdp("Runtime.evaluate", { expression, contextId: context, returnByValue: true, silent: true, includeCommandLineAPI: false }, row.session)) as unknown as { result: { value?: FinderResult }; exceptionDetails?: unknown };
        if (reply.exceptionDetails || !reply.result.value) throw new Error("the finder failed in a frame");
        return { result: reply.result.value, context };
      } catch (e) {
        // a navigation took the world away
        this.contexts.delete(`${row.session}|${row.frameId}|${row.loaderId}`);
        if (attempt > 0 || e instanceof Disconnected) throw e;
      }
    }
  }

  private async ownerBox(row: FrameRow, parent: FrameRow, parentContext: number): Promise<FrameFound["owner"]> {
    const key = `${parent.session}|${row.frameId}|${parent.loaderId}`;
    const call = async (objectId: string) => {
      const reply = (await this.cdp("Runtime.callFunctionOn", { objectId, functionDeclaration: OWNER_BOX, returnByValue: true, silent: true }, parent.session)) as unknown as { result: { value?: FrameFound["owner"] }; exceptionDetails?: unknown };
      if (reply.exceptionDetails || !reply.result.value) throw new Error("couldn't measure an iframe");
      return reply.result.value;
    };
    const known = this.owners.get(key);
    if (known) {
      try {
        return await call(known);
      } catch {
        this.owners.delete(key);
      }
    }
    const { backendNodeId } = (await this.cdp("DOM.getFrameOwner", { frameId: row.frameId }, parent.session)) as unknown as { backendNodeId: number };
    const { object } = (await this.cdp("DOM.resolveNode", { backendNodeId, executionContextId: parentContext, objectGroup: WORLD }, parent.session)) as unknown as { object: { objectId: string } };
    this.owners.set(key, object.objectId);
    return call(object.objectId);
  }

  private async findAll(): Promise<{ rects: CensorRect[]; fields: Map<string, FieldHome> }> {
    const targets = [...this.sessions.values()];
    const rows = (await Promise.all(targets.map((t) => this.framesOf(t)))).flat();
    const byFrame = new Map(rows.map((r) => [r.frameId, r]));
    const sigs = JSON.stringify([...this.filledSigs]);
    const results = await Promise.all(rows.map(async (row) => ({ row, ...(await this.runFinder(row, sigs)) })));
    const resultByFrame = new Map(results.map((r) => [r.row.frameId, r]));

    // A frame the page has and this doesn't, an out-of-process iframe not attached yet say, could hold anything. Better no sample than a clean one
    for (const r of results) {
      const known = rows.filter((row) => row.parentFrameId === r.row.frameId).length;
      if (r.result.k !== undefined && r.result.k > known) throw new Error("an iframe on the page hasn't been attached yet");
    }

    // Which frames need measuring: anything with a field, and everything above it
    const needed = new Set<string>();
    for (const r of results) {
      if (!r.result.f.length) continue;
      for (let cur: FrameRow | undefined = r.row; cur && cur.parentFrameId && !needed.has(cur.frameId); cur = byFrame.get(cur.parentFrameId)) needed.add(cur.frameId);
    }
    const owners = new Map<string, FrameFound["owner"]>();
    await Promise.all([...needed].map(async (frameId) => {
      const row = byFrame.get(frameId)!;
      const parent = byFrame.get(row.parentFrameId!);
      const parentResult = resultByFrame.get(row.parentFrameId!);
      if (!parent || !parentResult) throw new Error("an iframe's parent isn't known yet");
      owners.set(frameId, await this.ownerBox(row, parent, parentResult.context));
    }));

    const fields = new Map<string, FieldHome>();
    const rects: CensorRect[] = [];
    const rootOf = (row: FrameRow): FrameRow => {
      let cur = row;
      while (cur.parentFrameId && byFrame.has(cur.parentFrameId)) cur = byFrame.get(cur.parentFrameId)!;
      return cur;
    };
    const idOf = (frameKey: string, n: number) => `${frameKey.slice(0, 10)}:${n}`;
    const nextWhere = new Map<string, [number, number]>();
    const shownRoots: Array<{ row: FrameRow; context: number }> = [];
    const groups = new Map<string, typeof results>();
    for (const r of results) {
      const root = rootOf(r.row).frameId;
      groups.set(root, [...(groups.get(root) ?? []), r]);
    }
    for (const [rootId, group] of groups) {
      const rootResult = resultByFrame.get(rootId);
      if (!rootResult) continue;
      const shown = rootResult.result.m.vis === "visible";
      if (shown && !rootResult.row.parentFrameId) shownRoots.push({ row: rootResult.row, context: rootResult.context });
      const found: FrameFound[] = group.map((r) => ({ key: r.row.frameId, parent: r.row.parentFrameId && byFrame.has(r.row.parentFrameId) ? r.row.parentFrameId : undefined, owner: owners.get(r.row.frameId), fields: r.result.f, m: r.result.m }));
      const where = new Map<string, [number, number]>();
      const here = shown ? screenRects(found, (frame, field) => idOf(frame.key, field.n), this.o.guestWidth, where) : [];
      rects.push(...here);
      let moved = false;
      for (const [id, [x, y]] of where) {
        const was = this.lastWhere.get(id);
        if (was && (Math.abs(was[0] - x) > MOVED_PX || Math.abs(was[1] - y) > MOVED_PX)) moved = true;
        nextWhere.set(id, [x, y]);
      }
      if (moved) rects.push(viewportRect(rootResult.result.m, `viewport:${rootId.slice(0, 10)}`, this.o.guestWidth));
      const rectById = new Map(here.map((r) => [r.id, r]));
      for (const r of group) {
        for (const f of r.result.f) {
          const id = idOf(r.row.frameId, f.n);
          fields.set(id, {
            session: r.row.session, context: r.context, n: f.n, rootSession: rootResult.row.session,
            info: { id, kind: f.kind, name: f.name, origin: r.result.origin, rect: rectById.get(id) ?? null, switched: f.sw, filled: this.filledSigs.has(f.sig) },
          });
        }
      }
    }
    this.lastWhere = nextWhere;
    this.shownRoots = shownRoots;
    return { rects, fields };
  }

  /** What's known about the fields right now. Never a value. */
  fieldList(): CensorFieldInfo[] {
    return [...this.fieldsById.values()].map((f) => f.info);
  }

  // ── a fill ──

  private async locate(field: CensorFillField): Promise<Omit<FieldHome, "info"> | undefined> {
    if ("id" in field) return this.fieldsById.get(field.id);
    const targets = [...this.sessions.values()];
    const rows = (await Promise.all(targets.map((t) => this.framesOf(t)))).flat();
    const byFrame = new Map(rows.map((r) => [r.frameId, r]));
    for (const row of rows) {
      const { context, result } = await this.runFinder(row, "[]");
      if (field.origin && result.origin !== field.origin) continue;
      const reply = (await this.cdp("Runtime.evaluate", { expression: `${FIND_BY_NAME}(${JSON.stringify(field.name)})`, contextId: context, returnByValue: true, silent: true }, row.session)) as unknown as { result: { value?: number } };
      const n = reply.result.value;
      if (!n) continue;
      let root = row;
      while (root.parentFrameId && byFrame.has(root.parentFrameId)) root = byFrame.get(root.parentFrameId)!;
      return { session: row.session, context, n, rootSession: root.session };
    }
    return undefined;
  }

  private call(home: Omit<FieldHome, "info">, fn: string, ...args: unknown[]) {
    return this.cdp("Runtime.callFunctionOn", { functionDeclaration: fn, executionContextId: home.context, arguments: args.map((value) => ({ value })), returnByValue: true, silent: true }, home.session) as unknown as Promise<{ result: { value?: string } }>;
  }

  /**
   * Into the focused element through the protocol, and then read back. The reply says how the field compares with what was sent and
   * nothing more. An error here never quotes what was being sent: it's made only of the protocol's own words about the method.
   */
  async fill(field: CensorFillField, value: string): Promise<CensorFillResult> {
    if (typeof value !== "string" || !value || value.length > 4096) return { ok: false, error: "a fill needs a value of 1 to 4096 characters" };
    if (!this.connected) return { ok: false, error: "the browser isn't connected" };
    try {
      const home = await this.locate(field);
      if (!home) return { ok: false, error: "no such field" };
      // the field is about to hold a value: whatever it's called, it's censored from the next sample on
      const sigFinder = (await this.cdp("Runtime.callFunctionOn", { functionDeclaration: `function (n) { var r = globalThis.__hqCensor.els.get(n), el = r && r.deref(); return el ? location.origin + "|" + (el.getAttribute("name") || "") + "|" + (el.id || "") : ""; }`, executionContextId: home.context, arguments: [{ value: home.n }], returnByValue: true, silent: true }, home.session)) as unknown as { result: { value?: string } };
      if (sigFinder.result.value) this.markFilled(sigFinder.result.value);
      this.markSeen();
      await this.cdp("Page.bringToFront", {}, home.rootSession).catch(() => {});
      return await this.putValue(home, value, () => this.call(home, FOCUS_FIELD, home.n));
    } catch {
      return { ok: false, error: "the browser didn't complete the fill" };
    }
  }

  private async putValue(home: Omit<FieldHome, "info">, value: string, focus: () => Promise<{ result: { value?: string } }>): Promise<CensorFillResult> {
    const focused = (await focus()).result.value;
    if (focused !== "ok") return { ok: false, error: focused === "gone" ? "that field no longer exists" : focused === "changed" ? "that field changed before it could be filled" : "that field wouldn't take the focus" };

    await this.cdp("Input.insertText", { text: value }, home.session);
    let holds = (await this.call(home, COMPARE_FIELD, home.n, value)).result.value;
    if (holds === "exact" || holds === "digits") return { ok: true, holds, method: "insertText", length: value.length };

    // Some fields only listen for keys
    const again = (await focus()).result.value;
    if (again !== "ok") return { ok: false, error: "that field wouldn't take the focus" };
    for (const ch of value) {
      await this.cdp("Input.dispatchKeyEvent", { type: "keyDown", text: ch, unmodifiedText: ch, key: ch, ...keyCode(ch) }, home.session);
      await this.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ch, ...keyCode(ch) }, home.session);
    }
    holds = (await this.call(home, COMPARE_FIELD, home.n, value)).result.value;
    if (holds === "exact" || holds === "digits") return { ok: true, holds, method: "keyEvents", length: value.length };
    return { ok: false, error: "the field doesn't hold what was put in" };
  }

  /**
   * The address of the one page showing, its origin and path, as the debugging protocol reports it: nothing the page or the pilot says
   * comes into it. For the human-check gate (pilot-gate.ts), which ends the skip of a timed-out page only once another one shows.
   */
  async topPage(): Promise<{ ok: true; page: string } | { ok: false; error: string }> {
    if (!this.connected) return { ok: false, error: "the browser isn't connected" };
    const showing: FrameRow[] = [];
    try {
      const rows = (await Promise.all([...this.sessions.values()].map((t) => this.framesOf(t)))).flat().filter((r) => !r.parentFrameId && !r.parentSession);
      for (const row of rows) {
        const context = await this.contextFor(row);
        const reply = (await this.cdp("Runtime.evaluate", { expression: "document.visibilityState", contextId: context, returnByValue: true, silent: true, includeCommandLineAPI: false }, row.session)) as unknown as { result: { value?: unknown }; exceptionDetails?: unknown };
        if (reply.exceptionDetails) return { ok: false, error: "a page couldn't be read" };
        if (reply.result.value === "visible") showing.push(row);
      }
    } catch (e) {
      return { ok: false, error: `the browser didn't answer: ${(e as Error).message.slice(0, 120)}` };
    }
    if (showing.length !== 1) return { ok: false, error: showing.length ? "more than one page is showing" : "no page is showing" };
    const page = pageWords(showing[0].url ?? "");
    return page ? { ok: true, page } : { ok: false, error: "the page showing has no web address" };
  }

  // ── a credential's fill ──

  private async classify(row: FrameRow, wanted: string): Promise<{ result: Classified; context: number }> {
    const expression = `${CLASSIFIER}(${wanted}, ${this.o.switchTypes !== false})`;
    for (let attempt = 0; ; attempt++) {
      const context = await this.contextFor(row);
      try {
        const reply = (await this.cdp("Runtime.evaluate", { expression, contextId: context, returnByValue: true, silent: true, includeCommandLineAPI: false }, row.session)) as unknown as { result: { value?: Classified }; exceptionDetails?: unknown };
        if (reply.exceptionDetails || !reply.result.value) throw new Error("the classifier failed in a frame");
        return { result: reply.result.value, context };
      } catch (e) {
        this.contexts.delete(`${row.session}|${row.frameId}|${row.loaderId}`);
        if (attempt > 0 || e instanceof Disconnected) throw e;
      }
    }
  }

  /**
   * Which field takes which part, on the one page showing, with every host taken from what the protocol reports for the frame and
   * for each frame above it, up to the top. Nothing the pilot or the page says comes into it.
   */
  private async chooseFields(rule: FillRule): Promise<FieldChoices> {
    if (!this.connected) return { ok: false, error: "the browser isn't connected" };
    const parts = rule.only ? [rule.only] : rule.parts;
    const targets = parts.flatMap((p) => TARGETS_OF[p]);
    const wanted = JSON.stringify(targets);
    const rows = (await Promise.all([...this.sessions.values()].map((t) => this.framesOf(t)))).flat();
    const byFrame = new Map(rows.map((r) => [r.frameId, r]));
    const found = await Promise.all(rows.map(async (row) => ({ row, ...(await this.classify(row, wanted)) })));

    const showing = found.filter((f) => !f.row.parentFrameId && f.result.vis === "visible");
    if (!showing.length) return { ok: false, error: "no page is showing" };
    if (showing.length > 1) return { ok: false, error: "more than one page is showing, so which is meant can't be told" };
    const root = showing[0].row;
    const topHost = hostForFill(root.url);
    if (!topHost) return { ok: false, error: "this page isn't on a site a credential can go to: it needs HTTPS and a real address" };
    if (!rule.topHosts.includes(topHost)) return { ok: false, error: `this page's site, ${topHost}, isn't allowed for this credential` };

    // The frames above a frame, or nothing if the way up is broken
    const chain = (row: FrameRow): FrameRow[] | undefined => {
      const up: FrameRow[] = [row];
      for (let cur = row; cur.parentFrameId; ) {
        const parent = byFrame.get(cur.parentFrameId);
        if (!parent || up.includes(parent)) return undefined;
        up.push(parent);
        cur = parent;
      }
      return up;
    };
    const mine = found.filter((f) => chain(f.row)?.at(-1) === root);
    for (const f of mine) {
      const known = rows.filter((r) => r.parentFrameId === f.row.frameId).length;
      if (f.result.k !== undefined && f.result.k > known) return { ok: false, error: "an iframe on the page hasn't been attached yet" };
    }

    const choices = new Map<FillTarget, Choice[]>();
    const elsewhere = new Map<FillTarget, string>();
    let plain = 0;
    for (const f of mine) {
      const host = hostForFill(f.row.url);
      const allowed = !!host && chain(f.row)!.every((r) => {
        const h = hostForFill(r.url);
        return !!h && (r === root ? rule.topHosts.includes(h) : rule.frameHosts.includes(h));
      });
      if (allowed) plain += f.result.plain;
      for (const field of f.result.fields) {
        if (!allowed) {
          elsewhere.set(field.part, host ?? "an address with no host");
          continue;
        }
        choices.set(field.part, [...(choices.get(field.part) ?? []), { row: f.row, context: f.context, field, host: host! }]);
      }
    }
    for (const [target, list] of choices) if (list.length > 1) return { ok: false, error: `there's more than one ${PART_WORDS[target]} field here, so which is meant can't be told` };
    // one expiry box and a month or year besides can't both be right
    if (choices.has("expiry") && (choices.has("expiry-month") || choices.has("expiry-year"))) return { ok: false, error: "this page has an expiry box and separate month and year boxes, so which is meant can't be told" };

    const chosen = [...choices.values()].flat();
    if (!chosen.length) {
      const away = [...elsewhere.entries()][0];
      if (away) return { ok: false, error: `the ${PART_WORDS[away[0]]} field is in a frame on ${away[1]}, which isn't allowed for this credential` };
      if (plain) return { ok: false, error: "the password box here shows its text and couldn't be masked, so it was left alone" };
      return { ok: false, error: `no field here can be told to be a ${parts.map((p) => PART_WORDS[TARGETS_OF[p][0]]).join(" or ")}` };
    }
    const have = new Set(chosen.map((c) => PART_OF_TARGET(c.field.part)));
    const frames = [...new Set(chosen.map((c) => c.host).filter((h) => h !== topHost))];
    return {
      ok: true, rootSession: root.session, rootContext: showing[0].context, choices: chosen,
      survey: { ok: true, topHost, topPage: pageWords(root.url!), frames, found: parts.filter((p) => have.has(p)), missing: parts.filter((p) => !have.has(p)) },
    };
  }

  /** What a fill would do on the page as it is now, with no value involved. */
  async surveyFill(rule: FillRule): Promise<FillSurvey> {
    try {
      const c = await this.chooseFields(rule);
      if (!c.ok) return c;
      const places = [{ session: c.rootSession, context: c.rootContext }, ...c.choices.map((x) => ({ session: x.row.session, context: x.context }))];
      const amount = await this.pageAmount(places);
      // this page's items, or this same site's from a page earlier in the session: never another site's
      const order = orderForSurvey(c.survey.topHost, await this.readOrderAt(c.rootSession, c.rootContext), this.orders, this.now());
      return { ...c.survey, ...(amount ? { amount } : {}), ...(order ? { order } : {}) };
    } catch {
      return { ok: false, error: "the browser didn't answer" };
    }
  }

  /**
   * Every few seconds, and never holding up a sample: what each visible top page says the order is, remembered for its host, so that
   * the payment step can still show the items the cart page listed. Display only: nothing read here goes into a fill or a decision.
   */
  private watchOrder() {
    if (this.orderBusy || this.now() - this.orderReadAt < ORDER_READ_MS || !this.shownRoots.length) return;
    this.orderBusy = true;
    this.orderReadAt = this.now();
    const roots = this.shownRoots;
    void (async () => {
      for (const { row, context } of roots) {
        const host = hostForFill(row.url);
        if (host) this.orders.remember(host, await this.readOrderAt(row.session, context), this.now());
      }
    })().catch(() => {}).finally(() => (this.orderBusy = false));
  }

  /** The order the page in this context shows, or nothing. Never throws. */
  private async readOrderAt(session: string, context: number) {
    const raw = await this.cdp("Runtime.evaluate", { expression: ORDER_LINES, contextId: context, returnByValue: true, silent: true }, session)
      .then((r) => (r as unknown as { result: { value?: unknown } }).result.value, () => undefined);
    return readOrder(raw);
  }

  /** The top page first, as a total is usually there and not in the card box. */
  private async pageAmount(places: Array<{ session: string; context: number }>): Promise<string | undefined> {
    for (const place of [...new Map(places.map((p) => [p.context, p])).values()]) {
      const amount = await this.cdp("Runtime.evaluate", { expression: PAGE_AMOUNT, contextId: place.context, returnByValue: true, silent: true }, place.session)
        .then((r) => (r as unknown as { result: { value?: unknown } }).result.value, () => undefined);
      if (typeof amount === "string" && /^[$€£] ?[0-9]{1,6}(?:[.,][0-9]{2})?$/.test(amount)) return amount;
    }
    return undefined;
  }

  /** The frame is still the document it was, on an allowed host, a moment before a value goes to it. */
  private async stillThere(choice: Choice, rule: FillRule, rootSession: string): Promise<boolean> {
    const session = [...this.sessions.values()].find((t) => t.sessionId === choice.row.session);
    const top = [...this.sessions.values()].find((t) => t.sessionId === rootSession);
    if (!session || !top) return false;
    const here = (await this.framesOf(session)).find((r) => r.frameId === choice.row.frameId);
    if (!here || here.loaderId !== choice.row.loaderId || hostForFill(here.url) !== choice.host) return false;
    const root = (await this.framesOf(top)).find((r) => !r.parentFrameId);
    const host = hostForFill(root?.url);
    return !!host && rule.topHosts.includes(host);
  }

  /**
   * One set of fields, each only after checking its frame again. A reason never holds a value: each is made of this file's own words.
   * Marks each field as filled before it holds anything, so that the next sample censors it and it refuses to be copied.
   */
  async fillSet(rule: FillRule, values: CredentialValues): Promise<FillSetResult> {
    if (!this.connected) return { ok: false, error: "the browser isn't connected" };
    try {
      const c = await this.chooseFields(rule);
      if (!c.ok) return c;
      await this.cdp("Page.bringToFront", {}, c.rootSession).catch(() => {});
      const filled = new Set<CredentialPart>();
      const typed: { home: Omit<FieldHome, "info">; value: string; focus: () => Promise<{ result: { value?: string } }>; target: FillTarget }[] = [];
      const order: FillTarget[] = ["username", "password", "cardholder", "number", "expiry", "expiry-month", "expiry-year", "code", "postal"];
      for (const target of order) {
        const choice = c.choices.find((x) => x.field.part === target);
        if (!choice) continue;
        const part = PART_OF_TARGET(target);
        const stored = values[part];
        const value = stored === undefined ? undefined : part === "expiry" ? expiryFor(target, choice.field, stored) : stored;
        if (value === undefined) continue;
        if (!(await this.stillThere(choice, rule, c.rootSession))) return { ok: false, error: "the page changed before it could be filled" };
        this.markFilled(choice.field.sig);
        this.markSeen();
        const home = { session: choice.row.session, context: choice.context, n: choice.field.n, rootSession: c.rootSession };
        if (choice.field.tag === "SELECT") {
          const chose = (await this.call(home, CHOOSE_OPTION, home.n, target, value)).result.value;
          if (chose !== "ok") return { ok: false, error: `the ${PART_WORDS[target]} list ${chose === "nooption" ? "has no such option" : "changed before it could be filled"}` };
        } else {
          const focus = () => this.call(home, FOCUS_TARGET, home.n, target);
          const put = await this.putValue(home, value, focus);
          if (!put.ok) return { ok: false, error: `the ${PART_WORDS[target]} field: ${put.error}` };
          typed.push({ home, value, focus, target });
        }
        filled.add(part);
      }
      if (!filled.size) return { ok: false, error: "there was nothing to put in those fields" };
      // A page still starting up can empty a field just after it reads back correctly: look again once it has had a moment, and fill what it lost, once.
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      for (const t of typed) {
        const holds = async () => ["exact", "digits"].includes((await this.call(t.home, COMPARE_FIELD, t.home.n, t.value)).result.value ?? "");
        if (await holds()) continue;
        const put = await this.putValue(t.home, t.value, t.focus);
        if (!put.ok) return { ok: false, error: `the ${PART_WORDS[t.target]} field: ${put.error}` };
        await new Promise((r) => setTimeout(r, SETTLE_MS));
        if (!(await holds())) return { ok: false, error: `the page keeps emptying the ${PART_WORDS[t.target]} field` };
      }
      const wanted = rule.only ? [rule.only] : rule.parts;
      return { ok: true, filled: [...filled], missing: wanted.filter((p) => !filled.has(p)), topHost: c.survey.topHost, frames: c.survey.frames };
    } catch {
      return { ok: false, error: "the browser didn't complete the fill" };
    }
  }
}

/** A page's address for the operator's approval: its origin and path, not its query, which can hold anything. */
function pageWords(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`.slice(0, 160);
  } catch {
    return "";
  }
}

function keyCode(ch: string) {
  const code = /^[0-9]$/.test(ch) ? ch.charCodeAt(0) : /^[a-z]$/i.test(ch) ? ch.toUpperCase().charCodeAt(0) : 0;
  return code ? { windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, code: /^[0-9]$/.test(ch) ? `Digit${ch}` : `Key${ch.toUpperCase()}` } : {};
}

interface FrameTree {
  frame: { id: string; loaderId: string; parentId?: string; url?: string };
  childFrames?: FrameTree[];
}

interface ClassifiedField {
  n: number;
  part: FillTarget;
  sig: string;
  tag: string;
  maxLength: number;
  yyyy: boolean;
}

interface Classified {
  fields: ClassifiedField[];
  plain: number;
  k?: number;
  vis: string;
}

interface Choice {
  row: FrameRow;
  context: number;
  field: ClassifiedField;
  host: string;
}

/** Which targets stand for a credential's part. */
const TARGETS_OF: Record<CredentialPart, FillTarget[]> = {
  username: ["username"], password: ["password"], number: ["number"], expiry: ["expiry", "expiry-month", "expiry-year"], code: ["code"], postal: ["postal"], cardholder: ["cardholder"],
};
const PART_OF_TARGET = (t: FillTarget): CredentialPart => (t === "expiry-month" || t === "expiry-year" ? "expiry" : t);
const PART_WORDS: Record<FillTarget, string> = { username: "username", password: "password", number: "card number", expiry: "expiry", "expiry-month": "expiry month", "expiry-year": "expiry year", code: "security code", postal: "postal code", cardholder: "cardholder" };
type FieldChoices = { ok: false; error: string } | { ok: true; rootSession: string; rootContext: number; survey: FillSurvey & { ok: true }; choices: Choice[] };

interface FinderResult {
  f: FoundField[];
  /** How many child frames this frame says it has. */
  k?: number;
  m: FrameMetrics;
  origin: string;
}
