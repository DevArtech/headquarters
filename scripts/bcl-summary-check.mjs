#!/usr/bin/env node
// Checks bcl's Haiku summariser after an HQ restart, printing three facts and no secrets:
//   1. bcl's health says summariser true
//   2. a direct POST to HQ's loopback summary service gets a plausible summary from Haiku (and how long it took)
//   3. data/bcl/requests.jsonl has real folds (fold.new > 0) in its recent lines
// Usage: node scripts/bcl-summary-check.mjs [--no-call]   (HQ_DATA_DIR and HQ_BCL_PORT are honoured)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const data = process.env.HQ_DATA_DIR || path.join(root, "data");
const port = process.env.HQ_BCL_PORT || 8790;
let bad = 0;
const say = (ok, line) => {
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "FAIL"} ${line}`);
};

// 1. health
try {
  const h = await (await fetch(`http://127.0.0.1:${port}/__bcl/health`, { signal: AbortSignal.timeout(3000) })).json();
  say(h.summariser === true, `bcl health: summariser=${h.summariser} fold=${h.fold} elide=${h.elide}`);
} catch (e) {
  say(false, `bcl health unreachable: ${e.message}`);
}

// 2. a direct call to the service (its address and key are in a 0600 file HQ writes at each start; never printed)
if (process.argv.includes("--no-call")) {
  console.log("skip direct summary call (--no-call)");
} else {
  try {
    const t = JSON.parse(fs.readFileSync(path.join(data, "bcl", "summary-service.json"), "utf8"));
    const started = Date.now();
    const r = await fetch(t.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${t.key}` },
      body: JSON.stringify({
        model: t.model,
        messages: [
          { role: "system", content: "You compress an exchange into notes. Use headings Decisions; Facts. Terse, at most 80 words." },
          {
            role: "user",
            content:
              "User: Open the gate for the delivery at 3 pm, and remind me to call the plumber (Alvarez Plumbing, 555-0142) on Friday.\nAssistant: Done: the gate will open at 15:00 (task t_demo1). Reminder set for Friday 09:00 to call Alvarez Plumbing, 555-0142.",
          },
        ],
      }),
      signal: AbortSignal.timeout(90_000),
    });
    const j = await r.json().catch(() => ({}));
    const text = j?.choices?.[0]?.message?.content;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const plausible = typeof text === "string" && text.length > 30 && /555-0142|Alvarez/i.test(text);
    say(r.ok && plausible, `summary call: HTTP ${r.status}, ${secs} s, model ${t.model}, ${text ? text.length : 0} chars${r.ok ? "" : `, error: ${j?.error ?? "?"}`}`);
    if (text) console.log(text.split("\n").slice(0, 8).map((l) => `     | ${l.slice(0, 160)}`).join("\n"));
  } catch (e) {
    say(false, `summary call failed: ${e.message} (is HQ up, and has it restarted since the change?)`);
  }
}

// 3. folds in the request log
try {
  const file = path.join(data, "bcl", "requests.jsonl");
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, "r");
  const len = Math.min(size, 4 * 1024 * 1024);
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, size - len);
  fs.closeSync(fd);
  const lines = buf.toString("utf8").split("\n").slice(size > len ? 1 : 0).filter(Boolean);
  let reqs = 0, folded = 0, newest = null, failed = 0, held = 0;
  for (const l of lines) {
    let j;
    try { j = JSON.parse(l); } catch { continue; }
    const f = j.fold;
    if (!f) continue;
    reqs++;
    if (f.new > 0) { folded++; newest = j.ts ?? j.time ?? newest; }
    if (f.error === "summary_failed") failed++;
    if (f.held) held++;
  }
  say(folded > 0, `requests.jsonl (last ${lines.length} lines): ${reqs} with fold info, ${folded} with fold.new > 0${newest ? ` (latest ${newest})` : ""}, ${failed} summary_failed, ${held} held`);
  if (folded === 0) console.log("     (folds need a long conversation past the soft limit and a few minutes of summaries; look again after some use)");
} catch (e) {
  say(false, `requests.jsonl unreadable: ${e.message}`);
}
process.exit(bad ? 1 : 0);
