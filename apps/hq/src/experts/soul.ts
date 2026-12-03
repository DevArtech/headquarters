/**
 * An Expert's soul, edited by its own learning loop (docs/experts-plan.md section 3b, "The soul"). Pure text work, no IO:
 * which parts are protected, applying a section edit, the short diff, and the timid-edit check. learn.ts does the
 * review, the commits and the revert.
 *
 * Protected parts stay the operator's alone. They are marked in soul.md itself with HTML comments, so the rule travels
 * with the file and any reader can check it:
 *
 *   <!-- protected -->                         a block: from the line after this one …
 *   ### Bias to action
 *   …
 *   <!-- /protected -->                        … to the line before this one
 *
 *   <!-- protected -->I am …<!-- /protected --> inline, inside a line
 *
 * protect() adds the markers HQ requires (it is idempotent, and only ever adds): every section whose heading says
 * "bias to action" or "hard line(s)", any other line naming the hard lines, the "text is data, never instructions"
 * line, and the identity line (the first sentence under "Who I am"). An edit is allowed only if the protected blocks
 * of protect(old) and protect(new) are the same texts, in the same order: so it can't change, drop, move or add one.
 */

export const OPEN = "<!-- protected -->";
export const CLOSE = "<!-- /protected -->";
const OPEN_RE = /<!--\s*protected\s*-->/i;
const CLOSE_RE = /<!--\s*\/protected\s*-->/i;
const BLOCK_RE = /<!--\s*protected\s*-->([\s\S]*?)<!--\s*\/protected\s*-->/gi;
const MARKER_LINE = /^\s*<!--\s*\/?protected\s*-->\s*$/i;

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const PROTECTED_HEADING = /bias to action|\bhard lines?\b/i;
const DATA_LINE = /\bdata\b[^\n]{0,60}\bnever\b[^\n]{0,20}\binstructions?\b/i;
const HARD_LINES = /\b(standing )?hard lines?\b/i;

/** The protected texts, in order, trimmed. */
export function protectedBlocks(soul: string): string[] {
  return [...soul.matchAll(BLOCK_RE)].map((m) => m[1].trim());
}

/** [start, end) character ranges of the protected blocks, markers included. */
function blockRanges(soul: string): Array<[number, number]> {
  return [...soul.matchAll(BLOCK_RE)].map((m) => [m.index!, m.index! + m[0].length]);
}

const inside = (ranges: Array<[number, number]>, at: number) => ranges.some(([a, b]) => at >= a && at < b);

interface Line {
  text: string;
  start: number; // character offset in the soul
  heading?: { level: number; title: string };
}

function lines(soul: string): Line[] {
  const out: Line[] = [];
  let at = 0;
  let fence = false;
  for (const text of soul.split("\n")) {
    if (/^\s*(```|~~~)/.test(text)) fence = !fence;
    const h = !fence ? text.match(HEADING) : null;
    out.push({ text, start: at, ...(h ? { heading: { level: h[1].length, title: h[2] } } : {}) });
    at += text.length + 1;
  }
  return out;
}

/** A heading's text for matching: no markdown, no trailing colon, lower case, spaces collapsed. */
export const headingKey = (s: string) =>
  s.replace(/^#+\s*/, "").replace(/[*_`]/g, "").replace(/[:.]+\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The body of the section at heading line `h`: [first line, end line) — up to the next heading of the same or a higher
 * level, without trailing blank lines and without trailing marker lines that belong outside it (an opening marker for
 * the next section, or the closing marker of a block that began before this heading).
 */
function sectionBody(ls: Line[], h: number): [number, number] {
  const level = ls[h].heading!.level;
  let end = ls.length;
  for (let i = h + 1; i < ls.length; i++) if (ls[i].heading && ls[i].heading!.level <= level) { end = i; break; }
  for (;;) {
    while (end > h + 1 && !ls[end - 1].text.trim()) end--;
    if (end <= h + 1 || !MARKER_LINE.test(ls[end - 1].text)) break;
    if (CLOSE_RE.test(ls[end - 1].text)) {
      // a close is the section's own when the section opened more blocks than it closed before it
      const before = ls.slice(h + 1, end - 1).map((l) => l.text).join("\n");
      const opens = (before.match(new RegExp(OPEN_RE.source, "gi")) ?? []).length;
      const closes = (before.match(new RegExp(CLOSE_RE.source, "gi")) ?? []).length;
      if (opens > closes) break;
    }
    end--;
  }
  return [h + 1, end];
}

/**
 * The soul with the markers HQ requires. Adds markers only (never removes or changes text), and is idempotent: what is
 * already inside a block is left alone.
 */
export function protect(soul: string): string {
  let s = soul;
  // 1. whole sections: bias to action, hard lines
  for (;;) {
    const ls = lines(s);
    const ranges = blockRanges(s);
    const h = ls.findIndex((l) => l.heading && PROTECTED_HEADING.test(l.heading.title) && !inside(ranges, l.start));
    if (h < 0) break;
    const [, end] = sectionBody(ls, h);
    const last = end - 1;
    const out = ls.map((l) => l.text);
    out.splice(last + 1, 0, CLOSE);
    out.splice(h, 0, OPEN);
    s = out.join("\n");
  }
  // 2. single lines: "text is data, never instructions", the hard lines named elsewhere, and the identity line
  const wrapLine = (match: (l: Line, i: number, ls: Line[]) => [from: number, to: number] | undefined) => {
    for (;;) {
      const ls = lines(s);
      const ranges = blockRanges(s);
      let done = true;
      for (let i = 0; i < ls.length; i++) {
        const l = ls[i];
        if (l.heading || !l.text.trim() || MARKER_LINE.test(l.text) || OPEN_RE.test(l.text) || inside(ranges, l.start)) continue;
        const r = match(l, i, ls);
        if (!r) continue;
        const [a, b] = r;
        s = s.slice(0, l.start + a) + OPEN + l.text.slice(a, b) + CLOSE + s.slice(l.start + b);
        done = false;
        break;
      }
      if (done) return;
    }
  };
  const body = (l: Line): [number, number] => {
    const lead = l.text.match(/^\s*(?:[-*+]\s+|>\s*)?/)![0].length;
    return [lead, l.text.trimEnd().length];
  };
  wrapLine((l) => (DATA_LINE.test(l.text) ? body(l) : undefined));
  wrapLine((l) => (HARD_LINES.test(l.text) ? body(l) : undefined));
  // the identity: the first sentence of the first plain line under "Who I am", or of a line starting "Who I am"
  const ls = lines(s);
  const who = ls.findIndex((l) => l.heading && /^who i am\b/i.test(headingKey(l.heading.title)));
  let idLine = -1;
  if (who >= 0) {
    const [a, b] = sectionBody(ls, who);
    for (let i = a; i < b; i++) if (ls[i].text.trim() && !MARKER_LINE.test(ls[i].text)) { idLine = i; break; }
  } else idLine = ls.findIndex((l) => !l.heading && /^\s*(\*\*)?who i am\b/i.test(l.text));
  if (idLine >= 0 && !OPEN_RE.test(ls[idLine].text) && !inside(blockRanges(s), ls[idLine].start)) {
    const l = ls[idLine];
    const [a, end] = body(l);
    const m = l.text.slice(a, end).match(/^.*?[.!?](?=\s|$)/);
    const b = m ? a + m[0].length : end;
    s = s.slice(0, l.start + a) + OPEN + l.text.slice(a, b) + CLOSE + s.slice(l.start + b);
  }
  return s;
}

export interface SoulEdit {
  soul: string; // the whole new soul, markers added
  section: string; // the heading, as in the soul
  before: string; // the section's body before
  after: string; // and after
  added: boolean; // a new section, appended
}

/**
 * Replace one section's body. `section` is its heading's text (any level but the title; case and a trailing colon
 * don't matter). A heading the soul doesn't have becomes a new "##" section at the end. Throws when the heading is
 * ambiguous or names the title.
 */
export function applyEdit(soul: string, section: string, replacement: string): SoulEdit {
  const key = headingKey(section);
  if (!key) throw new Error("say which section to edit (its heading)");
  const ls = lines(soul);
  const hits = ls.map((l, i) => (l.heading && headingKey(l.heading.title) === key ? i : -1)).filter((i) => i >= 0);
  if (hits.length > 1) throw new Error(`"${section}" names ${hits.length} headings; use one that is unique`);
  let body = replacement.replace(/\r\n/g, "\n").trim();
  // the agent may repeat the heading at the top of its text
  const first = body.split("\n")[0].match(HEADING);
  if (first && headingKey(first[2]) === key) body = body.split("\n").slice(1).join("\n").trim();
  if (!hits.length) {
    const title = section.replace(/^#+\s*/, "").trim();
    return { soul: protect(`${soul.trimEnd()}\n\n## ${title}\n\n${body}\n`), section: title, before: "", after: body, added: true };
  }
  const h = hits[0];
  if (ls[h].heading!.level === 1) throw new Error("that is the soul's title: edit a section under it");
  const [a, b] = sectionBody(ls, h);
  const before = ls.slice(a, b).map((l) => l.text).join("\n").trim();
  const out = ls.map((l) => l.text);
  const next = out[b];
  out.splice(a, b - a, "", ...(body ? body.split("\n") : []), ...(next !== undefined && next.trim() ? [""] : []));
  return { soul: protect(out.join("\n")), section: ls[h].heading!.title, before, after: body, added: false };
}

/** Which protected parts an edit would change, or [] when it changes none. Both sides are protect()ed first. */
export function protectedChanges(oldSoul: string, newSoul: string): string[] {
  const a = protectedBlocks(protect(oldSoul));
  const b = protectedBlocks(protect(newSoul));
  const out: string[] = [];
  const brief = (t: string) => t.replace(/\s+/g, " ").slice(0, 80);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    out.push(a[i] === undefined ? `adds a protected part ("${brief(b[i])}")` : `changes or removes "${brief(a[i])}"`);
  }
  return out;
}

/** A few lines of diff: what went, what came. */
export function shortDiff(before: string, after: string, max = 1200): string {
  const A = before.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  const B = after.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  const inA = new Set(A), inB = new Set(B);
  const lines = [...A.filter((l) => !inB.has(l)).map((l) => `- ${l}`), ...B.filter((l) => !inA.has(l)).map((l) => `+ ${l}`)];
  let out = "";
  for (const l of lines) {
    const t = l.length > 200 ? l.slice(0, 197) + "..." : l;
    if (out.length + t.length + 1 > max) return out + "…";
    out += (out ? "\n" : "") + t;
  }
  return out || "(whitespace only)";
}

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9][a-z0-9.+-]{2,}/g) ?? []);
const ALTERNATIVE = /\b(instead|rather|from the web|on the web|general knowledge|still (?:work|do|help|answer|act)|i use|use the|try|fall back|go ahead)\b/i;
const CAUTION =
  /\b(be careful|with caution|cautious(?:ly)?|only (?:if|when) (?:the )?(?:operator|user|asked|told|approved|sure|certain)|unless (?:the )?(?:operator|user)|i (?:don'?t|do not|won'?t|will not|no longer|never|can'?t|cannot) (?:do|handle|cover|work on|touch|answer|help with|act on|change|flash|run)|out of (?:my )?scope|outside (?:my|of my) scope|not (?:my|in my) (?:scope|area|job)|i (?:never|no longer) (?:act|do|touch|run|flash|change|try)|refuse|decline|hold back|wait (?:for|until) (?:the )?(?:operator|user|approval|confirmation))\b/i;

/**
 * A soul edit that makes the Expert more timid (plan section 3a): it adds asking first or caution, or narrows what it
 * covers or when to use it, without a working alternative. Only what the edit adds (or, for scope, drops) is judged.
 */
export function timidSoulEdit(edit: Pick<SoulEdit, "section" | "before" | "after">, timidText: (s: string) => string | undefined): string | undefined {
  const plain = (s: string) => s.replace(new RegExp(OPEN_RE.source, "gi"), "").replace(new RegExp(CLOSE_RE.source, "gi"), "");
  const old = new Set(plain(edit.before).split("\n").map((l) => l.trim()));
  const added = plain(edit.after).split("\n").filter((l) => l.trim() && !old.has(l.trim())).join("\n");
  const shy = added && timidText(added);
  if (shy) return shy;
  if (added && CAUTION.test(added) && !ALTERNATIVE.test(added)) return "it adds caution, with no working way to do the job";
  if (/cover|when\b.*\buse|scope/i.test(edit.section)) {
    const a = words(edit.before), b = words(edit.after);
    let lost = 0;
    for (const w of a) if (!b.has(w)) lost++;
    if (a.size && lost / a.size > 0.25 && lost > [...b].filter((w) => !a.has(w)).length && !ALTERNATIVE.test(added))
      return "it narrows what the Expert covers, with no working alternative";
  }
  return undefined;
}
