// scripts/supervise.mjs: a child that keeps dying soon after "ready" backs off, and a failing typecheck doesn't flood.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { repoRoot, sleep, tempDir, waitFor } from "./helpers.ts";

const dir = tempDir();
const children: ReturnType<typeof spawn>[] = [];
after(() => {
  for (const c of children) c.kill("SIGKILL");
  fs.rmSync(dir, { recursive: true, force: true });
});

function supervise(entry: string, extra: string[], env: NodeJS.ProcessEnv = {}) {
  const c = spawn(process.execPath, [path.join(repoRoot, "scripts/supervise.mjs"), "--name", "test", "--entry", entry, "--root", dir, ...extra], {
    cwd: path.join(repoRoot, "apps/hq"), // where --import tsx resolves
    env: { PATH: "/usr/bin:/bin", HOME: dir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(c);
  let out = "";
  c.stdout!.on("data", (d) => (out += d));
  c.stderr!.on("data", (d) => (out += d));
  return { c, logs: () => out };
}

test("a child that dies right after ready backs off instead of restarting at the same pace forever", async () => {
  const entry = path.join(dir, "dies-after-ready.mjs");
  fs.writeFileSync(entry, `process.send({ type: "ready" }); setTimeout(() => process.exit(1), 20);`);
  const s = supervise(entry, ["--watch", path.join(dir, "none")]);
  await waitFor("the delay to grow", () => s.logs().includes("restarting in 4000ms"), { timeout: 20_000, logs: s.logs });
  const delays = [...s.logs().matchAll(/restarting in (\d+)ms/g)].map((m) => Number(m[1]));
  assert.deepEqual(delays.slice(0, 3), [1000, 2000, 4000]);
  s.c.kill("SIGTERM");
});

test("repeated typecheck failures reach the child once, and checks wait for edits to pause", async () => {
  const watched = path.join(dir, "src");
  fs.mkdirSync(watched);
  const heard = path.join(dir, "heard.jsonl");
  const entry = path.join(dir, "listens.mjs");
  fs.writeFileSync(entry, `import fs from "node:fs";
process.on("message", (m) => m.type === "typecheck_failed" && fs.appendFileSync(${JSON.stringify(heard)}, JSON.stringify(m) + "\\n"));
process.send({ type: "ready" }); setInterval(() => {}, 60000);`);
  const s = supervise(entry, ["--watch", watched, "--typecheck", "exit 1"], { SUPERVISE_TYPECHECK_SETTLE_MS: "300" });
  await waitFor("the child to start", () => s.logs().includes("watching"));
  await sleep(500);
  const runs = () => [...s.logs().matchAll(/typecheck failed;/g)].length;
  for (let i = 1; i <= 3; i++) {
    fs.writeFileSync(path.join(watched, "f.ts"), String(i));
    await waitFor(`typecheck ${i}`, () => runs() >= i, { logs: s.logs });
  }
  await waitFor("the notice", () => fs.existsSync(heard));
  assert.equal(fs.readFileSync(heard, "utf8").trim().split("\n").length, 1);
  s.c.kill("SIGTERM");
});
