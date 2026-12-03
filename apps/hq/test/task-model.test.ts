// A task can name the model its Claude agent runs on (dispatch_task's `model`): the id reaches the CLI as --model, and
// anything that isn't a plain model name is dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelArgs } from "../../outpost/src/harness/claude.ts";

test("a plain model id becomes --model; none, or an odd one, adds nothing", () => {
  assert.deepEqual(modelArgs("claude-fable-5-2"), ["--model", "claude-fable-5-2"]);
  assert.deepEqual(modelArgs("opus[1m]"), ["--model", "opus[1m]"]);
  assert.deepEqual(modelArgs(undefined), []);
  assert.deepEqual(modelArgs(""), []);
  assert.deepEqual(modelArgs("--dangerously-skip-permissions"), []);
  assert.deepEqual(modelArgs("x y"), []);
  assert.deepEqual(modelArgs("a;rm -rf"), []);
  assert.deepEqual(modelArgs("claude-opus-5-5", "claude-fable-5-2"), ["--model", "claude-opus-5-5", "--advisor", "claude-fable-5-2"]);
  assert.deepEqual(modelArgs(undefined, "claude-fable-5-2"), ["--advisor", "claude-fable-5-2"]);
  assert.deepEqual(modelArgs("claude-opus-5-5", "--bad flag"), ["--model", "claude-opus-5-5"]);
});
