// scripts/install-service.mjs and service-run.mjs: the plist they'd install and the logs they'd keep. launchctl is never
// reached: a dry run doesn't call it, and the one real install here gets a stub, with $HOME in a temp dir.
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

test("a dry run writes a valid plist with the right paths and PATH, and no secret", () => {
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
  const a = run(m, "install", "--dry-run", "--path", m.bin);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /would run: \/bin\/launchctl bootstrap gui\/\d+ /);
  assert.match(a.stdout, /<key>KeepAlive<\/key>/);
  assert.match(run(m, "uninstall", "--dry-run").stdout, /would run: \/bin\/launchctl bootout gui\/\d+\/com\.headquarters\.dev/);
  assert.match(run(m, "status", "--dry-run").stdout, /would run: \/bin\/launchctl print/);
  assert.equal(run(m, "nonsense").status, 2);
  assert.ok(!fs.existsSync(path.join(m.home, "Library")));
});

test("install refuses without node or pnpm, and warns about a missing harness", () => {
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

test("install, status and uninstall drive launchctl in order, in a temp $HOME, with a stub", async () => {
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

test("install won't start beside something already holding HQ's port", async () => {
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
