// A test's hand on a throwaway session's console, one step at a time, then a look at the screen and at what shells are running.
//   node console-steps.mjs credtest <png> "click 777 776" "wait 3" "key alt+d" "type powershell" "key enter"
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const CTL = "D:\\HQ-VMs\\scripts\\Session-Control.ps1";
const [session, png, ...steps] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9-]{0,31}$/i.test(session) || /^(master$|hq-)/i.test(session)) throw new Error("that isn't a session");
const here = spawnSync("wslpath", ["-w", import.meta.dirname], { encoding: "utf8" }).stdout.trim();
const ps = (...args) => spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], { encoding: "utf8", cwd: "/mnt/c", timeout: 90_000 }).stdout ?? "";
const ctl = (...args) => ps("-File", CTL, "-VMName", session, ...args);
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
for (const step of steps) {
  const [op, ...rest] = step.split(" ");
  const arg = rest.join(" ");
  if (op === "wait") await sleep(Number(arg));
  else if (op === "key") ctl("-Op", "key", "-Keys", arg);
  else if (op === "type") ctl("-Op", "type", "-Text", arg);
  else if (op === "click") ctl("-Op", "click", "-X", rest[0], "-Y", rest[1]);
  else if (op === "right") ctl("-Op", "click", "-X", rest[0], "-Y", rest[1], "-Button", "right");
  else if (op === "double") ctl("-Op", "click", "-X", rest[0], "-Y", rest[1], "-Double");
  else throw new Error(`no step called ${op}`);
  await sleep(0.3);
}
await sleep(2.5);
const name = `credtest-step-${process.pid}.png`;
ctl("-Op", "screenshot", "-Path", `C:\\Users\\${process.env.WINDOWS_USER ?? "operator"}\\AppData\\Local\\Temp\\${name}`);
fs.copyFileSync(`/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp/${name}`, png);
fs.rmSync(`/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp/${name}`, { force: true });
console.log(ps("-File", `${here}\\guest-try.ps1`, "-Session", session, "-File", `${here}\\guest-shells.ps1`).trim());
