import type { Hono } from "hono";
import type { Task, TaskEvent } from "@hq/protocol";
import type { Fleet } from "../fleet.js";
import { LOCAL_OUTPOST, type World } from "../world.js";
import fs from "node:fs";
import { CLI_RULE, OUTPOST_CLI, checkExpertToken, cliSource, expertToken, preface, registryKey, taskFile } from "./access.js";
import { LearnKind, decideQueued, listInbox, propose, recordUse, reviewInbox, settleUse, soulHistory, soulRevert, usageOf, type ReviewContext, type ReviewResult } from "./learn.js";
import { catalog, grep, parseFilter, search } from "./search.js";
import { expertPath, expertsDir, listExperts, listSkills, readMap, readNote, readPassage, readSkill, readSoul, validExpertId } from "./store.js";

/**
 * Experts inside HQ: what a task with an Expert gets at dispatch, the /api/experts routes (behind HQ's auth, or a task's
 * scoped token for its own Expert's task endpoints), notices, and the inbox review once such a task finishes.
 */

/** What a task's scoped token may call: these, under its own Expert, and nothing else of HQ's. */
const TASK_ROUTES: Array<[method: string, action: RegExp]> = [
  ["GET", /^(map|note\/[^/]+|skill|skill\/[^/]+|grep|catalog|source\/[^/]+|search)$/],
  ["POST", /^(learn|notice)$/],
];

/** How often the Experts list is looked at again, besides after each task with an Expert. */
const LIST_EVERY_MS = 60_000;

export interface TaskScope {
  taskId: string;
  expertId: string;
}

export class ExpertRuntime {
  /** Requests that came in with a task's token: who they are for. */
  private scopes = new WeakMap<Request, TaskScope>();
  /** G.A.R.T.H. hears about learnings that wait for the operator (index.ts wires it). */
  tellGarth?: (channelId: string | undefined, text: string, taskId: string) => void;
  /** The last review per task, for tests and the UI later. */
  reviews = new Map<string, ReviewResult>();

  constructor(private world: World, private fleet: Fleet, private secret: string, private hqApi: string) {
    world.on("task.finished", (task: Task) => {
      // after the review, what it learned may have changed the counts the graph shows
      if (task.expert) void this.finished(task).catch((e) => console.warn(`[experts] review after ${task.id} failed:`, (e as Error).message)).finally(() => this.refreshList());
    });
    this.refreshList();
    // the store changes outside HQ too (an ingest, an index run): look again now and then, cheaply (file times only)
    setInterval(() => this.refreshList(), LIST_EVERY_MS).unref?.();
  }

  private listKey = "";
  /**
   * The graph's Experts list in world.experts (a few dozen bytes each in every snapshot): rebuilt only when a soul,
   * catalog, memory folder or search index changes, and only then is a snapshot sent for it.
   */
  refreshList() {
    try {
      const key = `${expertsDir()}|${registryKey()}|${fs.readdirSync(expertsDir()).filter((n) => validExpertId(n) && fs.existsSync(expertPath(n, "search.db"))).join(",")}`;
      if (key === this.listKey) return;
      this.listKey = key;
      this.world.experts = listExperts().map((e) => ({ id: e.id, name: e.name.slice(0, 60), notes: e.notes, sources: e.sources, state: e.hasIndex ? "ready" : "building" }));
      this.world.changed();
    } catch {
      if (this.world.experts.length) (this.world.experts = []), (this.listKey = ""), this.world.changed();
    }
  }

  exists(id: string) {
    return validExpertId(id) && readSoul(id) !== undefined;
  }

  /** The instruction and permission rules a task's agent runs with, and its CLI and access file put on its outpost. */
  async prepare(task: Task): Promise<{ instruction: string; allowedTools?: string[] }> {
    if (!task.expert) return { instruction: task.instruction, allowedTools: task.allowedTools };
    if (!this.exists(task.expert)) throw new Error(`no Expert ${task.expert}`);
    const access = { expert: task.expert, task: task.id, token: this.tokenFor(task), ...(task.outpostId === LOCAL_OUTPOST ? { url: this.hqApi } : {}) };
    await this.fleet.request(task.outpostId, "fs.write", { path: OUTPOST_CLI, content: cliSource() });
    await this.fleet.request(task.outpostId, "fs.write", { path: taskFile(task.id), content: JSON.stringify(access) + "\n" });
    return { instruction: preface(task, task.expert), allowedTools: this.allowedTools(task) };
  }

  /** The task's own rules, plus its CLI for a Claude task with an Expert. */
  allowedTools(task: Task): string[] | undefined {
    if (!task.expert || task.harness !== "claude") return task.allowedTools;
    return [...new Set([...(task.allowedTools ?? []), CLI_RULE])];
  }

  tokenFor(task: Pick<Task, "id"> & { expert?: string }) {
    if (!task.expert) throw new Error("that task has no Expert");
    return expertToken(this.secret, task.id, task.expert);
  }

  /**
   * A request carrying a task token (`Bearer hqx.…`): "ok" when it is valid and asks for one of its own Expert's task
   * endpoints, "forbidden" when valid but asking for anything else, "unauthorized" when not valid.
   */
  authorize(req: Request, method: string, pathname: string, token: string): "ok" | "forbidden" | "unauthorized" {
    const scope = checkExpertToken(this.secret, token, (id) => this.world.tasks.get(id));
    if (!scope) return "unauthorized";
    const prefix = `/api/experts/${scope.expertId}/`;
    if (!pathname.startsWith(prefix)) return "forbidden";
    const action = pathname.slice(prefix.length);
    if (!TASK_ROUTES.some(([m, re]) => m === method && re.test(action))) return "forbidden";
    this.scopes.set(req, scope);
    return "ok";
  }

  /** Records a notice: an event on the task, and an info notification for the operator. */
  notice(taskId: string, what: string, risk: string, undo: string) {
    const task = this.world.tasks.get(taskId);
    if (!task) throw new Error(`no task ${taskId}`);
    const payload = { what: what.slice(0, 2000), risk: risk.slice(0, 2000), undo: undo.slice(0, 2000), expert: task.expert };
    const event: TaskEvent = { ts: Date.now(), type: "expert_notice", payload };
    this.world.addEvent(task, event);
    this.world.toUi({ type: "task.event", taskId, event });
    this.world.changed();
    return this.world.notify({ level: "info", title: `Notice: ${task.title}`.slice(0, 120), body: `${payload.what}\nRisk: ${payload.risk}\nUndo: ${payload.undo}`, taskId });
  }

  /** After a task with an Expert: settle its use counts, then review what it proposed. */
  async finished(task: Task): Promise<ReviewResult | undefined> {
    const id = task.expert!;
    if (!this.exists(id)) return undefined;
    settleUse(id, task.id, task.status === "done");
    if (!listInbox(id, "pending").some((p) => p.taskId === task.id)) return undefined;
    const taskText = await this.taskText(task);
    const res = await reviewInbox(id, task.id, { task: { id: task.id, status: task.status }, taskText, lookupTask: this.lookupTask });
    this.reviews.set(task.id, res);
    this.announceSoul(id, res, task.id);
    const n = res.merged.length + res.queued.length + res.dropped.length;
    if (n) {
      this.world.notify({
        level: "info",
        title: `Expert ${id} reviewed ${n} learning${n === 1 ? "" : "s"} from ${task.title}`.slice(0, 120),
        body: `Merged ${res.merged.length}, waiting for you ${res.queued.length}, dropped ${res.dropped.length}.${res.reverted ? ` Reverted by the regression check: ${res.reverted}.` : ""}`,
        taskId: task.id,
      });
    }
    if (res.queued.length)
      this.tellGarth?.(
        task.channelId,
        `Expert ${id} has ${res.queued.length} learning${res.queued.length === 1 ? "" : "s"} from task ${task.id} waiting for the operator's approval. Ask them, briefly, with what each says and why it waits; the answer goes to POST /api/experts/${id}/queue/<proposal id> {decision: "approve" | "reject"}.\n` +
          res.queued.map((p) => `- ${p.id} (${p.kind}${p.target ? ` → ${p.target}` : ""}): ${p.content.slice(0, 300)}\n  waits because: ${p.reasons.join("; ")}`).join("\n"),
        task.id,
      );
    return res;
  }

  /** A task's events and result as text, for checking quoted outcomes. */
  private async taskText(task: Task) {
    const events = await this.world.taskEvents(task);
    return events.map((e) => (typeof e.payload === "string" ? e.payload : JSON.stringify(e.payload ?? ""))).join("\n").slice(-2_000_000) + "\n" + (task.result ?? "");
  }

  /** Soul evidence may name earlier tasks: how each went, which Expert it ran with, and what it said. */
  lookupTask: NonNullable<ReviewContext["lookupTask"]> = async (taskId) => {
    const t = this.world.tasks.get(taskId);
    return t ? { status: t.status, expert: t.expert, text: await this.taskText(t) } : undefined;
  };

  /** A soul that changed itself: the operator is told at info level, with the diff in short and how to undo it. */
  announceSoul(id: string, res: ReviewResult, taskId?: string) {
    for (const s of res.soul) {
      this.world.notify({
        level: "info",
        title: `Expert ${id} changed its soul: ${s.section}`.slice(0, 120),
        body: [
          s.reason ? `Why: ${s.reason.slice(0, 400)}` : "",
          s.diff,
          `Evidence from task${s.tasks.length === 1 ? "" : "s"} ${s.tasks.join(", ")}.${s.registry ? " G.A.R.T.H.'s Experts list was rebuilt." : ""}`,
          s.commit ? `Undo: POST /api/experts/${id}/soul/revert {"commit": "${s.commit.slice(0, 12)}"} (or \`expert.mjs --expert ${id} soul-revert ${s.commit.slice(0, 12)}\`)` : "",
        ].filter(Boolean).join("\n"),
        ...(taskId ? { taskId } : {}),
      });
    }
    if (res.soul.some((s) => s.registry)) this.refreshList();
  }

  /** The /api/experts routes. Everything here is behind api.ts's /api/* middleware. */
  routes(app: Hono) {
    const scopeOf = (c: { req: { raw: Request } }) => this.scopes.get(c.req.raw);
    const ok = (fn: () => unknown) => Promise.resolve().then(fn);
    const wrap = (c: any, fn: () => unknown) =>
      ok(fn).then(
        (v) => c.json(v ?? { ok: true }),
        (e) => c.json({ error: (e as Error).message }, /^no (Expert|note|source|skill|theme|anchor|proposal|task) /.test((e as Error).message) ? 404 : 400),
      );
    const expert = (c: any) => {
      const id = c.req.param("id");
      if (!this.exists(id)) throw new Error(`no Expert ${id}`);
      return id as string;
    };
    /** Operator-only routes refuse a task token (the middleware already does, this is the second lock). */
    const operator = (c: any) => {
      if (scopeOf(c)) throw new Error("not with a task token");
    };

    app.get("/api/experts", (c) => wrap(c, () => (operator(c), listExperts())));
    app.get("/api/experts/:id/map", (c) => wrap(c, () => readMap(expert(c), c.req.query("theme") || undefined)));
    app.get("/api/experts/:id/note/:note", (c) =>
      wrap(c, () => {
        const id = expert(c);
        const note = readNote(id, c.req.param("note"));
        const scope = scopeOf(c);
        if (scope) recordUse(id, scope.taskId, "notes", note.meta.id);
        const usage = usageOf(id, "notes", note.meta.id);
        return { ...note, ...(usage ? { usage } : {}) };
      }),
    );
    app.get("/api/experts/:id/skill", (c) => wrap(c, () => ({ skills: listSkills(expert(c)) })));
    app.get("/api/experts/:id/skill/:name", (c) =>
      wrap(c, () => {
        const id = expert(c);
        const text = readSkill(id, c.req.param("name"));
        const scope = scopeOf(c);
        if (scope) recordUse(id, scope.taskId, "skills", c.req.param("name"));
        return { name: c.req.param("name"), text };
      }),
    );
    app.get("/api/experts/:id/grep", (c) =>
      wrap(c, () => grep(expert(c), c.req.query("pattern") ?? "", { scope: c.req.query("scope"), regex: c.req.query("regex") === "1", max: Number(c.req.query("max")) || undefined, context: c.req.query("context") ? Number(c.req.query("context")) : undefined })),
    );
    app.get("/api/experts/:id/catalog", (c) => wrap(c, () => catalog(expert(c), parseFilter(c.req.query("filter")), Number(c.req.query("max")) || 100)));
    app.get("/api/experts/:id/source/:sid", (c) => wrap(c, () => readPassage(expert(c), c.req.param("sid"), c.req.query("anchor") ?? "")));
    app.get("/api/experts/:id/search", (c) => wrap(c, () => search(expert(c), c.req.query("q") ?? "", { scope: c.req.query("scope"), k: Number(c.req.query("k")) || undefined })));
    app.post("/api/experts/:id/learn", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      return wrap(c, () => {
        const id = expert(c);
        const taskId = scopeOf(c)?.taskId ?? (typeof body.taskId === "string" ? body.taskId : undefined);
        const task = taskId ? this.world.tasks.get(taskId) : undefined;
        if (!task || task.expert !== id) throw new Error(`no task ${taskId ?? "given"} with Expert ${id}`);
        const evidence = Array.isArray(body.evidence) ? body.evidence : body.evidence ? [body.evidence] : [];
        const target = typeof body.section === "string" && body.section ? body.section : body.target;
        const p = propose(id, {
          taskId: task.id,
          kind: LearnKind.parse(body.kind),
          content: String(body.content ?? ""),
          evidence: evidence as string[],
          ...(typeof target === "string" && target ? { target } : {}),
          ...(typeof body.reason === "string" && body.reason ? { reason: body.reason.slice(0, 2000) } : {}),
          ...(typeof body.title === "string" && body.title ? { title: body.title } : {}),
          ...(body.mode === "correct" ? { mode: "correct" as const } : {}),
        });
        return { proposal: p.id, status: p.status, evidence: p.evidence, note: "filed for review after the task" };
      });
    });
    app.post("/api/experts/:id/notice", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      return wrap(c, () => {
        const id = expert(c);
        const taskId = scopeOf(c)?.taskId ?? (typeof body.taskId === "string" ? body.taskId : undefined);
        const task = taskId ? this.world.tasks.get(taskId) : undefined;
        if (!task || task.expert !== id) throw new Error(`no task ${taskId ?? "given"} with Expert ${id}`);
        const what = String(body.what ?? "").trim();
        if (!what) throw new Error("say what was done");
        const n = this.notice(task.id, what, String(body.risk ?? "").trim() || "not given", String(body.undo ?? "").trim() || "not given");
        return { notified: n.id };
      });
    });
    // the operator's side: what waits, and the answer to it
    app.get("/api/experts/:id/queue", (c) => wrap(c, () => (operator(c), { queued: listInbox(expert(c), "queued") })));
    app.post("/api/experts/:id/queue/:pid", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      return wrap(c, () => {
        operator(c);
        if (body.decision !== "approve" && body.decision !== "reject") throw new Error('decision is "approve" or "reject"');
        return decideQueued(expert(c), c.req.param("pid"), body.decision);
      });
    });
    app.post("/api/experts/:id/review", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      return wrap(c, async () => {
        operator(c);
        const id = expert(c);
        const t = typeof body.taskId === "string" ? this.world.tasks.get(body.taskId) : undefined;
        if (t) return this.finished(t);
        const res = await reviewInbox(id, undefined, { lookupTask: this.lookupTask });
        this.announceSoul(id, res);
        return res;
      });
    });
    // the soul's history, and undoing one change to it (the operator's, or G.A.R.T.H.'s with HQ's token; never a task's)
    app.get("/api/experts/:id/soul/history", (c) => wrap(c, () => (operator(c), { commits: soulHistory(expert(c), Number(c.req.query("max")) || 30) })));
    app.post("/api/experts/:id/soul/revert", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      return wrap(c, () => {
        operator(c);
        const id = expert(c);
        const r = soulRevert(id, String(body.commit ?? ""), typeof body.by === "string" ? body.by.slice(0, 80) : "the operator");
        this.world.notify({ level: "info", title: `Expert ${id}: soul change reverted`.slice(0, 120), body: `Reverted ${r.reverted.slice(0, 12)} (${r.subject.slice(0, 200)}) in commit ${r.commit.slice(0, 12)}.` });
        this.refreshList();
        return r;
      });
    });
  }
}

