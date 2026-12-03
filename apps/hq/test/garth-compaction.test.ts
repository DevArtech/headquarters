// A brain's harness compacting its context, as Claude Code 2.1.321 was seen to report it in stream-json: reported once at the
// start with the context size, and once at the end with the counts, so the channel can say why G.A.R.T.H. has gone quiet.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeCodeBrain, type Compaction } from "../src/garth-cc.ts";

function brain() {
  const seen: Compaction[] = [];
  const b = new ClaudeCodeBrain({
    cwd: "/tmp",
    systemPrompt: "",
    onSession() {},
    mcpBridge: "x",
    hqApi: "x",
    hqToken: "x",
    channelId: "c",
    unprompted: { delta() {}, message() {}, activity() {}, alive() {}, end() {}, compaction: (e) => void seen.push(e) },
  });
  const line = (o: object) => (b as unknown as { onLine(l: string): void }).onLine(JSON.stringify(o));
  return { seen, line };
}

const usage = { input_tokens: 2, cache_creation_input_tokens: 570, cache_read_input_tokens: 965670 };

test("one start with the context size, however often the status repeats, then one end with the counts", () => {
  const { seen, line } = brain();
  line({ type: "assistant", message: { content: [{ type: "text", text: "Checking." }], usage } });
  line({ type: "system", subtype: "status", status: "compacting" });
  line({ type: "system", subtype: "status", status: "compacting" }); // the 30 s heartbeat
  line({ type: "system", subtype: "status", status: null, compact_result: "success" });
  line({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 968059, post_tokens: 16982, duration_ms: 89872 } });
  assert.deepEqual(seen, [
    { phase: "start", tokens: 966242 },
    { phase: "end", before: 968059, after: 16982, ms: 89872 },
  ]);
});

test("a failed compaction ends with no boundary, and the next one is reported again", () => {
  const { seen, line } = brain();
  line({ type: "system", subtype: "status", status: "compacting" });
  line({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "Prompt is too long" });
  line({ type: "system", subtype: "status", status: "compacting" });
  assert.deepEqual(seen, [{ phase: "start", tokens: undefined }, { phase: "end", failed: true }, { phase: "start", tokens: undefined }]);
});

test("a run that ends mid-compaction ends it too", () => {
  const { seen, line } = brain();
  line({ type: "system", subtype: "status", status: "compacting" });
  line({ type: "result", subtype: "success" });
  assert.deepEqual(seen, [{ phase: "start", tokens: undefined }, { phase: "end" }]);
});

test("a sub-agent's usage is not G.A.R.T.H.'s context", () => {
  const { seen, line } = brain();
  line({ type: "assistant", parent_tool_use_id: "toolu_1", message: { content: [], usage } });
  line({ type: "system", subtype: "status", status: "compacting" });
  assert.deepEqual(seen, [{ phase: "start", tokens: undefined }]);
});
