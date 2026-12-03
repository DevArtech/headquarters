import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

/**
 * The Expert store on disk (docs/experts-plan.md section 1). One folder per Expert under HQ_EXPERTS_DIR
 * (default ~/.local/share/hq-experts): soul.md, catalog.json, sources/<sid>/{original, text.md, meta.json},
 * memory/index.md, memory/<note-id>.md, memory/themes/<theme>.md, skills/<name>.md, inbox/, search.db,
 * compile-log.jsonl, .git. Everything here only reads, apart from the small helpers the learning loop uses.
 *
 * The compiler and the ingest tasks write these files, often through a model, so every reader is lenient:
 * unknown fields are kept, missing ones get defaults, and a bad file is skipped rather than failing the whole Expert.
 */

export const expertsDir = () => process.env.HQ_EXPERTS_DIR?.trim() || path.join(os.homedir(), ".local/share/hq-experts");

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const NAME = /^[A-Za-z0-9][\w.-]{0,127}$/; // note ids, source ids, skill and theme names: one path segment, never ".."

export const validExpertId = (id: string) => ID.test(id);
export const validName = (s: string) => NAME.test(s) && !s.includes("..");

export function expertPath(id: string, ...rest: string[]) {
  if (!validExpertId(id)) throw new Error(`not an Expert id: ${JSON.stringify(id)}`);
  for (const r of rest) if (r.split("/").some((seg) => seg === ".." || seg === "")) throw new Error("bad path");
  return path.join(expertsDir(), id, ...rest);
}

const read = (p: string) => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
};

// ── schemas ────────────────────────────────────────────────────────────────────────────────────────

/** A string, or a number or date a model wrote unquoted; never a missing value turned into "undefined". */
const str = z.preprocess((v) => (v == null ? v : v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === "object" ? v : String(v)), z.string());
const num = z.preprocess((v) => (v == null || v === "" ? undefined : typeof v === "string" ? Number(v) : v), z.number());

/** "a, b" or ["a", "b"] or nothing → ["a", "b"]; wiki links lose their brackets. */
const list = z.preprocess((v) => {
  if (v == null || v === "") return [];
  const arr = Array.isArray(v) ? v : String(v).split(",");
  return arr.map((x) => (typeof x === "string" ? x.trim().replace(/^\[\[(.*)\]\]$/, "$1") : x)).filter((x) => x !== "");
}, z.array(z.string()));

export const NoteSource = z
  .object({
    sid: str,
    anchor: str.default(""),
    quote: str.default(""),
  })
  .passthrough();
export type NoteSource = z.infer<typeof NoteSource>;

/** A learned note or change: where it came from, never confused with what was compiled from the corpus. */
export const LearnedMark = z
  .object({
    task: str,
    date: str,
    evidence: list,
    proposal: str.optional(),
  })
  .passthrough();

/** An imported skill's provenance (plan section 2b). */
export const ImportedMark = z
  .object({
    origin: str,
    version: str.optional(),
    sha256: str.optional(),
    scan: str.optional(),
    date: str.optional(),
  })
  .passthrough();

export const NoteMeta = z
  .object({
    id: str,
    title: str,
    summary: str.default(""),
    tags: list.default([]),
    links: list.default([]),
    sources: z.array(NoteSource).default([]),
    confidence: z.union([z.number(), z.string()]).optional(),
    "compiled-at": str.optional(),
    pinned: z.boolean().optional(),
    learned: z.union([LearnedMark, z.array(LearnedMark)]).optional(),
    imported: ImportedMark.optional(),
    conflicts: z.array(z.unknown()).optional(),
  })
  .passthrough();
export type NoteMeta = z.infer<typeof NoteMeta>;

export const CatalogEntry = z.preprocess(
  (v) => {
    if (!v || typeof v !== "object") return v;
    const o = { ...(v as Record<string, unknown>) };
    o.id ??= o.sid;
    o.notes ??= o.citedBy ?? o.cited_by ?? o["cited-by"];
    return o;
  },
  z
    .object({
      id: str,
      title: str.default(""),
      type: str.default(""),
      origin: str.default(""),
      sha256: str.default(""),
      size: num.optional(),
      date: str.optional(),
      summary: str.default(""),
      topics: list.default([]),
      notes: list.default([]),
    })
    .passthrough(),
);
export type CatalogEntry = z.infer<typeof CatalogEntry>;

/** sources/<sid>/meta.json: what the ingest learned about the file. Every field optional. */
export const SourceMeta = z
  .object({
    id: str.optional(),
    title: str.optional(),
    type: str.optional(),
    origin: str.optional(),
    sha256: str.optional(),
    size: num.optional(),
    date: str.optional(),
    original: str.optional(), // the original file's name inside sources/<sid>/
    extractor: str.optional(),
    pages: num.optional(),
  })
  .passthrough();
export type SourceMeta = z.infer<typeof SourceMeta>;

// ── frontmatter (a small YAML subset, plus JSON) ───────────────────────────────────────────────────

/**
 * Splits `---\n<frontmatter>\n---\n<body>`. The frontmatter is JSON (starting with "{") or the YAML subset notes use:
 * scalars, quoted strings, [inline, lists], block lists of scalars or maps, nested maps and | or > block text.
 */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = text.match(/^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { data: {}, body: text };
  const raw = m[1];
  const body = text.slice(m[0].length);
  if (raw.trim().startsWith("{")) {
    try {
      return { data: JSON.parse(raw), body };
    } catch {
      /* fall through to YAML */
    }
  }
  return { data: parseYaml(raw), body };
}

function scalar(s: string): unknown {
  const t = s.trim();
  if (t === "" || t === "~" || t === "null") return null;
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t.startsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  if (t.startsWith("[") && t.endsWith("]")) {
    try {
      return JSON.parse(t);
    } catch {
      return splitInline(t.slice(1, -1)).map(scalar);
    }
  }
  if (t.startsWith("{") && t.endsWith("}")) {
    try {
      return JSON.parse(t);
    } catch {
      const o: Record<string, unknown> = {};
      for (const part of splitInline(t.slice(1, -1))) {
        const i = part.indexOf(":");
        if (i > 0) o[part.slice(0, i).trim()] = scalar(part.slice(i + 1));
      }
      return o;
    }
  }
  return t.replace(/\s+#.*$/, "");
}

/** Split "a, 'b, c', [d, e]" at top-level commas. */
function splitInline(s: string): string[] {
  const out: string[] = [];
  let depth = 0, quote = "", cur = "";
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseYaml(src: string): Record<string, unknown> {
  const lines = src.split(/\r?\n/).filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
  let i = 0;
  const indentOf = (l: string) => l.length - l.trimStart().length;

  function block(indent: number): unknown {
    if (i >= lines.length) return null;
    if (lines[i].trimStart().startsWith("- ") || lines[i].trim() === "-") return seq(indentOf(lines[i]));
    return map(indent);
  }
  function blockText(parentIndent: number, folded: boolean): string {
    const out: string[] = [];
    while (i < lines.length && indentOf(lines[i]) > parentIndent) out.push(lines[i++].trim());
    return out.join(folded ? " " : "\n");
  }
  function value(rest: string, keyIndent: number): unknown {
    const r = rest.trim();
    if (r === "|" || r === "|-" || r === ">" || r === ">-") return blockText(keyIndent, r.startsWith(">"));
    if (r !== "") return scalar(r);
    if (i < lines.length && (indentOf(lines[i]) > keyIndent || (indentOf(lines[i]) === keyIndent && lines[i].trimStart().startsWith("- ")))) return block(indentOf(lines[i]));
    return null;
  }
  function map(indent: number): Record<string, unknown> {
    const o: Record<string, unknown> = {};
    while (i < lines.length) {
      const l = lines[i];
      const ind = indentOf(l);
      if (ind < indent || l.trimStart().startsWith("- ")) break;
      const m = l.trim().match(/^("[^"]+"|'[^']+'|[^:]+?)\s*:(?:\s+(.*)|$)/);
      i++;
      if (!m) continue;
      o[String(scalar(m[1]))] = value(m[2] ?? "", ind);
    }
    return o;
  }
  function seq(indent: number): unknown[] {
    const arr: unknown[] = [];
    while (i < lines.length && indentOf(lines[i]) === indent && lines[i].trimStart().startsWith("-")) {
      const item = lines[i].trimStart().replace(/^-\s?/, "");
      const kv = item.match(/^("[^"]+"|'[^']+'|[\w.-]+)\s*:(?:\s+(.*)|$)/);
      i++;
      if (kv && !item.startsWith('"') && !item.startsWith("[") && !item.startsWith("{")) {
        // a map item: its first key is on the dash line, the rest are indented under it
        const itemIndent = indent + 2;
        const o: Record<string, unknown> = { [String(scalar(kv[1]))]: value(kv[2] ?? "", itemIndent) };
        if (i < lines.length && indentOf(lines[i]) >= itemIndent && !lines[i].trimStart().startsWith("- ")) Object.assign(o, map(indentOf(lines[i])));
        arr.push(o);
      } else arr.push(item === "" ? value("", indent) : scalar(item));
    }
    return arr;
  }
  const out = map(0);
  return out && typeof out === "object" ? out : {};
}

/** YAML the parser above reads back exactly: strings are JSON-quoted (valid YAML), lists of maps are block lists. */
export function toFrontmatter(data: Record<string, unknown>): string {
  const q = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v ?? null));
  const lines: string[] = [];
  const emit = (key: string, v: unknown, pad: string) => {
    if (v === undefined) return;
    if (Array.isArray(v) && v.some((x) => x && typeof x === "object")) {
      lines.push(`${pad}${key}:`);
      for (const item of v) {
        const entries = Object.entries(item as Record<string, unknown>).filter(([, x]) => x !== undefined);
        entries.forEach(([k, x], j) => lines.push(`${pad}${j === 0 ? "- " : "  "}${k}: ${q(x)}`));
      }
    } else if (Array.isArray(v)) lines.push(`${pad}${key}: [${v.map(q).join(", ")}]`);
    else if (v && typeof v === "object") {
      lines.push(`${pad}${key}:`);
      for (const [k, x] of Object.entries(v)) emit(k, x, pad + "  ");
    } else lines.push(`${pad}${key}: ${q(v)}`);
  };
  for (const [k, v] of Object.entries(data)) emit(k, v, "");
  return `---\n${lines.join("\n")}\n---\n`;
}

// ── anchors in text.md ─────────────────────────────────────────────────────────────────────────────

/**
 * Anchors in a source's text.md. The canonical form is a line `<a id="ANCHOR"></a>` just before what it marks, with
 * `p12` for page 12, `t00:12:34` for a timestamp and a heading's slug for a section. Also understood, since ingest is
 * often a model: `[[p.12]]` alone on a line (the Robotics corpus), `<!-- anchor: X -->`, `{#X}` after a heading, page markers (`<!-- page 12 -->`, `[page 12]`,
 * `--- page 12 ---`), a `[00:12:34]` at the start of a line, and every heading, which anchors itself by its slug.
 */
export interface Anchor {
  id: string;
  line: number; // 0-based line it starts at
  kind: "page" | "time" | "heading" | "mark";
  heading?: string;
  /** Another name for the place an anchor just before it marks (a heading right after `<a id="p2">`): found by name, never "in effect". */
  alias?: boolean;
}

export const slug = (s: string) => s.toLowerCase().replace(/[`*_~[\]()<>"'.,:;!?/\\]+/g, "").trim().replace(/\s+/g, "-").replace(/-+/g, "-").slice(0, 80);

/** "Page 12", "p. 12", "12", "#p12", "P12" → "p12"; anything else lowercased without a leading # */
export function normAnchor(a: string): string {
  const t = a.trim().replace(/^#/, "").toLowerCase();
  const page = t.match(/^(?:p(?:age|g)?\.?\s*)?(\d+)$/);
  if (page) return `p${Number(page[1])}`;
  return t.replace(/\s+/g, "-");
}

const A_TAG = /<a\s+(?:id|name)\s*=\s*["']([^"']+)["']\s*\/?>\s*(?:<\/a>)?/i;
const A_COMMENT = /<!--\s*anchor\s*:\s*(\S+?)\s*-->/i;
/** `[[p.12]]` or `[[intro]]` alone on a line (what the Robotics ingest writes for pages). */
const A_WIKI = /^\[\[\s*([^\]\s]+)\s*\]\]$/;
const PAGE = /^(?:<!--\s*page\s*:?\s*(\d+)\s*-->|\[\s*(?:page|p\.?)\s*(\d+)\s*\]|-{2,}\s*page\s*(\d+)\s*-{2,}|#{1,6}\s*page\s+(\d+)\s*)$/i;
const TIME = /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/;
const HEADING = /^(#{1,6})\s+(.*?)\s*(?:\{#([^}]+)\})?\s*$/;

export function parseAnchors(text: string): Anchor[] {
  const out: Anchor[] = [];
  const lines = text.split("\n");
  lines.forEach((raw, line) => {
    const l = raw.trim();
    if (!l) return;
    let m = l.match(A_TAG) ?? l.match(A_COMMENT) ?? l.match(A_WIKI);
    if (m) {
      const id = m[1];
      const n = normAnchor(id);
      out.push({ id: n, line, kind: /^p\d+$/.test(n) ? "page" : /^t?\d{1,2}:\d{2}/.test(id) ? "time" : "mark" });
      return;
    }
    if ((m = l.match(PAGE))) return void out.push({ id: `p${Number(m[1] ?? m[2] ?? m[3] ?? m[4])}`, line, kind: "page" });
    if ((m = l.match(TIME))) return void out.push({ id: `t${m[1]}`, line, kind: "time" });
    if ((m = l.match(HEADING))) {
      const heading = m[2].replace(A_TAG, "").trim();
      const prev = out[out.length - 1];
      // nothing but anchors since the last one: this heading names the same place
      const markerOnly = (x: string) => anchorOnly(x) || PAGE.test(x.trim());
      const alias = !!prev && prev.line < line && markerOnly(lines[prev.line]) && !lines.slice(prev.line + 1, line).some((x) => x.trim() && !markerOnly(x));
      if (m[3]) out.push({ id: normAnchor(m[3]), line, kind: "heading", heading, ...(alias ? { alias } : {}) });
      if (heading) out.push({ id: slug(heading), line, kind: "heading", heading, ...(alias || m[3] ? { alias: true } : {}) });
    }
  });
  return out;
}

/** Lines that are only anchor markup, left out of what is shown and indexed. */
export const anchorOnly = (l: string) => {
  const t = l.trim();
  return (A_TAG.test(t) && t.replace(A_TAG, "").trim() === "") || (A_COMMENT.test(t) && t.replace(A_COMMENT, "").trim() === "") || A_WIKI.test(t) || /^<!--\s*page\s*:?\s*\d+\s*-->$/i.test(t);
};

// ── reading ────────────────────────────────────────────────────────────────────────────────────────

export interface ExpertSummary {
  id: string;
  name: string;
  whenToUse: string[];
  notes: number;
  sources: number;
  hasIndex: boolean;
}

export function listExperts(): ExpertSummary[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(expertsDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => validExpertId(n) && fs.existsSync(path.join(expertsDir(), n, "soul.md")))
    .sort()
    .map((id) => {
      const soul = readSoul(id) ?? "";
      return { id, name: soulName(soul) ?? id, whenToUse: whenToUse(soul), notes: listNotes(id).length, sources: readCatalog(id).length, hasIndex: fs.existsSync(expertPath(id, "search.db")) };
    });
}

export const readSoul = (id: string) => read(expertPath(id, "soul.md"));

export const soulName = (soul: string) => soul.match(/^#\s+(.+)$/m)?.[1].trim();

/**
 * The soul's "when to use me" lines, for G.A.R.T.H.'s registry: the bullets under a heading saying "when to use" (its
 * plain lines if it has no bullets, leaving out a line that is all in brackets), at most four, each at most 200
 * characters. Falls back to the soul's first plain line.
 */
export function whenToUse(soul: string): string[] {
  const lines = soul.split("\n");
  const start = lines.findIndex((l) => /^#{1,6}\s+.*when\b.*\buse\b/i.test(l));
  const section: string[] = [];
  if (start >= 0) for (const l of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(l)) break;
    section.push(l);
  }
  const bullet = /^\s*(?:[-*+]|\d+[.)])\s+/;
  const bullets = section.filter((l) => bullet.test(l)).map((l) => l.replace(bullet, "").trim());
  let pick = (bullets.length ? bullets : section.map((l) => l.trim()).filter((l) => l && !/^\(.*\)$/.test(l))).filter(Boolean).slice(0, 4);
  if (!pick.length) {
    const first = lines.find((l) => l.trim() && !/^#|^---/.test(l.trim()));
    pick = first ? [first.trim()] : [];
  }
  return pick.map((t) => (t.length > 200 ? t.slice(0, 197) + "..." : t));
}

/** The memory map: memory/index.md, or memory/themes/<theme>.md. */
export function readMap(id: string, theme?: string): { text: string; themes: string[] } {
  const themes = listThemes(id);
  if (theme) {
    if (!validName(theme)) throw new Error("bad theme name");
    const text = read(expertPath(id, "memory/themes", `${theme}.md`));
    if (text === undefined) throw new Error(`no theme ${theme} (themes: ${themes.join(", ") || "none"})`);
    return { text, themes };
  }
  return { text: read(expertPath(id, "memory/index.md")) ?? "(no memory map yet: memory/index.md is missing)", themes };
}

export function listThemes(id: string): string[] {
  try {
    return fs.readdirSync(expertPath(id, "memory/themes")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
  } catch {
    return [];
  }
}

export function listNotes(id: string): string[] {
  try {
    return fs.readdirSync(expertPath(id, "memory")).filter((f) => f.endsWith(".md") && f !== "index.md" && validName(f.slice(0, -3))).map((f) => f.slice(0, -3)).sort();
  } catch {
    return [];
  }
}

export interface Note {
  meta: NoteMeta;
  body: string;
}

export function readNote(id: string, noteId: string): Note {
  if (!validName(noteId)) throw new Error("bad note id");
  const text = read(expertPath(id, "memory", `${noteId}.md`));
  if (text === undefined) throw new Error(`no note ${noteId}`);
  return parseNote(text, noteId);
}

export function parseNote(text: string, fallbackId: string): Note {
  const { data, body } = parseFrontmatter(text);
  const meta = NoteMeta.parse({ id: fallbackId, title: body.match(/^#\s+(.+)$/m)?.[1] ?? fallbackId, ...data });
  return { meta, body: body.trim() };
}

/** Note ids a theme's map mentions: any existing note id that appears in it as a word. */
export function themeNotes(id: string, theme: string): string[] {
  const { text } = readMap(id, theme);
  const words = new Set(text.match(/[A-Za-z0-9][\w.-]*/g) ?? []);
  return listNotes(id).filter((n) => words.has(n));
}

export function readCatalog(id: string): CatalogEntry[] {
  const raw = read(expertPath(id, "catalog.json"));
  if (!raw) return [];
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return [];
  }
  const arr = Array.isArray(j) ? j : Array.isArray((j as { sources?: unknown })?.sources) ? (j as { sources: unknown[] }).sources : [];
  return arr.flatMap((e) => {
    const r = CatalogEntry.safeParse(e);
    return r.success ? [r.data] : [];
  });
}

export function readSourceMeta(id: string, sid: string): SourceMeta {
  if (!validName(sid)) throw new Error("bad source id");
  const raw = read(expertPath(id, "sources", sid, "meta.json"));
  if (!raw) return {};
  try {
    const r = SourceMeta.safeParse(JSON.parse(raw));
    return r.success ? r.data : {};
  } catch {
    return {};
  }
}

export function listSources(id: string): string[] {
  try {
    return fs.readdirSync(expertPath(id, "sources"), { withFileTypes: true }).filter((d) => d.isDirectory() && validName(d.name)).map((d) => d.name).sort();
  } catch {
    return [];
  }
}

export function readSourceText(id: string, sid: string): string | undefined {
  if (!validName(sid)) throw new Error("bad source id");
  return read(expertPath(id, "sources", sid, "text.md"));
}

export const PASSAGE_MIN = 1500;
export const PASSAGE_MAX = 6000;

/**
 * The source text at an anchor: from the anchor's line up to the next anchor, carried on through following anchors
 * until there are at least PASSAGE_MIN characters, and never more than PASSAGE_MAX. Lists the source's anchors when
 * the one asked for isn't there.
 */
export function readPassage(id: string, sid: string, anchor: string): { sid: string; anchor: string; text: string; next?: string; title?: string } {
  const text = readSourceText(id, sid);
  if (text === undefined) throw new Error(`no source ${sid}`);
  const anchors = parseAnchors(text);
  const want = normAnchor(anchor);
  const lines = text.split("\n");
  const title = readSourceMeta(id, sid).title ?? readCatalog(id).find((c) => c.id === sid)?.title;
  let start = anchors.find((a) => a.id === want) ?? anchors.find((a) => a.id === slug(anchor)) ?? anchors.find((a) => a.heading && a.heading.toLowerCase() === anchor.trim().toLowerCase());
  if (!start && (want === "" || want === "start" || want === "top")) start = { id: "start", line: 0, kind: "mark" };
  if (!start) {
    const ids = [...new Set(anchors.map((a) => a.id))];
    throw new Error(`no anchor ${anchor} in ${sid}. Its anchors: ${ids.slice(0, 60).join(", ")}${ids.length > 60 ? ` and ${ids.length - 60} more` : ""}`);
  }
  const starts = [...new Set(anchors.map((a) => a.line))].sort((a, b) => a - b);
  let end = start.line;
  let out = "";
  for (const s of starts.filter((l) => l > start!.line).concat(lines.length)) {
    out = lines.slice(start.line, s).filter((l) => !anchorOnly(l)).join("\n");
    end = s;
    if (out.length >= PASSAGE_MIN) break;
  }
  const next = anchors.find((a) => a.line >= end && a.line > start!.line)?.id;
  const truncated = out.length > PASSAGE_MAX;
  return { sid, anchor: start.id, text: (truncated ? out.slice(0, PASSAGE_MAX) + "\n…" : out).trim(), ...(next ? { next } : {}), ...(title ? { title } : {}) };
}

/** Skills: skills/<name>.md, with the same frontmatter conventions as notes. */
export function listSkills(id: string): Array<{ name: string; summary: string }> {
  let files: string[] = [];
  try {
    files = fs.readdirSync(expertPath(id, "skills")).filter((f) => f.endsWith(".md") && validName(f.slice(0, -3)));
  } catch {
    return [];
  }
  return files.sort().map((f) => {
    const { data, body } = parseFrontmatter(read(expertPath(id, "skills", f)) ?? "");
    const summary = String(data.summary ?? data.description ?? body.split("\n").find((l) => l.trim() && !l.startsWith("#")) ?? "").trim().slice(0, 200);
    return { name: f.slice(0, -3), summary };
  });
}

export function readSkill(id: string, name: string): string {
  if (!validName(name)) throw new Error("bad skill name");
  const t = read(expertPath(id, "skills", `${name}.md`));
  if (t === undefined) throw new Error(`no skill ${name} (skills: ${listSkills(id).map((s) => s.name).join(", ") || "none"})`);
  return t;
}
