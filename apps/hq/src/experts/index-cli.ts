/**
 * Build or update Expert search indexes, outside HQ (heavy: model loads and embedding):
 *
 *   XDG_RUNTIME_DIR=/run/user/1000 systemd-run --user --unit hqexp-experts-index nice -n 5 \
 *     pnpm --filter @hq/hq expert-index [--fetch-models] [--all | <expert id> ...]
 *
 * --fetch-models fetches the pinned models (apps/hq/experts-models.json) first. --all: every Expert.
 */
import { fetchModels } from "./models.js";
import { indexExpert } from "./search.js";
import { listExperts } from "./store.js";

const argv = process.argv.slice(2);
if (argv.includes("--fetch-models")) await fetchModels();
const ids = argv.filter((a) => !a.startsWith("--"));
const all = argv.includes("--all");
if (!ids.length && !all && !argv.includes("--fetch-models")) throw new Error("name the Experts to index, or pass --all");
for (const id of all ? listExperts().map((e) => e.id) : ids) {
  const s = await indexExpert(id, { log: (l) => console.log(`[${id}] ${l}`) });
  console.log(`[${id}] ${JSON.stringify(s)}`);
}
