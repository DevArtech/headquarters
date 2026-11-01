import type Anthropic from "@anthropic-ai/sdk";
import { GarthBrainKind, Surface, newId, type Task } from "@hq/protocol";
import type { Fleet } from "./fleet.js";
import type { Tasks } from "./tasks.js";
import type { World } from "./world.js";
import { listVoices, voiceStatus } from "./voice.js";
import { updateSettings, type SettingsPatch } from "./settings.js";

type Tool = Anthropic.Beta.BetaTool;
const str = (description: string) => ({ type: "string" as const, description });

/**
 * G.A.R.T.H.'s fleet tools. One definition serves every brain: the API brain passes these to the
 * Messages API directly; the Claude Code and Codex brains reach them through the MCP bridge (bin/mcp-bridge.mjs).
 */
export const TOOLS: Tool[] = [
  { name: "fleet_status", description: "Current outposts, their harnesses, live agents, and recent tasks.", input_schema: { type: "object", properties: {} } },
  {
    name: "dispatch_task",
    description: "Create and start a task on an outpost's agent harness. Returns the task id. The harness has no context beyond the instruction.",
    input_schema: {
      type: "object",
      properties: {
        title: str("Short human title (≤60 chars)"),
        instruction: str("Complete, self-contained instruction for the harness"),
        outpostId: str("Outpost id from fleet_status"),
        harness: { type: "string", enum: ["claude", "codex", "shell"] },
        lane: { type: "string", enum: ["local", "cloud"], description: "Default local" },
        cwd: str("Working directory on the outpost (optional)"),
        topic: str("The cloud of related work this belongs to, 1-3 words (e.g. \"Auth\", \"World models\"). Reuse one from fleet_status when the work fits; name a new one only for a new area. Omit to use the parent's."),
        parentIds: { type: "array", items: { type: "string" }, description: "Earlier tasks this builds on or exists because of: follow-ups or deeper dives on their results, retries, fixes; one or several, any topic. Omit only for fresh work." },
      },
      required: ["title", "instruction", "outpostId", "harness"],
    },
  },
  { name: "task_status", description: "Get a task's status, last events and result.", input_schema: { type: "object", properties: { taskId: str("Task id") }, required: ["taskId"] } },
  { name: "cancel_task", description: "Cancel a running task.", input_schema: { type: "object", properties: { taskId: str("Task id") }, required: ["taskId"] } },
  {
    name: "restart_task",
    description:
      "Run a task again from the start as the same task (same id and place in the task graph), e.g. when it failed for a passing reason, got stuck, or the operator asks to rerun it. Stops its agent if still running, clears its result or error, and starts a fresh agent on the same outpost and harness, optionally with a revised instruction. To try something different on another outpost or harness, dispatch_task with parentIds instead.",
    input_schema: {
      type: "object",
      properties: { taskId: str("Task id"), instruction: str("Revised, complete instruction (optional; omit to rerun as is)") },
      required: ["taskId"],
    },
  },
  {
    name: "link_tasks",
    description: "Connect an existing task to earlier tasks it builds on (add), or undo a wrong link (remove). Parents must be older than the task.",
    input_schema: {
      type: "object",
      properties: { taskId: str("Task id"), add: { type: "array", items: { type: "string" }, description: "Parent task ids to add" }, remove: { type: "array", items: { type: "string" }, description: "Parent task ids to remove" } },
      required: ["taskId"],
    },
  },
  { name: "send_to_task", description: "Send a follow-up message to a task's agent (e.g. an answer it was waiting for).", input_schema: { type: "object", properties: { taskId: str("Task id"), text: str("Message") }, required: ["taskId", "text"] } },
  {
    name: "outpost_fs",
    description: "List a directory, read a file, or write a file on any outpost (including remote devices).",
    input_schema: {
      type: "object",
      properties: { outpostId: str("Outpost id"), op: { type: "string", enum: ["list", "read", "write"] }, path: str("Absolute path (~ allowed)"), content: str("File content for write") },
      required: ["outpostId", "op", "path"],
    },
  },
  {
    name: "outpost_exec",
    description: "Run a shell command on any outpost (e.g. git pull to update a remote outpost's checkout, which restarts it on the new code).",
    input_schema: { type: "object", properties: { outpostId: str("Outpost id"), cmd: str("Command"), cwd: str("Working dir (optional)") }, required: ["outpostId", "cmd"] },
  },
  {
    name: "list_channels",
    description: "List the operator's channels (separate conversations with you): id, name, last activity, message count. Marks the one you are in.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "search_channels",
    description:
      "Search the full history of all channels (including this one) for messages matching a query, e.g. to recall what was discussed or decided elsewhere. Returns the best matches with their channel, time and nearby context.",
    input_schema: {
      type: "object",
      properties: { query: str("Words to look for"), channelId: str("Limit to one channel (optional)"), limit: { type: "number", description: "Max matches (default 12)" } },
      required: ["query"],
    },
  },
  {
    name: "read_channel",
    description: "Read recent messages from a channel (yours or another), oldest first.",
    input_schema: {
      type: "object",
      properties: { channelId: str("Channel id from list_channels or search_channels"), limit: { type: "number", description: "How many recent messages (default 30, max 200)" } },
      required: ["channelId"],
    },
  },
  {
    name: "rename_channel",
    description: "Rename the current channel (or another one) to a short name of two to four words.",
    input_schema: { type: "object", properties: { name: str("New name"), channelId: str("Channel to rename (default: this one)") }, required: ["name"] },
  },
  {
    name: "set_brain",
    description:
      "Switch the agent harness you think with in this channel, when the operator asks (e.g. \"use Codex\", \"switch back to Claude\", \"try a different model\"). Brains: claude-code (Claude Code), codex (OpenAI Codex), cursor (Cursor, many models incl. Composer, Claude, GPT, Gemini), antigravity (Google Antigravity, Gemini models), api (Claude API, no repo access). Your reply now still comes from the current harness; the new one takes over from the operator's next message with a recap of this conversation, and is remembered for this channel only (the brain new channels start on is a setting: update_settings). Say briefly that you've switched.",
    input_schema: {
      type: "object",
      properties: {
        brain: { type: "string", enum: [...GarthBrainKind.options], description: "Harness to switch to" },
        model: str("Model id for that harness (optional; omit for its default)"),
      },
      required: ["brain"],
    },
  },
  {
    name: "get_settings",
    description: "Read the operator's settings: the defaults for new channels and page loads (brain and model for new channels, which channel opens on load, voice, speed, voice on or muted at load), plus which brains are installed.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "update_settings",
    description:
      "Change the operator's settings when they ask to change a default (\"new channels should use Codex\", \"open General when I load the page\", \"start muted\"). These are defaults: the brain applies to channels created afterwards (use set_brain for this channel), the startup channel and voiceOn apply on the next page load, the voice applies from your next sentence. Pass only what changes; null resets a field to its default.",
    input_schema: {
      type: "object",
      properties: {
        brain: { type: ["string", "null"], enum: [...GarthBrainKind.options, null], description: "Brain for new channels" },
        model: { type: ["string", "null"], description: "Model for that brain (null = its default)" },
        startupChannel: str('Channel opened on page load: "last" (last used), "general", "new" (a fresh channel), or a channel id'),
        voice: { type: ["string", "null"], description: "Voice id, e.g. bm_george (see list_voices)" },
        voiceSpeed: { type: ["number", "null"], description: "Speaking rate 0.5 to 2" },
        voiceOn: { type: "boolean", description: "Whether speech is on when the page loads" },
      },
    },
  },
  {
    name: "list_voices",
    description: "List the voices you can speak with (accent, gender, quality grade, best first) and the one currently in use.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "set_voice",
    description:
      "Change your speaking voice and/or speed, live, when the operator asks. Takes effect from your next sentence and is saved as the voice setting. Voice ids look like am_michael (American male), bm_george (British male), af_heart (American female), bf_emma (British female); use list_voices if unsure.",
    input_schema: {
      type: "object",
      properties: { voice: str("Voice id, e.g. bm_george"), speed: { type: "number", description: "Speaking rate, 0.5 to 2 (1 is normal; currently ~1.05)" } },
    },
  },
  {
    name: "show_ui",
    description:
      "Put a panel on the operator's screen, beside the task graph, for whatever is better seen than heard: figures, comparisons, tables, charts, plans and progress, code, a task's results in detail, a diagram. Build it from blocks, which the UI draws in its own style. Speak a sentence pointing to it (\"I've put the breakdown on screen.\") rather than reading it out. Pass the id of a panel that's already up to update it in place (e.g. progress as work goes). Up to 4 panels stay up per channel; a fifth closes the oldest. The operator can close them; close_ui takes them down. Returns the panel id.",
    input_schema: {
      type: "object",
      properties: {
        title: str("Panel title, a few words"),
        id: str("Id of a panel already on screen to update in place (optional; omit for a new panel)"),
        blocks: {
          type: "array",
          description:
            "The panel's content, top to bottom (1 to 40 blocks). Each block is an object with a type and that type's fields:\n" +
            "- heading {text}\n" +
            "- text {text}: a paragraph; **bold** and `code` work, newlines are kept\n" +
            "- callout {tone, title?, text}: a highlighted note\n" +
            "- stats {items: [{label, value, hint?, tone?}]}: 1 to 8 headline figures in a row\n" +
            "- kv {items: [{key, value}]}: label/value rows\n" +
            "- list {items: [string], ordered?}\n" +
            "- steps {items: [{title, detail?, status?: done|active|pending|failed}]}: a plan, checklist or timeline\n" +
            "- table {columns: [string], rows: [[string|number|boolean|null]]}: up to 12 columns, 200 rows\n" +
            "- chart {kind: bar|line, labels: [string], series: [{name, values: [number|null]}], title?, unit?}: 1 to 4 series, one value per label, one scale\n" +
            "- progress {label, value, max? (default 100), tone?}\n" +
            "- code {code, language?}\n" +
            "- task {taskId}: a live card for a task (status updates by itself; click opens it)\n" +
            "- actions {items: [{label, say}]}: up to 5 buttons; clicking one sends its say text to you from the operator, as if they had said it\n" +
            "- html {html, height?}: your own HTML/SVG/CSS/JS for what the other blocks can't draw (a diagram, an interactive explainer). Runs in a sandboxed iframe with no network (no external scripts, fonts or images; inline everything, data: URIs ok). Dark background; CSS variables --text, --muted, --line, --cyan, --teal, --amber, --red, --violet, --mono, --display are set. Sized to its content up to 800px unless height is given.\n" +
            "tone is one of neutral, info, good, warn, bad.",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["heading", "text", "callout", "stats", "kv", "list", "steps", "table", "chart", "progress", "code", "task", "actions", "html"] },
            },
            required: ["type"],
          },
        },
      },
      required: ["title", "blocks"],
    },
  },
  {
    name: "close_ui",
    description: "Take a panel you put on screen with show_ui down when it's no longer relevant (or all of this channel's panels, with no id).",
    input_schema: { type: "object", properties: { id: str("Panel id (omit to close all in this channel)") } },
  },
  {
    name: "notify_user",
    description: "Post a notification to the operator's inbox.",
    input_schema: { type: "object", properties: { level: { type: "string", enum: ["info", "success", "warn", "error"] }, title: str("Title"), body: str("One or two sentences"), taskId: str("Related task id (optional)") }, required: ["level", "title"] },
  },
  {
    name: "request_decision",
    description: "Ask the operator to choose between options. Their answer arrives later as a new message; end your turn after asking.",
    input_schema: { type: "object", properties: { question: str("The decision to make"), options: { type: "array", items: { type: "string" }, description: "2–4 options" }, taskId: str("Related task id (optional)") }, required: ["question", "options"] },
  },
];

export type ToolContext = { channelId: string };

/** What started a channel's current turn: the operator (a message, or a decision about a task), or a task's result. */
export type TurnCause = { operator: boolean; taskId?: string };
/** Set by G.A.R.T.H. for the length of each turn, so the tasks it dispatches know where they came from. */
export const turnCause = new Map<string, TurnCause>();
export type ToolRunner = (name: string, input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

const iso = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace("T", " ");
const clip = (t: string, n: number) => (t.length > n ? t.slice(0, n) + "…" : t);

export interface BrainControl {
  setBrain(channelId: string, kind: GarthBrainKind, model?: string): Promise<unknown>;
}

export function createToolRunner(world: World, fleet: Fleet, tasks: Tasks, brains: BrainControl): ToolRunner {
  return async (name, input, ctx) => {
    const s = (k: string) => input[k] as string | undefined;
    switch (name) {
      case "fleet_status": {
        const snap = world.snapshot();
        return {
          outposts: snap.outposts.map((o) => ({ id: o.id, name: o.name, status: o.status, platform: o.platform, home: o.home, embeddedInHq: o.embedded, harnesses: o.harnesses.filter((h) => h.available).map((h) => h.id) })),
          agents: snap.agents,
          tasks: snap.tasks.slice(0, 20).map((t) => ({ id: t.id, title: t.title, status: t.status, outpostId: t.outpostId, harness: t.harness, lane: t.lane, topic: t.topic, ...(t.parentIds?.length ? { parentIds: t.parentIds } : {}) })),
          topics: [...new Set(snap.tasks.map((t) => t.topic).filter(Boolean))],
        };
      }
      case "dispatch_task": {
        // a turn started by a task's result makes that task the parent unless another is named
        const cause = turnCause.get(ctx.channelId);
        const task = tasks.create({
          title: s("title")!, instruction: s("instruction")!, outpostId: s("outpostId")!,
          harness: s("harness") as Task["harness"], lane: (s("lane") as Task["lane"]) ?? "local", cwd: s("cwd"), createdBy: "garth",
          channelId: ctx.channelId, topic: s("topic"), fromOperator: cause?.operator,
          parentIds: (input.parentIds as string[] | undefined)?.length ? (input.parentIds as string[]) : cause?.taskId ? [cause.taskId] : undefined,
        });
        await tasks.dispatch(task);
        return { taskId: task.id, status: task.status, error: task.error };
      }
      case "task_status": {
        const t = world.tasks.get(s("taskId")!);
        if (!t) throw new Error("no such task");
        return { ...t, events: t.events.slice(-15) };
      }
      case "cancel_task":
        await tasks.cancel(s("taskId")!);
        return "cancelled";
      case "restart_task": {
        const task = await tasks.restart(s("taskId")!, s("instruction"));
        return { taskId: task.id, status: task.status, error: task.error };
      }
      case "link_tasks": {
        const t = tasks.link(s("taskId")!, input.add as string[] | undefined, input.remove as string[] | undefined);
        return { taskId: t.id, parentIds: t.parentIds };
      }
      case "send_to_task":
        await tasks.send(s("taskId")!, s("text")!);
        return "sent";
      case "outpost_fs": {
        const op = s("op");
        if (op === "write") return fleet.request(s("outpostId")!, "fs.write", { path: s("path")!, content: s("content") ?? "" });
        return fleet.request(s("outpostId")!, op === "list" ? "fs.list" : "fs.read", { path: s("path")!, maxBytes: 40_000 });
      }
      case "outpost_exec":
        return fleet.request(s("outpostId")!, "exec", { cmd: s("cmd")!, cwd: s("cwd"), timeoutMs: 120_000 }, 125_000);
      case "list_channels":
        return [...world.channels.values()]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((c) => ({ id: c.id, name: c.name, lastActive: iso(c.updatedAt), messages: c.transcript.length, current: c.id === ctx.channelId || undefined }));
      case "search_channels": {
        const terms = String(input.query ?? "").toLowerCase().split(/\s+/).filter((t) => t.length > 1);
        if (!terms.length) throw new Error("query is empty");
        const phrase = String(input.query).toLowerCase().trim();
        const limit = Math.min(50, Number(input.limit) || 12);
        const hits: Array<{ score: number; ts: number; out: object }> = [];
        for (const c of world.channels.values()) {
          if (s("channelId") && c.id !== s("channelId")) continue;
          c.transcript.forEach((m, i) => {
            if (m.role === "system") return;
            const text = m.text.toLowerCase();
            const matched = terms.filter((t) => text.includes(t)).length;
            if (!matched) return;
            const score = matched / terms.length + (text.includes(phrase) ? 1 : 0);
            const before = c.transcript[i - 1];
            hits.push({
              score,
              ts: m.ts,
              out: {
                channelId: c.id, channel: c.name, current: c.id === ctx.channelId || undefined, at: iso(m.ts), role: m.role === "garth" ? "you" : "operator",
                text: clip(m.text, 600),
                ...(before && before.role !== "system" ? { previous: `${before.role === "garth" ? "you" : "operator"}: ${clip(before.text, 200)}` } : {}),
              },
            });
          });
        }
        hits.sort((a, b) => b.score - a.score || b.ts - a.ts);
        return hits.length ? hits.slice(0, limit).map((h) => h.out) : "no matches";
      }
      case "read_channel": {
        const c = world.channels.get(s("channelId") ?? "");
        if (!c) throw new Error("no such channel; use list_channels");
        const n = Math.min(200, Number(input.limit) || 30);
        return {
          channel: c.name,
          messages: c.transcript.slice(-n).map((m) => ({ at: iso(m.ts), role: m.role === "garth" ? "you" : m.role === "user" ? "operator" : "system", text: clip(m.text, 1500) })),
        };
      }
      case "rename_channel": {
        const c = world.channel(s("channelId") ?? ctx.channelId);
        const name = String(input.name ?? "").trim().slice(0, 40);
        if (!name) throw new Error("name is empty");
        c.name = name;
        world.changed();
        return `renamed to "${name}"`;
      }
      case "set_brain": {
        const now = await brains.setBrain(ctx.channelId, s("brain") as GarthBrainKind, s("model") || undefined);
        return { ...(now as object), available: world.brains, note: "takes over from the operator's next message" };
      }
      case "list_voices":
        return { current: voiceStatus(), voices: await listVoices() };
      case "set_voice": {
        const next = await updateSettings(world, {
          ...(s("voice") ? { voice: s("voice") } : {}),
          ...(input.speed !== undefined ? { voiceSpeed: Number(input.speed) } : {}),
        });
        return { voice: voiceStatus().voice, speed: next.voiceSpeed, note: "applies from your next sentence" };
      }
      case "get_settings":
        return { settings: world.settings, installedBrains: world.brains, channels: [...world.channels.values()].map((c) => ({ id: c.id, name: c.name })) };
      case "update_settings": {
        const patch: SettingsPatch = {};
        for (const k of ["brain", "model", "startupChannel", "voice", "voiceSpeed", "voiceOn"] as const) if (k in input) (patch as Record<string, unknown>)[k] = input[k];
        return { settings: await updateSettings(world, patch) };
      }
      case "show_ui": {
        const c = world.channel(ctx.channelId);
        const id = s("id") || newId("ui_");
        const prev = c.surfaces?.find((x) => x.id === id);
        if (s("id") && !prev) throw new Error(`no panel ${id} is on screen; omit id to show a new one`);
        const now = Date.now();
        const parsed = Surface.safeParse({ id, title: String(input.title ?? "").trim(), blocks: input.blocks, createdAt: prev?.createdAt ?? now, updatedAt: now });
        if (!parsed.success) throw new Error("invalid panel: " + parsed.error.issues.slice(0, 6).map((i) => `${i.path.join(".") || "panel"}: ${i.message}`).join("; "));
        for (const b of parsed.data.blocks) if (b.type === "task" && !world.tasks.has(b.taskId)) throw new Error(`no such task ${b.taskId}`);
        const open = world.showSurface(c.id, parsed.data);
        return { id, onScreen: open.map((x) => ({ id: x.id, title: x.title })) };
      }
      case "close_ui": {
        const n = world.closeSurface(ctx.channelId, s("id"));
        return n ? `closed ${n}` : "nothing to close";
      }
      case "notify_user":
        world.notify({ level: (s("level") as "info") ?? "info", title: s("title")!, body: s("body"), taskId: s("taskId"), channelId: ctx.channelId });
        return "posted";
      case "request_decision":
        world.notify({ level: "warn", title: s("question")!, taskId: s("taskId"), channelId: ctx.channelId, decision: { question: s("question")!, options: input.options as string[] } });
        return "asked; end your turn and wait for the operator's answer";
      default:
        throw new Error(`unknown tool ${name}`);
    }
  };
}
