// Runs first (--test-concurrency=1, files in name order): records the real system's state for zz-guard-end.test.ts.
import { test } from "node:test";
import { guard } from "./helpers.ts";

test("guard: record the real signal-cli daemon and outpost id file", (t) => {
  const b = guard.record();
  t.diagnostic(`real signal-cli daemons: ${b.daemons.map((d) => d.pid).join(", ") || "none running"}`);
});
