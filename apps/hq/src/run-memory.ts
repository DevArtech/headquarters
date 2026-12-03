import { RUN_KINDS, parentIdsOf, type RunGroup, type RunItem, type RunKind, type RunSummary, type Task, type TaskEvent } from "@hq/protocol";

/**
 * A task's run memory for the 3D graph: its saved events grouped into a handful of kinds (files read, files changed,
 * commands run, web pages fetched, sub-tasks it started, its result, errors), each with how much and the lines behind
 * it, each line pointing back at the event it came from. Read-only and for the signed-in page alone (api.ts); none of it
 * goes into the snapshot.
 */

/** Tool names, as Claude Code and Codex report them (outpost/src/harness), by what they do. */
const TOOLS: Record<string, RunKind> = {
  Read: "read", Grep: "read", Glob: "read", LS: "read", NotebookRead: "read",
  Write: "changed", Edit: "changed", MultiEdit: "changed", NotebookEdit: "changed",
  Bash: "command", command: "command", BashOutput: "command",
  WebFetch: "web", WebSearch: "web",
  Task: "subtask", Agent: "subtask",
};
/** The most lines kept behind one speck. */
export const MAX_ITEMS = 200;
const MAX_LABEL = 140;

const clip = (s: string) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_LABEL ? one.slice(0, MAX_LABEL - 1) + "…" : one;
};
const firstLine = (s: string) => clip(s.split("\n").find((l) => l.trim()) ?? "");
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** What one tool use was, in a line, and the key that makes two of them the same thing (the same file, say). */
function describe(kind: RunKind, name: string, input: unknown): { label: string; key: string } | null {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  switch (kind) {
    case "read":
    case "changed": {
      const file = str(i.file_path) || str(i.notebook_path) || str(i.path);
      if (name === "Grep") return { label: clip(`grep ${str(i.pattern)}${file ? ` in ${file}` : ""}`), key: `grep:${str(i.pattern)}:${file}` };
      if (name === "Glob") return { label: clip(`find ${str(i.pattern)}${file ? ` in ${file}` : ""}`), key: `glob:${str(i.pattern)}:${file}` };
      return file ? { label: clip(file), key: file } : null;
    }
    case "command": {
      const cmd = typeof input === "string" ? input : str(i.command) || str(i.cmd);
      return cmd ? { label: firstLine(cmd), key: "" } : null; // every command run counts, repeats too
    }
    case "web": {
      const url = str(i.url);
      if (url) return { label: clip(url), key: url };
      const q = str(i.query);
      return q ? { label: clip(`search: ${q}`), key: `q:${q}` } : null;
    }
    case "subtask": {
      const what = str(i.description) || firstLine(str(i.prompt));
      return what ? { label: clip(`subagent: ${what}`), key: "" } : null;
    }
    default:
      return null;
  }
}

/**
 * Group a run. `children`: the HQ tasks started from this one (they are sub-tasks too, and open in the inspector).
 * Files count once each (the first time, for the jump); commands, errors and sub-tasks count every time.
 */
export function runMemory(task: Pick<Task, "id">, events: TaskEvent[], children: Array<Pick<Task, "id" | "title">> = []): RunGroup[] {
  const groups = new Map<RunKind, { items: RunItem[]; keys: Set<string>; count: number }>();
  const add = (kind: RunKind, item: RunItem, key: string) => {
    const g = groups.get(kind) ?? { items: [], keys: new Set<string>(), count: 0 };
    groups.set(kind, g);
    if (key) {
      if (g.keys.has(key)) return; // the same file again
      g.keys.add(key);
    }
    g.count++;
    if (g.items.length < MAX_ITEMS) g.items.push(item);
  };
  for (const e of events) {
    if (e.type === "tool_use") {
      const p = (e.payload ?? {}) as { name?: unknown; input?: unknown };
      const name = str(p.name);
      const kind = TOOLS[name];
      if (!kind) continue;
      const d = describe(kind, name, p.input);
      if (d) add(kind, { label: d.label, ts: e.ts }, d.key);
    } else if (e.type === "error") {
      const text = typeof e.payload === "string" ? e.payload : JSON.stringify(e.payload ?? "");
      add("error", { label: firstLine(text) || "error", ts: e.ts }, `${e.ts}:${text.slice(0, 80)}`);
    } else if (e.type === "result") {
      // its result: the first few lines of it, each pointing at the result itself
      const text = typeof e.payload === "string" ? e.payload : "";
      const lines = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 8);
      const g = { items: lines.map((l) => ({ label: clip(l), ts: e.ts })), keys: new Set<string>(), count: 1 };
      if (lines.length) groups.set("result", g); // the last result wins
    }
  }
  for (const c of children) add("subtask", { label: clip(`task: ${c.title}`), task: c.id }, `task:${c.id}`);
  return RUN_KINDS.flatMap((kind) => {
    const g = groups.get(kind);
    return g && g.count ? [{ kind, count: g.count, items: g.items }] : [];
  });
}

export const summarize = (groups: RunGroup[]): RunSummary => groups.map(({ kind, count }) => ({ kind, count }));

/** The tasks started from this one. */
export const childrenOf = (id: string, tasks: Iterable<Task>) => [...tasks].filter((t) => parentIdsOf(t).includes(id));

/**
 * Worked out again only when a task has new events or new sub-tasks: a page fetching every task's summary each time
 * the 3D graph opens costs a file read only for what changed.
 */
export class RunMemoryCache {
  private cache = new Map<string, { key: string; groups: RunGroup[] }>();
  constructor(private read: (t: Task) => Promise<TaskEvent[]>) {}
  async get(t: Task, all: Iterable<Task>): Promise<RunGroup[]> {
    const children = childrenOf(t.id, all);
    const key = `${t.eventCount ?? t.events.length}:${t.events.at(-1)?.ts ?? 0}:${children.map((c) => c.id).join(",")}`;
    const hit = this.cache.get(t.id);
    if (hit?.key === key) return hit.groups;
    const groups = runMemory(t, await this.read(t), children);
    this.cache.set(t.id, { key, groups });
    return groups;
  }
}
