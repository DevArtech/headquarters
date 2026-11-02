#!/usr/bin/env node
/**
 * Installs `pnpm dev` as a per-user LaunchAgent, so Headquarters comes back after a login and after pnpm itself dies.
 *
 *   node scripts/install-service.mjs install|uninstall|status [--dry-run]
 *
 * --dry-run changes nothing and never calls launchctl: it prints the plist and the commands it would run, and writes
 * the plist only to --output, if given. The plist holds paths and PATH, never a secret: HQ reads .env as it always does.
 *
 * For tests and the curious: --output <plist> (with --dry-run), --path <PATH> instead of looking PATH up, --logs <dir>,
 * --port <n> (the port to check is free), --launchctl <bin>.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";

const LABEL = "com.headquarters.dev";
const THROTTLE_S = 30; // launchd's wait before starting it again
const EXIT_TIMEOUT_S = 30; // how long launchd waits before SIGKILL; service-run.mjs stops the tree within 15 s
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const NEEDED = ["node", "pnpm"];
const WANTED = ["claude", "codex", "signal-cli"];

const argv = process.argv.slice(2);
const flag = (k) => argv.includes(`--${k}`);
const opt = (k) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : undefined);
const command = argv[0];
const dryRun = flag("dry-run");
const home = os.homedir();
const repo = path.resolve(import.meta.dirname, "..");
const plistPath = path.join(home, "Library/LaunchAgents", `${LABEL}.plist`);
const logDir = path.resolve(opt("logs") ?? path.join(home, "Library/Logs/Headquarters"));
const launchctl = opt("launchctl") ?? "/bin/launchctl";
const domain = `gui/${process.getuid()}`;
const service = `${domain}/${LABEL}`;

/** The PATH the operator's shell really has: `pnpm service:install` and agents run with something else. */
function loginShellPath() {
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const out = execFileSync(shell, ["-lic", 'printf "\\n__HQPATH__%s__HQPATH__\\n" "$PATH"'], { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
    return /__HQPATH__(.*)__HQPATH__/.exec(out)?.[1] ?? "";
  } catch {
    return "";
  }
}

const isDir = (d) => {
  try {
    return fs.statSync(d).isDirectory();
  } catch {
    return false;
  }
};

/** Not for a service that runs for months: what `pnpm run` adds, this repo's own dirs, and anything others can write to. */
function keepOnPath(d) {
  if (!path.isAbsolute(d) || !isDir(d)) return false;
  if (/(^|\/)(node_modules|node-gyp-bin)(\/|$)/.test(d) || d === repo || d.startsWith(repo + path.sep)) return false;
  return (fs.statSync(d).mode & 0o002) === 0;
}

/** Captured now, because launchd's own is /usr/bin:/bin:/usr/sbin:/sbin. Tools the operator's shell finds come first, in its order. */
function buildPath() {
  const given = opt("path");
  const found = given !== undefined ? given : [loginShellPath(), process.env.PATH ?? ""].join(":");
  const brew = process.env.HOMEBREW_PREFIX;
  const prefix = brew ? [path.join(brew, "bin"), path.join(brew, "sbin")] : [];
  // --path says exactly where to look, apart from a named Homebrew
  const usual = given !== undefined ? [] : [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    path.join(home, ".local/bin"),
    path.join(home, ".local/node/bin"),
    path.join(home, ".local/share/pnpm"),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin", // where the Codex CLI ships, if it isn't otherwise installed
  ];
  const dirs = [...found.split(":"), ...(given !== undefined ? [] : [path.dirname(process.execPath)]), ...prefix, ...usual];
  const kept = dirs.filter((d) => !SYSTEM_PATH.includes(d) && keepOnPath(d));
  return [...new Set([...kept, ...SYSTEM_PATH])];
}

function resolve(bin, dirs) {
  for (const d of dirs) {
    const f = path.join(d, bin);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {
      /* not here */
    }
  }
  return null;
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function plist({ node, dirs }) {
  const args = ["/usr/bin/caffeinate", "-s", node, path.join(repo, "scripts/service-run.mjs"), "--logs", logDir, "--root", repo];
  // only these two: nothing else from this shell's environment, which may well hold tokens, goes in the file
  const env = { PATH: dirs.join(":"), LANG: process.env.LANG || "en_US.UTF-8" };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key>\n    <string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>${THROTTLE_S}</integer>
  <key>ExitTimeOut</key>
  <integer>${EXIT_TIMEOUT_S}</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>SoftResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key>
    <integer>10240</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(path.join(logDir, "launchd.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(logDir, "launchd.log"))}</string>
</dict>
</plist>
`;
}

function hqPort() {
  if (opt("port")) return Number(opt("port"));
  try {
    return Number(parseEnv(fs.readFileSync(path.join(repo, ".env"), "utf8")).HQ_PORT) || 4800;
  } catch {
    return 4800;
  }
}

/** Who is listening on HQ's port (a `pnpm dev` left running in a terminal would fight the service for it). */
function listeners(port) {
  const r = spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
  return (r.stdout ?? "").trim().split("\n").filter(Boolean);
}

const lc = (...args) => spawnSync(launchctl, args, { encoding: "utf8" });
const loaded = () => lc("print", service).status === 0;

function install() {
  const dirs = buildPath();
  const found = Object.fromEntries([...NEEDED, ...WANTED].map((b) => [b, resolve(b, dirs)]));
  const missing = NEEDED.filter((b) => !found[b]);
  for (const b of WANTED) if (!found[b]) console.warn(`warning: ${b} isn't on the PATH being captured; it won't be available to the service`);
  if (missing.length) {
    console.error(`error: can't find ${missing.join(" and ")}. Run this from a shell that has them, or pass --path.`);
    return 1;
  }
  const text = plist({ node: found.node, dirs });
  if (dryRun) {
    console.log(`# dry run: nothing is installed, and launchctl isn't called\n# would write ${plistPath}`);
    for (const [b, f] of Object.entries(found)) console.log(`# ${b}: ${f ?? "not found"}`);
    console.log(`# would run: ${launchctl} bootstrap ${domain} ${plistPath}`);
    if (opt("output")) {
      fs.mkdirSync(path.dirname(path.resolve(opt("output"))), { recursive: true });
      fs.writeFileSync(path.resolve(opt("output")), text);
      console.log(`# wrote the plist to ${path.resolve(opt("output"))}`);
    } else console.log(text);
    return 0;
  }
  if (opt("output")) {
    console.error("error: --output is only for --dry-run");
    return 1;
  }
  const wasLoaded = loaded();
  const port = hqPort();
  const holders = wasLoaded ? [] : listeners(port);
  if (holders.length) {
    console.error(`error: something is already listening on port ${port} (pid ${holders.join(", ")}), most likely a \`pnpm dev\` in a terminal. Stop it first; the service would otherwise crash against it.`);
    return 1;
  }
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const tmp = `${plistPath}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  const lint = spawnSync("/usr/bin/plutil", ["-lint", tmp], { encoding: "utf8" });
  if (lint.status !== 0) {
    fs.rmSync(tmp, { force: true });
    console.error(`error: the generated plist isn't valid: ${lint.stdout}${lint.stderr}`);
    return 1;
  }
  if (wasLoaded) {
    console.log("already installed: replacing it, which restarts Headquarters and stops this machine's agents");
    lc("bootout", service);
  }
  fs.renameSync(tmp, plistPath);
  lc("enable", service);
  const r = lc("bootstrap", domain, plistPath);
  if (r.status !== 0) {
    console.error(`error: launchctl bootstrap failed: ${(r.stderr || r.stdout).trim()}\nThe plist is in place at ${plistPath}. This needs a logged-in desktop session (not plain SSH).`);
    return 1;
  }
  console.log(`installed ${plistPath}\nlogs: ${logDir}\nnode: ${found.node}\nIf macOS asks whether node (or caffeinate) may access your Documents folder, allow it: the repo is there.\nCheck it with: pnpm service:status`);
  return 0;
}

function uninstall() {
  if (dryRun) {
    console.log(`# dry run: nothing is removed, and launchctl isn't called\n# would run: ${launchctl} bootout ${service}\n# would remove: ${plistPath}\n# would keep the logs in ${logDir}`);
    return 0;
  }
  if (loaded()) {
    const r = lc("bootout", service);
    if (r.status !== 0) console.warn(`warning: launchctl bootout: ${(r.stderr || r.stdout).trim()}`);
  }
  fs.rmSync(plistPath, { force: true });
  console.log(`uninstalled. Logs stay in ${logDir}; Headquarters no longer comes back by itself.`);
  return 0;
}

function logSizes() {
  try {
    return fs.readdirSync(logDir).filter((f) => f.endsWith(".log") || /\.log\.\d+$/.test(f)).sort().map((f) => `  ${f}: ${Math.round(fs.statSync(path.join(logDir, f)).size / 1024)} KB`);
  } catch {
    return ["  (none yet)"];
  }
}

function status() {
  if (dryRun) {
    console.log(`# dry run: launchctl isn't called\n# would run: ${launchctl} print ${service}\n# plist: ${plistPath} (${fs.existsSync(plistPath) ? "present" : "absent"})\n# logs: ${logDir}`);
    return 0;
  }
  console.log(`plist: ${plistPath} (${fs.existsSync(plistPath) ? "present" : "absent"})`);
  const r = lc("print", service);
  if (r.status === 0) {
    const field = (k) => new RegExp(`^\\s*${k} = (.*)$`, "m").exec(r.stdout)?.[1];
    console.log(`service: loaded, state ${field("state") ?? "unknown"}, pid ${field("pid") ?? "none"}, last exit ${field("last exit code") ?? "none"}`);
  } else console.log("service: not loaded");
  console.log(`logs: ${logDir}\n${logSizes().join("\n")}\ncrash log: ${path.join(repo, "data", "crash-hq.log")}`);
  return 0;
}

const run = { install, uninstall, status }[command];
if (!run) {
  console.error("usage: install-service.mjs install|uninstall|status [--dry-run]");
  process.exit(2);
}
process.exit(run());
