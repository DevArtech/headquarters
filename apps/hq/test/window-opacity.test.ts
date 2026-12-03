// The see-through windows' fixed opacity (apps/web/src/window-opacity.ts). How the windows look over a real camera isn't covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WINDOW_OPACITY_DEFAULT, windowOpacityVar } from "../../web/src/window-opacity.ts";

test("window opacity: fixed at 25% frame opacity", () => {
  assert.equal(WINDOW_OPACITY_DEFAULT, 25);
  assert.equal(windowOpacityVar(), "0.25");
});

test("window opacity: the CSS variable is 0 to 1", () => {
  assert.equal(windowOpacityVar(0), "0.00");
  assert.equal(windowOpacityVar(100), "1.00");
  assert.equal(windowOpacityVar(250), "1.00");
});
