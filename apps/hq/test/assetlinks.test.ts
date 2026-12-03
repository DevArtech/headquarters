// Boots a real HQ: /.well-known/assetlinks.json for the Android app's Trusted Web Activity.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Sandbox } from "./helpers.ts";

const PLAY = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
const UPLOAD = "11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF";

const sandboxes: Sandbox[] = [];
after(() => Promise.all(sandboxes.map((s) => s.dispose())));

async function hqWith(env: NodeJS.ProcessEnv) {
  const sb = new Sandbox();
  sandboxes.push(sb);
  await sb.startHq(env);
  return sb;
}

test("with no fingerprints: a public, empty JSON list", async () => {
  const sb = await hqWith({});
  // no cookie and no token, and no redirect to /login
  const r = await sb.anon("/.well-known/assetlinks.json");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /^application\/json/);
  assert.deepEqual(await r.json(), []);
});

test("with fingerprints: names the package and those certificates, and nothing else", async () => {
  // lower case, a repeat and a malformed entry, as a hand-edited .env might have
  const sb = await hqWith({ HQ_ANDROID_FINGERPRINTS: `${PLAY.toLowerCase()}, ${UPLOAD} ${PLAY},not-a-fingerprint` });
  const r = await sb.anon("/.well-known/assetlinks.json");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /^application\/json/);
  const text = await r.text();
  assert.deepEqual(JSON.parse(text), [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: "com.headquarters.garth.car", sha256_cert_fingerprints: [PLAY, UPLOAD] },
    },
  ]);
  assert.ok(!text.includes(sb.token), "the HQ token must not appear");
  assert.equal(r.headers.get("set-cookie"), null);
});

test("opening it doesn't open anything else, and the internet can't reach it", async () => {
  const sb = await hqWith({ HQ_ANDROID_FINGERPRINTS: PLAY });
  assert.equal((await sb.anon("/.well-known/assetlinks.json")).status, 200);
  assert.equal((await sb.anon("/api/state")).status, 401);
  // a Funnel or Cloudflare request gets the same 404 as everything else that isn't Twilio's
  for (const headers of [{ "tailscale-funnel-request": "?1" }, { "cf-ray": "abc" }]) {
    assert.equal((await sb.anon("/.well-known/assetlinks.json", { headers })).status, 404);
  }
});
