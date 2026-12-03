/**
 * Landing an isolated task's work (docs/isolation.md): after its agent finishes, HQ asks its outpost what changed in its
 * worktree, has a major change reviewed by a fresh read-only Claude task, and merges the work back into the main tree
 * when it may. Tasks (tasks.ts) runs the steps; this file holds the decisions and the words.
 */

/** What the outpost says a task's worktree changed (apps/outpost/src/worktree.ts, WorktreeStatus). */
export interface WorktreeChange {
  branch: string;
  path: string;
  base: string;
  head: string;
  files: Array<{ path: string; added: number; removed: number; binary?: boolean }>;
  lines: number;
  merged?: string[];
}

export type MergeAnswer =
  | { ok: true; branch: string; files: string[]; already?: boolean }
  | { ok: false; branch: string; path: string; conflicts: string[]; reason: string };

/** A change this big is major: at least this many files, or this many lines added and removed. */
export const MAJOR_FILES = 8;
export const MAJOR_LINES = 400;

/**
 * Paths whose change is major however small: credentials, auth, tokens, secrets, payments, the pilot, the protocol, the
 * restart and rollback machinery, and the merge code itself. Matched against paths relative to the repo's top. A false
 * match costs one review; a missed one lets a risky change land unread, so these lean wide.
 */
export const SENSITIVE: Array<{ area: string; re: RegExp }> = [
  { area: "credentials", re: /credential|keychain|vault|passw/i },
  { area: "auth", re: /(^|[\/._-])auth|oauth|login/i },
  { area: "tokens", re: /token/i },
  { area: "secrets", re: /secret|(^|\/)\.env(\.|$)/i },
  { area: "payments", re: /payment|billing|checkout|freedompay|order-items/i },
  { area: "the pilot", re: /pilot/i },
  { area: "the protocol", re: /^packages\/protocol\//i },
  { area: "restart and rollback", re: /^scripts\/supervise|rollback|restart|^apps\/hq\/src\/deploy\.ts$|^apps\/outpost\/src\/code\.ts$|^scripts\/install-service/i },
  { area: "the merge code", re: /^apps\/outpost\/src\/worktree\.ts$|^apps\/hq\/src\/landing\.ts$|^apps\/hq\/src\/tasks\.ts$/i },
];

/** Prose, not code: a document can't break anything when it lands, so it never calls for a review by itself. */
const DOC = /(^|\/)docs\/|\.(md|mdx|txt)$/i;

/** The mission-critical areas a change touches (docs never count): for the merged line, no longer a reason to review by itself. */
export function sensitiveAreas(change: Pick<WorktreeChange, "files">): string[] {
  const areas = new Set<string>();
  for (const f of change.files) if (!DOC.test(f.path)) for (const s of SENSITIVE) if (s.re.test(f.path)) areas.add(s.area);
  return [...areas];
}

/**
 * Why a task's change needs a review before it lands, or undefined when it doesn't. The operator, 2026-11-28: "make using
 * the reviewer for any and all tasks something I approve of first" (it was using up the plan). So only a task dispatched
 * with review: true, which G.A.R.T.H. sets only once the operator has approved a review, is ever reviewed; mission-critical
 * code no longer calls for one by itself (sensitiveAreas names it in the merged line instead).
 */
export function reviewReason(review: boolean | undefined, change: Pick<WorktreeChange, "files" | "lines">): string | undefined {
  if (review !== true || !change.files.length) return undefined;
  return "the operator approved a review";
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[… cut at ${n} characters]` : s);

/** The reviewer's instruction: kept short, since every reviewer pays for it. The diff it reads itself, with git. */
/**
 * Who reviews: a different model family from the one that wrote the change (operator, 2026-11-19). Claude's work goes to Codex,
 * anything else's to Claude. If the outpost can't run the other one, the reviewer falls back to Claude, then to the writer's own.
 */
export function reviewerHarness(writer: string, available: ReadonlySet<string>): "claude" | "codex" {
  const other = writer === "claude" ? "codex" : "claude";
  if (available.has(other)) return other;
  if (available.has("claude")) return "claude";
  return writer === "codex" ? "codex" : "claude";
}

export function reviewerPrompt(o: { instruction: string; result: string; change: WorktreeChange; reason: string }): string {
  const { change } = o;
  const files = change.files.slice(0, 40).map((f) => `${f.path} (${f.binary ? "binary" : `+${f.added} -${f.removed}`})`);
  if (change.files.length > 40) files.push(`… and ${change.files.length - 40} more`);
  return [
    `You are an independent reviewer. Another agent was given the instruction below and says it is done. Its work is in this git worktree, from commit ${change.base} (before) to ${change.head} (after), on branch ${change.branch}. Reviewed because ${o.reason}.`,
    "",
    "Your only job is to find why the work is wrong or incomplete. You cannot edit anything, and must not try to fix it.",
    `1. Read the change: git diff ${change.base} ${change.head}`,
    "2. Check it against the instruction: anything missing, wrong, stubbed out, or broken elsewhere by it.",
    "3. Run the typecheck and the tests that cover it (e.g. pnpm -r typecheck, pnpm test) if the project has them. A failure that is not caused by this change is not a reason to fail it: mention it as such.",
    "Be brief. Pass it only if it does what the instruction asks and nothing you ran fails because of it.",
    "",
    'End with exactly one line of JSON, and nothing after it: {"verdict":"pass","findings":[]} or {"verdict":"fail","findings":["what is wrong, with file and line"]}',
    "",
    "Instruction the agent was given:",
    "<<<",
    clip(o.instruction.trim(), 6000),
    ">>>",
    "",
    "The agent's own summary (a claim, not evidence):",
    "<<<",
    clip(o.result.trim() || "(none)", 1500),
    ">>>",
    "",
    `Changed files (${change.files.length}, ${change.lines} lines):`,
    ...files,
  ].join("\n");
}

export interface Verdict {
  pass: boolean;
  findings: string[];
}

/** The reviewer's verdict from its result: its last JSON line, else a plain "verdict: pass|fail". Undefined if it gave none. */
export function parseVerdict(text: string | undefined): Verdict | undefined {
  if (!text) return undefined;
  const lines = text.split(/\r?\n/).map((l) => l.trim().replace(/^`+|`+$/g, "")).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/\{.*"verdict".*\}/i);
    if (!m) continue;
    try {
      const j = JSON.parse(m[0]) as { verdict?: unknown; findings?: unknown };
      const v = String(j.verdict ?? "").toLowerCase();
      if (v !== "pass" && v !== "fail") continue;
      const findings = Array.isArray(j.findings) ? j.findings.map((f) => String(f)).filter(Boolean) : [];
      return { pass: v === "pass", findings };
    } catch {
      continue;
    }
  }
  const plain = [...text.matchAll(/verdict\W{0,3}(pass|fail)\b/gi)].at(-1);
  return plain ? { pass: plain[1].toLowerCase() === "pass", findings: [] } : undefined;
}

const list = (files: string[], max = 20) => (files.length > max ? `${files.slice(0, max).join(", ")} and ${files.length - max} more` : files.join(", "));

/** The line a task's result gets once its work is merged back. */
export function mergedLine(m: { branch: string; files: string[] }, reviewed?: string) {
  return `Merged back into the main working tree${reviewed ? ` after review (${reviewed})` : ""}: ${m.files.length} file(s) from branch ${m.branch}: ${list(m.files)}.`;
}

/** The line a task's result gets when its work could not be merged: nothing was applied. */
export function keptLine(branch: string, why: string, path?: string) {
  return `Changes kept on branch ${branch}${path ? ` (worktree ${path})` : ""}: ${why}. Nothing was applied to the main working tree.`;
}

/** What a failed review says, for the task's error and G.A.R.T.H.'s event. */
export function reviewFailedText(findings: string[], reviewTaskId: string) {
  const items = findings.length ? findings.slice(0, 15).map((f) => `- ${f.slice(0, 400)}`).join("\n") : "- (the reviewer gave no details)";
  return `Review failed (reviewer task ${reviewTaskId}):\n${items}`;
}
