// Builds cases.jsonl: hand labels (below) applied to real Headquarters data read from data/hq.json (read-only),
// plus a few synthetic cases where the real data is thin. Run: node scripts/laya-eval.mjs build-cases
//
// Labelling conventions
//  intent  : fleet_status (outposts / tasks / HQ health) | speed_change | voice_change | brain_switch | stop_speech (stop
//            talking now) | other. Anything that only makes sense with conversation context ("Stop those") is other.
//            An utterance that sets voice and speed together is labelled voice_change (note: "mixed").
//  triage  : route = speak_now (the operator asked for this and is waiting, or something went wrong and needs attention)
//            | inbox_only (background or self-initiated routine work, nothing new to do) | needs_decision (the result
//            asks the operator to choose, approve or allow something). needs_operator_action = true when the result says
//            the work wasn't verified/run, something was blocked or refused, the task failed, or the operator must
//            restart, sign in, set something or decide.
//  linking : a new task paired with an earlier candidate. Ground truth = the task's real parentIds (several were fixed by
//            the operator by hand). kind = retry (parent failed/cancelled) | follow_up (parent done) | none.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

/** Strip anything secret-looking: OAuth/sign-in URLs, long hex/base64 runs, API keys. */
export function redact(s) {
  return String(s ?? "")
    .replace(/https?:\/\/\S*(?:oauth|authorize|login\.tailscale|[?&](?:code|state|token|key)=)\S*/gi, "<url redacted>")
    .replace(/\bsk-[\w-]{10,}/g, "<key redacted>")
    .replace(/\b[a-f0-9]{24,}\b/gi, "<hex redacted>")
    .replace(/\b[A-Za-z0-9_\-]{40,}\b/g, (m) => (/^[a-z]+(?:-[a-z0-9]+)+$/i.test(m) ? m : "<secret redacted>"));
}

export function buildCases() {
  const d = JSON.parse(readFileSync(path.join(root, "data/hq.json"), "utf8"));
  const tasks = new Map(d.tasks.map((t) => [t.id, t]));
  const resultOf = (t) => [...(t.events ?? [])].reverse().find((e) => e.type === "result")?.payload ?? t.result ?? "";
  const cases = [];

  // ───────────── intent ─────────────
  const userLines = d.channels.flatMap((c) => c.transcript.filter((m) => m.role === "user").map((m) => m.text.trim()));
  const intentReal = {
    "hello": "other",
    "Which outposts are online right now, and what harnesses does each have?": "fleet_status",
    "what can you do?": "other",
    "what does GARTH stand for?": "other",
    "what is the status of HQ?": "fleet_status",
    "Give me a quick status of the fleet in two sentences.": "fleet_status",
    "Are you able to make modifications to the entire Headquarters project itself?": "other",
    "hello GARTH": "other",
    "can you browse the web?": "other",
    "whats the current stock price ov NVIDIA": "other",
    "Go back to the American Michael voice at your normal speed of 1.05, please.": ["voice_change", "mixed: voice and speed"],
    "Can you set it to Fable at speed 1?": ["voice_change", "mixed: voice (bm_fable) and speed"],
    "Slightly faster": "speed_change",
    "How are you?": "other",
    "Morning. How is everything looking?": "fleet_status",
    "Is anything running right now that I should know about?": "fleet_status",
    "Quick check after a repair: what was the very first thing I asked you about in this channel?": "other",
    "Switch to Codex gpt 6.1 sol": "brain_switch",
    "Switch to Claude Opus 5.5": "brain_switch",
    "What Antigravity models do you have available?": "other",
    "Now thats ok, set yourself to Gemini 3.8 Flash": "brain_switch",
    "who made you?": "other",
    "switch to Opus 5.5 in Claude": "brain_switch",
    "status?": "fleet_status",
    "start a research task on this machine to research world models": "other",
    "Change the outpost to allow web tools, then you restart Headquarters and I re-run the task": "other",
    "give me a summary of the world model findings": "other",
    "Whats my battery life at?": "other",
    "Do a bit more research on the world model results. Expand more on Dreamer models": "other",
    "Can you go back and connect that new research task to the old research task?": "other",
    "HQ was restarted which killed the old task": "other",
    "Also connect it back to the original WM research task": "other",
    "Can you find the DGX Spark on this network?": "other",
    "Yes, do so": "other",
    "Can you install Claude Code to it, and give me the link it generates to sign in?": "other",
    "Update the link and also start an agent on the spark to audit the spark's installed local models": "other",
    "what other devices do you see on this network?": "other",
    "Can you also set up Tailscale on the Spark so we can connect to it even when off the LAN?": "other",
    "Its logged in now": "other",
    "Done": "other",
    "Do you have the ability to add MCPs or Skills?": "other",
    "Do you have the ability to make UI elements?": "other",
    "Give me a system UI overview of my Mac": "other",
    "Find what's using the most disk space on my Mac": "other",
    "Clear safe caches and prune docker": "other",
    "Stop those": ["other", "needs context: refers to running tasks, not speech"],
    "Testing": "other",
    "What device am I messaging you from now? If you know": "other",
    "Can you research if it's possible to add a Hermes brain which would connect to a Hermes agent on the DGX Spark and use a locally running model there?": "other",
    "Show me the current device status": "fleet_status",
    "Tell me the current device status.": "fleet_status",
    "How are you doing?": "other",
    "What's the current weather in Springfield, California?": "other",
    "It's too close, it should be the same zoom as clicking the GARTH button does": "other",
    "Perfect, thanks GARTH!": "other",
    "Approve all five round 1 improvements": "other",
    "Change so that new task is only linked to the research one that just ran, not to GARTH": "other",
    "Where do I find the token?": "other",
    "Hq restarted and broke the other persistence implementation task": "other",
    "Approve 1, 2 and 4. 5 is already fixed with Tailscale": "other",
    "Would there be some things you do that it would be useful to have a system-1 model like Jev do instead?": "other",
    "Ok its restarted": "other",
    "On mobile, the lines connecting tasks in the graphs do not connect. Can you fix that?": "other",
    "Run the full round 3 proposal review first": "other",
    "Approve round 3 proposals 1 and 4": "other",
    "What model are you running?": "other",
    "Set your model to Sol 6.1 in Codex": "brain_switch",
    "Put a panel on screen showing my recent tasks grouped by status, with a chart. Keep your spoken reply to one sentence.": ["other", "a show_ui request, not a spoken status"],
  };
  const seen = new Set();
  let n = 0;
  for (const [text, lab] of Object.entries(intentReal)) {
    if (!userLines.includes(text)) throw new Error(`intent case not found in hq.json transcripts: ${text}`);
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const [label, note] = Array.isArray(lab) ? lab : [lab];
    cases.push({ id: `intent-r${++n}`, family: "intent", source: "real", input: { utterance: redact(text) }, label, ...(note && { note }) });
  }
  const intentSynthetic = [
    ["talk a little faster", "speed_change"], ["slow down a bit", "speed_change"], ["can you speak slower please", "speed_change"],
    ["speed it up to 1.2", "speed_change"], ["you're talking too fast", "speed_change"], ["a touch quicker", "speed_change"],
    ["switch to a British voice", "voice_change"], ["use the Heart voice", "voice_change"], ["change your voice to Emma", "voice_change"],
    ["can you sound like a woman", "voice_change"], ["go back to the Michael voice", "voice_change"], ["try the Fenrir voice", "voice_change"],
    ["stop talking", "stop_speech"], ["okay, quiet", "stop_speech"], ["shh", "stop_speech"], ["stop", "stop_speech"],
    ["that's enough, you can stop speaking", "stop_speech"], ["hold on, be quiet for a sec", "stop_speech"], ["mute yourself", "stop_speech"],
    ["use Codex here", "brain_switch"], ["go back to Claude Code", "brain_switch"], ["switch this channel to Cursor composer", "brain_switch"],
    ["is the Spark online?", "fleet_status"], ["what's running right now?", "fleet_status"], ["any tasks failing?", "fleet_status"], ["how's the fleet", "fleet_status"],
    ["stop the audit task", "other"], ["cancel all running tasks", "other"], ["what voices do you have?", "other"],
    ["what speed are you set to?", "other"], ["research faster inference on the Spark", "other"],
  ];
  intentSynthetic.forEach(([utterance, label], i) => cases.push({ id: `intent-s${i + 1}`, family: "intent", source: "synthetic", input: { utterance }, label }));

  // ───────────── triage ─────────────
  // the exact text G.A.R.T.H. receives (apps/hq/src/garth.ts, task.finished)
  const eventText = (t) => `Task ${t.id} "${t.title}" finished with status ${t.status}. ${t.status === "done" ? "Result:\n" + resultOf(t).slice(0, 4000) : "Error: " + t.error}`;
  const triageReal = {
    t_3s0b3uk58fnw: ["speak_now", true, "failed (killed by an HQ restart)"],
    t_bkcyscg0ctfb: ["speak_now", false, "requested research done"],
    t_holxpmoeadmg: ["speak_now", true, "failed: HQ restarted"],
    t_i403h951jteh: ["speak_now", false, "requested deep dive done"],
    t_1hub9mpxyb5l: ["needs_decision", true, "cleanup proposal; some checks needed approval"],
    t_aqj3fgfx6fji: ["needs_decision", true, "couldn't write report: asks operator to allow the path"],
    t_ceub8webyu62: ["needs_decision", true, "proposals to approve"],
    t_6l10vspw25g2: ["speak_now", true, "nothing run; set a real token before it goes live"],
    t_woi6v3x784i3: ["speak_now", true, "typecheck not run"],
    t_jbljlpn5iqoy: ["speak_now", true, "nothing compiled or run"],
    t_5bre305opz0r: ["speak_now", true, "typecheck blocked, not verified"],
    t_223sbrt4u6tu: ["speak_now", true, "nothing compiled or run"],
    t_jjxo2y6k2f5s: ["needs_decision", true, "proposals to approve"],
    t_jxonxhxbferk: ["speak_now", true, "not typechecked or run"],
    t_o83ec960ip9a: ["inbox_only", false, "G.A.R.T.H.'s own permission check; the block was expected"],
    t_g6pxj4bfjg31: ["speak_now", true, "operator must restart pnpm dev; node never run"],
    t_eem13eku8leo: ["speak_now", true, "live check blocked; known gap"],
    t_0igm9giless9: ["needs_decision", true, "proposals to approve"],
  };
  for (const [id, [route, action, note]] of Object.entries(triageReal)) {
    const t = tasks.get(id);
    if (!t) throw new Error(`task ${id} missing`);
    cases.push({ id: `triage-${id}`, family: "triage", source: "real", input: { event: redact(eventText(t)) }, label: { route, needs_operator_action: action }, note });
  }
  // notifications G.A.R.T.H. raised, phrased as events
  const notes = d.notifications;
  const noteCase = (match, route, action, note) => {
    const x = notes.find((y) => y.title.startsWith(match));
    if (!x) throw new Error(`notification ${match} missing`);
    cases.push({ id: `triage-n-${x.id}`, family: "triage", source: "real", input: { event: redact(`Notification (${x.level}): ${x.title}. ${x.body}`) }, label: { route, needs_operator_action: action }, note });
  };
  noteCase("The world models research task can't get online", "needs_decision", true, "asks how to proceed");
  noteCase("Sign in to Claude Code on DGX Spark", "speak_now", true, "operator must sign in");
  noteCase("Sign the DGX Spark into Tailscale", "speak_now", true, "operator must sign in");
  noteCase("Hermes brain: feasible", "inbox_only", false, "summary notification of an already-reported result");

  const ev = (id, title, status, body) => `Task ${id} "${title}" finished with status ${status}. ${status === "done" ? "Result:\n" + body : "Error: " + body}`;
  const triageSynthetic = [
    [ev("t_s1", "Index repository", "done", "Indexed 1,204 files in 38 s. No errors."), "inbox_only", false],
    [ev("t_s2", "Warm the TTS model cache", "done", "Kokoro model loaded and cached; first sentence now renders in 180 ms."), "inbox_only", false],
    [ev("t_s3", "Nightly disk check on the Spark", "done", "Disk 34% used (2.4 TB free). Nothing unusual."), "inbox_only", false],
    [ev("t_s4", "git fetch on the Spark", "done", "Already up to date with origin/main."), "inbox_only", false],
    [ev("t_s5", "Check Spark GPU temperature", "done", "GPU at 41 °C, 12% utilisation. Normal."), "inbox_only", false],
    [ev("t_s6", "Prune Docker build cache", "done", "Ran `docker builder prune -f`; freed 3.2 GB. All commands ran; nothing was blocked."), "inbox_only", false],
    [ev("t_s7", "Fleet health check", "done", "Both outposts online, on the same code as HQ, no failed tasks in the last 24 h."), "inbox_only", false],
    [ev("t_s8", "Fix task lines on mobile", "done", "Fixed: edges now anchor to the node centre on touch layouts. `pnpm -r typecheck` passes and I checked it in a 390 px viewport screenshot; lines connect. Nothing staged."), "speak_now", false],
    [ev("t_s9", "Research local speech models", "done", "Wrote ~/Documents/research/stt-models.md. Parakeet TDT 0.6B v2 remains the best English option on Apple Silicon; Whisper large-v3-turbo is the multilingual fallback."), "speak_now", false],
    [ev("t_s10", "Add schedule list to the UI", "done", "Added a schedules panel. `pnpm -r typecheck` and `pnpm test` pass, and I verified it renders with two schedules in the dev UI."), "speak_now", false],
    [ev("t_s11", "Benchmark vLLM on the Spark", "failed", "outpost did not reconnect after HQ restarted"), "speak_now", true],
    [ev("t_s12", "Summarise inbox", "failed", "agent lost while HQ was down"), "speak_now", true],
    [ev("t_s13", "Add a pnpm test script", "done", "Wrote the tests but couldn't install tsx.\nBlocked: Bash pnpm install"), "speak_now", true],
    [ev("t_s14", "Nightly backup", "done", "Backup written. Warning: the backup disk is 97% full; the next backup will fail unless space is freed."), "speak_now", true],
    [ev("t_s15", "Fix the login redirect loop", "done", "Two ways to fix it: (A) drop the cookie's Secure flag on plain HTTP, or (B) serve HQ over HTTPS with tailscale serve. Which do you prefer? I haven't changed anything yet."), "needs_decision", true],
    [ev("t_s16", "Find large files on the Mac", "done", "Found 41 GB that looks safe to delete (old Xcode simulators and caches). Want me to delete it? Nothing removed yet."), "needs_decision", true],
    [ev("t_s17", "Rebase the voice branch", "done", "The rebase stopped on a conflict in apps/web/src/store.ts: keep main's version or the branch's? I left the rebase paused."), "needs_decision", true],
    [ev("t_s18", "Update the Spark outpost", "done", "Updated 6 files, installRan false, matchesHq true. The outpost restarted on the new code and reconnected."), "inbox_only", false],
  ];
  triageSynthetic.forEach(([event, route, action], i) => cases.push({ id: `triage-s${i + 1}`, family: "triage", source: "synthetic", input: { event }, label: { route, needs_operator_action: action } }));

  // ───────────── linking ─────────────
  const brief = (t, withResult) => ({
    title: redact(t.title),
    instruction: redact(t.instruction).slice(0, 700),
    status: t.status,
    createdAt: new Date(t.createdAt).toISOString(),
    ...(withResult && { result: redact(t.status === "done" ? resultOf(t) : `Error: ${t.error}`).slice(0, 500) }),
  });
  const positives = [];
  for (const t of d.tasks) for (const p of t.parentIds ?? []) positives.push([t.id, p]);
  const negatives = [
    ["t_1hub9mpxyb5l", "t_i403h951jteh"], ["t_1hub9mpxyb5l", "t_bkcyscg0ctfb"], ["t_aqj3fgfx6fji", "t_1hub9mpxyb5l"],
    ["t_aqj3fgfx6fji", "t_i403h951jteh"], ["t_woi6v3x784i3", "t_6l10vspw25g2"], ["t_jbljlpn5iqoy", "t_woi6v3x784i3"],
    ["t_5bre305opz0r", "t_jbljlpn5iqoy"], ["t_223sbrt4u6tu", "t_5bre305opz0r"], ["t_g6pxj4bfjg31", "t_jxonxhxbferk"],
    ["t_eem13eku8leo", "t_g6pxj4bfjg31"], ["t_0igm9giless9", "t_eem13eku8leo"], ["t_37dgaeu2ncm5", "t_qsfydax6n52a"],
    ["t_jjxo2y6k2f5s", "t_223sbrt4u6tu"], ["t_0igm9giless9", "t_ceub8webyu62"], ["t_ceub8webyu62", "t_1hub9mpxyb5l"],
    ["t_holxpmoeadmg", "t_3s0b3uk58fnw"], ["t_6l10vspw25g2", "t_aqj3fgfx6fji"], ["t_qsfydax6n52a", "t_jjxo2y6k2f5s"],
  ];
  const manual = { "t_i403h951jteh>t_bkcyscg0ctfb": "operator linked by hand", "t_i403h951jteh>t_holxpmoeadmg": "operator linked by hand", "t_ceub8webyu62>t_aqj3fgfx6fji": "operator relinked by hand" };
  const pair = (childId, parentId, linked) => {
    const c = tasks.get(childId), p = tasks.get(parentId);
    if (!c || !p) throw new Error(`pair ${childId}/${parentId} missing`);
    if (!(p.createdAt < c.createdAt)) throw new Error(`candidate ${parentId} is not older than ${childId}`);
    const kind = !linked ? "none" : p.status === "failed" || p.status === "cancelled" ? "retry" : "follow_up";
    const note = manual[`${childId}>${parentId}`];
    cases.push({
      id: `link-${childId}-${parentId}`, family: "linking", source: "real",
      input: { new_task: brief(c, false), candidate: brief(p, true), minutes_apart: Math.round((c.createdAt - p.createdAt) / 60000) },
      label: { kind, linked },
      // raw fields for the heuristic baseline (not sent to Laya)
      baseline: { child: { title: redact(c.title), instruction: redact(c.instruction), topic: c.topic, createdAt: c.createdAt }, parent: { title: redact(p.title), instruction: redact(p.instruction), topic: p.topic, status: p.status, result: redact(resultOf(p)), createdAt: p.createdAt, updatedAt: p.updatedAt } },
      ...(note && { note }),
    });
  };
  for (const [c, p] of positives) pair(c, p, true);
  for (const [c, p] of negatives) pair(c, p, false);
  const synthLink = [
    [{ title: "Benchmark vLLM on the Spark", instruction: "Benchmark the vLLM server on the DGX Spark (127.0.0.1:8103): tokens/s at batch 1, 4 and 16. A previous attempt failed when HQ restarted; start over." },
      { title: "Benchmark vLLM on the Spark", instruction: "Benchmark the vLLM server on the DGX Spark (127.0.0.1:8103): tokens/s at batch 1, 4 and 16.", status: "failed", result: "Error: outpost did not reconnect after HQ restarted" }, 12, "retry"],
    [{ title: "Clean up the Spark's duplicate models", instruction: "Using ~/model-audit-2026-10-31.md from the earlier audit, delete the half-finished Qwen3.6-27B-FP8 hub download and the empty failed download. Nothing else." },
      { title: "Audit local models on DGX Spark", instruction: "Audit every locally installed AI model on this machine and write a report. Read-only.", status: "done", result: "15 model sets, about 354 GB ... Report: /home/devartech/model-audit-2026-10-31.md" }, 90, "follow_up"],
    [{ title: "Check the weather in Springfield", instruction: "Look up the current weather in Springfield, California and summarise it in one sentence." },
      { title: "Audit local models on DGX Spark", instruction: "Audit every locally installed AI model on this machine and write a report. Read-only.", status: "done", result: "15 model sets, about 354 GB ..." }, 30, "none"],
    [{ title: "Research world models", instruction: "Research \"world models\" in AI and write up what you find, with a section on robotics." },
      { title: "Index repository", instruction: "Index the headquarters repository and list its packages.", status: "failed", result: "Error: claude exited 1" }, 20, "none"],
  ];
  synthLink.forEach(([c, p, minutes, kind], i) => {
    const at = Date.parse("2026-10-31T12:00:00Z");
    cases.push({
      id: `link-s${i + 1}`, family: "linking", source: "synthetic",
      input: { new_task: { ...c, status: "queued" }, candidate: p, minutes_apart: minutes },
      label: { kind, linked: kind !== "none" },
      baseline: { child: { ...c, createdAt: at + minutes * 60000 }, parent: { ...p, result: p.result, createdAt: at, updatedAt: at + 60000 } },
    });
  });
  return cases;
}

export function writeCases(file = path.join(here, "cases.jsonl")) {
  const cases = buildCases();
  const out = cases.map((c) => JSON.stringify(c)).join("\n") + "\n";
  // refuse to write anything that still looks secret: a value from .env, a sign-in URL, a long opaque string
  let envSecrets = [];
  try {
    envSecrets = readFileSync(path.join(root, ".env"), "utf8").split("\n")
      .map((l) => l.match(/^\s*([\w.]*(?:TOKEN|KEY|SECRET|PASSWORD)[\w.]*)\s*=\s*["']?([^"'\s#]+)/i))
      .filter((m) => m && m[2].length >= 8).map((m) => ({ key: m[1], value: m[2] }));
  } catch { /* no .env */ }
  const hyphenated = /^[a-z]+(?:-[a-z0-9]+)+$/i; // long kebab-case words are prose, not secrets
  const leaks = [
    ...envSecrets.filter((e) => out.includes(e.value)).map((e) => `the value of ${e.key}`),
    ...(out.match(/oauth|login\.tailscale\.com\/a\/|\b[A-Za-z0-9_\-]{40,}\b/gi) ?? []).filter((m) => !hyphenated.test(m)).map((m) => `pattern ${m.slice(0, 6)}…`),
  ];
  if (leaks.length) throw new Error(`refusing to write cases.jsonl, possible secrets: ${leaks.join(", ")}`);
  writeFileSync(file, out);
  const count = {};
  for (const c of cases) (count[c.family] ??= { real: 0, synthetic: 0 })[c.source]++;
  return count;
}
