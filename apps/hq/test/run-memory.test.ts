import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runWords, type TaskEvent } from "@hq/protocol";
import { MAX_ITEMS, runMemory, summarize } from "../src/run-memory.ts";
import { loginCookie } from "./canvas-rig.ts";
import { Sandbox } from "./helpers.ts";

// A task's run memory (src/run-memory.ts): its saved events grouped for the 3D graph's specks, and the routes serving it.

let ts = 1000;
const tool = (name: string, input: unknown): TaskEvent => ({ ts: ts++, type: "tool_use", payload: { name, input } });
const ev = (type: string, payload: unknown): TaskEvent => ({ ts: ts++, type, payload });

const RUN: TaskEvent[] = [
  ev("status", "running"),
  ev("text", "Looking at the graph code."),
  tool("Read", { file_path: "/repo/apps/web/src/graph/space.ts" }),
  tool("Read", { file_path: "/repo/apps/web/src/graph/space.ts" }), // the same file again: once
  tool("Grep", { pattern: "untangle", path: "/repo/apps/web" }),
  tool("Glob", { pattern: "**/*.test.ts" }),
  ev("tool_result", "…"),
  tool("Edit", { file_path: "/repo/apps/web/src/graph/space.ts", old_string: "a", new_string: "b" }),
  tool("Write", { file_path: "/repo/apps/hq/src/run-memory.ts", content: "x" }),
  tool("Edit", { file_path: "/repo/apps/web/src/graph/space.ts" }), // changed twice: one file
  tool("Bash", { command: "pnpm -r typecheck\n# and then the tests" }),
  tool("Bash", { command: "pnpm -r typecheck" }), // run again: every run counts
  tool("command", "git status --short"), // Codex reports its commands like this
  tool("WebFetch", { url: "https://threejs.org/docs/", prompt: "points" }),
  tool("WebSearch", { query: "fibonacci sphere" }),
  tool("Agent", { description: "Survey the graph tests", prompt: "..." }),
  tool("TodoWrite", { todos: [] }), // not one of the kinds: left out
  ev("error", "claude exited 1: something broke\nmore detail"),
  ev("result", "Built the speck routes.\n\nAll tests pass.\nNothing else changed."),
];

test("run memory: a run groups into its kinds, in a fixed order, with how much of each", () => {
  const groups = runMemory({ id: "t1" }, RUN, [{ id: "t2", title: "Follow-up on the graph" }]);
  assert.deepEqual(summarize(groups), [
    { kind: "read", count: 3 },
    { kind: "changed", count: 2 },
    { kind: "command", count: 3 },
    { kind: "web", count: 2 },
    { kind: "subtask", count: 2 },
    { kind: "result", count: 1 },
    { kind: "error", count: 1 },
  ]);
  const by = Object.fromEntries(groups.map((g) => [g.kind, g]));
  assert.deepEqual(by.read.items.map((i) => i.label), ["/repo/apps/web/src/graph/space.ts", "grep untangle in /repo/apps/web", "find **/*.test.ts"]);
  assert.deepEqual(by.changed.items.map((i) => i.label), ["/repo/apps/web/src/graph/space.ts", "/repo/apps/hq/src/run-memory.ts"]);
  assert.equal(by.command.items[0].label, "pnpm -r typecheck", "a command shows its first line");
  assert.equal(by.command.items[2].label, "git status --short");
  assert.deepEqual(by.web.items.map((i) => i.label), ["https://threejs.org/docs/", "search: fibonacci sphere"]);
  assert.deepEqual(by.subtask.items.map((i) => i.label), ["subagent: Survey the graph tests", "task: Follow-up on the graph"]);
  assert.equal(by.subtask.items[1].task, "t2", "a sub-task opens that task");
  assert.deepEqual(by.result.items.map((i) => i.label), ["Built the speck routes.", "All tests pass.", "Nothing else changed."]);
  assert.equal(by.error.items[0].label, "claude exited 1: something broke");
});

test("run memory: every line points back at the event it came from, the first time for a file", () => {
  const groups = runMemory({ id: "t1" }, RUN);
  const byTs = new Map(RUN.map((e) => [e.ts, e]));
  for (const g of groups) for (const i of g.items) {
    const e = byTs.get(i.ts!);
    assert.ok(e, `${g.kind}: "${i.label}" points at no event`);
    assert.ok(g.kind === "result" ? e.type === "result" : g.kind === "error" ? e.type === "error" : e.type === "tool_use");
  }
  const space = groups.find((g) => g.kind === "changed")!.items[0];
  assert.equal(byTs.get(space.ts!)?.payload && (byTs.get(space.ts!)!.payload as { name: string }).name, "Edit", "the first edit of it");
});

test("run memory: an empty run has none; a long one keeps its count but caps its lines; the words read right", () => {
  assert.deepEqual(runMemory({ id: "x" }, []), []);
  assert.deepEqual(runMemory({ id: "x" }, [ev("text", "hi"), ev("status", "done")]), []);
  const many = Array.from({ length: MAX_ITEMS + 50 }, (_, i) => tool("Read", { file_path: `/f${i}` }));
  const [read] = runMemory({ id: "x" }, many);
  assert.equal(read.count, MAX_ITEMS + 50);
  assert.equal(read.items.length, MAX_ITEMS);
  const long = runMemory({ id: "x" }, [tool("Bash", { command: "x".repeat(500) })])[0].items[0].label;
  assert.ok(long.length <= 140 && long.endsWith("…"));
  assert.equal(runWords("changed", 12), "12 files changed");
  assert.equal(runWords("command", 1), "1 command run");
  assert.equal(runWords("result", 1), "its result");
});

test("run memory routes: the signed-in page only, never the bearer token or nobody, and not in the snapshot", async () => {
  const sb = new Sandbox();
  try {
    const now = Date.now();
    fs.writeFileSync(path.join(sb.dataDir, "hq.json"), JSON.stringify({
      tasks: [{
        id: "t_mem", title: "A run", instruction: "x", outpostId: "hq-local", harness: "claude", lane: "local", status: "done",
        createdBy: "user", createdAt: now, updatedAt: now, topic: "Memory", parentIds: [], events: RUN,
      }],
    }));
    await sb.startHq();
    const routes = ["/api/run-memory?ids=t_mem", "/api/tasks/t_mem/run-memory"];
    for (const r of routes) {
      const nobody = await sb.anon(r);
      assert.ok(nobody.status === 401 || nobody.status === 403 || (nobody.status >= 300 && nobody.status < 400), `${r} without a login answered ${nobody.status}`);
      const bearer = await sb.api(r);
      assert.equal(bearer.status, 403, `${r} with the bearer token (as the MCP bridge holds it) answered ${bearer.status}`);
      // the inspector's own event fetch takes the bearer token: this one is stricter, on purpose
    }
    const cookie = await loginCookie(sb);
    const counts = await sb.anon("/api/run-memory?ids=t_mem,t_missing", { headers: { cookie } });
    assert.equal(counts.status, 200);
    assert.equal(counts.headers.get("cache-control"), "no-store");
    const { memory } = (await counts.json()) as { memory: Record<string, unknown> };
    assert.deepEqual(Object.keys(memory), ["t_mem"], "a task that isn't there is left out");
    assert.deepEqual((memory.t_mem as Array<{ kind: string }>).map((g) => g.kind), ["read", "changed", "command", "web", "subtask", "result", "error"]);
    assert.ok(!JSON.stringify(memory).includes("space.ts"), "the counts carry no lines");
    const full = await sb.anon("/api/tasks/t_mem/run-memory", { headers: { cookie } });
    assert.equal(full.status, 200);
    const { groups } = (await full.json()) as { groups: Array<{ kind: string; items: Array<{ label: string }> }> };
    assert.ok(groups.find((g) => g.kind === "changed")!.items.some((i) => i.label.endsWith("space.ts")));
    assert.equal((await sb.anon("/api/tasks/nope/run-memory", { headers: { cookie } })).status, 404);
    // and none of it rides in the snapshot
    const state = JSON.stringify(await sb.state());
    assert.ok(!state.includes('"kind":"changed"') && !state.includes("run-memory"), "run memory reached the snapshot");
  } finally {
    sb.disposeNow();
  }
});
