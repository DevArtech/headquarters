// Boots a real HQ with a stub signal-cli and a fake linked account in temp secrets. The bug this guards: an HQ that
// dies by signal leaves its daemon behind, and two daemons then both receive, and acknowledge, the account's messages.
// signal.ts runs pkill at each daemon start; its pattern names the temp config dir, so the real daemon can't match.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { guard, isAlive, Sandbox, sleep, waitFor, type RealDaemon, realSignalDaemons } from "./helpers.ts";

const sb = new Sandbox();
let real: RealDaemon[];

before(() => {
  real = realSignalDaemons();
  sb.linkFakeSignalAccount();
});
after(() => sb.dispose());

/** Exactly one stub daemon, staying that way for a moment. Returns its pid. */
async function exactlyOneDaemon(logs: () => string) {
  await waitFor("a stub daemon", () => sb.signalDaemons().length >= 1, { logs });
  await sleep(700);
  const pids = sb.signalDaemons();
  assert.equal(pids.length, 1, `expected one daemon, found ${pids.join(", ")}\n${logs()}`);
  return pids[0];
}

test("HQ's daemon: one at boot, one after restarts however HQ died, none once it stops", async () => {
  // boot: the linked account starts the daemon, entirely inside the sandbox
  let hq = await sb.startHq();
  const first = await exactlyOneDaemon(hq.logs);
  const started = sb.signalStarts().find((s) => s.pid === first);
  assert.ok(started, "the daemon should be the stub");
  assert.deepEqual(started.argv.slice(0, 7), ["--config", `${sb.secretsDir}/signal-cli`, "-a", "+15550000000", "daemon", "--socket", `${sb.secretsDir}/signal.sock`]);

  // HQ killed outright has no chance to stop its daemon: that's the orphan
  await sb.stop(hq, "SIGKILL");
  await sleep(200);
  assert.ok(isAlive(first), "the daemon outlives an HQ killed with SIGKILL");
  assert.deepEqual(sb.signalDaemons(), [first]);

  // the next HQ reaps it and starts its own
  hq = await sb.startHq();
  const second = await exactlyOneDaemon(hq.logs);
  assert.notEqual(second, first);
  assert.ok(!isAlive(first), "the orphan is gone");

  // a normal restart (SIGTERM, as the supervisor does) takes the daemon down with HQ
  await sb.stop(hq);
  await waitFor("the daemon to stop with HQ", () => sb.signalDaemons().length === 0, { timeout: 5_000 });
  assert.ok(!isAlive(second));

  hq = await sb.startHq();
  const third = await exactlyOneDaemon(hq.logs);
  assert.notEqual(third, second);

  // and none remain once HQ stops
  await sb.stop(hq);
  await waitFor("no daemon left", () => sb.signalDaemons().length === 0, { timeout: 5_000 });
  assert.equal(sb.signalStarts().length, 3, "started once per boot, never by a retry");
});

test("guard: the real signal-cli daemon survived those pkills", (t) => {
  if (!real.length) t.diagnostic("no real signal-cli daemon is running");
  for (const d of real) {
    const verdict = guard.daemonVerdict(d);
    assert.notEqual(verdict, "killed", `real signal-cli daemon ${d.pid} died while its HQ (${d.ppid}) stayed up`);
    t.diagnostic(`real signal-cli daemon ${d.pid}: ${verdict}`);
  }
});
