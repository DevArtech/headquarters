// Boots a real HQ: HQ_TOKEN, which every outpost holds, must not reach the operator's Spotify and Signal. Only
// G.A.R.T.H.'s own bridges, with the bridge key from the secrets dir, may even see those tools.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Sandbox } from "./helpers.ts";

const sb = new Sandbox();
const INTEGRATION = /^(spotify_|signal_|phone_|gate_open$|integrations_status$|call_operator$|call_status$|call_voicemail_|twilio_status$)/;
let bridgeKey: string;

before(async () => {
  await sb.startHq();
  bridgeKey = fs.readFileSync(path.join(sb.secretsDir, "garth-bridge.key"), "utf8");
  assert.ok(bridgeKey.length > 20);
});
after(() => sb.dispose());

const listed = async (headers: Record<string, string> = {}) => ((await (await sb.api("/api/garth/tools", { headers })).json()) as Array<{ name: string }>).map((t) => t.name);

async function allIntegrationTools() {
  const names = (await listed({ "x-hq-garth-key": bridgeKey })).filter((n) => INTEGRATION.test(n));
  // a tool renamed or added without being gated would still be caught by the listings below; this checks the list isn't empty
  for (const n of ["spotify_status", "spotify_play", "signal_status", "signal_draft", "signal_send", "signal_messages", "integrations_status"]) assert.ok(names.includes(n), `${n} should exist`);
  return names;
}

test("HQ_TOKEN alone: no Spotify or Signal tool is listed", async () => {
  const names = await listed();
  assert.ok(names.includes("fleet_status"), "the fleet tools are listed");
  assert.deepEqual(names.filter((n) => INTEGRATION.test(n)), []);
});

test("a wrong bridge key is no better", async () => {
  assert.deepEqual((await listed({ "x-hq-garth-key": "wrong" })).filter((n) => INTEGRATION.test(n)), []);
});

test("HQ_TOKEN alone: no Spotify or Signal tool can be called", async () => {
  for (const name of await allIntegrationTools()) {
    for (const headers of [{}, { "x-hq-garth-key": "wrong" }]) {
      const r = await sb.api(`/api/garth/tools/${name}`, { json: { to: "me", text: "x", draftId: "x", query: "x" }, headers });
      assert.equal(r.status, 400, name);
      assert.deepEqual(await r.json(), { error: `unknown tool ${name}` });
    }
  }
});

test("even with the bridge key they refuse outside a turn the operator started", async () => {
  for (const name of await allIntegrationTools()) {
    const r = await sb.api(`/api/garth/tools/${name}`, { json: {}, headers: { "x-hq-garth-key": bridgeKey } });
    assert.equal(r.status, 400, name);
    assert.match(((await r.json()) as { error: string }).error, /only available in a turn the operator started/, name);
  }
});

test("the bridge key never appears in the state any UI or outpost can read", async () => {
  const state = JSON.stringify(await sb.state());
  assert.ok(!state.includes(bridgeKey));
});
