// Runs last: nothing the suite did may have touched the real system or been left behind.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { test } from "node:test";
import { guard, pgrep, runPrefix, sleep } from "./helpers.ts";

const baseline = guard.take();

test("guard: the real signal-cli daemon is still alive", (t) => {
  if (!baseline) return t.skip("00-guard-start didn't run (a single test file was run on its own)");
  if (!baseline.daemons.length) t.diagnostic("no real signal-cli daemon was running when the suite started");
  for (const d of baseline.daemons) {
    const verdict = guard.daemonVerdict(d);
    assert.notEqual(verdict, "killed", `real signal-cli daemon ${d.pid} died while its HQ (${d.ppid}) stayed up`);
    t.diagnostic(`real signal-cli daemon ${d.pid}: ${verdict}`);
  }
});

test("guard: the real outpost id file is untouched", (t) => {
  if (!baseline) return t.skip("00-guard-start didn't run (a single test file was run on its own)");
  assert.deepEqual(guard.idFileState(), baseline.idFile);
});

test("guard: no process or temp dir of this run is left behind", async () => {
  await sleep(200);
  assert.deepEqual(pgrep(runPrefix), [], "processes still naming this run's temp dirs");
  const left = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(runPrefix));
  assert.deepEqual(left, [], "temp dirs still in place");
});
