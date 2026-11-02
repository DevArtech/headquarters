import fs from "node:fs";
import path from "node:path";
import type { Notification } from "@hq/protocol";
import { fsyncDir, writeAtomic, type StoredTask, type TaskLog } from "./task-log.js";

/** How hq.json and old tasks are kept over time: dated backups, the task archive, and the notification cap. */
export const ARCHIVE_AFTER = 30 * 24 * 60 * 60_000;
export const MAX_READ_NOTIFICATIONS = 200;
const KEEP_DAILY = 14;
const KEEP_PRE_MIGRATION = 14 * 24 * 60 * 60_000;
const DAILY = /^hq-\d{4}-\d{2}-\d{2}\.json$/;
const PRE_MIGRATION = /^hq-pre-migration-(\d{4})-(\d{2})-(\d{2})\.json$/;

const pad = (n: number) => String(n).padStart(2, "0");
const month = (at: number) => `${new Date(at).getFullYear()}-${pad(new Date(at).getMonth() + 1)}`;
/** The HQ machine's local date, as schedules count days. */
export const localDay = (at: number) => `${month(at)}-${pad(new Date(at).getDate())}`;

/** Backups hold what hq.json holds, so they are private (hq.json's VAPID key among it). */
function copyPrivately(from: string, to: string) {
  writeAtomic(to, fs.readFileSync(from), 0o600);
}

/** The copy of hq.json taken before task events first move out of it. A rerun the same day keeps the first. Returns its path. */
export function preMigrationBackup(source: string, dir: string, now = Date.now()): string {
  fs.mkdirSync(dir, { recursive: true });
  const to = path.join(dir, `hq-pre-migration-${localDay(now)}.json`);
  if (!fs.existsSync(to)) copyPrivately(source, to);
  return to;
}

/** One backup a day: the state as the day's first save finds it. False if today's already exists. */
export function dailyBackup(source: string, dir: string, now = Date.now()): boolean {
  fs.mkdirSync(dir, { recursive: true });
  const to = path.join(dir, `hq-${localDay(now)}.json`);
  if (fs.existsSync(to)) return false;
  copyPrivately(source, to);
  pruneBackups(dir, now);
  return true;
}

/** The latest KEEP_DAILY daily backups stay. A pre-migration backup isn't one of them: it stays for its own 14 days. */
export function pruneBackups(dir: string, now = Date.now()) {
  const names = fs.readdirSync(dir);
  const gone = names.filter((n) => DAILY.test(n)).sort().slice(0, -KEEP_DAILY);
  for (const n of names) {
    const m = PRE_MIGRATION.exec(n);
    if (m && now - new Date(+m[1], +m[2] - 1, +m[3]).getTime() > KEEP_PRE_MIGRATION) gone.push(n);
  }
  for (const n of gone) fs.rmSync(path.join(dir, n), { force: true });
}

const archivedIds = (file: string): { ids: Set<string>; endsClean: boolean } => {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const ids = new Set<string>();
  for (const l of text.split("\n")) {
    try {
      if (l) ids.add((JSON.parse(l) as { id: string }).id);
    } catch {
      /* a line a crash cut short */
    }
  }
  return { ids, endsClean: text === "" || text.endsWith("\n") };
};

/**
 * Move tasks to `<dataDir>/archive/tasks-YYYY-MM.jsonl` (by the month they ended) and their event files to
 * `archive/tasks/`. The caller removes them from memory and saves only afterwards: a crash anywhere leaves them in
 * hq.json, and archiving them again finds the line and the file already in place.
 */
export function archiveTasks(tasks: StoredTask[], dataDir: string, log: TaskLog) {
  const dir = path.join(dataDir, "archive");
  const events = path.join(dir, "tasks");
  fs.mkdirSync(events, { recursive: true });
  const months = new Map<string, StoredTask[]>();
  for (const t of tasks) months.set(month(t.updatedAt), [...(months.get(month(t.updatedAt)) ?? []), t]);
  for (const [m, list] of months) {
    const file = path.join(dir, `tasks-${m}.jsonl`);
    const { ids, endsClean } = archivedIds(file);
    const lines = list.filter((t) => !ids.has(t.id)).map((t) => JSON.stringify(t) + "\n").join("");
    if (!lines) continue;
    const fd = fs.openSync(file, "a", 0o600);
    try {
      fs.writeFileSync(fd, (endsClean ? "" : "\n") + lines);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  for (const t of tasks) {
    const from = log.file(t.id);
    const to = path.join(events, path.basename(from));
    if (!fs.existsSync(from)) continue;
    // already moved by a run that crashed before saving; what is here now is at most a copy of the same events
    if (fs.existsSync(to) && fs.statSync(to).size >= fs.statSync(from).size) fs.rmSync(from);
    else fs.renameSync(from, to);
  }
  fsyncDir(events);
  fsyncDir(dir);
}

/**
 * Read notifications beyond the latest MAX_READ_NOTIFICATIONS go. Unread ones and decisions still waiting for an answer
 * stay, however many or old, and don't count towards the limit. Returns how many went.
 */
export function capNotifications(all: Notification[]): number {
  const open = (n: Notification) => !n.read || (n.decision && !n.decision.answer);
  const closed = all.filter((n) => !open(n));
  if (closed.length <= MAX_READ_NOTIFICATIONS) return 0;
  const keep = new Set(closed.sort((a, b) => b.ts - a.ts).slice(0, MAX_READ_NOTIFICATIONS));
  const before = all.length;
  let i = 0;
  for (const n of all) if (open(n) || keep.has(n)) all[i++] = n;
  all.length = i;
  return before - i;
}
