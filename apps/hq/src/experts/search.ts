import crypto from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { models as currentModels, type Models } from "./models.js";
import {
  anchorOnly,
  expertPath,
  listNotes,
  listSources,
  parseAnchors,
  readCatalog,
  readNote,
  readSourceMeta,
  readSourceText,
  themeNotes,
  type CatalogEntry,
} from "./store.js";

/**
 * Searching an Expert's sources when its memory falls short (docs/experts-plan.md section 3): grep over every
 * source's text.md, a catalog filter, and hybrid search in search.db (BM25 through FTS5 plus embedding cosine,
 * fused by Reciprocal Rank Fusion, then a cross-encoder rerank of the top 50).
 */

// ── scope ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * What a search covers: "all" (the default); "note:<id>", the sources that note cites; "theme:<name>", the notes in
 * that theme's map and the sources they cite; "sid:<a>,<b>", those sources.
 */
export interface Scope {
  sources?: Set<string>; // unset: every source
  notes?: Set<string>; // unset: every note
}

export function resolveScope(id: string, scope?: string): Scope {
  const s = scope?.trim();
  if (!s || s === "all") return {};
  const [kind, ...rest] = s.split(":");
  const arg = rest.join(":").trim();
  if (!arg) throw new Error(`bad scope ${s}: use all, note:<id>, theme:<name> or sid:<sid>[,<sid>]`);
  if (kind === "sid") return { sources: new Set(arg.split(",").map((x) => x.trim()).filter(Boolean)), notes: new Set() };
  const noteIds = kind === "note" ? [arg] : kind === "theme" ? themeNotes(id, arg) : undefined;
  if (!noteIds) throw new Error(`bad scope ${s}: use all, note:<id>, theme:<name> or sid:<sid>[,<sid>]`);
  const sources = new Set<string>();
  for (const n of noteIds) for (const src of readNote(id, n).meta.sources) sources.add(src.sid);
  return { sources, notes: new Set(noteIds) };
}

// ── grep ───────────────────────────────────────────────────────────────────────────────────────────

export interface GrepMatch {
  sid: string;
  title?: string;
  anchor: string;
  line: number; // 1-based, in text.md
  lines: string[]; // the match with up to `context` lines either side; the matching line starts with "> "
}

export const GREP_MAX = 200;
export const GREP_PER_SOURCE = 20;
const LINE_CAP = 2000;

/**
 * A phrase (case-insensitive, the default) or a regular expression over every source's text.md in scope. Each match
 * carries the anchor in effect at its line. Capped at `max` matches (default 30, at most 200) and 20 per source.
 */
export function grep(id: string, pattern: string, opts: { scope?: string; regex?: boolean; max?: number; context?: number } = {}) {
  if (!pattern.trim()) throw new Error("empty pattern");
  let re: RegExp;
  try {
    re = opts.regex ? new RegExp(pattern, "i") : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "i");
  } catch (e) {
    throw new Error(`bad regular expression: ${(e as Error).message}`);
  }
  const max = Math.max(1, Math.min(GREP_MAX, Math.floor(opts.max ?? 30)));
  const context = Math.max(0, Math.min(5, Math.floor(opts.context ?? 1)));
  const scope = resolveScope(id, opts.scope);
  const titles = new Map(readCatalog(id).map((c) => [c.id, c.title]));
  const matches: GrepMatch[] = [];
  let total = 0;
  let searched = 0;
  for (const sid of listSources(id)) {
    if (scope.sources && !scope.sources.has(sid)) continue;
    const text = readSourceText(id, sid);
    if (text === undefined) continue;
    searched++;
    const lines = text.split("\n");
    const anchors = parseAnchors(text).filter((x) => !x.alias);
    let a = 0;
    let anchor = "start";
    let inSource = 0;
    for (let i = 0; i < lines.length; i++) {
      while (a < anchors.length && anchors[a].line <= i) anchor = anchors[a++].id;
      const l = lines[i].length > LINE_CAP ? lines[i].slice(0, LINE_CAP) : lines[i];
      if (anchorOnly(l) || !re.test(l)) continue;
      total++;
      if (matches.length >= max || inSource >= GREP_PER_SOURCE) continue;
      inSource++;
      const from = Math.max(0, i - context);
      const shown = lines.slice(from, i + context + 1).map((x, j) => (from + j === i ? "> " : "  ") + (x.length > 500 ? x.slice(0, 500) + "…" : x));
      matches.push({ sid, ...(titles.get(sid) ? { title: titles.get(sid) } : {}), anchor, line: i + 1, lines: shown });
    }
  }
  return { matches, total, searched, ...(total > matches.length ? { truncated: true } : {}) };
}

// ── catalog ────────────────────────────────────────────────────────────────────────────────────────

export interface CatalogFilter {
  type?: string;
  topic?: string;
  q?: string; // words in the title or summary
  after?: string; // dates as written in the catalog, compared as strings (ISO dates sort right)
  before?: string;
  cited?: boolean; // only sources some note cites (true), or only uncited ones (false)
}

/** "type=pdf topic=kinematics cited=no q=inverse dynamics" → a filter. Words after q= run to the next key. */
export function parseFilter(s?: string): CatalogFilter {
  const f: CatalogFilter = {};
  if (!s?.trim()) return f;
  const parts = s.trim().split(/\s+(?=\w+=)/);
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i < 0) {
      f.q = [f.q, p].filter(Boolean).join(" ");
      continue;
    }
    const k = p.slice(0, i).toLowerCase(), v = p.slice(i + 1).trim();
    if (k === "type" || k === "topic" || k === "q" || k === "after" || k === "before") f[k] = v;
    else if (k === "cited") f.cited = /^(1|true|yes|y)$/i.test(v);
    else throw new Error(`unknown catalog filter ${k}: use type, topic, q, after, before or cited`);
  }
  return f;
}

export const CATALOG_MAX = 200;

export function catalog(id: string, filter: CatalogFilter = {}, max = 100) {
  const has = (hay: string | undefined, needle: string) => (hay ?? "").toLowerCase().includes(needle.toLowerCase());
  const words = filter.q?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const all = readCatalog(id);
  const hits = all.filter(
    (c: CatalogEntry) =>
      (!filter.type || c.type.toLowerCase() === filter.type.toLowerCase()) &&
      (!filter.topic || c.topics.some((t) => has(t, filter.topic!))) &&
      (!filter.after || (c.date ?? "") >= filter.after) &&
      (!filter.before || (!!c.date && c.date <= filter.before)) &&
      (filter.cited === undefined || filter.cited === c.notes.length > 0) &&
      words.every((w) => has(c.title, w) || has(c.summary, w) || c.topics.some((t) => has(t, w))),
  );
  const cap = Math.max(1, Math.min(CATALOG_MAX, max));
  return {
    sources: hits.slice(0, cap).map(({ id: sid, title, type, date, summary, topics, notes, origin }) => ({ sid, title, type, ...(date ? { date } : {}), origin, summary, topics, notes })),
    total: hits.length,
    of: all.length,
  };
}

// ── chunks ─────────────────────────────────────────────────────────────────────────────────────────

export interface Chunk {
  anchor: string;
  header: string; // "document, section"
  text: string;
}

export const CHUNK_MIN = 400;
export const CHUNK_MAX = 800;
/** A rough token count for English: about 1.3 tokens a word. */
export const tokens = (s: string) => Math.ceil((s.match(/\S+/g)?.length ?? 0) * 1.3);

/**
 * Contextual chunks of a source: 400 to 800 tokens, split at headings and paragraph breaks, each with a short header
 * naming the document and its section, and the anchor in effect where it starts. A heading ends a chunk that has
 * reached the minimum; a paragraph that would push it past the maximum starts a new one; a paragraph longer than the
 * maximum is cut at sentences.
 */
export function chunkSource(title: string, text: string): Chunk[] {
  const lines = text.split("\n");
  const anchors = parseAnchors(text).filter((x) => !x.alias);
  const chunks: Chunk[] = [];
  const headings: string[] = [];
  let a = 0;
  let anchor = "start";
  let cur: string[] = [];
  let curTokens = 0;
  let curAnchor = anchor;
  let curSection = "";
  let para: string[] = [];
  let pending: string | undefined; // an anchor met inside a paragraph: in effect once that paragraph ends
  const header = (section: string) => (section ? `${title}, ${section}` : title);

  const flush = () => {
    if (cur.length) chunks.push({ anchor: curAnchor, header: header(curSection), text: cur.join("\n\n") });
    cur = [];
    curTokens = 0;
  };
  const add = (p: string) => {
    const t = tokens(p);
    if (t > CHUNK_MAX) {
      // too long for one chunk: cut at sentence ends
      let piece = "";
      for (const s of p.split(/(?<=[.!?])\s+/)) {
        if (piece && tokens(piece + " " + s) > CHUNK_MAX) add(piece), (piece = "");
        piece = piece ? piece + " " + s : s;
        while (tokens(piece) > CHUNK_MAX) {
          const w = piece.split(/\s+/);
          const n = Math.floor(CHUNK_MAX / 1.3);
          add(w.slice(0, n).join(" "));
          piece = w.slice(n).join(" ");
        }
      }
      if (piece) add(piece);
      return;
    }
    if (cur.length && curTokens + t > CHUNK_MAX) flush();
    if (!cur.length) (curAnchor = anchor), (curSection = headings.filter(Boolean).join(" › "));
    cur.push(p);
    curTokens += t;
  };
  const endPara = () => {
    if (para.length) add(para.join("\n"));
    para = [];
    if (pending) (anchor = pending), (pending = undefined);
  };

  for (let i = 0; i < lines.length; i++) {
    while (a < anchors.length && anchors[a].line <= i) {
      // a page break inside a paragraph keeps the paragraph whole: its anchor is where it started
      if (!para.length) anchor = anchors[a].id;
      else pending = anchors[a].id;
      a++;
    }
    const l = lines[i];
    if (anchorOnly(l)) continue;
    const h = l.match(/^(#{1,6})\s+(.*?)\s*(?:\{#[^}]+\})?\s*$/);
    if (h) {
      endPara();
      if (curTokens >= CHUNK_MIN) flush();
      const level = h[1].length;
      headings.length = level - 1;
      headings[level - 1] = h[2].replace(/<[^>]+>/g, "").trim();
      // the heading line itself becomes the anchor for what follows
      const own = anchors.filter((x) => x.line === i);
      if (own.length) anchor = own[own.length - 1].id;
      if (!cur.length) (curAnchor = anchor), (curSection = headings.filter(Boolean).join(" › "));
      continue;
    }
    if (!l.trim()) endPara();
    else para.push(l);
  }
  endPara();
  flush();
  return chunks;
}

const sha = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex");

// ── the index (search.db) ──────────────────────────────────────────────────────────────────────────

function open(id: string, create: boolean): DatabaseSync {
  const file = expertPath(id, "search.db");
  if (!create && !fs.existsSync(file)) throw new Error(`no search index for ${id} yet: run \`pnpm --filter @hq/hq expert-index ${id}\``);
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS docs(ref TEXT PRIMARY KEY, kind TEXT, hash TEXT, indexed_at INTEGER);
    CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, ref TEXT, kind TEXT, anchor TEXT, header TEXT, body TEXT, vec BLOB);
    CREATE INDEX IF NOT EXISTS chunks_ref ON chunks(ref);
    CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(header, body, tokenize='porter unicode61');`);
  return db;
}

const blob = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const vec = (b: Uint8Array) => new Float32Array(b.slice().buffer);

interface Doc {
  ref: string; // "s:<sid>" or "n:<note id>"
  kind: "source" | "note";
  hash: string;
  chunks: () => Chunk[];
}

/** Every source and note as the index sees it. A source's hash covers its catalog sha256 and its text.md. */
function docsOf(id: string): Doc[] {
  const cat = new Map(readCatalog(id).map((c) => [c.id, c]));
  const docs: Doc[] = [];
  for (const sid of listSources(id)) {
    const text = readSourceText(id, sid);
    if (text === undefined) continue;
    const meta = readSourceMeta(id, sid);
    const title = cat.get(sid)?.title || meta.title || sid;
    const original = cat.get(sid)?.sha256 || meta.sha256 || "";
    docs.push({ ref: `s:${sid}`, kind: "source", hash: sha(`${original}\0${title}\0${sha(text)}`), chunks: () => chunkSource(title, text) });
  }
  for (const n of listNotes(id)) {
    let raw: string;
    try {
      raw = fs.readFileSync(expertPath(id, "memory", `${n}.md`), "utf8");
    } catch {
      continue;
    }
    docs.push({
      ref: `n:${n}`,
      kind: "note",
      hash: sha(raw),
      chunks: () => {
        const { meta, body } = readNote(id, n);
        // a note is one key idea, so one chunk (long ones cut at the maximum)
        const text = [meta.summary, body].filter(Boolean).join("\n\n");
        return chunkSource(`Memory note ${meta.id}: ${meta.title}`, text).map((c) => ({ ...c, anchor: "" }));
      },
    });
  }
  return docs;
}

export interface IndexStats {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  chunks: number;
  ms: number;
  rebuilt?: boolean;
}

/**
 * Build or bring search.db up to date: only sources and notes whose hash changed are chunked and embedded again,
 * and ones that are gone are dropped. A different embedding model rebuilds everything.
 */
export async function indexExpert(id: string, opts: { models?: Models; only?: "notes"; log?: (s: string) => void } = {}): Promise<IndexStats> {
  const t0 = Date.now();
  const m = opts.models ?? currentModels();
  const db = open(id, true);
  const stats: IndexStats = { added: 0, updated: 0, removed: 0, unchanged: 0, chunks: 0, ms: 0 };
  try {
    const model = (db.prepare("SELECT value FROM meta WHERE key='model'").get() as { value?: string } | undefined)?.value;
    if (model !== m.id) {
      db.exec("DELETE FROM docs; DELETE FROM chunks; DELETE FROM fts;");
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('model', ?)").run(m.id);
      if (model) stats.rebuilt = true;
    }
    const have = new Map((db.prepare("SELECT ref, hash FROM docs").all() as Array<{ ref: string; hash: string }>).map((r) => [r.ref, r.hash]));
    const docs = docsOf(id).filter((d) => opts.only !== "notes" || d.kind === "note");
    const seen = new Set<string>();
    const dropChunks = (ref: string) => {
      db.prepare("DELETE FROM fts WHERE rowid IN (SELECT id FROM chunks WHERE ref = ?)").run(ref);
      db.prepare("DELETE FROM chunks WHERE ref = ?").run(ref);
    };
    const insChunk = db.prepare("INSERT INTO chunks(ref, kind, anchor, header, body, vec) VALUES (?, ?, ?, ?, ?, ?)");
    const insFts = db.prepare("INSERT INTO fts(rowid, header, body) VALUES (?, ?, ?)");
    for (const d of docs) {
      seen.add(d.ref);
      const old = have.get(d.ref);
      if (old === d.hash) {
        stats.unchanged++;
        continue;
      }
      const chunks = d.chunks();
      const vecs = chunks.length ? await m.embed(chunks.map((c) => `${c.header}\n${c.text}`), "passage") : [];
      db.exec("BEGIN");
      try {
        dropChunks(d.ref);
        chunks.forEach((c, i) => {
          const r = insChunk.run(d.ref, d.kind, c.anchor, c.header, c.text, blob(vecs[i]));
          insFts.run(Number(r.lastInsertRowid), c.header, c.text);
        });
        db.prepare("INSERT OR REPLACE INTO docs(ref, kind, hash, indexed_at) VALUES (?, ?, ?, ?)").run(d.ref, d.kind, d.hash, Date.now());
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      if (old === undefined) stats.added++;
      else stats.updated++;
      opts.log?.(`${old === undefined ? "added" : "updated"} ${d.ref} (${chunks.length} chunks)`);
    }
    for (const ref of have.keys()) {
      if (seen.has(ref) || (opts.only === "notes" && !ref.startsWith("n:"))) continue;
      db.exec("BEGIN");
      dropChunks(ref);
      db.prepare("DELETE FROM docs WHERE ref = ?").run(ref);
      db.exec("COMMIT");
      stats.removed++;
    }
    stats.chunks = Number((db.prepare("SELECT count(*) AS n FROM chunks").get() as { n: number }).n);
  } finally {
    db.close();
  }
  stats.ms = Date.now() - t0;
  return stats;
}

// ── hybrid search ──────────────────────────────────────────────────────────────────────────────────

export const RRF_K = 60;
export const CANDIDATES = 50;

/** Reciprocal Rank Fusion: each item scores the sum of 1 / (k + rank) over the lists it is in, ranks from 1. */
export function rrf<T>(lists: T[][], k = RRF_K): Array<{ item: T; score: number }> {
  const score = new Map<T, number>();
  for (const list of lists) list.forEach((item, i) => score.set(item, (score.get(item) ?? 0) + 1 / (k + i + 1)));
  return [...score].map(([item, s]) => ({ item, score: s })).sort((a, b) => b.score - a.score);
}

const STOP = new Set("a an and are as at be by for from has have how in is it of on or that the this to was what when where which who why with does do i".split(" "));
/** The question as an FTS5 query: its words, each quoted, joined by OR (BM25 still favours chunks with more of them). */
export function ftsQuery(q: string): string | undefined {
  const words = [...new Set((q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w)))];
  return words.length ? words.map((w) => `"${w}"`).join(" OR ") : undefined;
}

export interface SearchHit {
  kind: "source" | "note";
  ref: string; // sid or note id
  anchor?: string;
  header: string;
  text: string;
  rrf: number;
  bm25Rank?: number;
  vectorRank?: number;
  rerank?: number;
}

export async function search(id: string, question: string, opts: { scope?: string; k?: number; rerank?: boolean; models?: Models } = {}) {
  if (!question.trim()) throw new Error("empty question");
  const m = opts.models ?? currentModels();
  const k = Math.max(1, Math.min(CANDIDATES, Math.floor(opts.k ?? 10)));
  const scope = resolveScope(id, opts.scope);
  const inScope = (ref: string) => (ref.startsWith("s:") ? !scope.sources || scope.sources.has(ref.slice(2)) : !scope.notes || scope.notes.has(ref.slice(2)));
  const t0 = Date.now();
  const db = open(id, false);
  try {
    const model = (db.prepare("SELECT value FROM meta WHERE key='model'").get() as { value?: string } | undefined)?.value;
    if (model && model !== m.id) throw new Error(`search.db for ${id} was built with ${model}, not ${m.id}: run the index again`);
    // BM25
    const fq = ftsQuery(question);
    const bm25: number[] = [];
    if (fq) {
      for (const r of db.prepare("SELECT f.rowid AS id, c.ref AS ref FROM fts f JOIN chunks c ON c.id = f.rowid WHERE fts MATCH ? ORDER BY bm25(fts) LIMIT 2000").iterate(fq) as Iterable<{ id: number; ref: string }>) {
        if (inScope(r.ref)) bm25.push(Number(r.id));
        if (bm25.length >= CANDIDATES) break;
      }
    }
    const tBm25 = Date.now();
    // embeddings, brute-force cosine (the vectors are normalised, so a dot product)
    const [qv] = await m.embed([question], "query");
    const tEmbed = Date.now();
    const top: Array<{ id: number; s: number }> = [];
    for (const r of db.prepare("SELECT id, ref, vec FROM chunks").iterate() as Iterable<{ id: number; ref: string; vec: Uint8Array }>) {
      if (!inScope(r.ref)) continue;
      const v = vec(r.vec);
      let s = 0;
      for (let i = 0; i < v.length && i < qv.length; i++) s += v[i] * qv[i];
      if (top.length < CANDIDATES || s > top[top.length - 1].s) {
        top.push({ id: Number(r.id), s });
        top.sort((a, b) => b.s - a.s);
        if (top.length > CANDIDATES) top.pop();
      }
    }
    const vector = top.map((t) => t.id);
    const tVector = Date.now();
    // fuse, then rerank the top 50 by reading each against the question
    const fused = rrf([bm25, vector]).slice(0, CANDIDATES);
    const get = db.prepare("SELECT ref, kind, anchor, header, body FROM chunks WHERE id = ?");
    let hits: SearchHit[] = fused.map(({ item, score }) => {
      const r = get.get(item) as { ref: string; kind: "source" | "note"; anchor: string; header: string; body: string };
      const b = bm25.indexOf(item), v = vector.indexOf(item);
      return { kind: r.kind, ref: r.ref.slice(2), ...(r.anchor ? { anchor: r.anchor } : {}), header: r.header, text: r.body, rrf: score, ...(b >= 0 ? { bm25Rank: b + 1 } : {}), ...(v >= 0 ? { vectorRank: v + 1 } : {}) };
    });
    if (opts.rerank !== false && hits.length) {
      const scores = await m.rerank(question, hits.map((h) => `${h.header}\n${h.text}`));
      hits.forEach((h, i) => (h.rerank = scores[i]));
      hits = hits.sort((a, b) => b.rerank! - a.rerank! || b.rrf - a.rrf);
    }
    const tRerank = Date.now();
    return {
      hits: hits.slice(0, k),
      candidates: fused.length,
      ms: { total: tRerank - t0, bm25: tBm25 - t0, embed: tEmbed - tBm25, vector: tVector - tEmbed, rerank: tRerank - tVector },
    };
  } finally {
    db.close();
  }
}
