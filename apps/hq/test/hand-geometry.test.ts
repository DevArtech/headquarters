// Hand capture's pure parts (apps/web/src/hand-geometry.ts): landmark to screen with cover cropping and the front-camera mirror,
// the skeleton's lines, which hand is which, and the frame limiter. A real hand on a real camera isn't covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameLimiter, HAND_CONNECTIONS, HAND_LANDMARKS, handSide, videoToBox } from "../../web/src/hand-geometry.ts";

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

test("same aspect ratio: the picture maps straight across", () => {
  const p = videoToBox({ x: 0.25, y: 0.5 }, { width: 640, height: 480 }, { width: 1280, height: 960 }, false);
  near(p.x, 320);
  near(p.y, 480);
});

test("a wide video in a tall box is cropped at the sides", () => {
  // 1600x900 video in 900x900: scale 1, shown 1600 wide, 350 cropped each side
  const v = { width: 1600, height: 900 }, b = { width: 900, height: 900 };
  const c = videoToBox({ x: 0.5, y: 0.5 }, v, b, false);
  near(c.x, 450);
  near(c.y, 450);
  near(videoToBox({ x: 350 / 1600, y: 0 }, v, b, false).x, 0);
  assert.ok(videoToBox({ x: 0, y: 0 }, v, b, false).x < 0); // cropped away: off the box
});

test("a tall video in a wide box is cropped at the top and bottom", () => {
  const v = { width: 480, height: 640 }, b = { width: 960, height: 600 };
  // scale 2, shown 960x1280, 340 cropped top and bottom
  const p = videoToBox({ x: 1, y: 0.5 }, v, b, false);
  near(p.x, 960);
  near(p.y, 300);
  near(videoToBox({ x: 0, y: 340 / 1280 }, v, b, false).y, 0);
});

test("mirroring flips left to right in the box and leaves the height alone", () => {
  const v = { width: 640, height: 480 }, b = { width: 1000, height: 500 };
  const plain = videoToBox({ x: 0.1, y: 0.3 }, v, b, false);
  const mirror = videoToBox({ x: 0.1, y: 0.3 }, v, b, true);
  near(mirror.x, 1000 - plain.x);
  near(mirror.y, plain.y);
});

test("a video or box with no size gives a harmless point", () => {
  assert.deepEqual(videoToBox({ x: 0.5, y: 0.5 }, { width: 0, height: 0 }, { width: 10, height: 10 }, true), { x: 0, y: 0 });
});

test("the skeleton has the standard 21 landmarks and 21 lines, each valid and unique", () => {
  assert.equal(HAND_LANDMARKS, 21);
  assert.equal(HAND_CONNECTIONS.length, 21);
  const seen = new Set<string>();
  for (const [a, b] of HAND_CONNECTIONS) {
    assert.ok(a >= 0 && b >= 0 && a < 21 && b < 21 && a !== b);
    seen.add([Math.min(a, b), Math.max(a, b)].join("-"));
  }
  assert.equal(seen.size, 21);
  assert.equal(new Set(HAND_CONNECTIONS.flat()).size, 21); // every landmark is joined to something
});

test("hand sides: a front camera's labels are swapped, a back camera's stand", () => {
  assert.equal(handSide("Left", true), "right");
  assert.equal(handSide("Right", true), "left");
  assert.equal(handSide("Left", false), "left");
  assert.equal(handSide(undefined, true), "unknown");
});

test("the limiter keeps a 60 Hz source to about 24 frames a second", () => {
  const lim = new FrameLimiter(24);
  let n = 0;
  for (let i = 0; i < 60; i++) if (lim.take(i * (1000 / 60))) n++;
  assert.ok(n >= 18 && n <= 24, `${n}`);
  assert.equal(lim.take(5000), true);
  assert.equal(lim.take(5010), false);
  assert.equal(lim.take(5045), true);
});

test("the limiter recovers when the clock restarts or is reset", () => {
  const lim = new FrameLimiter(10);
  assert.equal(lim.take(10_000), true);
  assert.equal(lim.take(5), true);
  lim.reset();
  assert.equal(lim.take(6), true);
});
