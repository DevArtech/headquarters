// Test only: preloaded into a sandboxed HQ through NODE_OPTIONS by memory.test.ts. Nothing in src/ refers to this file, and
// it does nothing at all unless it is plainly in the test sandbox (a test checks both). Asked by a file, it fills the
// heap to a fraction of the limit and keeps it there, or collects garbage and reports what is really retained.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";

const dataDir = process.env.HQ_DATA_DIR ?? "";
const sandboxed =
  process.env.HQ_NO_DOTENV === "1" &&
  process.env.HQ_PORT !== "4800" &&
  path.resolve(dataDir).startsWith(path.join(os.tmpdir(), "hq-test-")) &&
  process.argv[1]?.endsWith("src/index.ts");

if (sandboxed) {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const kept = [];
  const FORCED_GC_BELOW = 0.7; // of the limit, which is a little above the old generation's own (it includes the young one)
  const limit = v8.getHeapStatistics().heap_size_limit;
  const { HQ_TEST_ALLOC_FILE: allocFile, HQ_TEST_MEASURE_FILE: measureFile } = process.env;

  /** Small objects rather than one big string: it is what makes a heap snapshot take a realistic time. */
  const fillTo = (target) => {
    if (process.memoryUsage().heapUsed >= target * limit) return; // collecting this often near the limit would itself be fatal
    while (process.memoryUsage().heapUsed < target * limit) {
      kept.push(Array.from({ length: 20_000 }, (_, i) => ({ i, s: `${i}` })));
      // Forced collections only well below the limit. Above 80% of the old generation, V8 counts each full collection with
      // the program doing little in between as ineffective, and the fourth in a row aborts the process ("Ineffective
      // mark-compacts near heap limit"). One every 8 chunks on the way to 92% was that, about half the time: HQ died
      // before it could warn, of the test's own collections. HQ itself never forces one (memory.ts only watches them).
      if (kept.length % 8 === 0 && process.memoryUsage().heapUsed < FORCED_GC_BELOW * limit) gc();
    }
    gc(); // what memory.ts reads is the heap after a full collection
  };

  setInterval(() => {
    if (allocFile && fs.existsSync(allocFile)) {
      const { target, every } = JSON.parse(fs.readFileSync(allocFile, "utf8"));
      if (!every) fs.rmSync(allocFile); // one time, unless it should come back on every boot
      fillTo(target);
    }
    if (measureFile && fs.existsSync(`${measureFile}.req`)) {
      fs.rmSync(`${measureFile}.req`);
      gc();
      fs.writeFileSync(`${measureFile}.tmp`, JSON.stringify(process.memoryUsage()));
      fs.renameSync(`${measureFile}.tmp`, measureFile);
    }
  }, 50).unref();
}
