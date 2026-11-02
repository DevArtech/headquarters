#!/usr/bin/env node
// Laya evaluation: how good is Laya (the fast typed-decision model on the DGX Spark) at the quick decisions
// G.A.R.T.H. would hand it, and at what confidence can its answers be trusted?
//
//   node scripts/laya-eval.mjs                 run every family and variant, write report.md + laya-thresholds.json
//   node scripts/laya-eval.mjs build-cases     rebuild cases.jsonl from data/hq.json (read-only) + hand labels
//   options: --families intent,triage,linking  --variants A,B  --concurrency 4
//
// Needs LAYA_URL and LAYA_TOKEN in the repo's .env (loaded here; never printed). Plain Node 22, no dependencies.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};

if (args[0] === "build-cases") {
  const { writeCases } = await import("./build-cases.mjs");
  console.log("wrote scripts/laya-eval/cases.jsonl", writeCases());
  process.exit(0);
}

try { process.loadEnvFile(path.join(root, ".env")); } catch { /* fall back to the environment */ }
const LAYA_URL = (process.env.LAYA_URL ?? "").replace(/\/$/, "");
const LAYA_TOKEN = process.env.LAYA_TOKEN ?? "";
if (!LAYA_URL || !LAYA_TOKEN) {
  console.error("LAYA_URL and LAYA_TOKEN must be set in .env");
  process.exit(1);
}
const scrub = (s) => String(s).split(LAYA_TOKEN).join("<token>");

// ───────────────────────── Laya client ─────────────────────────

const TIMEOUT_MS = 10_000, ATTEMPTS = 3;
async function predict(body) {
  let lastErr;
  for (let i = 0; i < ATTEMPTS; i++) {
    const t0 = performance.now();
    try {
      const r = await fetch(`${LAYA_URL}/predict`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${LAYA_TOKEN}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await r.text();
      const wall = performance.now() - t0;
      if (r.ok) return { json: JSON.parse(text), wall, attempts: i + 1 };
      lastErr = new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
      if (r.status < 500 && r.status !== 429) break; // a bad request won't get better
    } catch (e) {
      lastErr = e;
    }
    await new Promise((res) => setTimeout(res, 300 * 2 ** i));
  }
  throw new Error(scrub(lastErr?.message ?? lastErr));
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

// ───────────────────────── question designs ─────────────────────────
// Each family has up to three variants (phrasings / criteria wordings / model). Every variant asks the same
// questions; the best on the tuning split is chosen and its numbers are reported on the held-out split.

const INTENT_LABELS = ["fleet_status", "speed_change", "voice_change", "brain_switch", "stop_speech", "other"];
const ROUTES = ["speak_now", "inbox_only", "needs_decision"];
const RELATIONS = ["retry", "follow_up", "none"];

const intentA = {
  intent: {
    type: "choice",
    instructions: "Classify the operator's spoken command to the voice assistant.",
    criteria: {
      fleet_status: "asks for the status of the fleet, devices or tasks",
      speed_change: "change how fast the assistant speaks",
      voice_change: "change the assistant's voice",
      brain_switch: "switch the assistant's AI model or brain",
      stop_speech: "stop talking",
      other: "anything else",
    },
  },
};
const intentB = {
  intent: {
    type: "choice",
    instructions:
      "The operator said this to G.A.R.T.H., a voice assistant that runs a fleet of computers (outposts) and agent tasks. " +
      "Pick the one command it is. Choose other for questions, requests for work, greetings, and anything that only makes sense " +
      "with earlier conversation (e.g. 'stop those', 'yes, do so').",
    criteria: {
      fleet_status: "wants a status report on outposts, devices, running tasks or HQ health, e.g. 'status?', 'what's running?'",
      speed_change: "tells the assistant to speak faster or slower, e.g. 'slow down', 'a bit faster'",
      voice_change: "tells the assistant to use a different speaking voice, e.g. 'use a British voice', 'switch to Emma'",
      brain_switch: "tells the assistant to switch its own AI model or harness, e.g. 'switch to Codex', 'use Opus 5.5'",
      stop_speech: "tells the assistant to stop speaking right now, e.g. 'stop talking', 'quiet', 'shh'",
      other: "anything else: questions, task requests, approvals, greetings, settings questions, context-dependent replies",
    },
  },
};

const triageA = {
  route: {
    type: "choice",
    instructions: "A background task finished. Decide how to tell the operator.",
    criteria: {
      speak_now: "tell the operator right away",
      inbox_only: "routine; leave it in the inbox",
      needs_decision: "the operator has to make a decision",
    },
  },
  action: { type: "noul", instructions: "Does the operator need to do something about this?" },
};
const triageB = {
  route: {
    type: "choice",
    instructions:
      "A task finished and this is its report. Decide how the voice assistant should deliver it to the operator. " +
      "Work the operator asked for, failures, and reports saying something was blocked, not run or not verified are speak_now. " +
      "Reports that ask the operator to choose, approve or allow something are needs_decision. " +
      "Routine background checks that went fine are inbox_only.",
    criteria: {
      speak_now: "say it now: requested work is ready, or something failed, was blocked or wasn't verified",
      inbox_only: "routine background work that went fine; nothing for the operator to do",
      needs_decision: "the report asks the operator to choose between options, approve proposals or allow something",
    },
  },
  action: {
    type: "noul",
    instructions:
      "Does the operator need to act? Yes if the task failed, if anything was blocked, refused or needed approval, if the work " +
      "wasn't compiled, run or verified, or if the operator must restart, sign in, set something up, approve or choose. " +
      "No if it finished cleanly and was verified.",
  },
};

const linkA = {
  relation: {
    type: "choice",
    instructions: "How does the new task relate to the earlier candidate task?",
    criteria: {
      retry: "the new task re-attempts the candidate after it failed",
      follow_up: "the new task builds on the candidate's results",
      none: "they are unrelated",
    },
  },
  linked: { type: "noul", instructions: "Is the new task a retry or follow-up of the candidate task?" },
};
const linkB = {
  relation: {
    type: "choice",
    instructions:
      "Decide whether the earlier candidate task is a parent of the new task. A parent is the task the new one exists because of: " +
      "it retries the candidate's failed work, or it uses the candidate's output (its report, its proposals, its findings). " +
      "Sharing a project or topic is not enough; two tasks started from the same proposal list are siblings, not parent and child.",
    criteria: {
      retry: "the candidate failed or was interrupted and the new task redoes the same work",
      follow_up: "the new task acts on or goes deeper into the candidate's result, e.g. implements a proposal it made or expands its report",
      none: "no direct dependency: unrelated, a sibling, or only similar in topic",
    },
  },
  linked: {
    type: "noul",
    instructions: "Is the candidate a direct parent of the new task (the new task retries it or builds on its result)? Siblings and same-topic tasks are not parents.",
  },
};

// Laya's state budget is small: long task reports were silently truncated in round 1 (usage.truncated), so the
// triage and linking states are trimmed to the parts that carry the decision (a report's opening, a task's title).
const head = (s, n) => (s && s.length > n ? s.slice(0, n) + "…" : s);
const triageShort = (c) => ({ event: head(c.input.event, 600) });
const linkShort = (c) => ({
  new_task: { title: c.input.new_task.title, instruction: head(c.input.new_task.instruction, 300) },
  candidate: { title: c.input.candidate.title, status: c.input.candidate.status, instruction: head(c.input.candidate.instruction, 160), result: head(c.input.candidate.result, 240) },
  minutes_apart: c.input.minutes_apart,
});

// Iteration history (each round re-ran every variant listed; see report.md):
//  1. A terse / B detailed criteria / C = B on the english model, full state. Detailed criteria scored lower on
//     every family; triage and linking states were truncated by Laya.
//  2. Trimmed states; the english-model variant (identical to auto routing for long English text) replaced by
//     the typed-decisions model, which won intent and triage. The detailed phrasings (B) still lost on auto.
//  3. (final) B moved onto the typed-decisions model too, to see whether that model uses richer criteria.
const ITERATIONS = [
  "1. A terse / B detailed criteria / C = B on the `english` model, full state. Tuning accuracy: intent A 60.6% B 54.5% C 56.1%; triage route/action A 33/67% B 23/47%; linking relation/linked A 56/67% B 44/59%. Laya truncated 14/40 triage and 34/39 linking states, and concurrency 4 queued requests on the Spark (server p50 ~380 ms).",
  "2. States trimmed (report to 600 chars, tasks to title + heads), calls one at a time, C = terse on the `typed-decisions` model. Tuning: intent A 60.6% B 54.5% C 72.7%; triage route/action A 23/53% B 23/30% C 37/47%; linking A 52/63% B 41/56% C 56/56%. No truncation; p50 60–95 ms.",
  "3. (final, below) B = the detailed phrasing on `typed-decisions`. No further tuning after this round.",
];
const VARIANTS = {
  intent: [
    { name: "A", desc: "terse labels", questions: intentA },
    { name: "B", desc: "context + examples, typed-decisions model", questions: intentB, model: "typed-decisions" },
    { name: "C", desc: "terse labels, typed-decisions model", questions: intentA, model: "typed-decisions" },
  ],
  triage: [
    { name: "A", desc: "terse, report trimmed to 600 chars", questions: triageA, state: triageShort },
    { name: "B", desc: "explicit rules (blocked / unverified / failed), trimmed, typed-decisions model", questions: triageB, state: triageShort, model: "typed-decisions" },
    { name: "C", desc: "terse, trimmed, typed-decisions model", questions: triageA, state: triageShort, model: "typed-decisions" },
  ],
  linking: [
    { name: "A", desc: "terse, trimmed state", questions: linkA, state: linkShort },
    { name: "B", desc: "parent definition, siblings excluded, trimmed, typed-decisions model", questions: linkB, state: linkShort, model: "typed-decisions" },
    { name: "C", desc: "terse, trimmed, typed-decisions model", questions: linkA, state: linkShort, model: "typed-decisions" },
  ],
};

/** Per family: the questions scored, with each case's truth and Laya's prediction + confidence. */
const SPEC = {
  intent: [{ q: "intent", classes: INTENT_LABELS, truth: (c) => c.label }],
  triage: [
    { q: "route", classes: ROUTES, truth: (c) => c.label.route },
    { q: "action", classes: ["yes", "no"], truth: (c) => (c.label.needs_operator_action ? "yes" : "no") },
  ],
  linking: [
    { q: "relation", classes: RELATIONS, truth: (c) => c.label.kind },
    { q: "linked", classes: ["yes", "no"], truth: (c) => (c.label.linked ? "yes" : "no") },
  ],
};

function readAnswer(a) {
  if (!a) return { pred: null, conf: 0, conf2: 0 };
  if (a.type === "noul" || typeof a.noul === "number") {
    const p = a.noul;
    return { pred: p >= 0.5 ? "yes" : "no", conf: a.answer_confidence ?? Math.max(p, 1 - p), conf2: a.confidence ?? Math.max(p, 1 - p), p };
  }
  const top = a.probabilities ? Math.max(...Object.values(a.probabilities)) : undefined;
  return { pred: a.choice ?? null, conf: a.answer_confidence ?? top ?? a.confidence ?? 0, conf2: a.confidence ?? top ?? 0 };
}

// ───────────────────────── metrics ─────────────────────────

const quantile = (xs, q) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
};
const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : "n/a");
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : "n/a");
const f3 = (x) => (Number.isFinite(x) ? x.toFixed(3) : "n/a");

/** Wilson score lower bound: how low precision could plausibly be with this few cases. */
function wilsonLow(k, n, z = 1.96) {
  if (!n) return NaN;
  const p = k / n, d = 1 + (z * z) / n;
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
}

function classify(rows, classes) {
  const n = rows.length, correct = rows.filter((r) => r.pred === r.truth).length;
  const confusion = Object.fromEntries(classes.map((t) => [t, Object.fromEntries([...classes, "(none)"].map((p) => [p, 0]))]));
  for (const r of rows) confusion[r.truth][classes.includes(r.pred) ? r.pred : "(none)"]++;
  const perClass = classes.map((c) => {
    const tp = rows.filter((r) => r.pred === c && r.truth === c).length;
    const predN = rows.filter((r) => r.pred === c).length, trueN = rows.filter((r) => r.truth === c).length;
    return { cls: c, support: trueN, predicted: predN, precision: predN ? tp / predN : NaN, recall: trueN ? tp / trueN : NaN };
  });
  return { n, accuracy: n ? correct / n : NaN, confusion, perClass };
}

function calibration(rows, key = "conf", nb = 10) {
  const bins = Array.from({ length: nb }, (_, i) => ({ lo: i / nb, hi: (i + 1) / nb, n: 0, conf: 0, acc: 0 }));
  for (const r of rows) {
    const b = bins[Math.min(nb - 1, Math.floor(r[key] * nb))];
    b.n++, (b.conf += r[key]), (b.acc += r.pred === r.truth ? 1 : 0);
  }
  let ece = 0;
  for (const b of bins) if (b.n) (b.conf /= b.n), (b.acc /= b.n), (ece += (b.n / rows.length) * Math.abs(b.acc - b.conf));
  return { bins: bins.filter((b) => b.n), ece: rows.length ? ece : NaN };
}

const MIN_COVERED = 5;
/**
 * The lowest confidence threshold at which precision (share correct among answers at or above it) is ≥ 95%,
 * with at least MIN_COVERED answers above it. `subset` restricts to answers of one predicted class.
 */
function threshold(rows, subset = () => true, target = 0.95) {
  const pool = rows.filter(subset);
  const cands = [...new Set(pool.map((r) => r.conf))].sort((a, b) => a - b);
  for (const t of cands) {
    const cov = pool.filter((r) => r.conf >= t);
    if (cov.length < MIN_COVERED) break;
    const k = cov.filter((r) => r.pred === r.truth).length;
    if (k / cov.length >= target) return { threshold: t, precision: k / cov.length, covered: cov.length, wilsonLow: wilsonLow(k, cov.length) };
  }
  return null;
}
function applyThreshold(rows, t, subset = () => true) {
  const cov = rows.filter((r) => subset(r) && r.conf >= t);
  const k = cov.filter((r) => r.pred === r.truth).length;
  return { covered: cov.length, share: rows.length ? cov.length / rows.length : NaN, precision: cov.length ? k / cov.length : NaN };
}

// held-out split: a stable hash of the case id, about one in three cases held out
const fnv = (s) => [...s].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0, 2166136261);
const isHeldOut = (c) => fnv(c.id) % 3 === 0;

// ───────────────────────── heuristic baseline for linking ─────────────────────────
// A copy of taskTerms / termSimilarity from packages/protocol/src/index.ts and the retryOf / followUpOf rules
// from apps/hq/src/tasks.ts, applied to one (new task, candidate) pair at a time.

const STOP = new Set(
  ("the and for with from that this into onto over under about after before then than when what which while where who whom why how " +
    "are was were been being have has had having does did doing done will would could should shall may might must can cannot " +
    "you your yours our ours they them their there here its it's not but all any each every some such only own same other more most " +
    "very just also too out off once again further use using make made write find run see get got new now today date "
  ).split(" "),
);
const stem = (w) => (w.length > 5 ? w.replace(/(ing|ed|es|s)$/, "") : w.length > 3 ? w.replace(/s$/, "") : w);
const words = (text) => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)).map(stem);
function taskTerms(t) {
  const m = new Map();
  for (const w of words(t.title)) m.set(w, (m.get(w) ?? 0) + 3);
  for (const w of words(t.instruction.slice(0, 1500))) m.set(w, Math.min(3, (m.get(w) ?? 0) + 1));
  return m;
}
function termSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (const [w, x] of a) (na += x * x), (dot += x * (b.get(w) ?? 0));
  for (const x of b.values()) nb += x * x;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
const paths = (text) => text.match(/(?:~|\/)[\w.@-]+(?:\/[\w.@-]+)+/g) ?? [];
function baselineLink({ child, parent }, useTopic) {
  const terms = taskTerms(child), at = child.createdAt;
  if (parent.status === "failed" || parent.status === "cancelled") {
    const hit = at - parent.updatedAt < 3 * 3600_000 &&
      (parent.title.trim().toLowerCase() === child.title.trim().toLowerCase() || termSimilarity(terms, taskTerms(parent)) >= 0.5);
    return hit ? "retry" : "none";
  }
  if (parent.status !== "done" || parent.updatedAt > at || at - parent.updatedAt > 24 * 3600_000) return "none";
  const result = parent.result ?? "";
  const score =
    Math.max(termSimilarity(terms, taskTerms(parent)), termSimilarity(terms, taskTerms({ title: parent.title, instruction: result }))) +
    (useTopic && child.topic && child.topic.toLowerCase() === parent.topic?.toLowerCase() ? 0.15 : 0) +
    (paths(result).some((p) => child.instruction.includes(p)) ? 0.5 : 0);
  return score > 0.35 ? "follow_up" : "none";
}

// ───────────────────────── run ─────────────────────────

const cases = readFileSync(path.join(here, "cases.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const families = opt("families", "intent,triage,linking").split(",");
const onlyVariants = opt("variants", "")?.split(",").filter(Boolean);
// one call at a time by default: the Spark serves requests in turn, so concurrency inflates latency
const concurrency = Number(opt("concurrency", 1));

// warm the model so the first call's load time doesn't count
await predict({ state: { utterance: "status?" }, questions: intentA }).catch((e) => console.error("warm-up failed:", e.message));

const results = {};
for (const fam of families) {
  const famCases = cases.filter((c) => c.family === fam);
  results[fam] = { cases: famCases, variants: [] };
  for (const v of VARIANTS[fam].filter((x) => !onlyVariants.length || onlyVariants.includes(x.name))) {
    process.stdout.write(`${fam} ${v.name} (${famCases.length} cases)… `);
    const t0 = Date.now();
    const rows = await pool(famCases, concurrency, async (c) => {
      try {
        const res = await predict({ state: v.state ? v.state(c) : c.input, questions: v.questions, ...(v.model && { model: v.model }) });
        const u = res.json.usage ?? {};
        return { id: c.id, ok: true, wall: res.wall, server: res.json.latency_ms, attempts: res.attempts, truncated: !!u.truncated, stateTokens: u.state_tokens, dropped: u.state_tokens_dropped ?? 0, routed: res.json.routing?.model ?? res.json.model, answers: res.json.answers };
      } catch (e) {
        return { id: c.id, ok: false, error: e.message };
      }
    });
    const failed = rows.filter((r) => !r.ok);
    console.log(`${((Date.now() - t0) / 1000).toFixed(1)} s${failed.length ? `, ${failed.length} failed: ${failed[0].error}` : ""}`);
    results[fam].variants.push({ ...v, rows });
  }
}

// score: per variant, per question, on the tuning split, the held-out split and everything
function scoreVariant(fam, v) {
  const byId = new Map(results[fam].cases.map((c) => [c.id, c]));
  const out = { questions: {} };
  for (const s of SPEC[fam]) {
    const all = v.rows.map((r) => {
      const c = byId.get(r.id);
      const a = r.ok ? readAnswer(r.answers?.[s.q]) : { pred: null, conf: 0, conf2: 0 };
      return { id: r.id, truth: s.truth(c), ...a, heldOut: isHeldOut(c), source: c.source };
    });
    out.questions[s.q] = { all, tune: all.filter((r) => !r.heldOut), test: all.filter((r) => r.heldOut) };
  }
  const tuneAcc = SPEC[fam].map((s) => classify(out.questions[s.q].tune, s.classes).accuracy);
  out.tuneScore = tuneAcc.reduce((a, b) => a + b, 0) / tuneAcc.length;
  const ok = v.rows.filter((r) => r.ok);
  out.latency = { wallP50: quantile(ok.map((r) => r.wall), 0.5), wallP95: quantile(ok.map((r) => r.wall), 0.95), serverP50: quantile(ok.map((r) => r.server), 0.5), serverP95: quantile(ok.map((r) => r.server), 0.95) };
  out.failed = v.rows.length - ok.length;
  out.truncated = ok.filter((r) => r.truncated).length;
  out.stateTokensMax = Math.max(0, ...ok.map((r) => r.stateTokens ?? 0));
  out.droppedMax = Math.max(0, ...ok.map((r) => r.dropped ?? 0));
  out.routed = [...new Set(ok.map((r) => r.routed))].join(", ");
  return out;
}

const lines = [];
const P = (...x) => lines.push(x.join(""));
const thresholdsOut = { generated: new Date().toISOString(), laya_url_env: "LAYA_URL", target_precision: 0.95, min_covered: MIN_COVERED, families: {} };
const summary = [];

P("# Laya evaluation report");
P("");
P(`Generated ${new Date().toISOString()} by \`node scripts/laya-eval.mjs\`. Cases: \`scripts/laya-eval/cases.jsonl\` (built from \`data/hq.json\` by \`build-cases.mjs\`).`);
P("");
P("Method: each family is asked with up to three question designs (variants). The variant with the best mean accuracy on the **tuning split** (about two thirds of the cases) is chosen; all headline numbers below are on the **held-out split** (case-id hash mod 3 = 0), which played no part in choosing the variant or the thresholds. Confidence is Laya's `answer_confidence` (probability of the chosen answer; for yes/no questions, max(p, 1-p)). Thresholds are the lowest confidence at which precision on the tuning split is at least 95% with at least 5 answers above it, then checked on the held-out split. Small samples: read every percentage with its n.");
P("");
P("Phrasing iterations (at most three):");
P("");
for (const it of ITERATIONS) P(`- ${it}`);
P("");

for (const fam of families) {
  const R = results[fam];
  const scored = R.variants.map((v) => ({ v, s: scoreVariant(fam, v) }));
  if (!scored.length) continue;
  const best = scored.reduce((a, b) => (b.s.tuneScore > a.s.tuneScore ? b : a));
  const real = R.cases.filter((c) => c.source === "real").length;
  const heldN = R.cases.filter(isHeldOut).length;
  P(`## ${fam}`);
  P("");
  P(`${R.cases.length} cases (${real} real, ${R.cases.length - real} synthetic); ${heldN} held out.`);
  P("");
  P("### Variants (tuning-split accuracy per question; the best is chosen)");
  P("");
  P(`| variant | design | model | ${SPEC[fam].map((s) => `${s.q} tune acc`).join(" | ")} | ${SPEC[fam].map((s) => `${s.q} held-out acc`).join(" | ")} | failed calls | truncated (max state tokens / dropped) |`);
  P(`|---|---|---|${SPEC[fam].map(() => "---|").join("")}${SPEC[fam].map(() => "---|").join("")}---|---|`);
  for (const { v, s } of scored) {
    P(`| ${v.name}${v === best.v ? " ✓" : ""} | ${v.desc} | ${v.model ?? "auto"} (${s.routed}) | ${SPEC[fam].map((q) => pct(classify(s.questions[q.q].tune, q.classes).accuracy)).join(" | ")} | ${SPEC[fam].map((q) => pct(classify(s.questions[q.q].test, q.classes).accuracy)).join(" | ")} | ${s.failed} | ${s.truncated} (${s.stateTokensMax} / ${s.droppedMax}) |`);
  }
  P("");
  const s = best.s;
  P(`### Chosen variant ${best.v.name}: latency`);
  P("");
  P(`Client wall time p50 ${f2(s.latency.wallP50)} ms, p95 ${f2(s.latency.wallP95)} ms; server \`latency_ms\` p50 ${f2(s.latency.serverP50)} ms, p95 ${f2(s.latency.serverP95)} ms (all ${R.cases.length} calls, concurrency ${concurrency}).`);
  P("");
  const famOut = { variant: best.v.name, description: best.v.desc, model: best.v.model ?? null, questions: best.v.questions, thresholds: {} };
  const famSummary = { family: fam, cases: R.cases.length, real, synthetic: R.cases.length - real, heldOut: heldN, latency: s.latency, questions: {} };

  for (const q of SPEC[fam]) {
    const { all, tune, test } = s.questions[q.q];
    const ct = classify(test, q.classes), ca = classify(all, q.classes);
    const calT = calibration(test), calA = calibration(all), calT2 = calibration(test, "conf2");
    P(`### ${fam} / ${q.q}`);
    P("");
    P(`Held-out accuracy **${pct(ct.accuracy)}** (n=${ct.n}); all cases ${pct(ca.accuracy)} (n=${ca.n}); real cases only ${pct(classify(all.filter((r) => r.source === "real"), q.classes).accuracy)}. Held-out ECE **${f3(calT.ece)}** (all cases ${f3(calA.ece)}; using Laya's \`confidence\` field instead: ${f3(calT2.ece)}).`);
    P("");
    P("Per class (held-out):");
    P("");
    P("| class | support | predicted | precision | recall |");
    P("|---|---|---|---|---|");
    for (const c of ct.perClass) P(`| ${c.cls} | ${c.support} | ${c.predicted} | ${pct(c.precision)} | ${pct(c.recall)} |`);
    P("");
    P("Confusion matrix, all cases (rows = truth, columns = Laya):");
    P("");
    const cols = [...q.classes, "(none)"];
    P(`| truth \\ pred | ${cols.join(" | ")} |`);
    P(`|---|${cols.map(() => "---|").join("")}`);
    for (const t of q.classes) P(`| ${t} | ${cols.map((p) => ca.confusion[t][p]).join(" | ")} |`);
    P("");
    P("Reliability bins, all cases:");
    P("");
    P("| confidence | n | mean confidence | accuracy |");
    P("|---|---|---|---|");
    for (const b of calA.bins) P(`| ${b.lo.toFixed(1)}–${b.hi.toFixed(1)} | ${b.n} | ${f2(b.conf)} | ${pct(b.acc)} |`);
    P("");

    // thresholds: overall and per predicted class, chosen on the tuning split, checked on held-out
    const thr = { overall: null, perClass: {} };
    const describe = (label, subset) => {
      const t = threshold(tune, subset);
      if (!t) {
        P(`| ${label} | none reachable | | | |`);
        return { threshold: null, note: "none reachable" };
      }
      const h = applyThreshold(test, t.threshold, subset), a = applyThreshold(all, t.threshold, subset);
      P(`| ${label} | ${f3(t.threshold)} | ${pct(t.precision)} (n=${t.covered}, Wilson low ${pct(t.wilsonLow)}) | ${pct(h.precision)} (n=${h.covered}) | ${pct(h.share)} held-out, ${pct(a.share)} all |`);
      return { threshold: t.threshold, tunePrecision: t.precision, tuneCovered: t.covered, tuneWilsonLow: t.wilsonLow, heldOutPrecision: h.precision, heldOutCovered: h.covered, autoHandleShareHeldOut: h.share, autoHandleShareAll: a.share };
    };
    P("Thresholds for ≥95% precision (auto-handle share = share of all cases answered at or above the threshold):");
    P("");
    P("| answers | threshold | tuning precision | held-out precision | auto-handle share |");
    P("|---|---|---|---|---|");
    thr.overall = describe("any", () => true);
    for (const c of q.classes) thr.perClass[c] = describe(`predicted ${c}`, (r) => r.pred === c);
    if (fam === "intent") thr.commands = describe("predicted command (not other)", (r) => r.pred && r.pred !== "other");
    P("");
    famOut.thresholds[q.q] = thr;
    famSummary.questions[q.q] = { heldOutAccuracy: ct.accuracy, heldOutN: ct.n, allAccuracy: ca.accuracy, heldOutEce: calT.ece, allEce: calA.ece, threshold: thr.overall?.threshold ?? null, autoShareAll: thr.overall?.autoHandleShareAll ?? 0, commands: thr.commands };
  }

  if (fam === "linking") {
    const rel = SPEC.linking[0], lnk = SPEC.linking[1];
    P("### Heuristic baseline (HQ's retryOf / followUpOf rules, pairwise)");
    P("");
    P("The same pairs scored by a copy of `taskTerms`/`termSimilarity` (packages/protocol) and the retry/follow-up rules in `apps/hq/src/tasks.ts`. Pairwise only: HQ also picks the single strongest candidate and skips failed tasks already retried, so this slightly flatters precision loss and recall alike. The topic bonus uses the saved topic, which a child usually inherits from its parent, so the 'with topic' row leaks the answer; 'without topic' is the fair one.");
    P("");
    P("| scorer | split | relation acc | linked acc | linked precision | linked recall |");
    P("|---|---|---|---|---|---|");
    const baseRows = (useTopic, subset) => R.cases.filter(subset).map((c) => {
      const kind = baselineLink(c.baseline, useTopic);
      return { rel: { truth: c.label.kind, pred: kind }, lnk: { truth: c.label.linked ? "yes" : "no", pred: kind === "none" ? "no" : "yes" } };
    });
    const line = (name, splitName, rowsRel, rowsLnk) => {
      const cr = classify(rowsRel, rel.classes), cl = classify(rowsLnk, lnk.classes);
      const yes = cl.perClass.find((x) => x.cls === "yes");
      P(`| ${name} | ${splitName} | ${pct(cr.accuracy)} | ${pct(cl.accuracy)} | ${pct(yes.precision)} | ${pct(yes.recall)} |`);
      return { relationAcc: cr.accuracy, linkedAcc: cl.accuracy, linkedPrecision: yes.precision, linkedRecall: yes.recall };
    };
    const base = {};
    for (const [split, sub] of [["held-out", isHeldOut], ["all", () => true]]) {
      for (const useTopic of [false, true]) {
        const rows = baseRows(useTopic, sub);
        base[`${split}${useTopic ? "+topic" : ""}`] = line(`heuristic ${useTopic ? "with" : "without"} topic`, split, rows.map((r) => r.rel), rows.map((r) => r.lnk));
      }
      const L = s.questions;
      const pick = (qq) => (split === "all" ? L[qq].all : L[qq].test);
      base[`${split}-laya`] = line(`Laya variant ${best.v.name}`, split, pick("relation"), pick("linked"));
    }
    famSummary.baseline = base;
    P("");
  }
  thresholdsOut.families[fam] = famOut;
  summary.push(famSummary);
}

P("## Summary");
P("");
P("| family | cases (real/synth) | question | held-out acc | held-out ECE | threshold (any answer) | auto-handle share | latency p50 / p95 (wall) |");
P("|---|---|---|---|---|---|---|---|");
for (const f of summary)
  for (const [q, x] of Object.entries(f.questions))
    P(`| ${f.family} | ${f.cases} (${f.real}/${f.synthetic}) | ${q} | ${pct(x.heldOutAccuracy)} (n=${x.heldOutN}) | ${f3(x.heldOutEce)} | ${x.threshold == null ? "none reachable" : f3(x.threshold)} | ${pct(x.autoShareAll)} | ${f2(f.latency.wallP50)} / ${f2(f.latency.wallP95)} ms |`);
P("");

writeFileSync(path.join(here, "report.md"), scrub(lines.join("\n")) + "\n");
writeFileSync(path.join(here, "laya-thresholds.json"), scrub(JSON.stringify(thresholdsOut, null, 2)) + "\n");
console.log("\n" + lines.slice(lines.indexOf("## Summary")).join("\n"));
console.log("\nwrote scripts/laya-eval/report.md and scripts/laya-eval/laya-thresholds.json");
