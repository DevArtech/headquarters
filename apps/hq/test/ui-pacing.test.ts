// Boots a real HQ: pages get snapshots paced to what they can take. A page with ?ack=1 has one snapshot in flight at a
// time and is sent the latest state once it confirms; any other page gets at most one a second. Sending every change to
// every page once queued tens of MB a second for a phone, and jammed WSL's port forwarding until WSL was restarted.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Sandbox, sleep, waitFor } from "./helpers.ts";

const sb = new Sandbox();
before(() => sb.startHq());
after(() => sb.dispose());

type Page = { ws: WebSocket; names: string[][]; extensions: string };
async function openPage(query: string): Promise<Page> {
  const ws = new WebSocket(sb.url(`/ws/ui?token=${sb.token}${query}`).replace(/^http/, "ws"));
  const page: Page = { ws, names: [], extensions: "" };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === "snapshot") page.names.push(msg.state.garth.channels.map((c: { name: string }) => c.name));
  };
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  page.extensions = ws.extensions;
  return page;
}
const makeChannel = (name: string) =>
  sb.api("/api/channels", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });

test("a paced page gets nothing more until it confirms, then only the latest state", async () => {
  const page = await openPage("&ack=1");
  await waitFor("the first snapshot", () => page.names.length === 1);
  assert.match(page.extensions, /permessage-deflate/, "page sockets are compressed");

  for (let i = 0; i < 5; i++) {
    await makeChannel(`paced ${i}`);
    await sleep(60); // apart, so each is its own broadcast
  }
  await sleep(400);
  assert.equal(page.names.length, 1, "nothing is sent while a snapshot is unconfirmed");

  page.ws.send('{"type":"ack"}');
  await waitFor("the next snapshot", () => page.names.length === 2);
  assert.ok(page.names[1].includes("paced 4"), "the one sent is the latest state");
  await sleep(400);
  assert.equal(page.names.length, 2, "the changes it missed come as that one snapshot, not one each");

  page.ws.send('{"type":"ack"}');
  await makeChannel("after ack");
  await waitFor("a change after the ack", () => page.names.at(-1)?.includes("after ack"));
  page.ws.close();
});

test("a page that doesn't confirm gets at most one snapshot a second", async () => {
  const page = await openPage("");
  await waitFor("the first snapshot", () => page.names.length === 1);
  const start = Date.now();
  for (let i = 0; i < 15; i++) {
    await makeChannel(`unpaced ${i}`);
    await sleep(100);
  }
  await waitFor("the latest state", () => page.names.at(-1)?.includes("unpaced 14"), { timeout: 5_000 });
  const seconds = (Date.now() - start) / 1000;
  assert.ok(page.names.length - 1 <= Math.ceil(seconds) + 1, `${page.names.length - 1} snapshots in ${seconds.toFixed(1)} s`);
  page.ws.close();
});

test("a page that sends more than an ack is cut off, and HQ carries on", async () => {
  const page = await openPage("&ack=1");
  const closed = new Promise((resolve) => (page.ws.onclose = resolve));
  page.ws.send("x".repeat(64 * 1024));
  await closed;
  const res = await sb.api("/api/channels", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(res.status, 200);
});

test("a paced page that stops confirming is cut off, so it reconnects to the latest state", async () => {
  const s = new Sandbox();
  try {
    await s.startHq({ HQ_UI_STALL_MS: "1500" });
    const ws = new WebSocket(s.url(`/ws/ui?token=${s.token}&ack=1`).replace(/^http/, "ws"));
    await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
    const closed = new Promise((resolve) => (ws.onclose = resolve));
    await closed; // its first snapshot is never confirmed
    assert.equal(ws.readyState, ws.CLOSED);
  } finally {
    await s.dispose();
  }
});
