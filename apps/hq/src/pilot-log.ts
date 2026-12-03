import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { PilotLogEvent } from "@hq/protocol";
import { PILOT_LOG_MAX_BYTES, cleanPilotEvent, pilotLogName } from "./pilot-events.js";

/**
 * Reading a pilot's log for a "pilotlog" canvas window. ~/cua-win/pilot.mjs writes it; this only reads, a small piece at a time, and
 * never holds on to anything. Nothing here calls world.changed() or goes near a snapshot (docs/memory.md).
 *
 * The cursor is the file's inode and a byte offset, so a run that starts a new file sends the page back to the start of it rather than
 * into the middle of a line. A file over the cap is read only from its end.
 */

export const PILOT_LOG_MAX_EVENTS = 500;
/** How much one later poll reads. */
const POLL_BYTES = 1024 * 1024;
const TAIL_CHUNK = 256 * 1024;

export interface PilotLogRead {
  events: PilotLogEvent[];
  /** Where to ask from next. Empty while there's no log. */
  next: string;
  /** These events replace what the page has. */
  reset: boolean;
  /** Another poll would find more straight away. */
  more: boolean;
  /** The runner's process is alive. */
  running: boolean;
}

export const pilotLogFile = (dir: string, session: string) => {
  const name = pilotLogName(session);
  return name ? path.join(dir, `${name}.jsonl`) : undefined;
};

/** The runner writes this before its first event and removes it after its last, so a dead process with no last event still shows. */
export function runnerAlive(dir: string, name: string): boolean {
  try {
    const pid = Number(fsSync.readFileSync(path.join(dir, `${name}.pid`), "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 1) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseLines(chunk: Buffer, limit: number, fromEnd: boolean): { events: PilotLogEvent[]; used: number } {
  const ends: number[] = [];
  for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) ends.push(at);
  const events: PilotLogEvent[] = [];
  const take = (from: number, to: number) => {
    try {
      const event = cleanPilotEvent(JSON.parse(chunk.toString("utf8", from, to)));
      if (event) events.push(event);
    } catch { /* not a whole event: nothing the page needs */ }
  };
  if (fromEnd) {
    for (let i = ends.length - 1; i >= 0 && events.length < limit; i--) {
      take(i ? ends[i - 1] + 1 : 0, ends[i]);
    }
    events.reverse();
    return { events, used: ends.length ? ends[ends.length - 1] + 1 : 0 };
  }
  let from = 0, used = 0;
  for (const end of ends) {
    if (events.length >= limit) break;
    take(from, end);
    from = used = end + 1;
  }
  return { events, used };
}

async function tail(file: fs.FileHandle, size: number): Promise<{ events: PilotLogEvent[]; end: number }> {
  let start = size;
  let chunk: Buffer = Buffer.alloc(0);
  // back from the end until there are enough lines, or the cap. Only then is the start of the first one known not to be cut off
  while (start > 0 && size - start < PILOT_LOG_MAX_BYTES) {
    const length = Math.min(TAIL_CHUNK, start, PILOT_LOG_MAX_BYTES - (size - start));
    start -= length;
    const piece = Buffer.allocUnsafe(length);
    const { bytesRead } = await file.read(piece, 0, length, start);
    chunk = Buffer.concat([piece.subarray(0, bytesRead), chunk]);
    let lines = 0;
    for (let at = chunk.indexOf(10); at !== -1 && lines <= PILOT_LOG_MAX_EVENTS; at = chunk.indexOf(10, at + 1)) lines++;
    if (lines > PILOT_LOG_MAX_EVENTS) break;
  }
  if (start > 0) chunk = chunk.subarray(chunk.indexOf(10) + 1);
  const offset = size - chunk.length;
  const { events, used } = parseLines(chunk, PILOT_LOG_MAX_EVENTS, true);
  return { events, end: offset + used };
}

/** Read a session's log from a cursor, or its last events with none. The session's name is checked here too: it becomes a file name. */
export async function readPilotLog(dir: string, session: string, since?: string): Promise<PilotLogRead> {
  const name = pilotLogName(session);
  const file = pilotLogFile(dir, session);
  const none: PilotLogRead = { events: [], next: "", reset: true, more: false, running: false };
  if (!name || !file) return none;
  const running = runnerAlive(dir, name);
  // O_NOFOLLOW: the folder is this user's, and a link there shouldn't get a page any other file
  const handle = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW).catch(() => null);
  if (!handle) return { ...none, running };
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ...none, running };
    const cursor = /^(\d{1,20}):(\d{1,16})$/.exec(since ?? "");
    const offset = cursor && cursor[1] === String(stat.ino) && Number(cursor[2]) <= stat.size ? Number(cursor[2]) : undefined;
    if (offset === undefined) {
      const { events, end } = await tail(handle, stat.size);
      return { events, next: `${stat.ino}:${end}`, reset: true, more: false, running };
    }
    const length = Math.min(POLL_BYTES, stat.size - offset);
    if (!length) return { events: [], next: `${stat.ino}:${offset}`, reset: false, more: false, running };
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    const { events, used } = parseLines(buffer.subarray(0, bytesRead), PILOT_LOG_MAX_EVENTS, false);
    // a whole read with no line end in it would never get anywhere, and the runner doesn't write such a line
    const moved = used || (bytesRead === POLL_BYTES ? bytesRead : 0);
    const reached = offset + moved;
    return { events, next: `${stat.ino}:${reached}`, reset: false, more: !!moved && reached < stat.size, running };
  } finally {
    await handle.close();
  }
}
