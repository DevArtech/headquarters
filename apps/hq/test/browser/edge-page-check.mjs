// Loads a page in Windows Edge headless on a throwaway profile (so with no login) and reports uncaught errors.
// node test/browser/edge-page-check.mjs [url] [ms]
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";

const url = process.argv[2] ?? "http://localhost:5180/";
const ms = Number(process.argv[3] ?? 8000);
const profile = `hq-page-check-${crypto.randomBytes(6).toString("hex")}`;
const edge = spawn("/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions", "--enable-logging=stderr", "--v=0", `--virtual-time-budget=${ms}`, "--dump-dom", `--user-data-dir=C:\\Users\\operator\\AppData\\Local\\Temp\\${profile}`, url], { cwd: `/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp`, stdio: ["ignore", "pipe", "pipe"] });
let out = "", err = "";
edge.stdout.on("data", (d) => (out += d));
edge.stderr.on("data", (d) => (err += d));
const stop = setTimeout(() => edge.kill(), ms + 30_000);
await new Promise((r) => edge.on("close", r));
clearTimeout(stop);
const lines = err.split(/\r?\n/).filter((l) => /CONSOLE|Uncaught/.test(l));
const uncaught = lines.filter((l) => /Uncaught/.test(l));
console.log(`console lines: ${lines.length}`);
for (const l of lines.slice(0, 30)) console.log(" ", l.slice(0, 300));
console.log(`root has content: ${/<div id="root">\s*<\S/.test(out)}`);
console.log(`Uncaught errors: ${uncaught.length}`);
await new Promise((r) => setTimeout(r, 3000));
try {
  fs.rmSync(`/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp/${profile}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
} catch {
  console.log(`left a throwaway profile behind: ${profile}`);
}
process.exit(uncaught.length ? 1 : 0);
