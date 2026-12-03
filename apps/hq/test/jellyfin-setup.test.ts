// scripts/jellyfin-setup.sh's logic with fake pod and store: the key is saved once, never over an existing login, never shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSetup, type SetupDeps } from "../src/jellyfin-setup.ts";
import { INTEGRATION_TOOLS, TOOLS } from "../src/garth-tools.ts";

const USER = "dfe96401fb7a44f4bf4d4ddb718a2357";
const KEY = "fedcba9876543210fedcba9876543210";

function deps(o: Partial<SetupDeps> = {}) {
  const shown: string[] = [];
  const warned: string[] = [];
  const saved: Array<[string, string]> = [];
  const d: SetupDeps = {
    hasLogin: () => false,
    checkStore: () => {},
    save: (k, u) => void saved.push([k, u]),
    fetchKey: async () => ({ key: KEY, lines: ["user: operator", "made an API key named Headquarters"], code: 0 }),
    verify: async () => 2,
    show: (l) => void shown.push(l),
    warn: (l) => void warned.push(l),
    ...o,
  };
  return { d, shown, warned, saved };
}

test("no key yet: made in the pod, saved once with the user id, checked, and never shown", async () => {
  const t = deps();
  assert.equal(await runSetup(t.d, USER), true);
  assert.deepEqual(t.saved, [[KEY, USER]]);
  assert.ok(!t.shown.concat(t.warned).join("\n").includes(KEY));
  assert.match(t.shown.join("\n"), /2 controllable sessions/);
});

test("a key HQ holds is kept and only checked: the pod isn't asked", async () => {
  let asked = false;
  const t = deps({ hasLogin: () => true, fetchKey: async () => ((asked = true), { lines: [], code: 0 }) });
  assert.equal(await runSetup(t.d, USER), true);
  assert.equal(asked, false);
  assert.deepEqual(t.saved, []);
});

test("failures change nothing and say so: a bad user id, a store that can't be written, a pod with no key, a key that doesn't verify", async () => {
  let t = deps();
  assert.equal(await runSetup(t.d, "nope"), false);
  assert.match(t.warned[0]!, /usage/);
  t = deps({ checkStore: () => { throw new Error("the credential store can't be written"); } });
  assert.equal(await runSetup(t.d, USER), false);
  assert.deepEqual(t.saved, []);
  assert.match(t.warned[0]!, /No Jellyfin key was made/);
  t = deps({ fetchKey: async () => ({ lines: ["Jellyfin has no user with that id"], code: 3 }) });
  assert.equal(await runSetup(t.d, USER), false);
  assert.deepEqual(t.saved, []);
  t = deps({ fetchKey: async () => ({ key: "short", lines: [], code: 0 }) });
  assert.equal(await runSetup(t.d, USER), false);
  assert.deepEqual(t.saved, []);
  t = deps({ verify: async () => { throw new Error(`Jellyfin refused ${KEY}`); } });
  assert.equal(await runSetup(t.d, USER), false);
  assert.ok(!t.warned.join("\n").includes(KEY), "an error that quotes the key is scrubbed");
});

test("a save that fails doesn't claim success", async () => {
  const t = deps({ save: () => { throw new Error(`already there ${KEY}`); } });
  assert.equal(await runSetup(t.d, USER), false);
  assert.ok(!t.warned.join("\n").includes(KEY));
});

test("the Jellyfin tools are G.A.R.T.H.'s alone, like Spotify's: gated as integration tools", () => {
  for (const n of ["jellyfin_status", "jellyfin_control", "jellyfin_play", "jellyfin_queue"]) {
    assert.ok(INTEGRATION_TOOLS.has(n), `${n} is an integration tool`);
    const def = TOOLS.find((t) => t.name === n);
    assert.ok(def, `${n} is defined`);
    assert.ok(def!.description.length > 40);
  }
});
