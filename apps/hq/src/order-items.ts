/**
 * What an order is for, read from the page the browser is showing, for the operator's card approval and nothing else. Nothing here
 * decides what is filled or whether it may be: it's display, and the page can say anything, so it is labelled as the page's word.
 *
 * The page's side (ORDER_LINES) is small: it takes the page's visible text and sends back only a window of lines around the first
 * Subtotal or Total line, bounded in count and length. The reading (readOrder) is here in Node, where it can be typed and tested.
 *
 * The reading assumes the common cart layout: an item's name, then its price (on the same line or the next), then any options under
 * it. When anything doesn't fit (a price with no name, more than MAX_ITEMS items, no subtotal or total at all) it gives no items
 * rather than a guess.
 */

import type { OrderItem, OrderReading, OrderSurvey } from "./censor-client.js";

export type { OrderItem, OrderReading, OrderSurvey };

export const MAX_ITEMS = 20;
const MAX_OPTIONS = 12;
const MAX_NAME = 80;
const MAX_OPTION = 60;
/** How far above the subtotal an item list can start. */
const MAX_BACK = 150;
/** How long a list read on an earlier page of the same site is still offered. */
export const ORDER_MEMORY_MS = 30 * 60_000;

/**
 * Runs in the page's isolated world. innerText is what's laid out and visible, and holds no field's value. Returns at most ~210
 * lines of at most 200 characters, or none when the page shows no subtotal or total.
 */
export const ORDER_LINES = `(function () {
  var text = String((document.body && document.body.innerText) || "").slice(0, 300000);
  var all = text.split("\\n"), lines = [];
  for (var i = 0; i < all.length && lines.length < 5000; i++) {
    var l = all[i].replace(/[^\\S\\t]+/g, " ").replace(/ *\\t[ \\t]*/g, "\\t").trim();
    if (l) lines.push(l.length > 200 ? l.slice(0, 200) : l);
  }
  var at = -1;
  for (var j = 0; j < lines.length && at < 0; j++) if (/^(order |item |items )?sub[ -]?total\\b/i.test(lines[j])) at = j;
  for (var k = 0; k < lines.length && at < 0; k++) if (/^(order |grand |estimated )?total\\b/i.test(lines[k])) at = k;
  return { orderLines: at < 0 ? [] : lines.slice(Math.max(0, at - ${MAX_BACK}), at + 60) };
})()`;

// ── one line ──

const PRICE = /([+\-−]\s?)?([$€£])\s?(\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.(\d{2}))?(?!\d)/g;
type SummaryKind = "subtotal" | "tax" | "tip" | "total" | "fee";
const LABELS: Array<[SummaryKind, RegExp]> = [
  ["subtotal", /^(order |item |items |food )?sub[ -]?total/i],
  ["tax", /^(estimated |est\.? |sales |state |local )?tax(es)?( (and|&) fees)?/i],
  ["tip", /^(driver |staff |server )?(tip|gratuity)/i],
  ["total", /^((order|grand|estimated|est\.?|your) )?total( (due|to pay|charged))?|^(amount|balance) due/i],
  ["fee", /^((delivery|service|small order|convenience|processing|bag|packaging|bottle|platform|online ordering|booking) )?(fee|fees|charge|surcharge)|^(delivery|discount|promo( code)?|coupon|savings|credit|rewards?|gift card|deposit)/i],
];
/** The label must be the whole of what's left: "Tip Top Burger" is a sandwich. A rate or a note in brackets may follow. */
const labelOf = (rest: string): SummaryKind | undefined => {
  for (const [kind, re] of LABELS) {
    const m = re.exec(rest);
    if (m && /^\s*(\([^)]{0,30}\)|\d{1,2}(\.\d+)?\s?%)?\s*:?\s*$/.test(rest.slice(m[0].length))) return kind;
  }
  return undefined;
};

const NOISE = /^(remove|edit|delete|change|update|modify|add|save|undo|[-+−×✕x•·|]|each|ea\.?|qty|quantity|items?)$/i;
const HEADING = /^((your|my) )?(cart|bag|basket|order|order summary|order details|items|your items|summary|review( your)? order|checkout)\s*(\(\d{1,3}( items?)?\))?:?$|^\d{1,3} items?$/i;
const ACTION = /^(add to (cart|order|bag|basket)|check ?out|continue( to [a-z ]+)?|place( your)? order|view (cart|order|bag)|back to menu|start (a |new )?order|order now|browse menu)$/i;
const QTY_ONLY = /^(?:(?:qty|quantity)\s*:?\s*)?[x×]?\s*(\d{1,2})\s*[x×]?$/i;
const LONG_DIGITS = /\d[\d -]{10,}\d/;

type Line =
  | { kind: "text"; text: string }
  | { kind: "qty"; qty: number }
  | { kind: "noise" }
  | { kind: "boundary" }
  | { kind: "item"; name: string; qty?: number; price: string; cents: number }
  | { kind: "price"; price: string; cents: number; qty?: number }
  | { kind: "summary"; what: SummaryKind; price?: string };

const money = (sym: string, whole: string, cents?: string) => {
  const n = Number(whole.replace(/,/g, "")) * 100 + Number(cents ?? "0");
  return { price: `${sym}${(n / 100).toFixed(2)}`, cents: n };
};

/** "2 x Fries", "2× Fries", "(2) Fries", "Fries x2", "Fries - Qty: 2" */
function splitQty(text: string): { name: string; qty?: number } {
  const pre = /^(?:\((\d{1,2})\)|(\d{1,2})\s*[x×]|[x×]\s?(\d{1,2}))\s+(.+)$/i.exec(text);
  if (pre) return { name: pre[4], qty: Number(pre[1] ?? pre[2] ?? pre[3]) };
  const post = /^(.+?)\s*(?:[x×]\s?(\d{1,2})|[-,·(]?\s*(?:qty|quantity)\s*:?\s*(\d{1,2})\)?)$/i.exec(text);
  if (post) return { name: post[1], qty: Number(post[2] ?? post[3]) };
  return { name: text };
}

const tidy = (s: string, max: number) => {
  const t = s.replace(/^[•·\-–—*]\s+/, "").replace(/[\s:|·,–—-]+$/, "").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export function classifyLine(raw: string): Line {
  if (LONG_DIGITS.test(raw)) return { kind: "noise" };
  // a table row's cells come tab-separated: a cell that's only a small number, beside one with words, is its quantity
  let cellQty: number | undefined;
  let line = raw;
  if (raw.includes("\t")) {
    const cells = raw.split("\t").map((s) => s.trim()).filter(Boolean);
    const q = cells.findIndex((s) => /^[x×]?\d{1,2}[x×]?$/i.test(s));
    if (q >= 0 && cells.some((s, i) => i !== q && /\p{L}/u.test(s)) && Number(cells[q].replace(/\D/g, "")) > 0) {
      cellQty = Number(cells[q].replace(/\D/g, ""));
      cells.splice(q, 1);
    }
    line = cells.join(" ");
  }
  const read = readLine(line);
  if (cellQty && (read.kind === "item" || read.kind === "price") && !read.qty) return { ...read, qty: cellQty };
  return read;
}

function readLine(line: string): Line {
  if (line.length > 120) return { kind: "boundary" };
  const prices = [...line.matchAll(PRICE)];
  if (!prices.length) {
    if (HEADING.test(line) || ACTION.test(line)) return { kind: "boundary" };
    const what = labelOf(line);
    if (what) return { kind: "summary", what };
    const q = QTY_ONLY.exec(line);
    if (q && Number(q[1]) > 0) return { kind: "qty", qty: Number(q[1]) };
    if (NOISE.test(line) || !/\p{L}/u.test(line)) return { kind: "noise" };
    return { kind: "text", text: line };
  }
  const last = prices[prices.length - 1];
  const sign = (last[1] ?? "").trim();
  const rest = line.replace(PRICE, " ").replace(/\(\s*\)/g, " ").replace(/\s+/g, " ").replace(/[\s:|·]+$/, "").replace(/^[\s:|·]+/, "").trim();
  const what = labelOf(rest);
  const { price, cents } = money(last[2], last[3], last[4]);
  if (what) return { kind: "summary", what, price: sign === "-" || sign === "−" ? undefined : price };
  // an upcharge belongs to the item above, and a discount isn't an item
  if (sign === "+") return { kind: "text", text: line };
  if (sign) return { kind: "noise" };
  if (!rest || !/\p{L}/u.test(rest) || NOISE.test(rest)) {
    const q = QTY_ONLY.exec(rest.replace(/@|each|ea\.?/gi, "").trim());
    return { kind: "price", price, cents, ...(q && Number(q[1]) > 0 ? { qty: Number(q[1]) } : {}) };
  }
  const { name, qty } = splitQty(rest);
  return { kind: "item", name, price, cents, ...(qty ? { qty } : {}) };
}

// ── the order ──

/** The page's lines as ORDER_LINES sends them: anything else is nothing. */
function linesOf(raw: unknown): string[] {
  const list = raw && typeof raw === "object" && Array.isArray((raw as { orderLines?: unknown }).orderLines) ? (raw as { orderLines: unknown[] }).orderLines : Array.isArray(raw) ? raw : [];
  return list.slice(0, 400).filter((l): l is string => typeof l === "string").map((l) => l.replace(/[^\S\t]+/g, " ").replace(/ *\t[ \t]*/g, "\t").trim().slice(0, 200)).filter(Boolean);
}

/**
 * The items and the page's figures, or undefined when the page shows no subtotal or total. Items is empty when they can't be told
 * apart with confidence. Takes ORDER_LINES' reply, or a plain list of lines.
 */
export function readOrder(raw: unknown): OrderReading | undefined {
  const lines = linesOf(raw);
  const c = lines.map(classifyLine);
  const isAnchor = (i: number) => {
    const l = c[i];
    if (l.kind !== "summary" || (l.what !== "subtotal" && l.what !== "total")) return false;
    return !!l.price || c[i + 1]?.kind === "price";
  };
  let anchor = c.findIndex((l, i) => l.kind === "summary" && l.what === "subtotal" && isAnchor(i));
  if (anchor < 0) anchor = c.findIndex((_, i) => isAnchor(i));
  if (anchor < 0) return undefined;

  let start = anchor;
  while (start > 0 && anchor - start < MAX_BACK && c[start - 1].kind !== "boundary") start--;

  const items = itemsBetween(c, start, anchor);
  const figures = figuresFrom(c, items.end);
  if (!figures.subtotal && !figures.total) return undefined;
  return { items: items.items, ...figures };
}

type Piece = { kind: "text"; text: string } | { kind: "qty"; qty: number };

function itemsBetween(c: Line[], start: number, anchor: number): { items: OrderItem[]; end: number } {
  const items: OrderItem[] = [];
  let segment: Piece[] = [];
  let unsure = false;
  const optionsFor = (item: OrderItem | undefined, pieces: Piece[]) => {
    for (const p of pieces) {
      if (p.kind === "qty") {
        if (item && item.qty === undefined) item.qty = p.qty;
        continue;
      }
      if (!item) continue;
      // "sliced sourdough, mayonnaise, cheddar" on one line is three options
      const pieces = p.text.split(/,\s+/);
      const list = pieces.length > 1 && pieces.every((x) => x.length <= 40) ? pieces : [p.text];
      for (const piece of list) {
        const option = tidy(piece, MAX_OPTION);
        if (option) item.options = [...(item.options ?? []), option];
      }
    }
  };
  let i = start;
  for (; i < anchor; i++) {
    const l = c[i];
    if (l.kind === "summary") break;
    if (l.kind === "noise" || l.kind === "boundary") continue;
    if (l.kind === "text" || l.kind === "qty") {
      segment.push(l);
      continue;
    }
    const cur = items.at(-1);
    if (l.kind === "item") {
      // a lone quantity just above a name and price is that item's
      const last = segment.at(-1);
      const qtyAbove = last?.kind === "qty" ? last.qty : undefined;
      optionsFor(cur, qtyAbove !== undefined ? segment.slice(0, -1) : segment);
      const qty = l.qty ?? qtyAbove;
      items.push({ name: tidy(l.name, MAX_NAME), price: l.price, ...(qty ? { qty } : {}) });
    } else {
      // a price on its own: the name is the last line of words above it
      let k = segment.length - 1;
      while (k >= 0 && segment[k].kind !== "text") k--;
      if (k < 0) {
        unsure = true;
        break;
      }
      const after = segment.slice(k + 1) as Array<{ kind: "qty"; qty: number }>;
      const before = segment[k - 1];
      const qtyBefore = before?.kind === "qty" ? before.qty : undefined;
      optionsFor(cur, segment.slice(0, qtyBefore !== undefined ? k - 1 : k));
      const named = splitQty((segment[k] as { text: string }).text);
      const qty = named.qty ?? l.qty ?? after[0]?.qty ?? qtyBefore;
      items.push({ name: tidy(named.name, MAX_NAME), price: l.price, ...(qty ? { qty } : {}) });
    }
    segment = [];
  }
  optionsFor(items.at(-1), segment);
  for (const item of items) {
    if (item.options && item.options.length > MAX_OPTIONS) item.options = [...item.options.slice(0, MAX_OPTIONS - 1), `and ${item.options.length - MAX_OPTIONS + 1} more`];
  }
  const bad = unsure || items.length > MAX_ITEMS || items.some((x) => !x.name || !/\p{L}/u.test(x.name));
  return { items: bad ? [] : items, end: unsure ? anchor : i };
}

function figuresFrom(c: Line[], from: number): Omit<OrderReading, "items"> {
  const out: Omit<OrderReading, "items"> = {};
  let waiting: SummaryKind | undefined;
  for (let i = from; i < Math.min(c.length, from + 30) && !out.total; i++) {
    const l = c[i];
    if (l.kind === "summary") {
      waiting = l.price ? undefined : l.what;
      if (l.price && l.what !== "fee" && !out[l.what]) out[l.what] = l.price;
      continue;
    }
    if (l.kind === "price" && waiting) {
      if (waiting !== "fee" && !out[waiting]) out[waiting] = l.price;
    }
    if (l.kind !== "noise") waiting = undefined;
  }
  return out;
}

// ── a list remembered from earlier pages of the same site ──

/** The last non-empty list each host showed, for one browser. A host only ever gets its own list back. */
export class OrderMemory {
  private byHost = new Map<string, { reading: OrderReading; at: number }>();
  constructor(private ttlMs = ORDER_MEMORY_MS) {}

  remember(host: string, reading: OrderReading | undefined, at: number) {
    if (!host || !reading?.items.length) return;
    this.byHost.set(host, { reading, at });
  }

  recall(host: string, now: number): { reading: OrderReading; at: number } | undefined {
    const had = this.byHost.get(host);
    if (!had) return undefined;
    if (now - had.at > this.ttlMs || now < had.at) {
      this.byHost.delete(host);
      return undefined;
    }
    return had;
  }
}

/** This page's items if it shows any, or the same site's last list within the half hour. The page's own figures win when it has them. */
export function orderForSurvey(host: string, here: OrderReading | undefined, memory: OrderMemory, now: number): OrderSurvey | undefined {
  if (here?.items.length) {
    memory.remember(host, here, now);
    return { ...here, itemsFrom: { where: "page", host, at: now } };
  }
  const earlier = memory.recall(host, now);
  const figures = here && (here.subtotal || here.tax || here.tip || here.total) ? here : earlier?.reading;
  const numbers: Omit<OrderReading, "items"> = {};
  for (const k of ["subtotal", "tax", "tip", "total"] as const) if (figures?.[k]) numbers[k] = figures[k];
  if (!earlier) return here ? { ...numbers, items: [] } : undefined;
  return { ...numbers, items: earlier.reading.items, itemsFrom: { where: "earlier", host, at: earlier.at } };
}

// ── what the operator is shown ──

/** Survey data crosses a socket: take only what has the right shape, bounded, so nothing odd reaches the approval. */
export function cleanOrder(raw: unknown): OrderSurvey | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" && v ? v.slice(0, max) : undefined);
  const money = (v: unknown) => (typeof v === "string" && /^[$€£]\d{1,9}\.\d{2}$/.test(v) ? v : undefined);
  const items: OrderItem[] = Array.isArray(o.items)
    ? o.items.slice(0, MAX_ITEMS).flatMap((x) => {
        if (!x || typeof x !== "object") return [];
        const it = x as Record<string, unknown>;
        const name = str(it.name, MAX_NAME);
        if (!name) return [];
        const qty = typeof it.qty === "number" && Number.isInteger(it.qty) && it.qty > 0 && it.qty < 100 ? it.qty : undefined;
        const price = money(it.price);
        const options = Array.isArray(it.options) ? it.options.slice(0, MAX_OPTIONS).map((v) => str(v, MAX_OPTION)).filter((v): v is string => !!v) : [];
        return [{ name, ...(qty ? { qty } : {}), ...(price ? { price } : {}), ...(options.length ? { options } : {}) }];
      })
    : [];
  const f = o.itemsFrom as Record<string, unknown> | undefined;
  const itemsFrom = items.length && f && (f.where === "page" || f.where === "earlier") && typeof f.host === "string" && typeof f.at === "number" ? { where: f.where, host: f.host.slice(0, 253), at: f.at } as const : undefined;
  const out: OrderSurvey = { items: itemsFrom ? items : [] };
  for (const k of ["subtotal", "tax", "tip", "total"] as const) {
    const v = money(o[k]);
    if (v) out[k] = v;
  }
  if (itemsFrom) out.itemsFrom = itemsFrom;
  return out;
}

const centsOf = (price: string | undefined) => (price && /^[$€£]\d+\.\d{2}$/.test(price) ? { sym: price[0], cents: Math.round(Number(price.slice(1)) * 100) } : undefined);

/** A warning when the items don't add up to the subtotal (or, with no tax, tip or subtotal shown, the total). */
export function itemsWarning(order: OrderSurvey | undefined): string | undefined {
  if (!order?.items.length) return undefined;
  const against = order.subtotal ? { what: "subtotal", price: order.subtotal } : !order.tax && !order.tip && order.total ? { what: "total", price: order.total } : undefined;
  if (!against) return undefined;
  const target = centsOf(against.price)!;
  const priced = order.items.map((x) => ({ p: centsOf(x.price), qty: x.qty ?? 1 }));
  if (priced.some((x) => !x.p)) return `Not every item shows a price, so they can't be checked against the ${against.what}.`;
  if (priced.some((x) => x.p!.sym !== target.sym)) return `The items and the ${against.what} are in different currencies.`;
  const plain = priced.reduce((s, x) => s + x.p!.cents, 0);
  const times = priced.reduce((s, x) => s + x.p!.cents * x.qty, 0);
  if (plain === target.cents || times === target.cents) return undefined;
  return `The items add up to ${target.sym}${(plain / 100).toFixed(2)}, but the ${against.what} says ${against.price}.`;
}

const clock = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** The approval's view of the order. */
export function orderView(order: OrderSurvey | undefined) {
  const items = order?.items ?? [];
  const from = items.length ? order?.itemsFrom : undefined;
  const warning = itemsWarning(order);
  return {
    items,
    ...(from ? { itemsFrom: from.where === "page" ? "this page" : `earlier page on ${from.host} at ${clock(from.at)}`, itemsAt: from.at } : {}),
    ...(order?.subtotal ? { subtotal: order.subtotal } : {}),
    ...(order?.tax ? { tax: order.tax } : {}),
    ...(order?.tip ? { tip: order.tip } : {}),
    ...(warning ? { itemsWarning: warning } : {}),
  };
}

/** One short line for the phone: "Half Deli Made To Order, curly fries · $6.00 as the page says". */
export function orderPushLine(items: OrderItem[], amount: string | undefined, warning?: string, max = 90): string {
  const names = items.map((x) => (x.qty && x.qty > 1 ? `${x.qty}× ${x.name}` : x.name));
  let list = "";
  for (let n = names.length; n > 0; n--) {
    const more = names.length - n;
    const candidate = names.slice(0, n).join(", ") + (more ? ` +${more} more` : "");
    if (candidate.length <= max || n === 1) {
      list = candidate.length > max ? `${candidate.slice(0, max - 1)}…` : candidate;
      break;
    }
  }
  const parts = [items.length ? list : "items unread", amount ? `${amount} as the page says` : "", warning ? "⚠ items don't add up" : ""];
  return parts.filter(Boolean).join(" · ");
}
