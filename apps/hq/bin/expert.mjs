#!/usr/bin/env node
// The Expert CLI for tasks (docs/experts-plan.md section 3). Plain Node, no dependencies: HQ copies it to every outpost
// that runs a task with an Expert (~/.cache/hq-experts/expert.mjs), next to a file with that task's scoped access.
//
//   node expert.mjs --task <taskId> <command> [args]
//
// Access, first found wins: --task <id> (or HQ_EXPERT_TASK) reads ~/.cache/hq-experts/tasks/<id>.json; otherwise
// HQ_EXPERT_TOKEN, or HQ_TOKEN with --expert <id> (the operator). HQ's address: the task file's url, HQ_EXPERT_URL,
// the outpost's HQ_URL (ws://host:port/ws/outpost), or http://127.0.0.1:$HQ_PORT.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HELP = `Expert commands:
  map [theme]                       the memory map, or one theme's map
  note <id>                         a note, its links and its sources' anchors
  skill [name]                      the skills, or one skill
  grep <pattern> [--scope S] [--regex] [--max N] [--context N]
                                    phrase (or regex) matches across the sources' text, with anchors
                                    S: all | note:<id> | theme:<name> | sid:<sid>[,<sid>]
  catalog [--filter "type=pdf topic=x q=words cited=no after=2020 before=2024"] [--max N]
  source <sid> <anchor>             the source text at an anchor
  search <question> [--scope S] [--k N]   hybrid search over notes and source chunks
  learn <knowledge|skill|soul> --content "..." --evidence "..." [--evidence "..."] [--target id] [--title "..."] [--correct]
        evidence: "src:<sid>#<anchor> | <quote>"  "https://... | <quote>"  "task: <what happened> | <quote from output>"
  learn soul --section "<heading>" --content "<the section's new text>" --reason "..." --evidence "task: <task id>: <what happened> | <quote>"
                                    propose an edit to one section of the soul (protected parts stay the operator's)
  soul-log                          the soul's commits (the operator: HQ_TOKEN and --expert)
  soul-revert <commit>              undo one commit's change to the soul (the operator or G.A.R.T.H.; not a task)
  notice "<what was done>" --risk "<what could go wrong>" --undo "<how to undo it>"
Options: --task <id>, --expert <id>, --json (raw answers)`;

const VALUE = new Set(["scope", "max", "context", "filter", "content", "evidence", "target", "section", "reason", "title", "risk", "undo", "task", "expert", "k", "theme", "by"]);
const args = { _: [], evidence: [] };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--") {
    args._.push(...argv.slice(i + 1));
    break;
  }
  const m = a.match(/^--([\w-]+)(?:=(.*))?$/);
  if (!m) args._.push(a);
  else if (VALUE.has(m[1])) {
    const v = m[2] ?? argv[++i];
    if (v === undefined) fail(`--${m[1]} needs a value`);
    if (m[1] === "evidence") args.evidence.push(v);
    else args[m[1]] = v;
  } else args[m[1]] = true;
}

function fail(msg) {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

if (args.help || args.h || !args._.length) {
  process.stdout.write(HELP + "\n");
  process.exit(args._.length || args.help ? 0 : 1);
}

function access() {
  const taskId = args.task ?? process.env.HQ_EXPERT_TASK;
  let file = {};
  if (taskId) {
    if (!/^[\w-]{1,64}$/.test(taskId)) fail(`bad task id ${taskId}`);
    const p = path.join(os.homedir(), ".cache/hq-experts/tasks", `${taskId}.json`);
    try {
      file = JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      fail(`no Expert access for task ${taskId} on this machine (${p}): was it dispatched with an Expert?`);
    }
  }
  const token = file.token ?? process.env.HQ_EXPERT_TOKEN ?? process.env.HQ_TOKEN;
  const expert = args.expert ?? file.expert ?? process.env.HQ_EXPERT ?? (token?.startsWith("hqx.") ? token.split(".")[2] : undefined);
  if (!token) fail("no access: pass --task <id> (or set HQ_EXPERT_TASK)");
  if (!expert) fail("which Expert? pass --expert <id>");
  const fromWs = process.env.HQ_URL?.replace(/^ws(s?):\/\//, "http$1://").replace(/\/ws\/outpost.*$/, "");
  const url = (file.url ?? process.env.HQ_EXPERT_URL ?? fromWs ?? `http://127.0.0.1:${process.env.HQ_PORT ?? 4800}`).replace(/\/+$/, "");
  return { token, expert, url };
}

const { token, expert, url } = access();

async function call(method, p, body) {
  let r;
  try {
    r = await fetch(`${url}/api/experts/${expert}/${p}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    fail(`can't reach HQ at ${url}: ${e.message}`);
  }
  const j = await r.json().catch(() => ({ error: `HQ answered ${r.status}` }));
  if (!r.ok || j.error) fail(`error: ${j.error ?? r.status}`);
  return j;
}

const q = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== false && v !== "")).toString();
const out = (s) => process.stdout.write(s.endsWith("\n") ? s : s + "\n");
const [cmd, ...rest] = args._;
const text = rest.join(" ");

let res;
switch (cmd) {
  case "map":
    res = await call("GET", `map?${q({ theme: rest[0] ?? args.theme })}`);
    if (!args.json) out(res.text + (res.themes?.length ? `\n\n(themes: ${res.themes.join(", ")}: \`map <theme>\`)` : ""));
    break;
  case "note": {
    if (!rest[0]) fail("note <id>");
    res = await call("GET", `note/${encodeURIComponent(rest[0])}`);
    if (args.json) break;
    const m = res.meta;
    const learned = m.learned ? " [learned]" : "";
    const lines = [`# ${m.title} (${m.id})${learned}${m.pinned ? " [pinned]" : ""}`, m.summary, "", res.body];
    if (m.links?.length) lines.push("", `Links: ${m.links.join(", ")}`);
    if (m.sources?.length) lines.push("", "Sources:", ...m.sources.map((s) => `- ${s.sid}#${s.anchor}${s.quote ? `  "${s.quote}"` : ""}`));
    if (res.usage?.flagged) lines.push("", `Flagged: tasks using this note failed ${res.usage.failed} times; check it against its sources and propose a correction.`);
    out(lines.join("\n"));
    break;
  }
  case "skill":
    res = await call("GET", rest[0] ? `skill/${encodeURIComponent(rest[0])}` : "skill");
    if (!args.json) out(rest[0] ? res.text : res.skills.length ? res.skills.map((s) => `- ${s.name}: ${s.summary}`).join("\n") : "(no skills yet)");
    break;
  case "grep":
    if (!text) fail("grep <pattern>");
    res = await call("GET", `grep?${q({ pattern: text, scope: args.scope, regex: args.regex ? "1" : undefined, max: args.max, context: args.context })}`);
    if (args.json) break;
    out(
      res.matches.map((m) => `${m.sid}#${m.anchor}${m.title ? ` (${m.title})` : ""}, line ${m.line}\n${m.lines.join("\n")}`).join("\n\n") +
        `\n\n${res.total} match${res.total === 1 ? "" : "es"} in ${res.searched} source${res.searched === 1 ? "" : "s"}${res.truncated ? `, ${res.matches.length} shown (narrow the pattern or --scope, or raise --max)` : ""}`,
    );
    break;
  case "catalog":
    res = await call("GET", `catalog?${q({ filter: args.filter ?? (text || undefined), max: args.max })}`);
    if (args.json) break;
    out(
      res.sources.map((s) => `${s.sid}  [${s.type}${s.date ? `, ${s.date}` : ""}] ${s.title}\n    ${s.summary.replace(/\s+/g, " ").slice(0, 300)}${s.topics.length ? `\n    topics: ${s.topics.join(", ")}` : ""}${s.notes.length ? `\n    cited by: ${s.notes.join(", ")}` : "\n    cited by no note"}`).join("\n") +
        `\n\n${res.total} of ${res.of} sources${res.total > res.sources.length ? `, ${res.sources.length} shown` : ""}`,
    );
    break;
  case "source":
    if (!rest[0]) fail("source <sid> <anchor>");
    res = await call("GET", `source/${encodeURIComponent(rest[0])}?${q({ anchor: rest.slice(1).join(" ") })}`);
    if (!args.json) out(`${res.sid}#${res.anchor}${res.title ? ` (${res.title})` : ""}\n\n${res.text}${res.next ? `\n\n(next anchor: ${res.next})` : ""}`);
    break;
  case "search":
    if (!text) fail("search <question>");
    res = await call("GET", `search?${q({ q: text, scope: args.scope, k: args.k })}`);
    if (args.json) break;
    out(
      res.hits.map((h, i) => `${i + 1}. ${h.kind === "note" ? `note ${h.ref}` : `${h.ref}${h.anchor ? `#${h.anchor}` : ""}`}  (${h.header})\n   ${h.text.replace(/\s+/g, " ").slice(0, 400)}`).join("\n") ||
        "nothing found",
    );
    break;
  case "learn": {
    const kind = rest[0];
    if (!["knowledge", "skill", "soul"].includes(kind)) fail("learn <knowledge|skill|soul> --content ... --evidence ...");
    const content = args.content ?? rest.slice(1).join(" ");
    if (!content) fail("--content is needed");
    if (kind === "soul" && !(args.section ?? args.target)) fail('learn soul needs --section "<heading>" (the section whose text --content replaces)');
    res = await call("POST", "learn", { kind, content, evidence: args.evidence, target: args.section ?? args.target, reason: args.reason, title: args.title, ...(args.correct ? { mode: "correct" } : {}) });
    if (!args.json) out(`filed ${res.proposal}: checked and merged (or queued for the operator) after this task`);
    break;
  }
  case "soul-log":
    res = await call("GET", `soul/history?${q({ max: args.max })}`);
    if (!args.json) out(res.commits.map((c) => `${c.commit.slice(0, 12)}  ${c.date}  ${c.subject}`).join("\n") || "(no soul history)");
    break;
  case "soul-revert":
    if (!rest[0]) fail("soul-revert <commit>");
    res = await call("POST", "soul/revert", { commit: rest[0], ...(args.by ? { by: args.by } : {}) });
    if (!args.json) out(`reverted ${res.reverted.slice(0, 12)} (${res.subject}) in ${res.commit.slice(0, 12)}`);
    break;
  case "notice":
    if (!text) fail('notice "<what was done>" --risk ... --undo ...');
    res = await call("POST", "notice", { what: text, risk: args.risk, undo: args.undo });
    if (!args.json) out("noticed: the operator is told");
    break;
  default:
    fail(`unknown command ${cmd}\n\n${HELP}`);
}
if (args.json) out(JSON.stringify(res, null, 2));
