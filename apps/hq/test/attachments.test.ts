import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Sandbox, repoRoot } from "./helpers.ts";
import { attachmentRoutes, ATTACHMENT_BYTES, ATTACHMENT_COUNT } from "../src/attachments.ts";
import { attachmentMessage, readShare, discardShare, validateFiles } from "../../web/src/attachments.ts";

const sb = new Sandbox();
before(async () => { await sb.startHq(); });
after(() => sb.dispose());

test("attachments require auth, save bytes privately, download safely and reach a message", async () => {
  const form = new FormData();
  form.append("files", new File(["<script>unsafe()</script>"], "../../report.html", { type: "text/html" }));
  assert.equal((await sb.anon("/api/attachments", { method: "POST", body: form })).status, 401);
  const response = await sb.api("/api/attachments", { method: "POST", body: form });
  assert.equal(response.status, 200);
  const { attachments } = await response.json();
  const [file] = attachments;
  assert.equal(file.name, "report.html");
  assert.ok(file.path.startsWith(path.join(sb.dataDir, "attachments") + path.sep));
  assert.equal(fs.readFileSync(file.path, "utf8"), "<script>unsafe()</script>");
  assert.equal(fs.statSync(file.path).mode & 0o777, 0o600);
  assert.equal((await sb.anon(file.url)).status, 401);
  const download = await sb.api(file.url);
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.match(download.headers.get("content-disposition")!, /^attachment;/);
  assert.equal(download.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await download.text(), "<script>unsafe()</script>");
  const text = attachmentMessage("Please read this", attachments);
  const sent = await sb.api("/api/garth", { json: { text, messageId: randomUUID() } });
  assert.equal(sent.status, 200);
  const state = await sb.state();
  assert.ok(state.garth.channels.some((c: any) => c.transcript.some((m: any) => m.role === "user" && m.text.includes(file.path))));
  assert.equal((await sb.api("/api/attachments/not-a-file")).status, 404);
});

test("multipart validation rejects empty, too many, malformed and oversized uploads", async () => {
  const app = attachmentRoutes(path.join(sb.dataDir, "test-attachments"));
  const request = (body: BodyInit) => app.request("/", { method: "POST", body });
  assert.equal((await request(new FormData())).status, 400);
  const many = new FormData();
  for (let i = 0; i < ATTACHMENT_COUNT + 1; i++) many.append("files", new File(["x"], "f" + i));
  assert.equal((await request(many)).status, 400);
  assert.equal((await request("invalid multipart")).status, 400);
  assert.equal((await app.request("/", { method: "POST", headers: { "content-length": String(ATTACHMENT_BYTES * 2) }, body: "x" })).status, 413);
  assert.ok(validateFiles(Array.from({ length: 501 }, () => new File([], "x"))));
  assert.equal(validateFiles(Array.from({ length: 500 }, () => new File(["x"], "x"))), undefined);
});

test("shared draft survives sign-in and login rejects untrusted share ids", async () => {
  const id = randomUUID();
  const response = await sb.anon("/login?share=" + id, {
    method: "POST", body: new URLSearchParams({ token: sb.token }), redirect: "manual",
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/?share=" + id);
  const bad = await sb.anon("/login?share=https://example.com", {
    method: "POST", body: new URLSearchParams({ token: sb.token }), redirect: "manual",
  });
  assert.equal(bad.headers.get("location"), "/");
});

test("phone share receiver preserves file bytes and text until the operator sends", async () => {
  const entries = new Map<string, Response>();
  const normalize = (key: any) => new URL(String(key), "https://hq.test").href;
  const cache = {
    put: async (key: any, value: Response) => { entries.set(normalize(key), value.clone()); },
    match: async (key: any) => entries.get(normalize(key))?.clone(),
    delete: async (key: any) => entries.delete(normalize(key)),
  };
  const cacheApi = { open: async () => cache };
  const listeners = new Map<string, (event: any) => void>();
  const worker = {
    location: { origin: "https://hq.test" },
    addEventListener: (type: string, handler: any) => listeners.set(type, handler),
  };
  vm.runInNewContext(fs.readFileSync(path.join(repoRoot, "apps/web/public/sw.js"), "utf8"), {
    self: worker, URL, Response, crypto: { randomUUID }, caches: cacheApi,
  });
  const form = new FormData();
  form.append("title", "Look at this");
  form.append("text", "A message");
  form.append("url", "https://example.com");
  form.append("files", new File(["photo bytes"], "photo.png", { type: "image/png" }));
  let result!: Promise<Response>;
  listeners.get("fetch")!({
    request: new Request("https://hq.test/share-target", { method: "POST", body: form }),
    respondWith: (r: Promise<Response>) => { result = r; },
  });
  const redirect = await result;
  assert.equal(redirect.status, 303);
  const id = new URL(redirect.headers.get("location")!).searchParams.get("share")!;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", { configurable: true, value: cacheApi });
  try {
    const draft = await readShare(id);
    assert.equal(draft.text, "https://example.com"); // a shared link is kept alone, with the title and text dropped (operator, 2026-11-19)
    assert.equal(draft.files[0].name, "photo.png");
    assert.equal(await draft.files[0].text(), "photo bytes");
    assert.equal(entries.size, 1);
    await discardShare(id);
    assert.equal(entries.size, 0);
    await assert.rejects(readShare(id), /no longer available/);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete (globalThis as any).caches;
  }
  let intercepted = false;
  listeners.get("fetch")!({ request: new Request("https://hq.test/api/state"), respondWith: () => { intercepted = true; } });
  assert.equal(intercepted, false);
});

test("a big selection goes up in batches that each fit one request, and every file comes back", async () => {
  const { uploadFiles, BATCH_FILES } = await import("../../web/src/attachments.ts");
  const files = Array.from({ length: BATCH_FILES * 2 + 3 }, (_, i) => new File([`file ${i}`], `doc-${i}.txt`));
  const seen: number[] = [];
  const realFetch = globalThis.fetch;
  const stub = (async (url: string, init: RequestInit) => {
    const body = init.body as FormData;
    seen.push(body.getAll("files").length);
    globalThis.fetch = realFetch; // sb.api uses fetch itself
    try {
      return await sb.api(url, { method: "POST", body });
    } finally {
      globalThis.fetch = stub;
    }
  }) as typeof fetch;
  globalThis.fetch = stub;
  try {
    const out = await uploadFiles(files);
    assert.equal(out.length, files.length);
    assert.deepEqual(seen, [BATCH_FILES, BATCH_FILES, 3]);
    assert.equal(fs.readFileSync(out[out.length - 1].path, "utf8"), `file ${files.length - 1}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
