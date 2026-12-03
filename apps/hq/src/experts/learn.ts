import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { resetRegistry } from "./access.js";
import { applyEdit, protect, protectedChanges, shortDiff, timidSoulEdit } from "./soul.js";
import {
  expertPath,
  listNotes,
  parseFrontmatter,
  readNote,
  readPassage,
  readSoul,
  slug,
  toFrontmatter,
  validName,
  whenToUse,
} from "./store.js";

/**
 * Learning from work (docs/experts-plan.md section 3b). During a task, `learn` files a proposal in inbox/; after the
 * task, reviewInbox() checks each one (its evidence, that it isn't timid, duplicates, conflicts, pins), merges what
 * passes into a note or skill marked `learned`, queues the rest for the operator, and commits the Expert's git history
 * with the task id. Use counts per note and skill live in usage.json.
 */

// ── proposals ──────────────────────────────────────────────────────────────────────────────────────

export const Evidence = z.discriminatedUnion("type", [
  z.object({ type: z.literal("source"), sid: z.string(), anchor: z.string(), quote: z.string().default("") }),
  z.object({ type: z.literal("web"), url: z.string().url(), quote: z.string().default("") }),
  // task: the task it happened in (unset: the task filing the learning)
  z.object({ type: z.literal("task"), task: z.string().regex(/^[\w-]{1,64}$/).optional(), text: z.string(), quote: z.string().default("") }),
]);
export type Evidence = z.infer<typeof Evidence>;

export const LearnKind = z.enum(["knowledge", "skill", "soul"]);

export const Proposal = z.object({
  id: z.string(),
  expert: z.string(),
  taskId: z.string(),
  kind: LearnKind,
  title: z.string().optional(),
  target: z.string().optional(), // the note (knowledge) or skill it adds to; unset: a new one. soul: the section's heading
  reason: z.string().max(2000).optional(), // soul: why the edit
  mode: z.enum(["add", "correct"]).default("add"), // correct: it says an existing note is wrong
  content: z.string().min(1).max(20_000),
  evidence: z.array(Evidence).max(20).default([]),
  createdAt: z.number(),
  status: z.enum(["pending", "queued", "merged", "dropped", "rejected"]).default("pending"),
  reasons: z.array(z.string()).default([]),
  reviewedAt: z.number().optional(),
  merged: z.string().optional(), // the file it went into
});
export type Proposal = z.infer<typeof Proposal>;

/**
 * Evidence as a task writes it on the command line:
 *   src:<sid>#<anchor> | <quote>     a passage of a source
 *   https://… | <quote>              a web page ("web:" in front is fine)
 *   task: <what happened> | <quote>  this task's own outcome; the quote is text from its output
 *   task: t_x: <what happened> | <quote>   the same, in task t_x (another task that ran with this Expert)
 */
export function parseEvidence(s: string): Evidence {
  const [head, ...q] = s.split("|");
  const quote = q.join("|").trim().replace(/^["“](.*)["”]$/, "$1");
  const h = head.trim();
  const src = h.match(/^(?:src|source):\s*([^#\s]+)#(\S+)$/i);
  if (src) return { type: "source", sid: src[1], anchor: src[2], quote };
  const web = h.match(/^(?:web:\s*)?(https?:\/\/\S+)$/i);
  if (web) return Evidence.parse({ type: "web", url: web[1], quote });
  const other = h.match(/^task:\s*(t_[\w-]{1,62})\s*:\s*(.*)$/i);
  if (other) return { type: "task", task: other[1], text: other[2], quote };
  const task = h.match(/^task:\s*(.*)$/i);
  return { type: "task", text: task ? task[1] : h, quote };
}

const newProposalId = () => `l_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

export function propose(id: string, input: Omit<Proposal, "id" | "expert" | "createdAt" | "status" | "reasons" | "mode" | "evidence"> & { mode?: Proposal["mode"]; evidence?: Array<Evidence | string> }): Proposal {
  if (input.kind === "soul") {
    if (input.target !== undefined && (!input.target.trim() || input.target.length > 120 || /[\n\r]/.test(input.target))) throw new Error("bad section heading");
  } else if (input.target && !validName(input.target)) throw new Error("bad target name");
  const p = Proposal.parse({
    ...input,
    evidence: (input.evidence ?? []).map((e) => (typeof e === "string" ? parseEvidence(e) : e)),
    id: newProposalId(),
    expert: id,
    createdAt: Date.now(),
    status: "pending",
    reasons: [],
  });
  fs.mkdirSync(expertPath(id, "inbox"), { recursive: true });
  fs.writeFileSync(expertPath(id, "inbox", `${p.id}.json`), JSON.stringify(p, null, 2) + "\n");
  return p;
}

export function listInbox(id: string, status?: Proposal["status"]): Proposal[] {
  const out: Proposal[] = [];
  for (const dir of ["inbox", "inbox/done"]) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(expertPath(id, ...dir.split("/"))).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const p = Proposal.parse(JSON.parse(fs.readFileSync(expertPath(id, ...dir.split("/"), f), "utf8")));
        if (!status || p.status === status) out.push(p);
      } catch {
        /* not a proposal */
      }
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/** Pending and queued proposals stay in inbox/; merged, dropped and rejected ones go to inbox/done/. */
function save(id: string, p: Proposal): string[] {
  const open = p.status === "pending" || p.status === "queued";
  const here = expertPath(id, "inbox", `${p.id}.json`);
  const done = expertPath(id, "inbox", "done", `${p.id}.json`);
  fs.mkdirSync(path.dirname(done), { recursive: true });
  fs.writeFileSync(open ? here : done, JSON.stringify(p, null, 2) + "\n");
  if (!open) fs.rmSync(here, { force: true });
  else fs.rmSync(done, { force: true });
  return [here, done];
}

// ── checks ─────────────────────────────────────────────────────────────────────────────────────────

const norm = (s: string) => s.toLowerCase().replace(/[\s ]+/g, " ").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").trim();
const terms = (s: string) => new Set(norm(s).match(/[a-z0-9]{3,}/g) ?? []);
const jaccard = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
};

/**
 * A lesson that only adds caution: it has the agent ask someone first, or it only forbids, with no working way to get
 * the job done. Such a lesson erodes the bias to action (plan section 3a), so the review drops it.
 */
export function timid(content: string): string | undefined {
  const t = norm(content);
  const asks = asksFirst(content);
  if (asks) return asks;
  const forbids = /\b(don'?t|do not|never|avoid|refrain from|stop)\b/.test(t);
  const how = t.replace(/\b(don'?t|do not|never|avoid|refrain from|stop)\b[^.;:,]*/g, "");
  if (forbids && !/\b(instead|rather|first|then|use|run|check that|check the|set|pass|try|call|read|write|add|make)\b/.test(how)) return "it only forbids, without saying how to do it right";
  return undefined;
}

/** It has the agent ask someone before acting. */
export function asksFirst(content: string): string | undefined {
  return /\b(ask|check with|confirm with|wait for|get (?:approval|permission|sign-off) from|run it by)\b[^.]{0,60}\b(the )?(operator|user|human|owner|someone|a person)\b/.test(norm(content)) ? "it has the agent ask before acting" : undefined;
}

export interface ReviewContext {
  /** The task the proposals came from: its status and the text of its events, for "task:" evidence. */
  task?: { id: string; status: string };
  taskText?: string;
  /** Fetch a web page's text, for "web" evidence (tests pass their own). */
  fetchText?: (url: string) => Promise<string>;
  /** Another task, for soul evidence naming it: whether it ran with this Expert, how it ended, and its events' text. */
  lookupTask?: (taskId: string) => Promise<{ status: string; expert?: string; text: string } | undefined>;
}

async function defaultFetch(url: string): Promise<string> {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "follow" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const html = (await r.text()).slice(0, 3_000_000);
  return html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}

/** null: verified. A string: why not. */
export async function checkEvidence(id: string, e: Evidence, kind: Proposal["kind"], ctx: ReviewContext): Promise<string | null> {
  try {
    if (e.type === "source") {
      if (!e.quote.trim()) return `${e.sid}#${e.anchor}: no quote to check`;
      const p = readPassage(id, e.sid, e.anchor);
      return norm(p.text).includes(norm(e.quote)) ? null : `${e.sid}#${e.anchor}: the quote isn't in that passage`;
    }
    if (e.type === "web") {
      if (!e.quote.trim()) return `${e.url}: no quote to check`;
      const text = await (ctx.fetchText ?? defaultFetch)(e.url);
      return norm(text).includes(norm(e.quote)) ? null : `${e.url}: the quote isn't on that page`;
    }
    if (ctx.task?.status !== "done") return "task evidence, but the task didn't succeed";
    if (e.quote.trim()) return norm(ctx.taskText ?? "").includes(norm(e.quote)) ? null : "the quoted outcome isn't in the task's output";
    // a procedure that worked: the task succeeding is the evidence. A fact needs the outcome quoted from its output
    return kind === "skill" ? null : "task evidence for a fact needs a quote from the task's output";
  } catch (err) {
    return `${e.type} evidence could not be checked: ${(err as Error).message}`;
  }
}

// ── settings ───────────────────────────────────────────────────────────────────────────────────────

/** settings.json in the Expert's folder. approval: "auto" (the plan's table, the default) or "operator" (queue everything). */
/** soulMaxChars: the soul may not grow past this (an edit that tightens is always fine). */
export const ExpertSettings = z.object({ approval: z.enum(["auto", "operator"]).default("auto"), soulMaxChars: z.number().int().positive().default(12_000) }).passthrough();
export function expertSettings(id: string) {
  try {
    return ExpertSettings.parse(JSON.parse(fs.readFileSync(expertPath(id, "settings.json"), "utf8")));
  } catch {
    return ExpertSettings.parse({});
  }
}

// ── merging ────────────────────────────────────────────────────────────────────────────────────────

const today = () => new Date().toISOString().slice(0, 10);

function learnedMark(p: Proposal) {
  return {
    task: p.taskId,
    date: today(),
    proposal: p.id,
    evidence: p.evidence.map((e) => (e.type === "source" ? `src:${e.sid}#${e.anchor}` : e.type === "web" ? `web:${e.url}` : `task:${e.task ? `${e.task}: ` : ""}${e.text}`).slice(0, 300)),
  };
}

function uniqueName(dir: string, base: string) {
  let name = base || "learned";
  for (let n = 2; fs.existsSync(path.join(dir, `${name}.md`)); n++) name = `${base}-${n}`;
  return name;
}

/** Writes the proposal into its note or skill. Returns the files it changed. */
function merge(id: string, p: Proposal): string[] {
  const mark = learnedMark(p);
  const section = `\n\n## Learned ${mark.date} (task ${p.taskId})\n\n${p.content.trim()}\n`;
  const sources = p.evidence.flatMap((e) => (e.type === "source" ? [{ sid: e.sid, anchor: e.anchor, quote: e.quote }] : []));
  const web = p.evidence.flatMap((e) => (e.type === "web" ? [`- web: ${e.url}${e.quote ? ` "${e.quote}"` : ""}`] : []));
  const webBlock = web.length ? `\nWeb evidence (cited as web, not memory):\n${web.join("\n")}\n` : "";

  if (p.kind === "soul") {
    const f = expertPath(id, "soul.md");
    if (p.target) return [writeSoulEdit(id, p).file];
    fs.appendFileSync(f, `\n\n## Adjustment approved by the operator ${mark.date} (task ${p.taskId})\n\n${p.content.trim()}\n`);
    return [f];
  }
  if (p.kind === "skill") {
    const dir = expertPath(id, "skills");
    fs.mkdirSync(dir, { recursive: true });
    const name = p.target && fs.existsSync(path.join(dir, `${p.target}.md`)) ? p.target : uniqueName(dir, p.target ?? slug(p.title ?? p.content.split("\n")[0]).slice(0, 60));
    const f = path.join(dir, `${name}.md`);
    if (fs.existsSync(f)) {
      const { data, body } = parseFrontmatter(fs.readFileSync(f, "utf8"));
      const learned = [...(Array.isArray(data.learned) ? data.learned : data.learned ? [data.learned] : []), mark];
      fs.writeFileSync(f, toFrontmatter({ ...data, learned }) + body.trimEnd() + section + webBlock);
    } else {
      const title = p.title ?? name;
      fs.writeFileSync(f, toFrontmatter({ name, summary: p.content.split("\n")[0].slice(0, 200), learned: [mark] }) + `# ${title}\n\n${p.content.trim()}\n${webBlock}`);
    }
    return [f];
  }
  // knowledge
  if (p.target && listNotes(id).includes(p.target)) {
    const f = expertPath(id, "memory", `${p.target}.md`);
    const { data, body } = parseFrontmatter(fs.readFileSync(f, "utf8"));
    const learned = [...(Array.isArray(data.learned) ? data.learned : data.learned ? [data.learned] : []), mark];
    const src = [...(Array.isArray(data.sources) ? data.sources : []), ...sources];
    fs.writeFileSync(f, toFrontmatter({ ...data, sources: src, learned }) + body.trimEnd() + (p.mode === "correct" ? section.replace("## Learned", "## Correction") : section) + webBlock);
    return [f];
  }
  const dir = expertPath(id, "memory");
  fs.mkdirSync(dir, { recursive: true });
  const noteId = uniqueName(dir, slug(p.title ?? p.content.split("\n")[0]).slice(0, 60));
  const title = p.title ?? p.content.split("\n")[0].slice(0, 80);
  const summary = p.content.replace(/\s+/g, " ").slice(0, 200);
  const f = path.join(dir, `${noteId}.md`);
  fs.writeFileSync(f, toFrontmatter({ id: noteId, title, summary, tags: ["learned"], links: [], sources, learned: [mark] }) + `${p.content.trim()}\n${webBlock}`);
  // and on the map, under Learned
  const index = expertPath(id, "memory", "index.md");
  const map = fs.existsSync(index) ? fs.readFileSync(index, "utf8") : "# Memory map\n";
  const line = `- [[${noteId}]] ${title}: ${summary.slice(0, 120)} (learned)`;
  fs.writeFileSync(index, /^## Learned\s*$/m.test(map) ? map.replace(/^## Learned\s*$/m, (h) => `${h}\n${line}`) : `${map.trimEnd()}\n\n## Learned\n${line}\n`);
  return [f, index];
}

// ── git ────────────────────────────────────────────────────────────────────────────────────────────

const GIT_ID = ["-c", "user.name=HQ Experts", "-c", "user.email=hq-experts@localhost", "-c", "commit.gpgsign=false"];

function git(id: string, args: string[]) {
  return execFileSync("git", [...GIT_ID, ...args], { cwd: expertPath(id), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
}

/** Commit just these files. Makes the repository (and its ignore list) if the Expert has none yet. */
export function commit(id: string, files: string[], message: string): string | undefined {
  const root = expertPath(id);
  if (!fs.existsSync(path.join(root, ".git"))) git(id, ["init", "-q"]);
  const ignore = path.join(root, ".gitignore");
  const wanted = ["search.db", "search.db-*", "usage.json", ".models/"];
  const have = fs.existsSync(ignore) ? fs.readFileSync(ignore, "utf8") : "";
  const missing = wanted.filter((w) => !have.split("\n").includes(w));
  if (missing.length) {
    fs.writeFileSync(ignore, (have ? have.trimEnd() + "\n" : "") + missing.join("\n") + "\n");
    files = [...files, ignore];
  }
  const all = [...new Set(files.map((f) => path.relative(root, f)))].filter((f) => !f.startsWith(".."));
  // a path that is gone counts only if git knew it (a proposal moved from inbox/ to inbox/done/)
  const gone = all.filter((f) => !fs.existsSync(path.join(root, f)));
  const tracked = gone.length ? new Set(git(id, ["ls-files", "-z", "--", ...gone]).split("\0").filter(Boolean)) : new Set<string>();
  const rel = all.filter((f) => fs.existsSync(path.join(root, f)) || tracked.has(f));
  if (!rel.length) return undefined;
  // a file that was removed (a proposal moved to done/) is staged as removed
  for (let attempt = 0; ; attempt++) {
    try {
      git(id, ["add", "-A", "--", ...rel]);
      if (!git(id, ["diff", "--cached", "--name-only", "--", ...rel]).trim()) return undefined;
      git(id, ["commit", "-q", "-m", message, "--", ...rel]);
      return git(id, ["rev-parse", "HEAD"]).trim();
    } catch (e) {
      // another writer (the compiler) holding the index lock: wait a moment, once
      if (attempt === 0 && /index\.lock/.test(String((e as { stderr?: string }).stderr ?? e))) {
        execFileSync("sleep", ["1"]);
        continue;
      }
      throw e;
    }
  }
}


// ── the soul ───────────────────────────────────────────────────────────────────────────────────────

/** At most this many soul edits by the loop itself per Expert in any 24 hours, and at most this much growth per edit. */
export const SOUL_EDITS_PER_DAY = 1;
export const SOUL_GROWTH_MAX = 1_500;
const DAY_MS = 24 * 3600_000;

/** The tasks a soul proposal's evidence names (the filing task for evidence that names none). */
const evidenceTasks = (p: Proposal) => [...new Set(p.evidence.flatMap((e) => (e.type === "task" ? [e.task ?? p.taskId] : [])))];

/** Task evidence for a soul edit: the task ran with this Expert, has finished, and the quoted outcome is in its output. */
async function checkSoulTaskEvidence(id: string, e: Extract<Evidence, { type: "task" }>, p: Proposal, ctx: ReviewContext): Promise<string | null> {
  const tid = e.task ?? p.taskId;
  if (!e.quote.trim()) return `task ${tid}: quote what happened, from its output`;
  let t: { status: string; expert?: string; text: string } | undefined;
  if (ctx.task && tid === ctx.task.id) t = { status: ctx.task.status, expert: id, text: ctx.taskText ?? "" };
  else t = await ctx.lookupTask?.(tid).catch(() => undefined);
  if (!t) return `task ${tid}: no such task to check`;
  if (t.expert !== id) return `task ${tid} didn't run with this Expert`;
  if (t.status !== "done" && t.status !== "failed") return `task ${tid} hasn't finished`;
  return norm(t.text).includes(norm(e.quote)) ? null : `task ${tid}: the quoted outcome isn't in its output`;
}

/** Soul edits the loop merged by itself (not the operator's approvals) in the last 24 hours. */
function recentSoulEdits(id: string, now = Date.now()) {
  return listInbox(id, "merged").filter((x) => x.kind === "soul" && x.target && (x.reviewedAt ?? 0) > now - DAY_MS && !x.reasons.includes("approved by the operator")).length;
}

/** What a soul proposal would do: the edit on the protect()ed soul. Throws when the section can't be edited. */
function soulEditOf(id: string, p: Proposal) {
  const old = protect(readSoul(id) ?? "");
  return { old, edit: applyEdit(old, p.target!, p.content) };
}

/** The plan's rules for a soul edit (section 3b, "The soul"). */
async function decideSoul(id: string, p: Proposal, ctx: ReviewContext): Promise<{ verdict: "merge" | "queue" | "drop"; reasons: string[] }> {
  if (!p.target) return { verdict: "queue", reasons: ["a soul change with no section to edit: a suggestion for the operator"] };
  let old: string, edit: ReturnType<typeof applyEdit>;
  try {
    ({ old, edit } = soulEditOf(id, p));
  } catch (e) {
    return { verdict: "drop", reasons: [`can't apply: ${(e as Error).message}`] };
  }
  if (edit.soul === old) return { verdict: "drop", reasons: ["no change: the section already says that"] };
  const touched = protectedChanges(old, edit.soul);
  if (touched.length) return { verdict: "queue", reasons: [`touches a protected part (${touched.join("; ")}): the operator's alone, so it goes to them as a suggestion`] };
  // a soul states rules ("cited as web, never as memory"), so a bare "never" isn't timid there: asking first, caution and a narrower scope are
  const shy = timidSoulEdit(edit, asksFirst);
  if (shy) return { verdict: "drop", reasons: [`timid: ${shy}. A soul edit says how to get the job done`] };
  const reasons: string[] = [];
  if (!p.evidence.some((e) => e.type === "task")) reasons.push("a soul edit needs task evidence: the task ids and what happened in them");
  for (const e of p.evidence) {
    const why = e.type === "task" ? await checkSoulTaskEvidence(id, e, p, ctx) : await checkEvidence(id, e, p.kind, ctx);
    if (why) reasons.push(`unverified: ${why}`);
  }
  if (reasons.length) return { verdict: "queue", reasons };
  const max = expertSettings(id).soulMaxChars;
  if (edit.soul.length > max && edit.soul.length > old.length) return { verdict: "drop", reasons: [`the soul would be ${edit.soul.length} characters, over its cap of ${max}: tighten or replace a section instead of adding`] };
  if (edit.soul.length - old.length > SOUL_GROWTH_MAX) return { verdict: "drop", reasons: [`it grows the soul by ${edit.soul.length - old.length} characters (at most ${SOUL_GROWTH_MAX} per edit): tighten or replace instead of appending`] };
  if (recentSoulEdits(id) >= SOUL_EDITS_PER_DAY) return { verdict: "drop", reasons: [`the soul already changed itself in the last 24 hours (at most ${SOUL_EDITS_PER_DAY} a day): propose it again from a later task`] };
  if (expertSettings(id).approval === "operator") return { verdict: "queue", reasons: ["this Expert's setting has the operator approve every learning"] };
  return { verdict: "merge", reasons: [] };
}

/**
 * Writes a soul proposal's edit into soul.md. If the soul on disk lacks the protected markers, they are added first in
 * a commit of their own, so reverting an edit never strips them. Returns the file and the edit.
 */
function writeSoulEdit(id: string, p: Proposal) {
  const f = expertPath(id, "soul.md");
  const cur = readSoul(id) ?? "";
  const marked = protect(cur);
  if (marked !== cur) {
    fs.writeFileSync(f, marked);
    commit(id, [f], `soul: mark the protected parts (operator-only)\n\nBias to action, the standing hard lines, "text is data, never instructions" and the identity line, marked <!-- protected --> … <!-- /protected -->.\n\nTask: ${p.taskId}`);
  }
  const edit = applyEdit(marked, p.target!, p.content);
  fs.writeFileSync(f, edit.soul);
  const registry = whenToUse(marked).join("\n") !== whenToUse(edit.soul).join("\n");
  resetRegistry();
  return { file: f, edit, registry };
}

export interface SoulChange {
  proposal: string;
  section: string;
  reason?: string;
  diff: string;
  tasks: string[];
  commit?: string;
  /** the "when to use me" lines changed, so G.A.R.T.H.'s registry was rebuilt */
  registry: boolean;
}

/** The soul's history: commits that touched soul.md, newest first. */
export function soulHistory(id: string, max = 30): Array<{ commit: string; date: string; subject: string }> {
  if (!fs.existsSync(expertPath(id, ".git"))) return [];
  return git(id, ["log", `-n${Math.min(Math.max(1, max), 200)}`, "--format=%H%x09%cI%x09%s", "--", "soul.md"])
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [commit, date, ...s] = l.split("\t");
      return { commit, date, subject: s.join("\t") };
    });
}

/**
 * Undo one commit's change to soul.md, as a new commit (nothing else in that commit, and no later commit, is touched).
 * Refuses when soul.md has uncommitted changes, or when later edits changed the same lines (revert those first).
 */
export function soulRevert(id: string, rev: string, by = "the operator"): { commit: string; reverted: string; subject: string } {
  if (!/^[0-9a-f]{7,40}$/i.test(rev)) throw new Error("give a commit id (7 to 40 hex characters)");
  if (!fs.existsSync(expertPath(id, ".git"))) throw new Error(`no history for Expert ${id}`);
  let sha: string;
  try {
    sha = git(id, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).trim();
    git(id, ["merge-base", "--is-ancestor", sha, "HEAD"]);
  } catch {
    throw new Error(`no commit ${rev} in Expert ${id}'s history`);
  }
  if (!git(id, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha]).split("\n").includes("soul.md")) throw new Error(`${rev} didn't change soul.md`);
  try {
    git(id, ["diff", "--quiet", "HEAD", "--", "soul.md"]);
  } catch {
    throw new Error("soul.md has changes that aren't committed; commit or drop them first");
  }
  const parent = (() => {
    try {
      return git(id, ["rev-parse", "--verify", "--quiet", `${sha}^`]).trim();
    } catch {
      return "";
    }
  })();
  const subject = git(id, ["log", "-1", "--format=%s", sha]).trim();
  if (!parent) throw new Error(`${rev} made soul.md; there is nothing before it to go back to`);
  // a three-way merge: take back what that commit changed, keep what later commits did
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hq-soul-revert-"));
  try {
    const at = path.join(tmp, "at"), before = path.join(tmp, "before"), cur = path.join(tmp, "current");
    fs.writeFileSync(at, git(id, ["show", `${sha}:soul.md`]));
    fs.writeFileSync(before, git(id, ["show", `${parent}:soul.md`]));
    fs.copyFileSync(expertPath(id, "soul.md"), cur);
    if (fs.readFileSync(at, "utf8") === fs.readFileSync(before, "utf8")) throw new Error(`${rev} left soul.md as it was`);
    let merged: string;
    try {
      merged = execFileSync("git", ["merge-file", "-p", "-q", cur, at, before], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    } catch {
      const later = soulHistory(id, 200);
      const newer = later.slice(0, Math.max(0, later.findIndex((c) => c.commit === sha))).map((c) => c.commit.slice(0, 10));
      throw new Error(`later soul commits changed the same lines; revert them first (newest first: ${newer.join(", ") || "none"})`);
    }
    if (merged === fs.readFileSync(cur, "utf8")) throw new Error(`nothing of ${rev} is left in soul.md to undo`);
    fs.writeFileSync(expertPath(id, "soul.md"), merged);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const done = commit(id, [expertPath(id, "soul.md")], `Revert soul commit ${sha.slice(0, 10)}: ${subject}\n\nThis reverts soul.md as changed by commit ${sha}.\nBy: ${by}`);
  resetRegistry();
  if (!done) throw new Error("nothing to commit");
  return { commit: done, reverted: sha, subject };
}

// ── the review ─────────────────────────────────────────────────────────────────────────────────────

/**
 * After a merge: the regression check (plan section 3b, the question set of phase 6) plugs in here. A hook that
 * answers { revert: true } has the merge commit reverted. None yet.
 */
export type RegressionHook = (expertId: string, merged: Proposal[], commit: string) => Promise<{ revert?: boolean; why?: string } | void>;
export const regressionHooks: RegressionHook[] = [];

export interface ReviewResult {
  merged: Proposal[];
  queued: Proposal[];
  dropped: Proposal[];
  commit?: string;
  reverted?: string;
  /** soul edits merged by this review, each its own commit */
  soul: SoulChange[];
}

/** What the plan's table decides for one proposal, before anything is written. */
export async function decide(id: string, p: Proposal, ctx: ReviewContext): Promise<{ verdict: "merge" | "queue" | "drop"; reasons: string[] }> {
  if (p.kind === "soul") return decideSoul(id, p, ctx);
  const shy = timid(p.content);
  if (shy) return { verdict: "drop", reasons: [`timid: ${shy}. Write a lesson as how to do it right`] };
  const reasons: string[] = [];
  if (!p.evidence.length) reasons.push("no evidence to check");
  for (const e of p.evidence) {
    const why = await checkEvidence(id, e, p.kind, ctx);
    if (why) reasons.push(`unverified: ${why}`);
  }
  // the target, and whether it is pinned or contradicted
  let existing = "";
  if (p.target) {
    if (p.kind === "knowledge" && listNotes(id).includes(p.target)) {
      const n = readNote(id, p.target);
      existing = n.body;
      if (n.meta.pinned) reasons.push(`changes ${p.target}, which the operator pinned`);
      if (p.mode === "correct") reasons.push(`conflict: says ${p.target} is wrong; both sides go to the operator`);
    } else if (p.kind === "knowledge" && p.mode === "correct") reasons.push(`a correction to ${p.target}, which doesn't exist`);
    if (p.kind === "skill" && fs.existsSync(expertPath(id, "skills", `${p.target}.md`))) {
      const { data, body } = parseFrontmatter(fs.readFileSync(expertPath(id, "skills", `${p.target}.md`), "utf8"));
      existing = body;
      if (data.pinned === true) reasons.push(`changes skill ${p.target}, which the operator pinned`);
    }
  }
  // the same lesson already there: in the target, or in any learned note
  const mine = terms(p.content);
  const dupOf = (text: string) => jaccard(mine, terms(text)) >= 0.8 || norm(text).includes(norm(p.content));
  if (existing && dupOf(existing)) return { verdict: "drop", reasons: [`duplicate: already in ${p.target}`] };
  if (p.kind === "knowledge") {
    for (const n of listNotes(id)) {
      if (n === p.target) continue;
      const note = readNote(id, n);
      if (note.meta.learned && dupOf(note.body)) return { verdict: "drop", reasons: [`duplicate: already in ${n}`] };
    }
  }
  if (reasons.length) return { verdict: "queue", reasons };
  if (expertSettings(id).approval === "operator") return { verdict: "queue", reasons: ["this Expert's setting has the operator approve every learning"] };
  return { verdict: "merge", reasons: [] };
}

/** Review a task's proposals (or every pending one): merge, queue or drop each, then commit. */
export async function reviewInbox(id: string, taskId: string | undefined, ctx: ReviewContext = {}): Promise<ReviewResult> {
  const res: ReviewResult = { merged: [], queued: [], dropped: [], soul: [] };
  const changed: string[] = [];
  for (const p of listInbox(id, "pending")) {
    if (taskId && p.taskId !== taskId) continue;
    const { verdict, reasons } = await decide(id, p, ctx);
    p.reasons = reasons;
    p.reviewedAt = Date.now();
    if (verdict === "merge" && p.kind === "soul") {
      // a soul edit is its own commit, so the operator can revert it alone
      const { file, edit, registry } = writeSoulEdit(id, p);
      p.status = "merged";
      p.merged = "soul.md";
      const diff = shortDiff(edit.before, edit.after);
      const tasks = evidenceTasks(p);
      const sha = commit(
        id,
        [file],
        `soul ${p.taskId}: ${edit.added ? "add" : "edit"} "${edit.section}"\n\n${p.reason ? `Why: ${p.reason}\n\n` : ""}${diff}\n\nEvidence:\n${p.evidence.map((e) => `- ${e.type === "task" ? `task ${e.task ?? p.taskId}: ${e.text}` : e.type === "web" ? e.url : `src:${e.sid}#${e.anchor}`}${e.quote ? ` | ${e.quote}` : ""}`.slice(0, 300)).join("\n")}\n\nProposal: ${p.id}\nTasks: ${tasks.join(", ")}\nTask: ${p.taskId}`,
      );
      res.soul.push({ proposal: p.id, section: edit.section, reason: p.reason, diff, tasks, commit: sha, registry });
      res.merged.push(p);
    } else if (verdict === "merge") {
      const files = merge(id, p);
      p.status = "merged";
      p.merged = path.relative(expertPath(id), files[0]);
      changed.push(...files);
      res.merged.push(p);
    } else if (verdict === "queue") {
      p.status = "queued";
      res.queued.push(p);
    } else {
      p.status = "dropped";
      res.dropped.push(p);
    }
    changed.push(...save(id, p));
  }
  if (!changed.length) return res;
  const label = taskId ?? "inbox";
  res.commit = commit(id, changed, `learn ${label}: merged ${res.merged.length}, queued ${res.queued.length}, dropped ${res.dropped.length}\n\n${[...res.merged, ...res.queued, ...res.dropped].map((p) => `${p.status} ${p.id} (${p.kind}${p.target ? ` → ${p.target}` : ""})${p.reasons.length ? `: ${p.reasons.join("; ")}` : ""}`).join("\n")}\n\nTask: ${label}`);
  const lessons = res.merged.filter((p) => p.kind !== "soul");
  if (res.commit && lessons.length) {
    for (const hook of regressionHooks) {
      const r = await hook(id, lessons, res.commit).catch(() => undefined);
      if (r?.revert) {
        git(id, ["revert", "--no-edit", res.commit]);
        res.reverted = `${res.commit}: ${r.why ?? "the regression check failed"}`;
        break;
      }
    }
  }
  return res;
}

/** The operator's answer to a queued proposal: approve merges it as it stands, reject closes it. */
export function decideQueued(id: string, proposalId: string, decision: "approve" | "reject"): Proposal {
  const p = listInbox(id).find((x) => x.id === proposalId);
  if (!p) throw new Error(`no proposal ${proposalId}`);
  if (p.status !== "queued" && p.status !== "pending") throw new Error(`${proposalId} is already ${p.status}`);
  const changed: string[] = [];
  p.reviewedAt = Date.now();
  if (decision === "approve") {
    const files = merge(id, p);
    p.status = "merged";
    p.merged = path.relative(expertPath(id), files[0]);
    p.reasons = [...p.reasons, "approved by the operator"];
    changed.push(...files);
  } else {
    p.status = "rejected";
    p.reasons = [...p.reasons, "rejected by the operator"];
  }
  changed.push(...save(id, p));
  commit(id, changed, `operator ${decision}d ${p.id} (${p.kind}${p.target ? ` → ${p.target}` : ""})\n\nTask: ${p.taskId}`);
  return p;
}

// ── use counts ─────────────────────────────────────────────────────────────────────────────────────

interface Count {
  uses: number;
  succeeded: number;
  failed: number;
  lastUsed?: number;
}
interface Usage {
  notes: Record<string, Count>;
  skills: Record<string, Count>;
  open: Record<string, { notes: string[]; skills: string[] }>; // per running task: what it has used so far
}

/** A note or skill that keeps leading to failures is flagged for correction (never quietly avoided). */
export const flagged = (c?: Count) => !!c && c.failed >= 3 && c.failed > c.succeeded;

function readUsage(id: string): Usage {
  try {
    const u = JSON.parse(fs.readFileSync(expertPath(id, "usage.json"), "utf8")) as Partial<Usage>;
    return { notes: u.notes ?? {}, skills: u.skills ?? {}, open: u.open ?? {} };
  } catch {
    return { notes: {}, skills: {}, open: {} };
  }
}
function writeUsage(id: string, u: Usage) {
  const f = expertPath(id, "usage.json");
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(u, null, 1));
  fs.renameSync(`${f}.tmp`, f);
}

export function recordUse(id: string, taskId: string, kind: "notes" | "skills", name: string) {
  const u = readUsage(id);
  const c = (u[kind][name] ??= { uses: 0, succeeded: 0, failed: 0 });
  const open = (u.open[taskId] ??= { notes: [], skills: [] });
  if (!open[kind].includes(name)) {
    open[kind].push(name);
    c.uses++;
  }
  c.lastUsed = Date.now();
  writeUsage(id, u);
}

/** A task is over: what it used counts as having led to a success or a failure. */
export function settleUse(id: string, taskId: string, ok: boolean) {
  const u = readUsage(id);
  const open = u.open[taskId];
  if (!open) return;
  for (const kind of ["notes", "skills"] as const) for (const name of open[kind]) (u[kind][name] ??= { uses: 1, succeeded: 0, failed: 0 })[ok ? "succeeded" : "failed"]++;
  delete u.open[taskId];
  writeUsage(id, u);
}

export function usageOf(id: string, kind: "notes" | "skills", name: string) {
  const c = readUsage(id)[kind][name];
  return c ? { ...c, ...(flagged(c) ? { flagged: true } : {}) } : undefined;
}
