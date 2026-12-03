import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Agent processes on disk, so that an outpost killed outright doesn't leave work nobody knows about.
 *
 * An outpost's agents don't outlive it on purpose: their output comes down a pipe to the process that started them, so a
 * new outpost could never hear from them again. Anything left is an orphan, writing to files nobody is tracking. So:
 * - an HQ-only restart touches nothing here: a standalone outpost and its agents carry on;
 * - a code change waits for agents (the supervisor's busy check);
 * - an outpost that stops takes its agents with it (Ops.stopAll);
 * - one that can't (kill -9, a crash in native code, the machine) leaves them in this ledger, and the next boot stops them.
 *
 * Each outpost process has its own file, so a second process under the same id (one HQ will refuse) never touches the
 * first's agents. A PID is only signalled while its start time and command line still match what was recorded.
 */

/** A process as the OS describes it. start: stable for its whole life, and different for anything later given the same PID. */
export interface ProcIdentity {
  start: string;
  command: string;
  group: number;
  zombie: boolean;
}

export interface AgentRecord {
  pid: number;
  agentId: string;
  taskId?: string;
  harness: string;
  start?: string;
  command?: string;
  group?: boolean; // it led its own process group when it was recorded
}

interface LedgerFile {
  owner: { pid: number; start?: string };
  agents: AgentRecord[];
}

function bootId() {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

/** From /proc, on Linux: clock ticks since boot, which (unlike ps's lstart there) don't shift when the wall clock is corrected, as WSL's is after a sleep. */
function identifyByProc(pid: number): ProcIdentity | undefined {
  let stat: string;
  let cmdline: string;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ESRCH") return undefined;
    throw e;
  }
  // after the command name, which may itself hold spaces and brackets: state ppid pgrp ... with the start time 20th
  const f = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  if (!f[19]) throw new Error(`can't read /proc/${pid}/stat`);
  return { start: `linux:${bootId()}:${f[19]}`, command: cmdline.split("\0").join(" ").trim(), group: Number(f[2]), zombie: f[0] === "Z" };
}

/** From ps, everywhere else (a Mac). Throws if ps itself can't be run: that isn't the same as the process being gone. */
export function identifyByPs(pid: number): ProcIdentity | undefined {
  let line: string;
  try {
    line = execFileSync("/bin/ps", ["-o", "lstart=,pgid=,stat=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (e) {
    if ((e as { status?: number }).status === 1) return undefined; // ps's answer for no such process
    throw e;
  }
  if (!line) return undefined;
  const m = /^(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\d+)\s+(\S+)\s*(.*)$/s.exec(line);
  if (!m) throw new Error(`can't read ps's line for ${pid}`);
  return { start: `ps:${m[1].replace(/\s+/g, " ")}`, group: Number(m[2]), zombie: m[3].startsWith("Z"), command: m[4].trim() };
}

/** Undefined: no such process. Throws if there's no way to tell. */
export const identify = (pid: number) => (process.platform === "linux" ? identifyByProc(pid) : identifyByPs(pid));

/**
 * Whether a command line can still be the one recorded. A process may change its own (claude retitles itself, and a shell
 * can exec into its command), so it needn't be equal: it may still name the harness's own program, or for a shell task be
 * the command the shell was given. Never a loose match anywhere in the line: a prompt or a path could name anything.
 */
export function sameCommand(rec: Pick<AgentRecord, "command" | "harness">, current: string): boolean {
  if (!rec.command || !current) return false;
  if (current === rec.command) return true;
  if (rec.harness === "shell") return rec.command.includes(current);
  return current.split(/\s+/).slice(0, 2).some((word) => path.basename(word) === rec.harness);
}

/** One outpost process's agents, on disk: written through on every change, with nothing kept open. Never throws: it must not stop an agent starting. */
export class AgentLedger {
  private file: string;
  private owner: LedgerFile["owner"];
  private agents = new Map<number, AgentRecord>();
  private complained = false;

  constructor(private dir: string) {
    this.file = path.join(dir, `${process.pid}.json`);
    this.owner = { pid: process.pid, start: safeIdentify(process.pid)?.start };
  }

  /** Right after spawn, which returns once the child has exec'd, so this reads the harness and not a copy of us. */
  add(rec: Omit<AgentRecord, "start" | "command" | "group">) {
    const now = safeIdentify(rec.pid);
    this.agents.set(rec.pid, { ...rec, start: now?.start, command: now?.command, group: now?.group === rec.pid });
    this.write();
  }

  remove(pid: number) {
    if (this.agents.delete(pid)) this.write();
  }

  private write() {
    try {
      if (!this.agents.size) return fs.rmSync(this.file, { force: true });
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ owner: this.owner, agents: [...this.agents.values()] } satisfies LedgerFile), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      if (!this.complained) console.warn(`[outpost] can't record agent processes in ${this.dir}: ${(e as Error).message}`);
      this.complained = true;
    }
  }
}

function safeIdentify(pid: number) {
  try {
    return identify(pid);
  } catch {
    return undefined;
  }
}

export type Outcome =
  | "stopped" // it was still there and is gone now
  | "gone" // it had ended by itself
  | "left"; // something else has the PID, or there was no way to be sure: not signalled

export interface Survivor {
  rec: AgentRecord;
  outcome: Outcome;
  why?: string;
}

const STOP_MS = Number(process.env.OUTPOST_SURVIVOR_STOP_MS) || 5000;

/** Why this record must not be signalled, or undefined if it's the very process recorded. */
function refusal(rec: AgentRecord, now: ProcIdentity): string | undefined {
  if (rec.start === undefined) return "its start time was never recorded";
  if (now.start !== rec.start) return "the PID now belongs to a process started at another time";
  if (!sameCommand(rec, now.command)) return `the PID's command line is no longer the agent's (now: ${now.command.slice(0, 80)})`;
  return undefined;
}

async function settle(rec: AgentRecord): Promise<Survivor> {
  const left = (why: string): Survivor => ({ rec, outcome: "left", why });
  if (!Number.isInteger(rec.pid) || rec.pid <= 1 || rec.pid === process.pid || rec.pid === process.ppid) return left("that PID is never an agent");
  const look = () => identify(rec.pid);
  try {
    const now = look();
    if (!now || now.zombie) return { rec, outcome: "gone" };
    const why = refusal(rec, now);
    if (why) return left(why);
    // recorded as a group leader and still leading it: what it started goes with it
    const target = rec.group && now.group === rec.pid ? -rec.pid : rec.pid;
    process.kill(target, "SIGTERM");
    const until = Date.now() + STOP_MS;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
      const later = look();
      if (!later || later.zombie || later.start !== now.start) return { rec, outcome: "stopped" };
    }
    // checked again just above, and again here: the signal must never outlast the identity
    const last = look();
    if (!last || last.zombie || last.start !== now.start) return { rec, outcome: "stopped" };
    process.kill(target, "SIGKILL");
    return { rec, outcome: "stopped" };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return { rec, outcome: "gone" };
    return left(`could not check it: ${(e as Error).message}`);
  }
}

/**
 * Deal with what dead outposts left in this directory, and forget them. A file whose owner is still alive isn't touched.
 * Run before an outpost connects, so no follow-up can start on a session a survivor still holds.
 */
export async function sweepSurvivors(dir: string): Promise<Survivor[]> {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: Survivor[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (name.endsWith(".tmp")) {
      fs.rmSync(file, { force: true });
      continue;
    }
    let saved: LedgerFile;
    try {
      saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Array.isArray(saved.agents) || !Number.isInteger(saved.owner?.pid)) throw new Error("not a ledger");
    } catch {
      fs.rmSync(file, { force: true }); // written with a rename, so only something else could have left this
      continue;
    }
    const owner = safeIdentify(saved.owner.pid);
    // an owner whose start time was never known could be anyone: alive at that PID means leave it until that PID has gone
    if (owner && !owner.zombie && (saved.owner.start === undefined || owner.start === saved.owner.start)) continue;
    out.push(...(await Promise.all(saved.agents.map(settle))));
    fs.rmSync(file, { force: true });
  }
  return out;
}
