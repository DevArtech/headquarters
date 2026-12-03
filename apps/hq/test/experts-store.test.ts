import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  CatalogEntry,
  NoteMeta,
  SourceMeta,
  listExperts,
  listNotes,
  normAnchor,
  parseAnchors,
  parseFrontmatter,
  parseNote,
  readCatalog,
  readMap,
  readNote,
  readPassage,
  readSourceMeta,
  themeNotes,
  toFrontmatter,
  whenToUse,
} from "../src/experts/store.ts";
import { SOUL, makeExpert } from "./experts-fixture.ts";
import { tempDir } from "./helpers.ts";

// The Expert store (src/experts/store.ts): the on-disk format of docs/experts-plan.md section 1, read leniently.

const dir = tempDir();
after(() => fs.rmSync(dir, { recursive: true, force: true }));
before(() => {
  process.env.HQ_EXPERTS_DIR = dir;
  makeExpert(dir);
  fs.mkdirSync(path.join(dir, "not-an-expert")); // no soul.md
  fs.mkdirSync(path.join(dir, ".models"));
});

test("lists Experts with a soul, with their when-to-use lines", () => {
  const all = listExperts();
  assert.deepEqual(all.map((e) => e.id), ["robo"]);
  assert.equal(all[0].name, "Robo Expert");
  assert.deepEqual(all[0].whenToUse, ["Questions about robot arm kinematics and joint limits.", "Servo tuning and PID loops."]);
  assert.equal(all[0].notes, 2);
  assert.equal(all[0].sources, 3);
  assert.equal(all[0].hasIndex, false);
});

test("a soul without a when-to-use heading falls back to its first line", () => {
  assert.deepEqual(whenToUse("# X\n\nUse me for gearboxes.\n"), ["Use me for gearboxes."]);
  assert.equal(whenToUse(SOUL).length, 2);
});

test("note frontmatter: block lists of maps, inline lists, wiki links, pinned", () => {
  const n = readNote("robo", "joint-limits");
  assert.equal(n.meta.title, "Joint limits");
  assert.deepEqual(n.meta.tags, ["kinematics", "safety"]);
  assert.deepEqual(n.meta.links, ["pid-tuning"]);
  assert.deepEqual(n.meta.sources, [{ sid: "arm-manual", anchor: "p2", quote: "Joint 2 is limited to plus or minus 120 degrees." }]);
  assert.equal(n.meta.confidence, 0.9);
  assert.match(n.body, /trips the controller/);
  const p = readNote("robo", "pid-tuning");
  assert.deepEqual(p.meta.tags, ["servo"]);
  assert.deepEqual(p.meta.links, ["joint-limits"]);
  assert.equal(p.meta.pinned, true);
  assert.deepEqual(listNotes("robo"), ["joint-limits", "pid-tuning"]);
});

test("note schema: defaults, the learned marker, and JSON frontmatter", () => {
  const bare = NoteMeta.parse({ id: "x", title: "X" });
  assert.deepEqual([bare.tags, bare.links, bare.sources, bare.summary], [[], [], [], ""]);
  const learned = NoteMeta.parse({ id: "x", title: "X", learned: [{ task: "t_1", date: "2026-11-07", evidence: "src:a#p1" }] });
  assert.deepEqual((learned.learned as Array<{ evidence: string[] }>)[0].evidence, ["src:a#p1"]);
  assert.throws(() => NoteMeta.parse({ id: "x", title: "X", sources: [{ anchor: "p1" }] }), /sid/);
  const j = parseNote('---\n{"id":"j","title":"J","tags":["a"]}\n---\nbody', "j");
  assert.deepEqual(j.meta.tags, ["a"]);
  // no frontmatter: the title comes from the first heading, the id from the file
  assert.equal(parseNote("# Heading\ntext", "h").meta.title, "Heading");
});

test("frontmatter written by toFrontmatter reads back the same", () => {
  const data = {
    id: "n1",
    title: 'Quotes "and" colons: fine',
    tags: ["a", "b c"],
    sources: [{ sid: "s1", anchor: "p3", quote: "x: y, z" }],
    learned: [{ task: "t_9", date: "2026-11-07", evidence: ["task:ran", "web:https://x.y/z"] }],
    imported: { origin: "https://github.com/x/y", version: "1.2" },
    pinned: false,
    confidence: 0.5,
  };
  assert.deepEqual(parseFrontmatter(toFrontmatter(data) + "body").data, data);
});

test("catalog entries: aliases (sid, citedBy), topics as a string, defaults", () => {
  const cat = readCatalog("robo");
  assert.deepEqual(cat.map((c) => c.id), ["arm-manual", "servo-guide", "lonely"]);
  assert.deepEqual(cat[1].notes, ["pid-tuning"]);
  assert.deepEqual(cat[2].topics, ["gearbox", "backlash"]);
  assert.deepEqual(cat[2].notes, []);
  assert.equal(CatalogEntry.parse({ id: "x" }).summary, "");
  assert.equal(CatalogEntry.safeParse({ title: "no id" }).success, false);
});

test("meta.json: every field optional, unknown ones kept", () => {
  assert.equal(readSourceMeta("robo", "arm-manual").pages, 3);
  assert.deepEqual(readSourceMeta("robo", "lonely"), {});
  assert.equal(SourceMeta.parse({ extra: 1 }).extra, 1);
});

test("anchors: canonical tags, comments, page markers, timestamps and headings", () => {
  const a = parseAnchors(fs.readFileSync(path.join(dir, "robo/sources/servo-guide/text.md"), "utf8"));
  const ids = a.map((x) => x.id);
  for (const want of ["guide", "servo-guide", "t00:01:10", "pid-tuning", "p4"]) assert.ok(ids.includes(want), `${want} in ${ids}`);
  assert.deepEqual(parseAnchors("<!-- anchor: backlash -->\n[page 7]\n--- page 8 ---\n[[p.9]]\n[[intro]]").map((x) => x.id), ["backlash", "p7", "p8", "p9", "intro"]);
  // the Robotics ingest's page marks: a heading right after one is the same place
  const robo = parseAnchors("[[p.3]]\n\n# Copyright\ntext");
  assert.deepEqual(robo.map((x) => [x.id, x.kind, !!x.alias]), [["p3", "page", false], ["copyright", "heading", true]]);
  assert.equal(normAnchor("Page 12"), "p12");
  assert.equal(normAnchor("#P3"), "p3");
});

test("a passage by anchor, by page alias, or by heading text; a missing one lists the anchors", () => {
  const p = readPassage("robo", "arm-manual", "page 2");
  assert.equal(p.anchor, "p2");
  assert.match(p.text, /plus or minus 120 degrees/);
  assert.ok(!p.text.includes('<a id="p2">'), "anchor markup is left out");
  assert.equal(p.title, "Arm Manual");
  assert.match(readPassage("robo", "arm-manual", "Inverse kinematics").text, /damped least squares/);
  assert.throws(() => readPassage("robo", "arm-manual", "p99"), /no anchor p99 in arm-manual\. Its anchors: p1, arm-manual, p2/);
  assert.throws(() => readPassage("robo", "../robo", "p1"), /bad source id/);
});

test("the map and its theme tree", () => {
  const m = readMap("robo");
  assert.match(m.text, /Robo memory map/);
  assert.deepEqual(m.themes, ["servos"]);
  assert.match(readMap("robo", "servos").text, /pid-tuning/);
  assert.deepEqual(themeNotes("robo", "servos"), ["pid-tuning"]);
  assert.throws(() => readMap("robo", "nope"), /no theme nope/);
  assert.throws(() => readMap("../etc"), /not an Expert id/);
});
