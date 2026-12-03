import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { compileError, keepPagesOnBrokenCode } from "../../web/keep-pages-on-broken-code.ts";
import { repoRoot } from "./helpers.ts";

const web = path.join(repoRoot, "apps/web");
const GUARD = fs.readFileSync(path.join(web, "public/boot-guard.js"), "utf8");

/** Just enough of a browser to run the guard, with a clock the test moves by hand. */
function page(opts: { api?: (url: string, init?: { body?: string }) => { status: number; body?: unknown } | null; stored?: string } = {}) {
  let now = 0;
  let nextTimer = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const elements = new Map<string, { id: string; value: string; textContent: string; onclick?: () => void; remove(): void }>();
  const element = (id: string) => ({ id, value: "", textContent: "", remove: () => panelGone() });
  const panelGone = () => elements.clear();
  const listeners: Array<(e: unknown) => void> = [];
  const store = new Map<string, string>(opts.stored ? [["hq.boot.failures", opts.stored]] : []);
  const out = { reloads: 0, logins: 0, posts: [] as string[] };
  const fetchStub = async (url: string, init?: { body?: string }) => {
    if (init?.body) out.posts.push(init.body);
    const r = opts.api ? opts.api(url, init) : { status: 200, body: { ok: true } };
    if (!r) throw new Error("connection refused");
    return { status: r.status, ok: r.status < 400, json: async () => r.body };
  };
  const window: Record<string, unknown> & { __hqBoot?: { mounted(): void; crashed(): void } } = { addEventListener: (_: string, fn: (e: unknown) => void) => listeners.push(fn) };
  const sandbox = {
    window,
    fetch: fetchStub,
    location: { reload: () => out.reloads++, assign: () => out.logins++ },
    sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
    localStorage: { getItem: () => null },
    setTimeout: (fn: () => void, ms: number) => (timers.set(nextTimer, { at: now + ms, fn }), nextTimer++),
    clearTimeout: (id: number) => timers.delete(id),
    document: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: () => ({
        setAttribute() {},
        remove: panelGone,
        // the panel's markup names its parts: enough to find them again, as a browser would
        set innerHTML(html: string) {
          for (const m of html.matchAll(/id="([\w-]+)"/g)) elements.set(m[1], element(m[1]));
        },
      }),
      body: { appendChild: (e: { id: string }) => elements.set(e.id, e as never) },
    },
  };
  vm.runInNewContext(GUARD, sandbox);
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    out,
    store,
    boot: () => window.__hqBoot!,
    text: (id: string) => elements.get(id)?.textContent,
    box: () => elements.get("hq-boot-text"),
    panel: () => elements.has("hq-boot"),
    flush,
    fire: (target: unknown) => listeners.forEach((fn) => fn({ target })),
    click: () => elements.get("hq-boot-send")!.onclick!(),
    /** Move the clock, running what comes due. */
    advance: async (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
        await flush();
      }
      now = end;
    },
  };
}

const moduleFailed = { tagName: "SCRIPT" };

test("a module that can't load shows the panel, not a blank page, and reloads", async () => {
  const p = page();
  p.fire(moduleFailed);
  await p.flush();
  assert.ok(p.panel());
  assert.match(p.text("hq-boot-why")!, /didn't load/);
  assert.match(p.text("hq-boot-status")!, /itself is running/);
  assert.equal(p.out.reloads, 0);
  await p.advance(2000);
  assert.equal(p.out.reloads, 1);
});

test("the wait between reloads grows across failures, up to a minute", async () => {
  for (const [stored, ms] of [["0", 2000], ["1", 4000], ["3", 16_000], ["20", 60_000]] as const) {
    const p = page({ stored });
    p.fire(moduleFailed);
    await p.advance(ms - 1);
    assert.equal(p.out.reloads, 0, `not before ${ms} ms`);
    await p.advance(1);
    assert.equal(p.out.reloads, 1, `at ${ms} ms`);
    assert.equal(p.store.get("hq.boot.failures"), String(Number(stored) + 1));
  }
});

test("several scripts failing in one load count once", async () => {
  const p = page();
  p.fire(moduleFailed);
  p.fire(moduleFailed);
  p.fire(moduleFailed);
  assert.equal(p.store.get("hq.boot.failures"), "1");
});

test("a stylesheet, font or image failing is no reason to reload", async () => {
  const p = page();
  for (const tagName of ["LINK", "IMG"]) p.fire({ tagName });
  await p.advance(10_000);
  assert.equal(p.panel(), false);
  assert.equal(p.out.reloads, 0);
});

test("slow isn't broken: it says so, and never reloads a page that is still loading", async () => {
  const p = page();
  await p.advance(19_999);
  assert.equal(p.panel(), false);
  await p.advance(1);
  assert.match(p.text("hq-boot-why")!, /longer than usual/);
  await p.advance(600_000);
  assert.equal(p.out.reloads, 0);
  p.boot().mounted();
  assert.equal(p.panel(), false);
});

test("once the app renders the panel goes and pending reloads stop; the count clears only after it has stayed up", async () => {
  const p = page({ stored: "3" });
  p.fire(moduleFailed);
  p.boot().mounted();
  assert.equal(p.panel(), false);
  await p.advance(59_999);
  assert.equal(p.out.reloads, 0);
  assert.equal(p.store.get("hq.boot.failures"), "4", "dying straight after mounting still backs off");
  await p.advance(1);
  assert.equal(p.store.get("hq.boot.failures"), "0");
});

test("errors after the app is up are left to the app", async () => {
  const p = page();
  p.boot().mounted();
  p.fire(moduleFailed);
  p.fire(null);
  await p.advance(120_000);
  assert.equal(p.panel(), false);
  assert.equal(p.out.reloads, 0);
});

test("the error boundary's crash shows the panel and reloads", async () => {
  const p = page();
  p.boot().mounted();
  p.boot().crashed();
  assert.match(p.text("hq-boot-why")!, /hit an error/);
  await p.advance(2000);
  assert.equal(p.out.reloads, 1);
});

test("it says when HQ is down too, and sends a signed-out browser to /login", async () => {
  const down = page({ api: () => null });
  down.fire(moduleFailed);
  await down.flush();
  assert.match(down.text("hq-boot-status")!, /isn't answering/);
  const signedOut = page({ api: () => ({ status: 401 }) });
  signedOut.fire(moduleFailed);
  await signedOut.flush();
  assert.equal(signedOut.out.logins, 1);
});

test("a message reaches G.A.R.T.H. through /api/garth, and the reply shows", async () => {
  let replied = false;
  const p = page({
    api: (url) => {
      if (url === "/api/state") return { status: 200, body: { garth: { channels: [{ id: "general", transcript: replied ? [{ role: "garth", ts: 1e15, text: "Still here, sir." }] : [] }] } } };
      return { status: 200, body: { ok: true } };
    },
  });
  p.fire(moduleFailed);
  await p.flush();
  p.box()!.value = "are you there?";
  p.click();
  await p.flush();
  const sent = JSON.parse(p.out.posts[0]);
  assert.equal(sent.text, "are you there?");
  assert.equal(sent.channelId, "general");
  assert.ok(sent.messageId, "so a resend can't start a second turn");
  assert.equal(p.box()!.value, "");
  await p.advance(3000);
  assert.equal(p.out.reloads, 0, "waiting on a reply holds the retry");
  replied = true;
  await p.advance(3000);
  assert.equal(p.text("hq-boot-reply"), "Still here, sir.");
  await p.advance(2000);
  assert.equal(p.out.reloads, 1, "the retry goes ahead once it's answered");
});

test("a message that couldn't be sent stays in the box, and holds the retry", async () => {
  const p = page({ api: (_url, init) => (init?.body ? null : { status: 200 }) });
  p.fire(moduleFailed);
  await p.flush();
  p.box()!.value = "hello";
  p.click();
  await p.flush();
  assert.match(p.text("hq-boot-sent")!, /Not sent/);
  assert.equal(p.box()!.value, "hello");
  await p.advance(30_000);
  assert.equal(p.out.reloads, 0);
});

test("index.html can't go white: dark before any stylesheet, and the guard runs before the app", () => {
  const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
  assert.match(html, /<style>[^<]*background: #03070e/);
  assert.ok(html.indexOf('src="/boot-guard.js"') > 0);
  assert.doesNotMatch(html, /<script[^>]*boot-guard[^>]*type="module"/, "a plain script: it can't depend on the module graph");
  assert.ok(html.indexOf('src="/boot-guard.js"') < html.indexOf('src="/src/main.tsx"'));
});

test("the source that caused the outage doesn't compile, and an ordinary edit does", async () => {
  const error = await compileError("export const UsageService = 1;\nexport const UsageService = 2;\n", "/x/index.ts");
  assert.match(error!, /UsageService/);
  assert.equal(await compileError("export const UsageService: number = 1;\nexport interface A { b: string }\n", "/x/index.ts"), null);
  assert.equal(await compileError("export const C = () => <div />;\n", "/x/C.tsx"), null);
});

test("a save that doesn't compile sends open pages nothing; any other leaves Vite to it", async () => {
  const warned: string[] = [];
  const server = { config: { logger: { warn: (m: string) => warned.push(m) } } };
  const hook = keepPagesOnBrokenCode().handleHotUpdate as unknown as (c: unknown) => Promise<unknown[] | undefined>;
  const save = (file: string, code: string) => hook({ file, read: async () => code, server, modules: [] });
  assert.deepEqual(await save("/x/index.ts", "export const a = 1;\nexport const a = 2;\n"), []);
  assert.match(warned[0], /doesn't compile/);
  assert.equal(await save("/x/index.ts", "export const a = 1;\n"), undefined);
  assert.equal(await save("/x/styles.css", "not { valid"), undefined, "only scripts are checked");
  assert.equal(warned.length, 1);
});
