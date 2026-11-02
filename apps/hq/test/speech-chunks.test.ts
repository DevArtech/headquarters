import assert from "node:assert/strict";
import { test } from "node:test";
import { SPEECH_CHUNK_CHARS, speechChunks } from "../src/speech-chunks.js";

const words = (s: string) => s.split(/\s+/).filter(Boolean);

test("short text stays one chunk", () => {
  assert.deepEqual(speechChunks("  Hello there.  "), ["Hello there."]);
  assert.deepEqual(speechChunks("   "), []);
});

test("long text is split without losing or reordering a word", () => {
  const cases = [
    "One sentence here. ".repeat(80),
    "a clause without a stop, ".repeat(80),
    "word ".repeat(600),
    "first item; second item: third item\nfourth item - fifth item ".repeat(40),
  ];
  for (const text of cases) {
    const chunks = speechChunks(text);
    assert.ok(chunks.length > 1);
    for (const c of chunks) assert.ok(c.length <= SPEECH_CHUNK_CHARS, `${c.length} chars`);
    const dashless = (s: string) => words(s).filter((w) => !/^[-–—]$/.test(w));
    assert.deepEqual(dashless(chunks.join(" ")), dashless(text));
  }
});

test("a single enormous word is hard-split, not dropped", () => {
  const chunks = speechChunks("x".repeat(600));
  assert.equal(chunks.join(""), "x".repeat(600));
  assert.ok(chunks.every((c) => c.length <= SPEECH_CHUNK_CHARS));
});

test("it prefers a sentence break over a word break", () => {
  const a = "A".repeat(200) + ".";
  const b = "B".repeat(200) + ".";
  assert.deepEqual(speechChunks(`${a} ${b}`), [a, b]);
});
