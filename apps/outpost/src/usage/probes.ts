import { execFile } from "node:child_process";
import { createReadStream, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { UsageReading, UsageService } from "@hq/protocol";
import { cleanEnv, which } from "../harness/proc.js";
import { readAppServer } from "./app-server.js";
import { surveyClaudeResets } from "./claude-resets.js";
import {
  accountHash, claudePlan, isAntigravityServer, latestCodexReading, parseAntigravityStatus, parseClaudeUsageText, parseCodexAuth, parseCursorState, parseLanguageServerArgs, parseUsageCommand,
} from "./parse.js";

/**
 * One probe per service. Each returns what it found signed in here, or throws a ProbeProblem when it can't tell. Secrets
 * stay inside these functions: nothing they return holds a token, a CSRF token, an email or a raw response, and their
 * errors are written by hand here, never copied from a child process or a server.
 */
export class ProbeProblem extends Error {}

export interface ProbeDeps {
  home: string;
  now: () => number;
  windowsHomes: string[]; // on WSL: the Windows users' folders, as /mnt/c/… paths
  powershell?: string; // on WSL
  platform: NodeJS.Platform;
  /** Unset: no other process is asked anything (the test suite's sandbox, where they would be the real machine's). */
  processes: boolean;
  claudeCli: boolean;
  /** The codex program to ask for live limits and reset credits. Unset: session files only. */
  codexBin?: string | null;
  /** Tests only: a fake on loopback for Claude's reset route. Ignored outside the test suite (claudeResetsBase). */
  claudeResetsBase?: string;
  /** Asks a local server on 127.0.0.1. */
  localPost: (port: number, scheme: "https" | "http", csrf: string) => Promise<string | null>;
}

export const CURSOR_DASHBOARD = "https://cursor.com/dashboard?tab=usage";
/**
 * Tested on the real app: Cursor keeps its stored token encrypted (cursor.storage.authTokenEncryptionAtRest), the stored
 * value gets a 401 from its usage API, and decrypting it would take the OS keychain. So no route, and nothing is sent.
 */
export const CURSOR_REASON = "Cursor encrypts its stored token, so usage figures aren't available here; see its dashboard";
const STATUS_PATH = "/exa.language_server_pb.LanguageServerService/GetUserStatus";
const STATUS_BODY = JSON.stringify({ metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } });
/** The Claude Code version `/usage` was tested on: spends no quota (0 turns, $0, no API time). An older one might send it to the model. */
const USAGE_CLI_TESTED = [2, 1, 316];
/** How much of a session file's end to read, and how many of the newest files to try. */
const CODEX_TAIL = 1024 * 1024;
const CODEX_MAX_UNPACKED = 64 * 1024 * 1024; // a compressed session is read from its start: this much at most
const CODEX_FILES = 5;
const CODEX_MAX_STAT = 2000;

const homeOf = (deps: ProbeDeps) => deps.home;
const exists = (p: string) => fs.access(p).then(() => true, () => false);

async function readJson(p: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(p, "utf8"));
}

/** Run a program without a shell. Never rejects; output goes only to the caller. */
function run(bin: string, args: string[], opts: { timeout: number; cwd?: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number | string; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(bin, args, { timeout: opts.timeout, maxBuffer: 8_000_000, cwd: opts.cwd, env: opts.env, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? ((err as NodeJS.ErrnoException).code ?? 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin?.end();
    child.on("error", () => {}); // reported through the callback
  });
}

// ───────── Claude Code ─────────

/** The account's hash and plan from Claude's files. Only accountUuid, subscriptionType and rateLimitTier are looked at; the tokens beside them never are. */
export async function claudeIdentity(home: string): Promise<{ account: string; plan?: string } | null> {
  const profile = (await readJson(path.join(home, ".claude.json")).catch(() => null)) as { oauthAccount?: { accountUuid?: unknown; userRateLimitTier?: unknown; organizationRateLimitTier?: unknown } } | null;
  const uuid = profile?.oauthAccount?.accountUuid;
  if (typeof uuid !== "string" || !uuid) return null;
  const credentials = (await readJson(path.join(home, ".claude/.credentials.json")).catch(() => null)) as { claudeAiOauth?: { subscriptionType?: unknown; rateLimitTier?: unknown } } | null;
  const oauth = credentials?.claudeAiOauth;
  // a Mac has no such file (its Keychain holds this, and isn't read): the profile names the tier
  const plan = oauth ? claudePlan(oauth.subscriptionType, oauth.rateLimitTier) : claudePlan(undefined, profile?.oauthAccount?.userRateLimitTier ?? profile?.oauthAccount?.organizationRateLimitTier);
  return { account: accountHash("claude", uuid), ...(plan ? { plan } : {}) };
}

export const versionAtLeast = (text: string, min: number[]) => {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    const v = Number(m[i + 1]);
    if (v !== min[i]) return v > min[i];
  }
  return true;
};

/** Set for the life of this process if /usage ever shows a sign of spending: it is not run again. */
let usageCliSpends = false;

/** `claude -p /usage`, with this machine's hooks and settings left out and no session saved. Only on a version it's known to cost nothing. */
async function claudeUsageCli(deps: ProbeDeps): Promise<ReturnType<typeof parseClaudeUsageText>> {
  if (usageCliSpends || !deps.claudeCli || !(await which("claude"))) return null;
  const ver = await run("claude", ["--version"], { timeout: 10_000, env: cleanEnv() });
  if (ver.code !== 0 || !versionAtLeast(ver.stdout, USAGE_CLI_TESTED)) return null;
  const r = await run("claude", ["-p", "/usage", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'], { timeout: 30_000, cwd: os.tmpdir(), env: cleanEnv() });
  if (r.code !== 0) return null;
  const result = parseUsageCommand(r.stdout);
  if (!result) return null;
  if (!result.free) {
    usageCliSpends = true;
    console.warn("[usage] claude /usage didn't come back as free on this version, so this process won't run it again");
    return null;
  }
  return parseClaudeUsageText(result.text, deps.now());
}

export async function probeClaude(deps: ProbeDeps): Promise<UsageReading[]> {
  const id = await claudeIdentity(homeOf(deps));
  if (!id) return [];
  // side by side and separate: the count failing leaves the figures as they are
  const [cli, credits] = await Promise.all([claudeUsageCli(deps), surveyClaudeResets({ home: homeOf(deps), now: deps.now, platform: deps.platform, ...(deps.claudeResetsBase ? { baseUrl: deps.claudeResetsBase } : {}) })]);
  const windows = cli ?? [];
  const reason = [windows.length ? undefined : "no reading yet; it comes with the next Claude run here", credits.reason].filter(Boolean).join("; ");
  return [{ service: "claude", account: id.account, ...(id.plan ? { plan: id.plan } : {}), source: "claude usage", readAt: deps.now(), windows, ...(credits.resets ? { resets: credits.resets } : {}), ...(reason ? { reason } : {}) }];
}

// ───────── Codex ─────────

/** Session files, newest first, by when they last changed. */
async function codexSessions(dir: string): Promise<Array<{ file: string; mtime: number }>> {
  const found: Array<{ file: string; mtime: number }> = [];
  const walk = async (d: string) => {
    const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => [] as Dirent[]);
    // dated folders: going through them newest first means a long history is cut off at its old end
    for (const e of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      if (found.length >= CODEX_MAX_STAT) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith(".jsonl") || e.name.endsWith(".jsonl.zst")) {
        const st = await fs.stat(p).catch(() => null);
        if (st) found.push({ file: p, mtime: st.mtimeMs });
      }
    }
  };
  await walk(dir);
  return found.sort((a, b) => b.mtime - a.mtime);
}

async function readTail(file: string, bytes: number): Promise<string> {
  const h = await fs.open(file, "r");
  try {
    const { size } = await h.stat();
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    await h.read(buf, 0, length, size - length);
    return buf.toString("utf8");
  } finally {
    await h.close();
  }
}

type Unzstd = { createZstdDecompress?: () => NodeJS.ReadWriteStream };

/** The end of a session Codex has compressed, unpacked in a stream. Node 22.15 on; null on an older one. */
function readCompressedTail(file: string, bytes: number): Promise<string | null> {
  const create = (zlib as unknown as Unzstd).createZstdDecompress;
  if (!create) return Promise.resolve(null);
  return new Promise((resolve) => {
    const raw = createReadStream(file);
    const unpack = create();
    const chunks: Buffer[] = [];
    let held = 0;
    let total = 0;
    const done = () => {
      raw.destroy();
      resolve(Buffer.concat(chunks).subarray(-bytes).toString("utf8"));
    };
    raw.on("error", done);
    unpack.on("error", done);
    unpack.on("end", done);
    unpack.on("data", (d: Buffer) => {
      chunks.push(d);
      held += d.length;
      total += d.length;
      while (chunks.length > 1 && held - chunks[0].length >= bytes) held -= chunks.shift()!.length;
      if (total > CODEX_MAX_UNPACKED) done();
    });
    raw.pipe(unpack);
  });
}

export async function probeCodex(deps: ProbeDeps): Promise<UsageReading[]> {
  const out: UsageReading[] = [];
  for (const home of [homeOf(deps), ...deps.windowsHomes]) {
    const root = path.join(home, ".codex");
    const auth = await readJson(path.join(root, "auth.json")).catch(() => null);
    if (!auth) continue;
    const { account } = parseCodexAuth(auth);
    if (!account) continue; // an API key, not a subscription
    const base = { service: "codex" as const, account: accountHash("codex", account), source: "codex session file" };
    let reading: UsageReading | undefined;
    let cantUnpack = false;
    // this device's own sign-in only: the program here answers for its own home, not a Windows user's across /mnt/c
    const asked = home === homeOf(deps) && deps.codexBin ? await readAppServer(deps.codexBin) : null;
    const live = asked && (!asked.accountId || accountHash("codex", asked.accountId) === base.account) ? asked : null;
    const resets = live?.resets ? { resets: live.resets } : {};
    if (live?.windows.length) {
      out.push({ ...base, source: "codex app-server", ...(live.plan ? { plan: live.plan } : {}), readAt: deps.now(), windows: live.windows, ...(live.credits !== undefined ? { credits: live.credits } : {}), ...resets });
      continue;
    }
    for (const { file, mtime } of (await codexSessions(path.join(root, "sessions"))).slice(0, CODEX_FILES)) {
      const text = file.endsWith(".zst") ? await readCompressedTail(file, CODEX_TAIL) : await readTail(file, CODEX_TAIL).catch(() => "");
      if (text === null) cantUnpack = true;
      const r = latestCodexReading(text ?? "");
      if (!r) continue;
      reading = { ...base, ...(r.plan ? { plan: r.plan } : {}), readAt: Math.min(r.readAt ?? mtime, deps.now()), windows: r.windows, ...(r.credits !== undefined ? { credits: r.credits } : {}) };
      break;
    }
    out.push({ ...(reading ?? { ...base, readAt: deps.now(), windows: [], reason: cantUnpack ? "Codex's sessions are compressed, and this Node is too old to read them" : "no session file with a reading yet; one comes with the next Codex run here" }), ...resets });
  }
  return out;
}

// ───────── Cursor ─────────

/**
 * The access token's length is asked for, not its value: being signed in is all it's needed for, so no process here ever
 * holds the token. A plain read-only open comes first. Where that can't work (WAL mode across /mnt/c gives a disk I/O
 * error) immutable mode reads the main file alone, which can only miss the very latest writes.
 */
const READ_DB = `
const { DatabaseSync } = await import("node:sqlite");
const file = process.argv[1];
const read = (target) => {
  const d = new DatabaseSync(target, { readOnly: true, timeout: 3000 });
  try {
    const get = (k) => { const r = d.prepare("SELECT CAST(value AS TEXT) v FROM ItemTable WHERE key = ?").get(k); return r ? r.v : undefined; };
    const t = d.prepare("SELECT length(value) n FROM ItemTable WHERE key = ?").get("cursorAuth/accessToken");
    return { hasToken: !!(t && t.n > 0), email: get("cursorAuth/cachedEmail"), membership: get("cursorAuth/stripeMembershipType"), status: get("cursorAuth/stripeSubscriptionStatus") };
  } finally { d.close(); }
};
let out;
try { out = read(file); }
catch { out = read(new URL("file://" + encodeURI(file).replace(/[?#]/g, encodeURIComponent) + "?immutable=1")); }
process.stdout.write(JSON.stringify(out));
`;

/**
 * Cursor's sign-in state from its database, in a child process: it can be gigabytes and locked while Cursor runs, and
 * neither may stall this outpost. It is never copied. The answer comes back only over the child's stdout.
 */
export async function readCursorDb(db: string): Promise<unknown> {
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const args = ["--no-warnings", "--input-type=module", "--eval", READ_DB, "--", db];
  // Node 22.5 to 22.12 keep node:sqlite behind a flag
  for (const attempt of [args, ["--experimental-sqlite", ...args]]) {
    const r = await run(process.execPath, attempt, { timeout: 15_000, env });
    if (r.code === 0) return JSON.parse(r.stdout);
  }
  throw new ProbeProblem("couldn't read Cursor's database (it may be busy, or this Node may be older than 22.5)");
}

function cursorDbs(deps: ProbeDeps): string[] {
  const inRoaming = (root: string) => path.join(root, "Cursor/User/globalStorage/state.vscdb");
  return [
    deps.platform === "darwin" ? inRoaming(path.join(homeOf(deps), "Library/Application Support")) : inRoaming(path.join(homeOf(deps), ".config")),
    ...deps.windowsHomes.map((h) => inRoaming(path.join(h, "AppData/Roaming"))),
  ];
}

export async function probeCursor(deps: ProbeDeps): Promise<UsageReading[]> {
  const out: UsageReading[] = [];
  let problem: ProbeProblem | undefined;
  for (const db of cursorDbs(deps)) {
    if (!(await exists(db))) continue;
    let state: unknown;
    try {
      state = await readCursorDb(db);
    } catch (e) {
      problem = e instanceof ProbeProblem ? e : new ProbeProblem("couldn't read Cursor's database");
      continue;
    }
    const found = parseCursorState(state);
    if (!found) continue; // signed out, whatever else its files hold
    out.push({ service: "cursor", account: accountHash("cursor", found.identity), ...(found.plan ? { plan: found.plan } : {}), source: "cursor app database", readAt: deps.now(), windows: [], reason: CURSOR_REASON, link: CURSOR_DASHBOARD });
  }
  if (!out.length && problem) throw problem;
  return out;
}

// ───────── Antigravity ─────────

/** PowerShell on the Windows side of WSL. It does the asking there, as its 127.0.0.1 isn't ours: the CSRF token stays on Windows, and only the body comes back. */
const WINDOWS_STATUS = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
[Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }
$procs = @(Get-CimInstance Win32_Process -Filter "Name like 'language_server%'" | Where-Object { $_.CommandLine -match '--app_data_dir[= ]+"?[^\s"]*antigravity' })
if (-not $procs.Count) { 'NONE'; exit }
$body = '${STATUS_BODY}'
foreach ($p in $procs) {
  if ($p.CommandLine -notmatch '(^|\s)--csrf_token[= ]+"?([^\s"]+)') { continue }
  $csrf = $Matches[2]
  $ports = @()
  foreach ($m in [regex]::Matches($p.CommandLine, '(^|\s)--(https_server_port|http_server_port|server_port|lsp_port)[= ]+"?(\d{2,5})')) { $ports += [int]$m.Groups[3].Value }
  $ports += @(Get-NetTCPConnection -State Listen -OwningProcess $p.ProcessId | Select-Object -ExpandProperty LocalPort)
  foreach ($port in ($ports | Select-Object -Unique | Select-Object -First 8)) {
    foreach ($scheme in 'https', 'http') {
      try {
        $uri = $scheme + '://127.0.0.1:' + $port + '${STATUS_PATH}'
        $r = Invoke-WebRequest -UseBasicParsing -Method Post -TimeoutSec 2 -Uri $uri -ContentType 'application/json' -Headers @{ 'x-codeium-csrf-token' = $csrf; 'Connect-Protocol-Version' = '1' } -Body $body
        if ($r.StatusCode -eq 200 -and $r.Content -match 'userStatus') { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($r.Content)); exit }
      } catch {}
    }
  }
}
'NOANSWER'
`;

async function windowsStatus(deps: ProbeDeps): Promise<{ running: boolean; body?: string }> {
  if (!deps.powershell) return { running: false };
  const script = Buffer.from(WINDOWS_STATUS, "utf16le").toString("base64");
  const r = await run(deps.powershell, ["-NoProfile", "-NonInteractive", "-NoLogo", "-EncodedCommand", script], { timeout: 40_000, cwd: "/mnt/c" });
  if (r.code !== 0) throw new ProbeProblem("couldn't run PowerShell on the Windows side");
  const line = r.stdout.trim().split(/\r?\n/).pop() ?? "";
  if (line === "NONE") return { running: false };
  if (line === "NOANSWER" || !line) return { running: true };
  return { running: true, body: Buffer.from(line, "base64").toString("utf8") };
}

/** The local server on this machine: the process list gives its CSRF token and ports, and lsof any port not on its command line. */
async function localStatus(deps: ProbeDeps): Promise<{ running: boolean; body?: string }> {
  const ps = await run("ps", ["-axww", "-o", "pid=,command="], { timeout: 10_000 });
  if (ps.code !== 0) throw new ProbeProblem("couldn't list processes");
  const servers = ps.stdout.split("\n").filter(isAntigravityServer);
  if (!servers.length) return { running: false };
  for (const line of servers) {
    const { csrf, ports } = parseLanguageServerArgs(line);
    if (!csrf) continue;
    const pid = /^\s*(\d+)/.exec(line)?.[1];
    if (pid && (await which("lsof"))) {
      const l = await run("lsof", ["-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN", "-Fn"], { timeout: 10_000 });
      for (const m of l.stdout.matchAll(/:(\d{2,5})\s*$/gm)) ports.push(Number(m[1]));
    }
    for (const port of [...new Set(ports)].slice(0, 8)) {
      for (const scheme of ["https", "http"] as const) {
        const body = await deps.localPost(port, scheme, csrf);
        if (body && body.includes("userStatus")) return { running: true, body };
      }
    }
  }
  return { running: true };
}

/** POST to 127.0.0.1 and nowhere else. Its certificate is the app's own self-signed one, so it can't be checked; that goes for this one request. */
export function localPost(port: number, scheme: "https" | "http", csrf: string): Promise<string | null> {
  return new Promise((resolve) => {
    const lib = scheme === "https" ? https : http;
    const req = lib.request(
      { host: "127.0.0.1", port, path: STATUS_PATH, method: "POST", timeout: 3_000, ...(scheme === "https" ? { rejectUnauthorized: false } : {}), headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-codeium-csrf-token": csrf } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          body += d;
          if (body.length > 4_000_000) req.destroy();
        });
        res.on("end", () => resolve(res.statusCode === 200 ? body : null));
        res.on("error", () => resolve(null));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end(STATUS_BODY);
  });
}

export async function probeAntigravity(deps: ProbeDeps): Promise<UsageReading[]> {
  if (!deps.processes) return [];
  const installed = await Promise.all([
    exists(deps.platform === "darwin" ? path.join(deps.home, "Library/Application Support/Antigravity") : path.join(deps.home, ".config/Antigravity")),
    ...deps.windowsHomes.map((h) => exists(path.join(h, "AppData/Roaming/Antigravity"))),
  ]);
  // PowerShell only if it could find something: it is slow to start, and this repeats for as long as the outpost runs
  const statuses = await Promise.all([localStatus(deps), ...(deps.powershell && installed.slice(1).some(Boolean) ? [windowsStatus(deps)] : [])]);
  const answered = statuses.flatMap((s) => (s.body ? [s.body] : []));
  const out: UsageReading[] = [];
  for (const body of answered) {
    let json: unknown = null;
    try {
      json = JSON.parse(body);
    } catch {
      // handled below, as no answer
    }
    const r = parseAntigravityStatus(json);
    if (!r?.identity) continue; // the identity is the one thing an account can't be without
    out.push({ service: "antigravity", account: accountHash("antigravity", r.identity), ...(r.plan ? { plan: r.plan } : {}), source: "antigravity local server", readAt: deps.now(), windows: r.windows, ...(r.windows.length ? {} : { reason: "its answer held no quota figures" }) });
  }
  if (out.length) return out;
  if (answered.length) throw new ProbeProblem("Antigravity's answer wasn't in a form we know");
  if (statuses.some((s) => s.running)) throw new ProbeProblem("Antigravity is running, but its local server didn't answer");
  // can't say who is signed in without the app, and its stored tokens aren't for reading
  if (installed.some(Boolean)) throw new ProbeProblem("Antigravity isn't running here");
  return [];
}

// ───────── all of them ─────────

export const PROBES: Record<UsageService, (deps: ProbeDeps) => Promise<UsageReading[]>> = { claude: probeClaude, codex: probeCodex, cursor: probeCursor, antigravity: probeAntigravity };

/** On WSL: the Windows users' folders, derived from what's there; and PowerShell, which a service's PATH usually leaves out. */
export async function windowsSide(): Promise<{ homes: string[]; powershell?: string }> {
  const interop = (await exists("/proc/sys/fs/binfmt_misc/WSLInterop")) || /microsoft/i.test(os.release());
  if (process.platform !== "linux" || !interop) return { homes: [] };
  const users = await fs.readdir("/mnt/c/Users", { withFileTypes: true }).catch(() => [] as Dirent[]);
  const homes: string[] = [];
  for (const u of users) {
    if (!u.isDirectory() || /^(default|default user|all users|public)$/i.test(u.name)) continue;
    const home = path.join("/mnt/c/Users", u.name);
    if (await exists(path.join(home, "AppData/Roaming"))) homes.push(home);
  }
  const powershell = (await which("powershell.exe")) ?? "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
  return { homes, ...((await exists(powershell)) ? { powershell } : {}) };
}
