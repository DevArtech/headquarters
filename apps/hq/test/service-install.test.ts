// scripts/install-service.mjs and service-run.mjs: the plist they'd install and the logs they'd keep. launchctl is never
// reached: a dry run doesn't call it, and the one real install here gets a stub, with $HOME in a temp dir. The systemd half
// runs on any OS through --platform linux, with a stub systemctl, a temp $HOME and a made-up /proc; it can't change a system.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { freePort, isAlive, repoRoot, tempDir, waitFor } from "./helpers.ts";

const dir = tempDir();
const killers: Array<() => void> = [];
after(() => {
  for (const k of killers) k();
  fs.rmSync(dir, { recursive: true, force: true });
});

const script = path.join(repoRoot, "scripts/install-service.mjs");
const wrapper = path.join(repoRoot, "scripts/service-run.mjs");
const SECRET = "hunter2-this-token-must-never-appear";
const realPlist = path.join(os.userInfo().homedir, "Library/LaunchAgents/com.headquarters.dev.plist");
const launchdOnly = process.platform === "darwin" ? false : "launchd's half needs launchctl, plutil and macOS's lsof; the systemd tests below cover Linux";

/** A fake machine: $HOME, Homebrew and a dir of stub tools, none of them real. */
function machine(name: string) {
  const root = path.join(dir, name);
  const home = path.join(root, "home");
  const bin = path.join(root, "tools");
  const brew = path.join(root, "brew");
  for (const d of [home, bin, path.join(brew, "bin"), path.join(brew, "sbin")]) fs.mkdirSync(d, { recursive: true });
  for (const b of ["node", "pnpm", "claude", "codex"]) fs.writeFileSync(path.join(bin, b), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(brew, "bin", "signal-cli"), "#!/bin/sh\n", { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: "/usr/bin:/bin", HOMEBREW_PREFIX: brew, LANG: "en_US.UTF-8", HQ_TOKEN: SECRET, ANTHROPIC_API_KEY: SECRET, npm_config_token: SECRET };
  return { root, home, bin, brew, env };
}

const run = (m: ReturnType<typeof machine>, ...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: m.env });

/** Reads a plist the way launchd's own tools do. */
const parse = (f: string) => JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", f], { encoding: "utf8" }));

test("a dry run writes a valid plist with the right paths and PATH, and no secret", { skip: launchdOnly }, () => {
  const before = fs.existsSync(realPlist) ? fs.statSync(realPlist).mtimeMs : null;
  const m = machine("dry");
  const worldWritable = path.join(m.root, "open");
  fs.mkdirSync(worldWritable);
  fs.chmodSync(worldWritable, 0o777);
  const output = path.join(m.root, "out", "service.plist");
  const logs = path.join(m.root, "logs");
  // what \`pnpm service:install\` really sees on its PATH, junk included
  const given = [m.bin, path.join(repoRoot, "node_modules/.bin"), path.join(m.root, "x/node_modules/.bin"), "/some/pnpm/dist/node-gyp-bin", ".", worldWritable, path.join(m.root, "gone"), "/usr/bin", "/bin"].join(":");
  const r = run(m, "install", "--dry-run", "--output", output, "--logs", logs, "--path", given);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(SECRET));

  const text = fs.readFileSync(output, "utf8");
  assert.ok(!text.includes(SECRET), "a secret reached the plist");
  execFileSync("/usr/bin/plutil", ["-lint", output]);
  const p = parse(output);
  assert.equal(p.Label, "com.headquarters.dev");
  assert.equal(p.RunAtLoad, true);
  assert.equal(p.KeepAlive, true);
  assert.ok(p.ThrottleInterval >= 10);
  assert.equal(p.WorkingDirectory, repoRoot);
  assert.deepEqual(p.ProgramArguments, ["/usr/bin/caffeinate", "-s", path.join(m.bin, "node"), wrapper, "--logs", logs, "--root", repoRoot]);
  assert.ok(p.StandardOutPath.startsWith(logs + path.sep));
  assert.ok(!p.StandardOutPath.startsWith(repoRoot));
  // only what launchd needs: tokens stay in .env
  assert.deepEqual(Object.keys(p.EnvironmentVariables).sort(), ["LANG", "PATH"]);

  const dirs: string[] = p.EnvironmentVariables.PATH.split(":");
  assert.equal(dirs[0], m.bin);
  for (const d of [m.bin, path.join(m.brew, "bin"), path.join(m.brew, "sbin"), "/usr/bin", "/bin"]) assert.ok(dirs.includes(d), `${d} missing from ${dirs}`);
  for (const bad of ["node_modules", "node-gyp-bin", worldWritable, "gone"]) assert.ok(!dirs.some((d) => d.includes(bad)), `${bad} on the PATH: ${dirs}`);
  assert.ok(!dirs.includes("."));
  assert.equal(dirs.indexOf("/usr/bin"), dirs.length - 4, "the system dirs must come last");

  // nothing happened outside the temp dir
  assert.ok(!fs.existsSync(path.join(m.home, "Library")), "a dry run created ~/Library");
  assert.equal(fs.existsSync(realPlist) ? fs.statSync(realPlist).mtimeMs : null, before);
});

test("a dry run names what it would do, for every command, and changes nothing", () => {
  const m = machine("dry-all");
  const darwin = ["--platform", "darwin"];
  const a = run(m, "install", "--dry-run", "--path", m.bin, ...darwin);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /would run: \/bin\/launchctl bootstrap gui\/\d+ /);
  assert.match(a.stdout, /<key>KeepAlive<\/key>/);
  assert.match(run(m, "uninstall", "--dry-run", ...darwin).stdout, /would run: \/bin\/launchctl bootout gui\/\d+\/com\.headquarters\.dev/);
  assert.match(run(m, "status", "--dry-run", ...darwin).stdout, /would run: \/bin\/launchctl print/);
  assert.equal(run(m, "nonsense").status, 2);
  assert.ok(!fs.existsSync(path.join(m.home, "Library")));
});

// not launchd's doing, this one, but it relies on /usr/bin having no pnpm or node, which a Linux machine's may well have
test("install refuses without node or pnpm, and warns about a missing harness", { skip: launchdOnly }, () => {
  const m = machine("missing");
  fs.rmSync(path.join(m.brew, "bin", "signal-cli"));
  fs.rmSync(path.join(m.bin, "pnpm"));
  const noPnpm = run(m, "install", "--dry-run", "--path", m.bin);
  assert.equal(noPnpm.status, 1);
  assert.match(noPnpm.stderr, /can't find pnpm/);
  fs.writeFileSync(path.join(m.bin, "pnpm"), "#!/bin/sh\n", { mode: 0o755 });
  const r = run(m, "install", "--dry-run", "--path", m.bin);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /signal-cli isn't on the PATH/);
  assert.match(r.stdout, /# signal-cli: not found/);
});

test("install, status and uninstall drive launchctl in order, in a temp $HOME, with a stub", { skip: launchdOnly }, async () => {
  const m = machine("real-flow");
  assert.ok(m.home.startsWith(os.tmpdir()) && !m.home.startsWith(os.userInfo().homedir + path.sep));
  const calls = path.join(m.root, "launchctl-calls");
  const state = path.join(m.root, "loaded");
  const stub = path.join(m.bin, "launchctl-stub");
  // answers print with loaded or not, as the real one does
  fs.writeFileSync(stub, `#!/bin/sh
echo "$*" >> ${JSON.stringify(calls)}
case "$1" in
  print) [ -f ${JSON.stringify(state)} ] && { echo "	state = running"; echo "	pid = 42"; exit 0; }; exit 113;;
  bootstrap) touch ${JSON.stringify(state)};;
  bootout) rm -f ${JSON.stringify(state)};;
esac
exit 0
`, { mode: 0o755 });
  const port = String(await freePort());
  const logs = path.join(m.root, "logs");
  const common = ["--launchctl", stub, "--logs", logs];
  const plist = path.join(m.home, "Library/LaunchAgents/com.headquarters.dev.plist");
  const before = fs.existsSync(realPlist) ? fs.statSync(realPlist).mtimeMs : null;

  const i = run(m, "install", ...common, "--port", port, "--path", m.bin);
  assert.equal(i.status, 0, i.stderr);
  assert.match(i.stdout, /Documents/);
  assert.equal(parse(plist).Label, "com.headquarters.dev");
  assert.equal(fs.statSync(plist).mode & 0o777, 0o644);
  const uid = process.getuid!();
  assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n"), [`print gui/${uid}/com.headquarters.dev`, `enable gui/${uid}/com.headquarters.dev`, `bootstrap gui/${uid} ${plist}`]);

  assert.match(run(m, "status", ...common).stdout, /loaded, state running, pid 42/);

  fs.rmSync(calls);
  const u = run(m, "uninstall", ...common);
  assert.equal(u.status, 0, u.stderr);
  assert.ok(!fs.existsSync(plist));
  assert.deepEqual(fs.readFileSync(calls, "utf8").trim().split("\n"), [`print gui/${uid}/com.headquarters.dev`, `bootout gui/${uid}/com.headquarters.dev`]);
  assert.match(run(m, "status", ...common).stdout, /not loaded/);
  assert.equal(fs.existsSync(realPlist) ? fs.statSync(realPlist).mtimeMs : null, before);
});

test("install won't start beside something already holding HQ's port", { skip: launchdOnly }, async () => {
  const m = machine("port");
  const stub = path.join(m.bin, "launchctl-stub");
  fs.writeFileSync(stub, `#!/bin/sh\n[ "$1" = print ] && exit 113\nexit 0\n`, { mode: 0o755 });
  const port = await freePort();
  const holder = spawn(process.execPath, ["-e", `require("net").createServer().listen(${port}, "127.0.0.1", () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
  killers.push(() => holder.kill("SIGKILL"));
  await new Promise((r) => holder.stdout!.once("data", r));
  // async, so the holder above can answer lsof
  const r = await new Promise<{ code: number | null; err: string }>((resolve) => {
    const c = spawn(process.execPath, [script, "install", "--launchctl", stub, "--logs", path.join(m.root, "logs"), "--port", String(port), "--path", m.bin], { env: m.env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr!.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ code, err }));
  });
  holder.kill("SIGKILL");
  assert.equal(r.code, 1);
  assert.match(r.err, /already listening/);
  assert.ok(!fs.existsSync(path.join(m.home, "Library/LaunchAgents/com.headquarters.dev.plist")));
});

/** service-run.mjs around a stub command, as launchd would start it (minus caffeinate, which tests must not run). */
function serviceRun(name: string, stubBody: string, env: NodeJS.ProcessEnv = {}) {
  const root = path.join(dir, name);
  const logs = path.join(root, "logs");
  fs.mkdirSync(root, { recursive: true });
  const stub = path.join(root, "stub.cjs");
  fs.writeFileSync(stub, stubBody);
  const c = spawn(process.execPath, [wrapper, "--logs", logs, "--root", root, "--", process.execPath, stub], {
    env: { PATH: "/usr/bin:/bin", HOME: root, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  killers.push(() => c.kill("SIGKILL"));
  const exited = new Promise<number | null>((r) => c.on("close", (code) => r(code)));
  const log = () => {
    try {
      return fs.readFileSync(path.join(logs, "headquarters.log"), "utf8");
    } catch {
      return "";
    }
  };
  return { c, root, logs, log, exited };
}

test("the service's log gets stdout and stderr, without secrets from .env or in known shapes, and nothing goes to launchd's", async () => {
  const root = path.join(dir, "redact");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, ".env"), `HQ_TOKEN=${SECRET}\nLAYA_TOKEN=change-me\nHQ_PORT=4800\nSOME_API_KEY=abcdefgh12345678\n`);
  const s = serviceRun("redact", `
console.log("plain line from stdout, port 4800");
console.error("plain line from stderr");
console.log("value ${SECRET} in a line");
console.log("key abcdefgh12345678 here");
console.log("Authorization: Bearer abc123def456ghi");
console.log("open /login?token=zzzzyyyyxxxx now");
console.log("anthropic sk-ant-api03-abcdef123456");
console.log("link sgnl://linkdevice?uuid=abc&pub_key=def");
process.stdout.write("\\x1b[36mcolored\\x1b[0m\\n");
process.stdout.write("split ${SECRET.slice(0, 10)}");
setTimeout(() => process.stdout.write("${SECRET.slice(10)} done\\n"), 50);
setTimeout(() => process.exit(3), 150);
`);
  let spoken = "";
  s.c.stdout!.on("data", (d) => (spoken += d));
  s.c.stderr!.on("data", (d) => (spoken += d));
  assert.equal(await s.exited, 3, "the command's exit code should reach launchd");
  const log = s.log();
  assert.match(log, /plain line from stdout, port 4800/);
  assert.match(log, /plain line from stderr/);
  assert.match(log, /^\d{4}-\d\d-\d\dT.* \[service\] starting/m);
  assert.match(log, /colored\n/);
  assert.ok(!log.includes("\x1b["), "colour codes in the log");
  for (const leak of [SECRET, "abcdefgh12345678", "abc123def456ghi", "zzzzyyyyxxxx", "sk-ant-api03", "linkdevice"]) assert.ok(!log.includes(leak), `${leak} reached the log:\n${log}`);
  assert.match(log, /split \[redacted\] done/);
  assert.equal(spoken, "", "output belongs in the rotated log, not launchd's");
  assert.equal(fs.statSync(path.join(s.logs, "headquarters.log")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(s.logs).mode & 0o777, 0o700);
});

test("the log rotates by size and keeps a bounded number of files", async () => {
  const s = serviceRun(
    "rotate",
    `for (let i = 0; i < 400; i++) console.log("line " + i + " " + "x".repeat(100));`,
    { SERVICE_LOG_MAX_BYTES: "4000", SERVICE_LOG_KEEP: "2" },
  );
  assert.equal(await s.exited, 0);
  const files = fs.readdirSync(s.logs).sort();
  assert.deepEqual(files, ["headquarters.log", "headquarters.log.1", "headquarters.log.2"]);
  for (const f of files) assert.ok(fs.statSync(path.join(s.logs, f)).size <= 4000, `${f} is too big`);
  assert.match(s.log(), /finished \(0\)/);
  assert.match(fs.readFileSync(path.join(s.logs, "headquarters.log.2"), "utf8"), /line \d+ x/);
});

test("stopping the service stops the whole tree, and stdin stays open for Vite's sake", async () => {
  const s = serviceRun("stop", `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const grand = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => { console.log('grandchild got SIGTERM'); process.exit(0); }); setInterval(() => {}, 1000);"], { stdio: "inherit" });
fs.writeFileSync(${JSON.stringify(path.join(dir, "stop", "grand.pid"))}, String(grand.pid));
process.stdin.on("end", () => console.log("stdin ended"));
process.stdin.resume();
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
console.log("up");
setInterval(() => {}, 1000);
`);
  await waitFor("the stub to start", () => s.log().includes("up") && fs.existsSync(path.join(s.root, "grand.pid")), { logs: s.log });
  const grand = Number(fs.readFileSync(path.join(s.root, "grand.pid"), "utf8"));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!s.log().includes("stdin ended"), "the child saw stdin end, which is what stops Vite");
  s.c.kill("SIGTERM");
  await s.exited;
  assert.match(s.log(), /grandchild got SIGTERM/);
  await waitFor("the grandchild to be gone", () => !isAlive(grand), { timeout: 3000 });
});

test("a command that can't start is logged and exits, for launchd to retry", async () => {
  const root = path.join(dir, "nocmd");
  fs.mkdirSync(root);
  const logs = path.join(root, "logs");
  const c = spawnSync(process.execPath, [wrapper, "--logs", logs, "--root", root, "--", "/no/such/command"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: root } });
  assert.equal(c.status, 127);
  assert.match(fs.readFileSync(path.join(logs, "headquarters.log"), "utf8"), /can't start/);
});

test("the wrapper can't enter the repo: launchd's log says why", () => {
  const root = path.join(dir, "noenter");
  fs.mkdirSync(root);
  const c = spawnSync(process.execPath, [wrapper, "--logs", path.join(root, "logs"), "--root", path.join(root, "absent"), "--", "/bin/true"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: root } });
  assert.equal(c.status, 78);
  assert.match(c.stderr, /Privacy & Security/);
});

// ── systemd ──

const PROC_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const procLine = (port: number, state: string, inode: number) => `   0: 0100007F:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;

/** A fake Linux machine: machine() and a stub systemctl that knows whether the unit is loaded, an empty /proc and unit dir. */
function linuxMachine(name: string) {
  const m = machine(name);
  const calls = path.join(m.root, "systemctl-calls");
  const loaded = path.join(m.root, "loaded");
  const systemctl = path.join(m.root, "systemd-bin", "systemctl");
  const proc = path.join(m.root, "proc");
  const unitDir = path.join(m.root, "etc-systemd");
  const noSystem = path.join(m.root, "no-system-tools");
  for (const d of [path.dirname(systemctl), path.join(proc, "net"), unitDir, noSystem]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(proc, "net", "tcp"), PROC_HEADER);
  fs.writeFileSync(systemctl, `#!/bin/sh
echo "$*" >> ${JSON.stringify(calls)}
if [ -f ${JSON.stringify(loaded)} ]; then
  printf 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=42\nExecMainStatus=0\nUnitFileState=enabled\nNRestarts=2\n'
else
  printf 'LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\nExecMainStatus=0\nUnitFileState=\nNRestarts=0\n'
fi
`, { mode: 0o755 });
  const flags = ["--platform", "linux", "--systemctl", systemctl, "--proc", proc, "--unit-dir", unitDir, "--system-path", noSystem, "--uid", "1000", "--mnt", path.join(m.root, "mnt")];
  const go = (...args: string[]) => run(m, ...args, ...flags);
  const staged = path.join(m.home, ".config/headquarters/headquarters.service");
  return { ...m, calls, loaded, systemctl, proc, unitDir, noSystem, go, staged, installed: path.join(unitDir, "headquarters.service"), logs: path.join(m.home, ".local/state/headquarters") };
}

const section = (text: string, name: string) => text.split(`[${name}]`)[1]?.split(/^\[/m)[0] ?? "";
const directive = (text: string, key: string) => [...text.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map((x) => x[1]);
/** A unit's quoted words, as systemd reads them. */
const words = (line: string) => [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$"));

test("systemd: a dry run writes a unit with the right paths, PATH and restart behaviour, no secret, and touches nothing", () => {
  const m = linuxMachine("sd-dry");
  const open = path.join(m.root, "open");
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777);
  const output = path.join(m.root, "out", "unit");
  const logs = path.join(m.root, "logs");
  const given = [m.bin, path.join(repoRoot, "node_modules/.bin"), path.join(m.root, "x/node_modules/.bin"), ".", open, path.join(m.root, "gone")].join(":");
  const r = m.go("install", "--dry-run", "--output", output, "--logs", logs, "--path", given);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(SECRET));
  assert.match(r.stdout, /you would then run: sudo systemctl enable --now headquarters\.service/);

  const text = fs.readFileSync(output, "utf8");
  assert.ok(!text.includes(SECRET), "a secret reached the unit");
  const service = section(text, "Service");
  assert.deepEqual(directive(service, "User"), [os.userInfo().username]);
  assert.deepEqual(directive(service, "WorkingDirectory"), [repoRoot]);
  assert.deepEqual(words(directive(service, "ExecStart")[0]), [path.join(m.bin, "node"), wrapper, "--logs", logs, "--root", repoRoot]);
  assert.doesNotMatch(text, /caffeinate/);
  // launchd's KeepAlive, not on-failure: an exit 0 must come back too, and systemd must never give up
  assert.deepEqual(directive(service, "Restart"), ["always"]);
  assert.ok(Number(directive(service, "RestartSec")[0]) >= 10);
  assert.deepEqual(directive(section(text, "Unit"), "StartLimitIntervalSec"), ["0"]);
  // service-run.mjs gets the signal alone and more time than its own 15 s
  assert.deepEqual(directive(service, "KillMode"), ["mixed"]);
  assert.ok(Number(directive(service, "TimeoutStopSec")[0]) > 15);
  assert.deepEqual(directive(section(text, "Install"), "WantedBy"), ["multi-user.target"]);
  // only what's needed: tokens stay in .env
  const env = directive(service, "Environment").map((e) => words(e)[0]);
  assert.deepEqual(env.map((e) => e.split("=")[0]).sort(), ["LANG", "PATH"]);

  const dirs = env.find((e) => e.startsWith("PATH="))!.slice(5).split(":");
  assert.equal(dirs[0], m.bin);
  assert.ok(dirs.includes(path.join(m.home, ".local/bin")), `no ~/.local/bin in ${dirs}, though it doesn't exist yet`);
  for (const bad of ["node_modules", open, "gone"]) assert.ok(!dirs.some((d) => d.includes(bad)), `${bad} on the PATH: ${dirs}`);
  assert.ok(!dirs.includes("."));

  assert.ok(!fs.existsSync(m.calls), "a dry run called systemctl");
  assert.deepEqual(fs.readdirSync(m.unitDir), []);
  assert.deepEqual(fs.readdirSync(m.home), [], "a dry run wrote into $HOME");
});

test("systemd: the real default PATH keeps /usr/bin and friends, and ~/.local/bin ahead of them", () => {
  const m = machine("sd-defaults");
  const output = path.join(m.root, "unit");
  const r = run(m, "install", "--dry-run", "--platform", "linux", "--uid", "1000", "--output", output, "--path", m.bin);
  assert.equal(r.status, 0, r.stderr);
  const dirs = words(directive(fs.readFileSync(output, "utf8"), "Environment")[0])[0].slice(5).split(":");
  assert.deepEqual(dirs.slice(-4), ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
  assert.ok(dirs.indexOf(path.join(m.home, ".local/bin")) < dirs.indexOf("/usr/bin"));
});

test("systemd: a harness in ~/.local/bin is found, and tools on a Windows drive don't count", () => {
  const m = linuxMachine("sd-paths");
  const win = path.join(m.root, "mnt", "c", "Program Files", "nodejs");
  const notADrive = path.join(m.root, "mnt", "data");
  const local = path.join(m.home, ".local/bin");
  for (const d of [win, notADrive, local]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(win, "pnpm"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(notADrive, "pnpm"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(local, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  fs.rmSync(path.join(m.bin, "pnpm"));
  fs.rmSync(path.join(m.bin, "claude"));

  const refused = m.go("install", "--dry-run", "--path", `${m.bin}:${win}`);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /can't find pnpm/);

  const ok = m.go("install", "--dry-run", "--path", `${m.bin}:${win}:${notADrive}`);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.includes(`# claude: ${path.join(local, "claude")}`), ok.stdout);
  assert.ok(ok.stdout.includes(`# pnpm: ${path.join(notADrive, "pnpm")}`), "/mnt/data isn't a drive letter");
  assert.ok(!ok.stdout.includes(win), "a Windows dir reached the unit");
});

test("systemd: install refuses without node or pnpm, and warns about a missing harness", () => {
  const m = linuxMachine("sd-missing");
  fs.rmSync(path.join(m.bin, "pnpm"));
  const noPnpm = m.go("install", "--dry-run", "--path", m.bin);
  assert.equal(noPnpm.status, 1);
  assert.match(noPnpm.stderr, /can't find pnpm/);
  fs.rmSync(path.join(m.bin, "node"));
  assert.match(m.go("install", "--dry-run", "--path", m.bin).stderr, /can't find node and pnpm/);
  fs.writeFileSync(path.join(m.bin, "node"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(m.bin, "pnpm"), "#!/bin/sh\n", { mode: 0o755 });
  fs.rmSync(path.join(m.bin, "codex"));
  const r = m.go("install", "--dry-run", "--path", m.bin);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /codex isn't on the PATH/);
  assert.match(r.stdout, /# codex: not found/);
});

test("systemd: install, status and uninstall only ask systemctl questions and print the sudo commands", () => {
  const m = linuxMachine("sd-flow");
  assert.ok(m.home.startsWith(os.tmpdir()) && !m.home.startsWith(os.userInfo().homedir + path.sep));
  assert.match(m.go("status").stdout, /unit: .* \(absent\)[\s\S]*service: not loaded/);

  const i = m.go("install", "--path", m.bin, "--port", "4800");
  assert.equal(i.status, 0, i.stderr);
  assert.equal(fs.statSync(m.staged).mode & 0o777, 0o644);
  assert.ok(!fs.readFileSync(m.staged, "utf8").includes(SECRET));
  assert.equal(fs.statSync(m.logs).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(m.unitDir), [], "installing into the system takes the operator's sudo");
  assert.match(i.stdout, /Nothing is running from it yet/);
  assert.ok(i.stdout.includes(`sudo install -o root -g root -m 0644 ${m.staged} ${m.installed}`), i.stdout);
  assert.match(i.stdout, /sudo systemctl daemon-reload\n  sudo systemctl enable --now headquarters\.service/);

  // as the operator's sudo commands would
  fs.copyFileSync(m.staged, m.installed);
  fs.writeFileSync(m.loaded, "");
  const s = m.go("status");
  assert.match(s.stdout, /unit: .* \(present\)/);
  assert.match(s.stdout, /service: loaded, enabled at boot, state active \(running\), pid 42, last exit 0, restarts 2/);
  assert.ok(s.stdout.includes(m.logs));
  assert.match(s.stdout, /journalctl -u headquarters\.service/);
  assert.doesNotMatch(s.stdout, /isn't what's installed/);

  // installed already: HQ itself holds the port, so that's no reason to refuse, and it takes a restart to pick up
  fs.writeFileSync(path.join(m.proc, "net", "tcp"), PROC_HEADER + procLine(4800, "0A", 777));
  const again = m.go("install", "--path", `${m.bin}:${path.join(m.root, "brew/bin")}`, "--port", "4800");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already installed/);
  assert.match(again.stdout, /sudo systemctl restart headquarters\.service/);
  assert.doesNotMatch(again.stdout, /--now/);
  assert.match(m.go("status").stdout, /isn't what's installed/);

  const u = m.go("uninstall");
  assert.equal(u.status, 0, u.stderr);
  assert.ok(!fs.existsSync(m.staged));
  assert.ok(fs.existsSync(m.installed), "removing it from the system takes the operator's sudo");
  assert.ok(u.stdout.includes(`sudo systemctl disable --now headquarters.service\n  sudo rm -f ${m.installed}\n  sudo systemctl daemon-reload`), u.stdout);
  assert.match(u.stdout, /Logs stay/);

  fs.rmSync(m.installed);
  fs.rmSync(m.loaded);
  assert.match(m.go("uninstall").stdout, /^uninstalled\./);
  assert.match(m.go("status").stdout, /not loaded/);

  for (const c of fs.readFileSync(m.calls, "utf8").trim().split("\n")) assert.match(c, /^show headquarters\.service /, `systemctl was asked to change something: ${c}`);
});

test("systemd: a dry run names what it would do, for every command", () => {
  const m = linuxMachine("sd-dry-all");
  assert.match(m.go("uninstall", "--dry-run").stdout, /you would then run: sudo systemctl disable --now headquarters\.service/);
  assert.match(m.go("status", "--dry-run").stdout, /would run: .*systemctl show headquarters\.service/);
  assert.equal(m.go("nonsense").status, 2);
  assert.ok(!fs.existsSync(m.calls));
  assert.deepEqual(fs.readdirSync(m.home), []);
});

test("systemd: install won't start beside something holding HQ's port, on any address, and says who", () => {
  const m = linuxMachine("sd-port");
  fs.writeFileSync(path.join(m.proc, "net", "tcp6"), PROC_HEADER + procLine(4800, "0A", 999));
  fs.mkdirSync(path.join(m.proc, "1234", "fd"), { recursive: true });
  fs.symlinkSync("socket:[999]", path.join(m.proc, "1234", "fd", "7"));
  fs.mkdirSync(path.join(m.proc, "1235", "fd"), { recursive: true });
  fs.symlinkSync("socket:[1000]", path.join(m.proc, "1235", "fd", "7"));
  const r = m.go("install", "--path", m.bin, "--port", "4800");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already listening on port 4800 \(pid 1234\)/);
  assert.ok(!fs.existsSync(m.staged));

  // a connection on that port, or a listener on another, isn't one
  fs.writeFileSync(path.join(m.proc, "net", "tcp6"), PROC_HEADER + procLine(4800, "01", 999) + procLine(4801, "0A", 998));
  assert.equal(m.go("install", "--path", m.bin, "--port", "4800").status, 0);

  // it can't tell: it doesn't guess
  fs.rmSync(path.join(m.proc, "net"), { recursive: true });
  const blind = m.go("install", "--path", m.bin, "--port", "4800");
  assert.equal(blind.status, 1);
  assert.match(blind.stderr, /can't tell whether port 4800 is free/);
});

test("systemd: install sees a real listener in the real /proc", { skip: process.platform === "linux" ? false : "only Linux has a /proc/net/tcp to read" }, async () => {
  const m = linuxMachine("sd-port-real");
  const port = await freePort();
  const holder = spawn(process.execPath, ["-e", `require("net").createServer().listen(${port}, "127.0.0.1", () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
  killers.push(() => holder.kill("SIGKILL"));
  await new Promise((r) => holder.stdout!.once("data", r));
  // async, as the holder's pid is read while it lives; no --proc here, so this is the real one
  const r = await new Promise<{ code: number | null; err: string }>((resolve) => {
    const c = spawn(process.execPath, [script, "install", "--platform", "linux", "--systemctl", m.systemctl, "--unit-dir", m.unitDir, "--system-path", m.noSystem, "--uid", "1000", "--path", m.bin, "--port", String(port)], { env: m.env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr!.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ code, err }));
  });
  holder.kill("SIGKILL");
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(`pid ${holder.pid}`), r.err);
});

test("systemd: without systemd running, or without systemctl, install refuses and says how to turn it on", () => {
  const m = linuxMachine("sd-off");
  fs.writeFileSync(m.systemctl, `#!/bin/sh\necho "System has not been booted with systemd as init system (PID 1). Can't operate." >&2\nexit 1\n`, { mode: 0o755 });
  const off = m.go("install", "--path", m.bin);
  assert.equal(off.status, 1);
  assert.match(off.stderr, /has not been booted with systemd/);
  assert.match(off.stderr, /systemd=true/);
  assert.ok(!fs.existsSync(m.staged));
  assert.match(m.go("status").stdout, /can't ask systemd/);
  fs.rmSync(m.systemctl);
  const none = m.go("install", "--path", m.bin);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /can't reach systemd/);
});

test("systemd: install refuses to run as root, which is who the service would then run as", () => {
  const m = machine("sd-root");
  const r = run(m, "install", "--dry-run", "--platform", "linux", "--path", m.bin, "--uid", "0");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /without sudo/);
});

test("systemd: odd characters are escaped for systemd, and a line break can't add a directive", () => {
  const m = linuxMachine("sd-escape");
  const output = path.join(m.root, "unit");
  const logs = path.join(m.root, 'my 100% "logs" $HOME');
  const r = m.go("install", "--dry-run", "--output", output, "--logs", logs, "--path", m.bin);
  assert.equal(r.status, 0, r.stderr);
  const start = directive(fs.readFileSync(output, "utf8"), "ExecStart")[0];
  assert.ok(start.includes(String.raw`my 100%% \"logs\" $$HOME`), start);
  assert.ok(words(start).includes(logs));
  const bad = m.go("install", "--dry-run", "--logs", path.join(m.root, "x\nExecStartPre=/bin/evil"), "--path", m.bin);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /control character/);
});

test("systemd: a complaint from systemd-analyze is passed on, without stopping the install", () => {
  const m = linuxMachine("sd-verify");
  fs.writeFileSync(path.join(path.dirname(m.systemctl), "systemd-analyze"), `#!/bin/sh\necho "$1 $2" > ${JSON.stringify(path.join(m.root, "verified"))}\necho "headquarters.service: bad setting" >&2\nexit 1\n`, { mode: 0o755 });
  const r = m.go("install", "--path", m.bin, "--port", "4800");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /systemd-analyze verify says:\nheadquarters\.service: bad setting/);
  assert.equal(fs.readFileSync(path.join(m.root, "verified"), "utf8").trim(), `verify ${m.staged}`);
});

test("systemd: the unit's own command and environment run pnpm dev in the repo, log it, and hand back the exit code", () => {
  const m = linuxMachine("sd-run");
  fs.writeFileSync(path.join(m.bin, "pnpm"), `#!/bin/sh\necho "stub pnpm $* in $(pwd) as HOME=$HOME"\nexit 3\n`, { mode: 0o755 });
  const output = path.join(m.root, "unit");
  const logs = path.join(m.root, "unit logs");
  assert.equal(m.go("install", "--dry-run", "--output", output, "--logs", logs, "--path", m.bin).status, 0);
  const text = fs.readFileSync(output, "utf8");
  const [, ...args] = words(directive(text, "ExecStart")[0]); // the node in it is a stub; the rest is what would run
  const env = Object.fromEntries(directive(text, "Environment").map((e) => words(e)[0]).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  const c = spawnSync(process.execPath, args, { encoding: "utf8", env: { ...env, HOME: m.home } });
  assert.equal(c.status, 3, c.stderr);
  const log = fs.readFileSync(path.join(logs, "headquarters.log"), "utf8");
  assert.ok(log.includes(`stub pnpm dev in ${fs.realpathSync(repoRoot)} as HOME=${m.home}`), log);
});

test("any OS but macOS and Linux is refused clearly, Windows outside WSL by name", () => {
  const m = machine("other-os");
  for (const command of ["install", "uninstall", "status"]) {
    const win = run(m, command, "--platform", "win32");
    assert.equal(win.status, 1);
    assert.match(win.stderr, /doesn't run on Windows itself[\s\S]*inside WSL 2/);
    const bsd = run(m, command, "--platform", "freebsd", "--dry-run");
    assert.equal(bsd.status, 1);
    assert.match(bsd.stderr, /only on macOS \(launchd\) and Linux \(systemd\), not on freebsd/);
  }
});
