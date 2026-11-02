// update_outpost's file list. The bug this guards: a workspace package.json missing from the list makes
// `pnpm install --frozen-lockfile` fail on the outpost once that package's dependencies change.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { codeHash, codeManifest, isCodePath, writeCode } from "../../outpost/src/code.ts";
import { repoRoot, tempDir } from "./helpers.ts";

/** The workspace packages, read here independently of code.ts: every directory with a package.json that the yaml lists. */
function workspacePackageJsons() {
  const yaml = fs.readFileSync(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  const entries = [...yaml.matchAll(/^\s*-\s*["']?([^"'\s]+)["']?\s*$/gm)].map((m) => m[1]);
  assert.ok(entries.length > 0, "pnpm-workspace.yaml should list packages");
  const out: string[] = [];
  for (const entry of entries) {
    const dirs = entry.endsWith("/*") ? fs.readdirSync(path.join(repoRoot, entry.slice(0, -2))).map((d) => `${entry.slice(0, -2)}/${d}`) : [entry];
    for (const d of dirs) if (fs.existsSync(path.join(repoRoot, d, "package.json"))) out.push(`${d}/package.json`);
  }
  return out;
}

test("every workspace package.json is in the code manifest", async () => {
  const manifest = await codeManifest(repoRoot);
  const packages = workspacePackageJsons();
  assert.ok(packages.length >= 4, `found only ${packages.join(", ")}`);
  for (const p of packages) assert.ok(p in manifest, `${p} is missing from the manifest`);
});

test("the manifest holds what the install needs and the outpost's own code", async () => {
  const manifest = await codeManifest(repoRoot);
  for (const f of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "scripts/supervise.mjs", "tsconfig.base.json", "apps/outpost/src/index.ts", "packages/protocol/src/index.ts"]) {
    assert.ok(f in manifest, `${f} is missing`);
  }
});

test("the manifest holds nothing private or HQ-only", async () => {
  for (const f of Object.keys(await codeManifest(repoRoot))) {
    assert.doesNotMatch(f, /(^|\/)\.|node_modules|(^|\/)dist\/|^data\//, f);
    assert.ok(!f.startsWith("apps/hq/") || f === "apps/hq/package.json", `${f} is HQ's own code`);
    assert.ok(!f.startsWith("apps/web/") || f === "apps/web/package.json", `${f} is the UI's own code`);
  }
});

test("outposts on older code accept everything in today's manifest", async () => {
  // The check outposts ran before the list was derived: a remote outpost on that code refuses a whole update if any
  // file fails it. If this fails because a workspace package was really added, update every outpost first (so they
  // have the derived check), then add the new package.json to OLD_FILES.
  const OLD_FILES = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "scripts/supervise.mjs", "apps/hq/package.json", "apps/web/package.json"];
  const accepted = (rel: string) => {
    if (OLD_FILES.includes(rel) || /^tsconfig[\w.-]*\.json$/.test(rel)) return true;
    const dir = ["apps/outpost", "packages/protocol"].find((d) => rel.startsWith(d + "/"));
    return !!dir && !rel.slice(dir.length + 1).split("/").some((p) => p.startsWith(".") || p === "node_modules" || p === "dist") && !rel.endsWith(".bak");
  };
  assert.deepEqual(Object.keys(await codeManifest(repoRoot)).filter((f) => !accepted(f)), []);
});

test("a new workspace package's package.json joins the manifest by itself", async () => {
  const root = tempDir();
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel: string, body = "{}") => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  write("pnpm-workspace.yaml", 'packages:\n  - "apps/*"\n  - tools/*\n  - "extras/one"\n');
  for (const p of ["apps/new-app", "tools/thing", "extras/one"]) write(`${p}/package.json`);
  write("apps/no-manifest/readme.md", "not a package");
  write("tools/node_modules/package.json");
  write("apps/new-app/src/private.ts", "// not outpost code");

  const keys = Object.keys(await codeManifest(root)).sort();
  assert.deepEqual(keys, ["apps/new-app/package.json", "extras/one/package.json", "pnpm-workspace.yaml", "tools/thing/package.json"]);
});

test("isCodePath: what an outpost will and won't let a deploy write", async () => {
  for (const p of [...workspacePackageJsons(), ...Object.keys(await codeManifest(repoRoot))]) assert.ok(isCodePath(p), `${p} should be writable`);
  for (const p of [
    ".env", "apps/outpost/.env", "apps/hq/.env", "data/hq.json", "apps/hq/src/index.ts", "apps/web/src/main.tsx",
    "../package.json", "apps/../../package.json", "/etc/package.json", "apps//hq/package.json",
    "node_modules/hono/package.json", "apps/node_modules/package.json", ".git/x/package.json", "apps/.hidden/package.json",
    "apps/hq/nested/package.json", "dist/x/package.json", "apps/hq/package.json.bak",
  ]) {
    assert.ok(!isCodePath(p), `${p} should be refused`);
  }
});

test("a whole deploy round trip into a temp checkout: every file accepted, and the same hash", async () => {
  const root = tempDir();
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  // read once, so another agent editing the repo meanwhile can't make this flaky
  const files = Object.keys(await codeManifest(repoRoot)).map((p) => {
    const buf = fs.readFileSync(path.join(repoRoot, p));
    return { path: p, content: buf.toString("base64"), sha1: crypto.createHash("sha1").update(buf).digest("hex") };
  });
  const sent = Object.fromEntries(files.map((f) => [f.path, f.sha1]));

  const r = await writeCode({ deployId: "d_test", files }, root);
  assert.equal(r.written, files.length);
  const landed = await codeManifest(root);
  assert.deepEqual(landed, sent);
  assert.equal(codeHash(landed), codeHash(sent));
});
