#!/usr/bin/env node
// Stands in for `kubectl -n paperless exec -i deploy/paperless -- python3 manage.py shell -c <script>`: it checks that
// argv has that shape, then runs the script with plain python3 against the Django stubs beside this file, its stdin and stdout passed
// through. FAKE_KUBECTL_RAN, when set, is a file it touches, so a test can tell whether it ran at all.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
if (process.env.FAKE_KUBECTL_RAN) fs.writeFileSync(process.env.FAKE_KUBECTL_RAN, argv.slice(0, 5).join(" "));
const want = ["-n", "paperless", "exec", "-i", "deploy/paperless", "--", "python3", "manage.py", "shell", "-c"];
if (want.some((w, i) => argv[i] !== w) || argv.length !== 11) {
  console.error(`fake kubectl: unexpected arguments`);
  process.exit(2);
}
const stubs = path.join(import.meta.dirname, "stubs");
const script = `import sys\nsys.path.insert(0, ${JSON.stringify(stubs)})\n` + argv[10];
const r = spawnSync("python3", ["-I", "-B", "-c", script], { stdio: "inherit" });
process.exit(r.status ?? 1);
