// What an order is for, read from the page for the operator's card approval: the reader against a few pages' text, and a site only
// ever getting its own list back. Fake pages only.
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { ORDER_LINES, ORDER_MEMORY_MS, OrderMemory, cleanOrder, itemsWarning, orderForSurvey, orderPushLine, orderView, readOrder } from "../src/order-items.ts";

/** The page's own reader, run against a fake document's visible text, then read here as HQ does. */
function pageOrder(innerText: string) {
  const raw = vm.runInNewContext(`JSON.stringify(${ORDER_LINES})`, { document: { body: { innerText } } }) as string;
  return readOrder(JSON.parse(raw));
}

const NTH_CART = [
  "Nth Cafe",
  "Pickup · ASAP",
  "Your Order",
  "Half Deli Made To Order",
  "$4.00",
  "sliced sourdough",
  "mayonnaise",
  "cheddar",
  "pepperoncini",
  "ham",
  "salami",
  "toasted",
  "Remove",
  "curly fries",
  "$2.00",
  "Remove",
  "Subtotal",
  "$6.00",
  "Total",
  "$6.00",
  "Checkout",
].join("\n");

const HALF_DELI_OPTIONS = ["sliced sourdough", "mayonnaise", "cheddar", "pepperoncini", "ham", "salami", "toasted"];

test("a cart shaped like Nth Cafe's: names, prices, the options under each, and the page's figures", () => {
  const r = pageOrder(NTH_CART);
  assert.deepEqual(r, {
    items: [
      { name: "Half Deli Made To Order", price: "$4.00", options: HALF_DELI_OPTIONS },
      { name: "curly fries", price: "$2.00" },
    ],
    subtotal: "$6.00",
    total: "$6.00",
  });
  assert.equal(itemsWarning({ ...r! }), undefined, "they add up");
});

test("the same order as a table: cells on one line, a quantity column and the options on one line", () => {
  const r = pageOrder([
    "Order summary",
    "Item\tQty\tPrice",
    "Half Deli Made To Order\t1\t$4.00",
    "sliced sourdough, mayonnaise, cheddar, pepperoncini, ham, salami, toasted",
    "curly fries\t1\t$2.00",
    "Subtotal\t$6.00",
    "Total\t$6.00",
  ].join("\n"));
  assert.deepEqual(r?.items, [
    { name: "Half Deli Made To Order", price: "$4.00", qty: 1, options: HALF_DELI_OPTIONS },
    { name: "curly fries", price: "$2.00", qty: 1 },
  ]);
  assert.equal(r?.subtotal, "$6.00");
});

test("tax, tip and a fee are figures and not items, an upcharge is an option, and a quantity is read", () => {
  const r = pageOrder([
    "Menu",
    "Cart",
    "2 x Iced Latte $9.75",
    "Oat milk",
    "+ Extra shot +$0.75",
    "Blueberry Muffin $3.25",
    "-",
    "1",
    "+",
    "Subtotal $13.00",
    "Tax (8.25%) $1.07",
    "Service fee $0.50",
    "Tip $2.00",
    "Total $16.57",
  ].join("\n"));
  assert.deepEqual(r, {
    items: [
      { name: "Iced Latte", price: "$9.75", qty: 2, options: ["Oat milk", "+ Extra shot +$0.75"] },
      { name: "Blueberry Muffin", price: "$3.25", qty: 1 },
    ],
    subtotal: "$13.00",
    tax: "$1.07",
    tip: "$2.00",
    total: "$16.57",
  });
  assert.equal(itemsWarning(r), undefined);
});

test("no items: a menu with no subtotal gives nothing, an empty cart gives its figures and no items", () => {
  assert.equal(pageOrder(["Sandwiches", "Half Deli Made To Order", "$4.00", "Add to cart", "curly fries", "$2.00", "Add to cart"].join("\n")), undefined);
  assert.equal(pageOrder(""), undefined);
  assert.deepEqual(pageOrder(["Your cart", "Your cart is empty", "Subtotal", "$0.00", "Total", "$0.00"].join("\n")), { items: [], subtotal: "$0.00", total: "$0.00" });
});

test("unsure means no items, not a guess", () => {
  // a price with no name above it
  assert.deepEqual(pageOrder(["Your Order", "$4.00", "Subtotal $4.00", "Total $4.00"].join("\n"))?.items, []);
  // more than twenty: a menu, not a cart
  const menu = Array.from({ length: 25 }, (_, i) => `Thing ${String.fromCharCode(65 + i)} $1.00`).join("\n");
  assert.deepEqual(pageOrder(`${menu}\nSubtotal $25.00\nTotal $25.00`)?.items, []);
  // what the reader is given that isn't its shape
  for (const odd of [undefined, null, "$9.99", 42, { orderLines: "x" }, { f: [] }]) assert.equal(readOrder(odd), undefined, JSON.stringify(odd));
});

test("a long run of digits on the page is never read into an item, and names and options are bounded", () => {
  const r = pageOrder(["Your Order", "Card 4111 1111 1111 1111", `${"Very long name ".repeat(7)}$4.00`, "x".repeat(70), "Subtotal $4.00"].join("\n"));
  assert.ok(!JSON.stringify(r).includes("4111"));
  assert.equal(r!.items.length, 1);
  assert.ok(r!.items[0].name.length <= 80);
  assert.ok(r!.items[0].options!.every((o) => o.length <= 60));
});

test("a 'Tip Top' sandwich is an item; a 'Tip' line is a figure", () => {
  const r = pageOrder(["Your Order", "Tip Top Burger $8.00", "Tip $1.00", "Total $9.00"].join("\n"));
  assert.deepEqual(r?.items, [{ name: "Tip Top Burger", price: "$8.00" }]);
  assert.equal(r?.tip, "$1.00");
});

test("items that don't add up to the subtotal are warned about", () => {
  const r = pageOrder(["Your Order", "Half Deli Made To Order $4.00", "curly fries $2.00", "Subtotal $9.00", "Total $9.00"].join("\n"));
  assert.match(itemsWarning(r)!, /add up to \$6\.00, but the subtotal says \$9\.00/);
  assert.match(orderView(r ? { ...r, itemsFrom: { where: "page", host: "x", at: 0 } } : undefined).itemsWarning!, /subtotal/);
});

// ── a site gets only its own list ──

const SHOP = "delivery.zipthruordering.com";
const OTHER = "other.example";

test("a list remembered on a site is offered on that site's later pages, and never on another's", () => {
  const memory = new OrderMemory();
  const cart = pageOrder(NTH_CART)!;
  memory.remember(OTHER, { items: [{ name: "Something else", price: "$99.00" }], subtotal: "$99.00" }, 1000);
  memory.remember(SHOP, cart, 2000);
  const pay = { items: [], total: "$6.00" };

  const here = orderForSurvey(SHOP, pay, memory, 5000)!;
  assert.deepEqual(here.items.map((x) => x.name), ["Half Deli Made To Order", "curly fries"]);
  assert.deepEqual(here.itemsFrom, { where: "earlier", host: SHOP, at: 2000 });
  assert.equal(here.total, "$6.00", "this page's own figures win");
  assert.equal(here.subtotal, undefined, "and aren't mixed with the earlier page's");

  const elsewhere = orderForSurvey("third.example", pay, memory, 5000)!;
  assert.deepEqual(elsewhere.items, [], "nothing from another site");
  assert.equal(elsewhere.itemsFrom, undefined);
  assert.equal(orderForSurvey("third.example", undefined, memory, 5000), undefined);
});

test("an empty list doesn't replace a good one, a newer one does, and after half an hour it's gone", () => {
  const memory = new OrderMemory();
  memory.remember(SHOP, { items: [{ name: "A", price: "$1.00" }] }, 0);
  memory.remember(SHOP, { items: [] }, 10);
  memory.remember(SHOP, undefined, 20);
  assert.equal(memory.recall(SHOP, 30)!.reading.items[0].name, "A");
  memory.remember(SHOP, { items: [{ name: "B", price: "$2.00" }] }, 40);
  assert.equal(memory.recall(SHOP, 50)!.reading.items[0].name, "B");
  assert.ok(memory.recall(SHOP, 40 + ORDER_MEMORY_MS));
  assert.equal(memory.recall(SHOP, 41 + ORDER_MEMORY_MS), undefined);
});

test("this page's items win and are remembered for later pages", () => {
  const memory = new OrderMemory();
  const cart = pageOrder(NTH_CART)!;
  const now = orderForSurvey(SHOP, cart, memory, 100)!;
  assert.deepEqual(now.itemsFrom, { where: "page", host: SHOP, at: 100 });
  assert.equal(orderForSurvey(SHOP, undefined, memory, 200)!.itemsFrom!.where, "earlier");
});

// ── what the operator sees ──

test("the approval's words: where the items came from, and a short line for the phone", () => {
  const cart = pageOrder(NTH_CART)!;
  const v = orderView({ ...cart, itemsFrom: { where: "page", host: SHOP, at: 0 } });
  assert.equal(v.itemsFrom, "this page");
  assert.equal(v.subtotal, "$6.00");
  const earlier = orderView({ ...cart, itemsFrom: { where: "earlier", host: SHOP, at: Date.UTC(2026, 10, 17, 19, 5) } });
  assert.match(earlier.itemsFrom!, new RegExp(`^earlier page on ${SHOP.replace(/\./g, "\\.")} at \\d{1,2}:\\d{2} [AP]M$`));
  assert.equal(orderPushLine(cart.items, "$6.00"), "Half Deli Made To Order, curly fries · $6.00 as the page says");
  assert.equal(orderPushLine([], "$6.00"), "items unread · $6.00 as the page says");
  const many = Array.from({ length: 12 }, (_, i) => ({ name: `Sandwich number ${i + 1}` }));
  const line = orderPushLine(many, "$60.00");
  assert.match(line, /\+\d+ more · \$60\.00 as the page says$/);
  assert.ok(line.length < 140);
  assert.match(orderPushLine([{ name: "Fries", qty: 2 }], undefined, "x"), /^2× Fries · ⚠ items don't add up$/);
  assert.equal(orderView(undefined).items.length, 0);
  assert.equal(orderView(undefined).itemsFrom, undefined);
});

test("what crosses the daemon's socket is checked and bounded before it's shown", () => {
  assert.equal(cleanOrder("nonsense"), undefined);
  const c = cleanOrder({
    items: [{ name: "x".repeat(500), qty: 1e9, price: "free", options: ["a".repeat(300), 7] }, { name: "" }, "y", ...Array.from({ length: 40 }, () => ({ name: "z" }))],
    itemsFrom: { where: "page", host: SHOP, at: 1 },
    subtotal: "$6.00",
    tax: "lots",
  })!;
  assert.ok(c.items.length <= 20);
  assert.equal(c.items[0].name.length, 80);
  assert.equal(c.items[0].qty, undefined);
  assert.equal(c.items[0].price, undefined);
  assert.deepEqual(c.items[0].options, ["a".repeat(60)]);
  assert.equal(c.subtotal, "$6.00");
  assert.equal(c.tax, undefined);
  assert.deepEqual(cleanOrder({ items: [{ name: "A" }] })!.items, [], "no items without saying where they came from");
});
