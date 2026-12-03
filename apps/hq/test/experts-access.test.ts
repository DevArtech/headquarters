// Boots a real HQ and outpost: a task dispatched with an Expert gets its preface, its CLI and a token scoped to that
// Expert's task endpoints; learn and notice work over that token; the review runs when the task ends; and G.A.R.T.H.
// carries the registry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { expertToken, registry } from "../src/experts/access.ts";
import { makeExpert } from "./experts-fixture.ts";
import { Sandbox, waitFor } from "./helpers.ts";

const sb = new Sandbox();
const experts = path.join(sb.root, "experts");
const argvLog = path.join(sb.root, "claude-argv.jsonl");
const CLI = "node ~/.cache/hq-experts/expert.mjs";
let outpostId: string;

before(async () => {
  makeExpert(experts, "robo");
  makeExpert(experts, "other", "# Other Expert\n\n## When to use me\n- Gardening.\n");
  // the sandbox's stub claude, also writing down how each run was started (task runs and G.A.R.T.H.'s brain)
  const stub = path.join(sb.bin, "claude");
  const src = fs.readFileSync(stub, "utf8");
  const record = `require("node:fs").appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(argv) + "\\n");\n`;
  fs.writeFileSync(stub, src.replace('if (!argv.includes("--input-format")) {', record + 'if (!argv.includes("--input-format")) {'));
  await sb.startHq({ HQ_EXPERTS_DIR: experts, HQ_EXPERTS_MODELS: "fake" });
  outpostId = (await sb.startOutpost()).id;
});
after(() => sb.dispose());

const tool = async (name: string, input: Record<string, unknown>) => {
  const r = await sb.api(`/api/garth/tools/${name}`, { json: input });
  return { status: r.status, body: (await r.json()) as { result?: any; error?: string } };
};
const finished = (id: string) => waitFor(`task ${id} to finish`, async () => {
  const t = await sb.task(id);
  return t && (t.status === "done" || t.status === "failed") ? t : undefined;
}, { timeout: 30_000 });
const claudeRuns = (): string[][] => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const withToken = (token: string, p: string, init: RequestInit = {}) => fetch(sb.url(p), { ...init, redirect: "manual", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers as Record<string, string>) } });

let shellTask: string;

test("a shell task with an Expert uses the CLI: map, note, learn and notice, over its own access", async () => {
  const instruction = [
    `${CLI} map`,
    `${CLI} note joint-limits`,
    `${CLI} grep "120 degrees"`,
    `${CLI} learn skill --target tune-servo --content "Zero Ki and Kd, then raise Kp until it oscillates and halve it." --evidence "task: tuned the servo | servo tuned OK"`,
    `${CLI} notice "re-flashed the controller" --risk "it may lose its calibration" --undo "flash backup.bin"`,
    `echo "servo tuned OK"`,
  ].join(" && ");
  const r = await tool("dispatch_task", { title: "Tune the servo", instruction, outpostId, harness: "shell", cwd: sb.work, expert: "robo" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  shellTask = r.body.result.taskId;
  const t = await finished(shellTask);
  assert.equal(t.status, "done", t.error);
  assert.equal(t.expert, "robo", "the task is tagged with its Expert");
  assert.equal(t.instruction, instruction, "the instruction is kept as given: no preface, no token in HQ's state");
  const out = t.result as string;
  assert.match(out, /Robo memory map/);
  assert.match(out, /# Joint limits \(joint-limits\)/);
  assert.match(out, /arm-manual#p2 \(Arm Manual\), line 9/);
  assert.match(out, /filed l_/);
  assert.match(out, /noticed/);
  // the notice: a task event and an info notification
  const events = await sb.taskEvents(shellTask);
  const notice = events.find((e) => e.type === "expert_notice");
  assert.deepEqual(notice?.payload, { what: "re-flashed the controller", risk: "it may lose its calibration", undo: "flash backup.bin", expert: "robo" });
  const n = (await sb.state()).notifications.find((x: { taskId?: string; title: string }) => x.taskId === shellTask && x.title.startsWith("Notice:"));
  assert.equal(n?.level, "info");
  assert.match(n?.body ?? "", /Undo: flash backup\.bin/);
  // nothing secret in what HQ shows: the token isn't in the state
  assert.ok(!JSON.stringify(await sb.state()).includes(expertToken(sb.token, shellTask, "robo")));
});

test("after the task, its learning is reviewed, merged and committed with the task id; use counts settle", async () => {
  const skill = path.join(experts, "robo/skills/tune-servo.md");
  await waitFor("the review to merge the skill", () => fs.readFileSync(skill, "utf8").includes("halve it"));
  const log = execFileSync("git", ["log", "--format=%B"], { cwd: path.join(experts, "robo"), encoding: "utf8" });
  assert.match(log, new RegExp(`Task: ${shellTask}`));
  await waitFor("the review notification", async () => (await sb.state()).notifications.some((x: { title: string }) => /Expert robo reviewed 1 learning/.test(x.title)));
  const usage = JSON.parse(fs.readFileSync(path.join(experts, "robo/usage.json"), "utf8"));
  assert.equal(usage.notes["joint-limits"].uses, 1);
  assert.equal(usage.notes["joint-limits"].succeeded, 1);
  assert.deepEqual(usage.open, {});
});

test("the scoped token reaches its own Expert's task endpoints and nothing else", async () => {
  const token = expertToken(sb.token, shellTask, "robo");
  // the outpost got exactly this token, in its task file
  const file = JSON.parse(fs.readFileSync(path.join(sb.home, ".cache/hq-experts/tasks", `${shellTask}.json`), "utf8"));
  assert.deepEqual(file, { expert: "robo", task: shellTask, token });
  for (const p of ["/api/experts/robo/map", "/api/experts/robo/note/pid-tuning", "/api/experts/robo/catalog", "/api/experts/robo/grep?pattern=Kp", "/api/experts/robo/source/arm-manual?anchor=p2", "/api/experts/robo/skill"])
    assert.equal((await withToken(token, p)).status, 200, p);
  const forbidden: Array<[string, RequestInit?]> = [
    ["/api/experts/other/map"],
    ["/api/experts/other/note/joint-limits"],
    ["/api/experts"],
    ["/api/experts/robo/queue"],
    ["/api/experts/robo/queue/l_x", { method: "POST", body: JSON.stringify({ decision: "approve" }) }],
    ["/api/experts/robo/review", { method: "POST", body: "{}" }],
    ["/api/experts/robo/map", { method: "POST", body: "{}" }],
    ["/api/state"],
    ["/api/tasks", { method: "POST", body: JSON.stringify({ title: "x", instruction: "id", outpostId, harness: "shell" }) }],
    [`/api/tasks/${shellTask}/events`],
    ["/api/garth/tools"],
    ["/api/garth/tools/outpost_exec", { method: "POST", body: JSON.stringify({ outpostId, cmd: "id" }) }],
    ["/api/notifications"],
  ];
  for (const [p, init] of forbidden) assert.equal((await withToken(token, p, init)).status, 403, `${init?.method ?? "GET"} ${p}`);
  // forged or stale tokens get nowhere
  const unauthorized = [
    expertToken(sb.token, shellTask, "other"), // the task isn't the other Expert's
    expertToken("not-hq-token", shellTask, "robo"),
    expertToken(sb.token, "t_nosuchtask", "robo"),
    token.slice(0, -2) + "xx",
    "hqx.garbage",
  ];
  for (const t of unauthorized) assert.equal((await withToken(t, "/api/experts/robo/map")).status, 401, t);
  // and the HQ token still works for everything
  assert.equal((await sb.api("/api/experts")).status, 200);
});

test("a Claude task with an Expert gets the preface, its CLI allowed, and keeps its normal tools", async () => {
  const before = claudeRuns().length;
  const r = await tool("dispatch_task", { title: "Explain joint limits", instruction: "Explain the arm's joint limits.", outpostId, harness: "claude", cwd: sb.work, expert: "robo", allowedTools: ["Bash(git add:*)"] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = r.body.result.taskId;
  await finished(id);
  const argv = claudeRuns().slice(before).find((a) => a.includes("-p"))!;
  assert.ok(argv, "the task's claude ran");
  const prompt = argv[argv.indexOf("-p") + 1];
  assert.match(prompt, /^\[Expert: Robo Expert \(robo\)\]/);
  assert.match(prompt, /--- soul\.md ---\n# Robo Expert[\s\S]*When to use me/);
  assert.match(prompt, /--- memory\/index\.md[\s\S]*\[\[joint-limits\]\]/);
  assert.ok(prompt.includes(`node ~/.cache/hq-experts/expert.mjs --task ${id} map`), "the CLI usage, for this task");
  assert.match(prompt, /navigate first, search second/);
  assert.match(prompt, /Go to the sources only when memory falls short/);
  assert.match(prompt, /Bias to action:\n- Always act/);
  assert.match(prompt, /Risky is not a reason to stop/);
  assert.match(prompt, /web is still yours/);
  assert.match(prompt, /learn soul --section "<heading>"/);
  assert.match(prompt, /Keep every <!-- protected -->/);
  assert.match(prompt, /\[Task\]\nExplain the arm's joint limits\.$/);
  assert.ok(!prompt.includes(expertToken(sb.token, id, "robo")), "the token is never in the instruction");
  const rules = argv.slice(argv.indexOf("--allowedTools") + 1);
  assert.ok(rules.includes("Bash(node ~/.cache/hq-experts/expert.mjs:*)"));
  assert.ok(rules.includes("Bash(git add:*)"));
  assert.ok(rules.includes("WebFetch") || rules.some((x) => x.startsWith("Web")), "the web stays");
  assert.equal((await sb.task(id))?.expert, "robo");
});

test("an unknown Expert is refused at dispatch", async () => {
  const r = await tool("dispatch_task", { title: "x", instruction: "echo x", outpostId, harness: "shell", expert: "nope" });
  assert.match(r.body.error ?? "", /no Expert nope/);
  const api = await sb.api("/api/tasks", { json: { title: "x", instruction: "echo x", outpostId, harness: "shell", expert: "../robo" } });
  assert.equal(api.status, 400);
});

test("G.A.R.T.H.'s prompt lists the Experts with their when-to-use lines, and hears when they change", async () => {
  process.env.HQ_EXPERTS_DIR = experts;
  const text = registry();
  assert.match(text, /- other \(Other Expert, 2 notes, 3 sources\): Gardening\./);
  assert.match(text, /- robo \(Robo Expert, \d+ notes, 3 sources\): Questions about robot arm kinematics and joint limits\. Servo tuning and PID loops\./);
  assert.ok(text.length < 1500, "kept small");
  assert.ok((await sb.api("/api/garth", { json: { text: "hello" } })).ok);
  await waitFor("the first turn", () => sb.turns().length >= 1);
  const brain = claudeRuns().find((a) => a.includes("--input-format"))!;
  const sys = brain[brain.findIndex((x) => x === "--append-system-prompt" || x === "--system-prompt") + 1];
  assert.ok(sys.includes(text), "the registry is in the system prompt");
  // a new Expert: the next turn carries the new list
  makeExpert(experts, "third", "# Third Expert\n\n## When to use me\n- Welding.\n");
  assert.ok((await sb.api("/api/garth", { json: { text: "again" } })).ok);
  const turn = await waitFor("the second turn", () => sb.turns().find((t) => t.includes("again")));
  assert.match(turn, /^\[experts changed\][\s\S]*- third \(Third Expert[\s\S]*Welding/);
  // and only once
  assert.ok((await sb.api("/api/garth", { json: { text: "third time" } })).ok);
  const third = await waitFor("the third turn", () => sb.turns().find((t) => t.includes("third time")));
  assert.ok(!third.includes("[experts changed]"));
});

test("the snapshot carries a tiny Experts list for the graph: names and counts only", async () => {
  const st = await sb.state();
  const list = st.experts as Array<Record<string, unknown>>;
  assert.deepEqual(list.map((e) => e.id), ["other", "robo"]);
  const robo = list.find((e) => e.id === "robo")!;
  assert.deepEqual(Object.keys(robo).sort(), ["id", "name", "notes", "sources", "state"]);
  assert.equal(robo.name, "Robo Expert");
  assert.ok((robo.notes as number) > 0 && (robo.sources as number) > 0);
  assert.ok(robo.state === "building" || robo.state === "ready");
  assert.ok(JSON.stringify(list).length < 300, `the list costs ${JSON.stringify(list).length} bytes`);
});
