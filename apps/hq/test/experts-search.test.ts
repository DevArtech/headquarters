import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fakeModels } from "../src/experts/models.ts";
import { CHUNK_MAX, CHUNK_MIN, GREP_MAX, catalog, chunkSource, ftsQuery, grep, indexExpert, parseFilter, rrf, search, tokens } from "../src/experts/search.ts";
import { makeCorpus, makeExpert } from "./experts-fixture.ts";
import { tempDir } from "./helpers.ts";

// Searching an Expert's sources (src/experts/search.ts): grep, the catalog, and hybrid search in search.db.

const dir = tempDir();
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const m = fakeModels();
before(() => {
  process.env.HQ_EXPERTS_DIR = dir;
  makeExpert(dir);
});

test("grep: a phrase, case-insensitive, across line wrapping spaces, with its anchor and context", () => {
  const r = grep("robo", "PLUS OR   minus 120");
  assert.equal(r.total, 1);
  assert.equal(r.searched, 3);
  const [hit] = r.matches;
  assert.deepEqual([hit.sid, hit.anchor, hit.line, hit.title], ["arm-manual", "p2", 9, "Arm Manual"]);
  assert.ok(hit.lines.some((l) => l.startsWith("> ") && l.includes("120 degrees")));
  assert.equal(hit.lines.length, 3);
});

test("grep: regex, the anchor in effect at a match (timestamps, page comments), and no matches on anchor markup", () => {
  assert.equal(grep("robo", "\\bK[pd]\\b|integral", { regex: true }).total, 2);
  assert.equal(grep("robo", "integral term").matches[0].anchor, "p4");
  assert.equal(grep("robo", "proportional").matches[0].anchor, "t00:01:10");
  assert.equal(grep("robo", 'id="p2"').total, 0);
  assert.throws(() => grep("robo", "(", { regex: true }), /bad regular expression/);
  assert.equal(grep("robo", "(").total, 0, "a phrase is literal");
});

test("grep scopes: a note's linked sources, a theme, given sids", () => {
  assert.equal(grep("robo", "backlash").total, 1);
  assert.equal(grep("robo", "backlash", { scope: "note:joint-limits" }).total, 0);
  assert.equal(grep("robo", "joint", { scope: "note:joint-limits" }).searched, 1);
  assert.equal(grep("robo", "Kp", { scope: "theme:servos" }).total, 1);
  assert.equal(grep("robo", "backlash", { scope: "sid:lonely" }).total, 1);
  assert.throws(() => grep("robo", "x", { scope: "everything" }), /bad scope/);
});

test("grep caps: max matches, at most 200, and 20 per source, and says when it cut", () => {
  makeCorpus(dir, "big", 3, 60);
  const r = grep("big", "servo", { max: 5 });
  assert.equal(r.matches.length, 5);
  assert.equal(r.truncated, true);
  assert.ok(r.total > 5);
  const all = grep("big", "servo", { max: 10_000 });
  assert.ok(all.matches.length <= GREP_MAX);
  for (const sid of new Set(all.matches.map((x) => x.sid))) assert.ok(all.matches.filter((x) => x.sid === sid).length <= 20);
});

test("catalog: filters by type, topic, words, dates and cited, and lists uncited sources", () => {
  assert.equal(catalog("robo").total, 3);
  assert.deepEqual(catalog("robo", { type: "PDF" }).sources.map((s) => s.sid), ["arm-manual"]);
  assert.deepEqual(catalog("robo", { topic: "pid" }).sources.map((s) => s.sid), ["servo-guide"]);
  assert.deepEqual(catalog("robo", { cited: false }).sources.map((s) => s.sid), ["lonely"]);
  assert.deepEqual(catalog("robo", { after: "2022" }).sources.map((s) => s.sid), ["servo-guide", "lonely"]);
  assert.deepEqual(catalog("robo", parseFilter("q=gearbox backlash before=2025")).sources.map((s) => s.sid), ["lonely"]);
  assert.deepEqual(parseFilter("type=pdf cited=no q=two words"), { type: "pdf", cited: false, q: "two words" });
  assert.throws(() => parseFilter("colour=red"), /unknown catalog filter/);
  assert.equal(catalog("robo", {}, 1).sources.length, 1);
});

test("chunks: 400 to 800 tokens, split at headings and paragraphs, with a document, section header and anchors", () => {
  const text = fs.readFileSync(path.join(dir, "big/sources/doc-0/text.md"), "utf8");
  const chunks = chunkSource("Document 0", text);
  assert.ok(chunks.length > 3);
  for (const c of chunks.slice(0, -1)) {
    assert.ok(tokens(c.text) >= CHUNK_MIN, `chunk of ${tokens(c.text)} tokens is under the minimum`);
    assert.ok(tokens(c.text) <= CHUNK_MAX, `chunk of ${tokens(c.text)} tokens is over the maximum`);
  }
  assert.match(chunks[0].header, /^Document 0, Document 0 › Section 1$/);
  assert.equal(chunks[0].anchor, "p1", "the explicit anchor, not the heading right after it");
  assert.ok(chunks.every((c) => !c.text.includes("<a id=")));
  // a very long paragraph is cut at sentences, each piece within the maximum
  const long = Array.from({ length: 300 }, (_, i) => `Sentence number ${i} talks about torque.`).join(" ");
  const cut = chunkSource("Long", long);
  assert.ok(cut.length >= 2);
  assert.ok(cut.every((c) => tokens(c.text) <= CHUNK_MAX));
});

test("RRF fuses as specified: the sum of 1/(60 + rank) over both lists", () => {
  const fused = rrf([["a", "b", "c"], ["c", "a", "d"]]);
  const score = Object.fromEntries(fused.map((f) => [f.item, f.score]));
  assert.equal(score.a, 1 / 61 + 1 / 62);
  assert.equal(score.c, 1 / 63 + 1 / 61);
  assert.equal(score.b, 1 / 62);
  assert.equal(score.d, 1 / 63);
  assert.deepEqual(fused.map((f) => f.item), ["a", "c", "b", "d"]);
  assert.equal(ftsQuery("What is the joint limit?"), '"joint" OR "limit"');
});

test("index: builds search.db, then updates only what changed (by sha256), and drops what is gone", async () => {
  const first = await indexExpert("robo", { models: m });
  assert.equal(first.added, 5, "3 sources and 2 notes");
  assert.ok(first.chunks >= 5);
  const again = await indexExpert("robo", { models: m });
  assert.deepEqual([again.added, again.updated, again.removed, again.unchanged], [0, 0, 0, 5]);
  fs.appendFileSync(path.join(dir, "robo/sources/lonely/text.md"), "Backlash grows with wear.\n");
  const changed = await indexExpert("robo", { models: m });
  assert.deepEqual([changed.added, changed.updated, changed.unchanged], [0, 1, 4]);
  fs.rmSync(path.join(dir, "robo/sources/lonely"), { recursive: true });
  const gone = await indexExpert("robo", { models: m });
  assert.equal(gone.removed, 1);
  makeExpert(dir); // put it back for the next tests
  await indexExpert("robo", { models: m });
  // another embedding model: everything again
  const other = { ...fakeModels(), id: "fake-other" };
  const rebuilt = await indexExpert("robo", { models: other });
  assert.equal(rebuilt.rebuilt, true);
  assert.equal(rebuilt.added, 5);
  await indexExpert("robo", { models: m });
});

test("hybrid search: finds sources and notes, keeps anchors, and both lists feed the fusion", async () => {
  const r = await search("robo", "joint limit degrees", { models: m });
  assert.ok(r.hits.length > 0);
  const top = r.hits.find((h) => h.kind === "source" && h.ref === "arm-manual");
  assert.ok(top, "the arm manual is found");
  assert.ok(r.hits.some((h) => h.kind === "note" && h.ref === "joint-limits"), "the note is found");
  assert.ok(r.hits.some((h) => h.bm25Rank && h.vectorRank));
  assert.equal(typeof r.ms.total, "number");
  // a scope narrows it
  const scoped = await search("robo", "joint limit degrees", { models: m, scope: "sid:servo-guide" });
  assert.ok(scoped.hits.every((h) => h.kind === "source" && h.ref === "servo-guide"));
  await assert.rejects(search("nobody-here", "x", { models: m }), /not an Expert id|no search index/);
});

test("the rerank changes the order", async () => {
  const plain = await search("robo", "servo joint", { models: m, rerank: false, k: 50 });
  // a reranker that prefers the backlash source, whatever the fused order says
  const biased = fakeModels((_q, d) => (/backlash/i.test(d) ? 10 : /servo/i.test(d) ? 5 : 0));
  const reranked = await search("robo", "servo joint", { models: { ...biased, id: m.id }, k: 50 });
  assert.notDeepEqual(reranked.hits.map((h) => h.ref + h.anchor), plain.hits.map((h) => h.ref + h.anchor));
  assert.deepEqual(plain.hits.map((h) => h.rrf), [...plain.hits.map((h) => h.rrf)].sort((a, b) => b - a), "without the rerank, by fused score");
  const scores = reranked.hits.map((h) => h.rerank!);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a), "with it, by rerank score");
});

test("timing: index and query on a fake corpus", async (t) => {
  makeCorpus(dir, "timing", 40, 40); // 40 sources of 40 paragraphs of 90 words: about 190k words
  const s = await indexExpert("timing", { models: m });
  const again = await indexExpert("timing", { models: m });
  const times: number[] = [];
  for (const q of ["kalman filter odometry", "gripper torque", "joint limit", "lidar pose estimate", "friction damping inertia"]) {
    const r = await search("timing", q, { models: m });
    assert.ok(r.hits.length > 0);
    times.push(r.ms.total);
  }
  t.diagnostic(`index: ${s.added} docs, ${s.chunks} chunks in ${s.ms} ms; unchanged re-run ${again.ms} ms; query ms: ${times.join(", ")} (fake models: storage, FTS5, cosine and fusion only)`);
  assert.equal(again.unchanged, s.added);
  assert.ok(again.ms < s.ms, "an unchanged re-run is quicker");
  assert.ok(Math.max(...times) < 2_000, "queries stay well under 2 s");
});
