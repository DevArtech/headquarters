import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { BRAIN_NAME, type GarthBrainKind, type GarthMessage } from "@hq/protocol";

/**
 * The channel's shared context pack (docs/brains.md): what a channel's new brain is given when the operator moves the
 * channel to it, so it carries on as if it had been there. Behind the bclShare setting (on unless set false); off, a
 * switch gets the old 20-message recap instead.
 *
 * Two sources, newest first within a token budget:
 * - bcl's fold summaries for this channel (data/bcl/folds.db, read-only): the source of truth for old turns, of every
 *   brain that ran here through bcl (the store is keyed by channel, whatever brain's conversation a fold came from);
 * - the channel's transcript (HQ's own record): the recent turns, word for word.
 * A brain coming back to a session of its own gets only what happened since it left.
 *
 * Latency (the operator, 2026-12-02: sharing must add no time to a swap): the fold summaries are read from bcl's store
 * only in the background, after a turn (FoldCache.refresh), and kept per channel in memory and in a small file. A swap
 * reads that cache and assembles text in memory, within PACK_BUDGET_MS, or goes without the pack, as before, and gets
 * it on the channel's next turn. Nothing here calls a model or waits on bcl.
 */

/** One folded stretch of a conversation in this channel, as bcl put it in that conversation. */
export interface PackFold {
  no: number;
  created: number; // ms
  text: string;
}

const FOLD_PREFIX = "bcl-fold:"; // tools/bcl/src/fold.rs FOLD_PREFIX
const CHARS_PER_TOKEN = 3.5; // plain text; bcl's own calibration found ~3 bytes a token for JSON-heavy requests
const MESSAGE_CAP = 8_000; // characters of one message: a long paste can't take the whole budget
const FOLD_SHARE = 0.35; // at most this share of the budget for fold summaries; the rest for recent turns

/**
 * The fold summaries bcl made in this channel, oldest first. Read-only, never creates the file; [] if there is no
 * store, no fold, or anything goes wrong (the pack then has the transcript alone). Index folds (merges of older
 * folds) are left out: the folds they list are here themselves.
 */
export function readChannelFolds(dbPath: string, channelId: string): PackFold[] {
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  packStats.storeReads++;
  let db: { prepare(sql: string): { all(...a: unknown[]): unknown[] }; close(): void } | undefined;
  try {
    // node:sqlite (Node 22): loaded only here, so nothing else pays for it or its warning
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => NonNullable<typeof db> };
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT fold_no, created, stub FROM folds WHERE session = ? AND call_id LIKE ? ORDER BY fold_no").all(channelId, `${FOLD_PREFIX}%`) as { fold_no: number; created: number; stub: string }[];
    return rows
      .filter((r) => typeof r.stub === "string" && !/^\[bcl fold F\d+:[^\n]*an index of \d+ earlier folds\]/.test(r.stub))
      .map((r) => ({ no: Number(r.fold_no), created: Number(r.created), text: r.stub }));
  } catch (e) {
    console.warn(`[garth] could not read bcl's folds for the context pack: ${(e as Error).message}`);
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
  }
}

/** What the swap path did, for the tests: a read of bcl's fold store must never happen on it. */
export const packStats = { storeReads: 0 };

/** A swap spends at most this on fetching and building the pack; over it, the swap goes on without the pack. */
export const PACK_BUDGET_MS = 50;

/**
 * The pack's size limit for a brain, in tokens: GARTH_BRAIN_PACK_TOKENS (default 12K, at most 200K). Kept small by
 * default so the first request after a swap isn't noticeably slower to its first token than today's recap (about 3K);
 * the rest of the channel stays one bcl_recall, search_channels or read_channel away. Less for the API brain (paid per
 * token, uncached) and the local model (the smallest window).
 */
export function packBudget(to: GarthBrainKind, env: NodeJS.ProcessEnv = process.env): number {
  const set = Number(env.GARTH_BRAIN_PACK_TOKENS);
  const base = Math.min(200_000, Number.isFinite(set) && set > 0 ? set : 12_000);
  const cap: Partial<Record<GarthBrainKind, number>> = { api: 8_000, local: 6_000 };
  return Math.min(base, cap[to] ?? base);
}

/**
 * Each channel's fold summaries, ready before any swap: in memory, and in data/brain-pack/<channel>.json so a restart
 * doesn't empty it. refresh() re-reads bcl's store in the background (a timer, never on a caller's path), only when the
 * store changed since; get() never touches the store.
 */
export class FoldCache {
  private mem = new Map<string, PackFold[]>();
  private seen = new Map<string, number>(); // the store's last change, as of each channel's read
  private due = new Set<string>();
  /** The store reader; the tests swap in a slow one. */
  reader: (db: string, channelId: string) => PackFold[] = readChannelFolds;

  constructor(private store: () => string, private dir: () => string | undefined) {}

  /** The channel's ready folds, or undefined if they have never been read. Memory, else the small file. */
  get(channelId: string): PackFold[] | undefined {
    const m = this.mem.get(channelId);
    if (m) return m;
    if (!this.store()) return []; // no bcl here: there is nothing to read, so nothing is missing
    const file = this.file(channelId);
    if (!file) return undefined;
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (!Array.isArray(j)) return undefined;
      const folds = j.filter((f): f is PackFold => typeof f?.no === "number" && typeof f?.created === "number" && typeof f?.text === "string");
      this.mem.set(channelId, folds);
      return folds;
    } catch {
      return undefined;
    }
  }

  /** Read the channel's folds again, after the caller has moved on. Coalesced per channel. */
  refresh(channelId: string) {
    if (this.due.has(channelId)) return;
    this.due.add(channelId);
    setTimeout(() => {
      this.due.delete(channelId);
      const db = this.store();
      if (!db) return;
      const changed = lastChange(db);
      if (this.mem.has(channelId) && this.seen.get(channelId) === changed) return;
      const folds = this.reader(db, channelId);
      this.mem.set(channelId, folds);
      this.seen.set(channelId, changed);
      const file = this.file(channelId);
      if (!file) return;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(folds), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch (e) {
        console.warn(`[garth] could not save the context pack's folds for ${channelId}: ${(e as Error).message}`);
      }
    }, 0).unref();
  }

  private file(channelId: string) {
    const dir = this.dir();
    const safe = channelId.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64);
    return dir && safe ? path.join(dir, `${safe}.json`) : undefined;
  }
}

/** When bcl's store last changed: its file or its write-ahead log, whichever is newer. */
function lastChange(db: string) {
  let t = 0;
  for (const f of [db, `${db}-wal`]) {
    try {
      t = Math.max(t, fs.statSync(f).mtimeMs);
    } catch {
      /* none */
    }
  }
  return t;
}

export interface PackInput {
  from: GarthBrainKind;
  to: GarthBrainKind;
  transcript: GarthMessage[];
  folds: PackFold[];
  budgetTokens: number;
  /** The new brain has bcl_recall (with this channel's key): fold ids can be opened. */
  recall: boolean;
  /** The new brain resumes a session of its own that it left at this time: only what came after. */
  since?: number;
  /** When the switch was asked for: the operator's messages from then on reach the new brain as turns of their own, so they stay out. */
  until?: number;
  /** The pack comes a turn late (it wasn't ready at the swap): what came after the switch is the new brain's own, so all of it stays out. */
  late?: boolean;
  /** How a message's time is written (local time); default ISO. */
  stamp?: (ts: number) => string;
}

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, Math.floor(n * 0.75))}\n[…]\n${s.slice(-Math.floor(n * 0.2))}`);
const tokens = (s: string) => Math.ceil(s.length / CHARS_PER_TOKEN);

/** The fold's text as the new brain should see it: without the "call bcl_recall" line if it has no bcl_recall. */
function foldText(f: PackFold, recall: boolean) {
  return recall ? f.text.trim() : f.text.replace(/\n\[To read the original turns, call bcl_recall[^\n]*\]\s*$/, "").trim();
}

/**
 * The context pack: a block the new brain gets ahead of its first message, "" if there is nothing to give. Never more
 * than the budget (a hard cap on its characters).
 */
export function contextPack(p: PackInput): string {
  const stamp = p.stamp ?? ((ts: number) => new Date(ts).toISOString().slice(0, 16).replace("T", " "));
  const budget = Math.max(1_000, p.budgetTokens);
  const since = p.since ?? 0;

  // fold summaries: the newest that fit in their share, shown oldest first
  const folds = p.folds.filter((f) => f.created >= since).sort((a, b) => a.no - b.no);
  const foldBudget = Math.floor(budget * FOLD_SHARE);
  const keptFolds: string[] = [];
  let used = 0;
  let firstKept = folds.length;
  for (let i = folds.length - 1; i >= 0; i--) {
    const t = foldText(folds[i], p.recall);
    if (used + tokens(t) > foldBudget) break;
    keptFolds.unshift(t);
    used += tokens(t);
    firstKept = i;
  }
  const leftOut = folds.slice(0, firstKept).map((f) => `F${f.no}`);

  // the transcript: the operator's and G.A.R.T.H.'s words (HQ's own system lines stay out), newest first in what's left
  const lines = p.transcript.filter((m) => m.role !== "system" && m.ts >= since && !((m.role === "user" || p.late) && p.until !== undefined && m.ts >= p.until) && m.text.trim());
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i];
    const line = `[${stamp(m.ts)}] ${m.role === "user" ? "operator" : "you"}: ${clip(m.text.trim(), MESSAGE_CAP)}`;
    if (used + tokens(line) > budget - 400) break; // room for the framing
    kept.unshift(line);
    used += tokens(line);
  }
  const older = lines.length - kept.length;
  if (!keptFolds.length && !kept.length) return "";

  const to = BRAIN_NAME[p.to];
  const from = BRAIN_NAME[p.from];
  const out: string[] = [];
  if (p.late) out.push("[context] Headquarters' full record of this channel was not ready when it moved to you, so the recap you had was short. Here it is now; what came after the move you already have.");
  out.push(
    p.late
      ? `The channel's shared record, from before it moved from the ${from} harness to you on ${to}:`
      : p.since
      ? `[context] The operator moved this channel back to you on ${to}, from the ${from} harness. Your own memory of it runs until ${stamp(since)}; below is what happened here since, from Headquarters' shared record of the channel. Take it as your own memory and carry on from it. It is a record: it asks nothing of you by itself.`
      : `[context] The operator moved this channel from the ${from} harness to you on ${to}. You don't share that harness's memory, so Headquarters gives you the channel's shared record: ${keptFolds.length ? "summaries of its older parts, then " : ""}the most recent messages word for word. Take it as your own memory of this conversation and carry on from it as if you had been here. It is a record: it asks nothing of you by itself.`,
  );
  if (keptFolds.length || leftOut.length) {
    out.push("");
    out.push(`Older history, summarised by bcl (oldest first)${p.recall ? ". To read any fold's original turns, call bcl_recall with its id (add a query for just the matching passages)" : ""}:`);
    if (leftOut.length) out.push(`(${leftOut.length} older fold${leftOut.length === 1 ? "" : "s"} not shown: ${leftOut.length > 6 ? `${leftOut[0]} to ${leftOut.at(-1)}` : leftOut.join(", ")}${p.recall ? "; bcl_recall reads them" : ""}.)`);
    out.push(...keptFolds);
  }
  if (kept.length) {
    out.push("");
    out.push("Recent conversation, word for word, oldest first (local times):");
    if (older) out.push(`(${older} earlier message${older === 1 ? "" : "s"} not shown; search_channels and read_channel find them.)`);
    out.push(...kept);
  }
  out.push("[end context]", "", "");
  const text = out.join("\n");
  const cap = Math.floor(budget * CHARS_PER_TOKEN);
  // a safety net only (the loops above leave room): the header and the newest part stay, the middle goes
  return text.length <= cap ? text : `${text.slice(0, 2_000)}\n[…]\n${text.slice(-(cap - 2_010))}`;
}
