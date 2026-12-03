// The Coworking Canvas's camera logic (apps/web/src/camera-controller.ts) with a fake getUserMedia: what it asks for, how each
// failure reads, that every track is stopped on off, on a restart, on a late answer and after the page has been hidden a while, and the
// auto-start rule (starts only on a coworking canvas on a visible, focused page; stops when hidden over ~10 s, coworking off or cleared).
// What a real camera does on a real device isn't covered here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CAMERA_HIDDEN_MS, CameraController, cameraProblem, cameraWanted, type MediaDevicesLike } from "../../web/src/camera-controller.ts";

class FakeTrack {
  stopped = false;
  constructor(private facing?: string) {}
  stop() { this.stopped = true; }
  getSettings() { return this.facing ? { facingMode: this.facing } : {}; }
  addEventListener() {}
}

function rig(opts: { fail?: { name: string }; facing?: string; gate?: Promise<void> } = {}) {
  const asked: MediaStreamConstraints[] = [];
  const tracks: FakeTrack[] = [];
  const mediaDevices = {
    async getUserMedia(c: MediaStreamConstraints) {
      asked.push(c);
      await opts.gate;
      if (opts.fail) throw opts.fail;
      const want = (c.video as { facingMode: { ideal: string } }).facingMode.ideal;
      const t = new FakeTrack(opts.facing === "none" ? undefined : opts.facing ?? want);
      tracks.push(t);
      return { getTracks: () => [t], getVideoTracks: () => [t] } as never;
    },
  } satisfies MediaDevicesLike;
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const camera = new CameraController({
    mediaDevices, isSecureContext: true,
    setTimer: (fn, ms) => (timers.push({ fn, ms, live: true }), timers.length - 1),
    clearTimer: (t) => void (timers[t as number].live = false),
  });
  return { camera, asked, tracks, timers };
}

test("starts video only, never the mic, and mirrors only a front camera", async () => {
  const { camera, asked } = rig();
  assert.equal(camera.state.status, "off");
  assert.equal(asked.length, 0, "nothing is asked for until start()");
  await camera.start();
  assert.deepEqual(asked, [{ video: { facingMode: { ideal: "user" } }, audio: false }]);
  assert.equal(camera.state.status, "on");
  assert.equal(camera.state.mirrored, true);
  assert.equal(asked.length, 1);
});

test("a laptop webcam that reports no facing is a front camera", async () => {
  const { camera } = rig({ facing: "none" });
  await camera.start();
  assert.equal(camera.state.mirrored, true);
});

test("a back camera the phone reports is not mirrored, even when the front was asked for", async () => {
  const { camera } = rig({ facing: "environment" });
  await camera.start("user");
  assert.equal(camera.state.facing, "environment");
  assert.equal(camera.state.mirrored, false);
});

test("stop() and a restart stop every track", async () => {
  const { camera, tracks } = rig();
  await camera.start();
  await camera.start();
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].stopped, true, "the first stream's track went when it was replaced");
  assert.equal(tracks[1].stopped, false);
  camera.stop();
  assert.ok(tracks.every((t) => t.stopped));
  assert.equal(camera.state.status, "off");
  assert.equal(camera.state.stream, undefined);
  camera.stop(); // again: nothing happens
});

test("turned off while the browser is still asking: the late stream is stopped and never shown", async () => {
  let open!: () => void;
  const { camera, tracks } = rig({ gate: new Promise<void>((r) => (open = r)) });
  const starting = camera.start();
  assert.equal(camera.state.status, "starting");
  camera.stop();
  open();
  await starting;
  assert.equal(camera.state.status, "off");
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].stopped, true);
});

test("each failure reads in its own words", async () => {
  const cases: Array<[string, string, RegExp]> = [
    ["NotAllowedError", "denied", /permission was refused/],
    ["NotFoundError", "no-camera", /No camera/],
    ["NotReadableError", "busy", /in use/],
    ["Whatever", "other", /couldn't be started/],
  ];
  for (const [name, problem, words] of cases) {
    const { camera, tracks } = rig({ fail: { name } });
    await camera.start();
    assert.equal(camera.state.status, "error");
    assert.equal(camera.state.problem, problem);
    assert.match(camera.state.message!, words);
    assert.equal(tracks.length, 0);
    assert.equal(cameraProblem({ name }), problem);
  }
});

test("without a secure context, or without the API, it says so and asks for nothing", async () => {
  const { asked } = rig();
  const insecure = new CameraController({ mediaDevices: undefined, isSecureContext: false });
  await insecure.start();
  assert.equal(insecure.state.problem, "insecure");
  assert.match(insecure.state.message!, /https or localhost/);
  const none = new CameraController({ mediaDevices: undefined, isSecureContext: true });
  await none.start();
  assert.equal(none.state.problem, "unsupported");
  assert.equal(asked.length, 0);
});

test("grabStill: one picture from the live stream, only while the camera is on, and it marks that a frame was taken", async () => {
  const mediaDevices = rig().camera["deps"].mediaDevices!;
  const seen: boolean[] = [];
  const camera = new CameraController({
    mediaDevices, isSecureContext: true, now: () => 1234,
    captureStill: async (_s, mirrored) => (seen.push(mirrored), new Blob(["jpeg"], { type: "image/jpeg" })),
  });
  await assert.rejects(camera.grabStill(), /camera is off/);
  await camera.start();
  assert.equal(camera.state.lastStillAt, undefined);
  const blob = await camera.grabStill();
  assert.equal(blob.type, "image/jpeg");
  assert.deepEqual(seen, [true], "told whether the picture is a front camera's");
  assert.equal(camera.state.lastStillAt, 1234, "the page can show it");
  camera.stop();
  await assert.rejects(camera.grabStill(), /camera is off/);
  const bare = new CameraController({ mediaDevices, isSecureContext: true });
  await bare.start();
  await assert.rejects(bare.grabStill(), /can't take a still/);
});

test("a page hidden for a while turns the camera off; coming back in time keeps it", async () => {
  const { camera, tracks, timers } = rig();
  await camera.start();
  camera.pageHidden();
  assert.equal(timers[0].ms, CAMERA_HIDDEN_MS);
  camera.pageShown();
  assert.equal(timers[0].live, false);
  assert.equal(camera.state.status, "on");
  camera.pageHidden();
  timers[1].fn();
  assert.equal(camera.state.status, "off");
  assert.ok(tracks.every((t) => t.stopped));
  camera.pageHidden(); // off already: no timer
  assert.equal(timers.length, 2);
});

const page = (over: Partial<{ coworking: boolean; visible: boolean; focused: boolean }> = {}) => ({ coworking: true, visible: true, focused: true, ...over });
const settle = () => new Promise<void>((r) => setImmediate(r));

test("the camera is wanted only on a coworking canvas, on a visible and focused page", () => {
  assert.equal(cameraWanted(page()), true);
  assert.equal(cameraWanted(page({ coworking: false })), false, "a normal canvas never runs it");
  assert.equal(cameraWanted(page({ visible: false })), false, "a background page");
  assert.equal(cameraWanted(page({ focused: false })), false, "a visible page that isn't the one in use");
  assert.equal(CAMERA_HIDDEN_MS, 10_000);
});

test("auto-start: a normal canvas, a hidden page and an unfocused page ask for nothing", async () => {
  const { camera, asked } = rig();
  camera.sync(page({ coworking: false }));
  camera.sync(page({ visible: false }));
  camera.sync(page({ focused: false }));
  await settle();
  assert.equal(asked.length, 0, "no camera, so no permission prompt either");
  assert.equal(camera.state.status, "off");
});

test("auto-start: a visible, focused coworking page starts it once, video only", async () => {
  const { camera, asked } = rig();
  camera.sync(page());
  camera.sync(page()); // a repeat (focus event after visibilitychange) doesn't ask again
  await settle();
  assert.equal(camera.state.status, "on");
  assert.deepEqual(asked, [{ video: { facingMode: { ideal: "user" } }, audio: false }]);
});

test("auto-start: hidden over 10 s stops it; back in time keeps it; coming back after that starts it again", async () => {
  const { camera, tracks, timers, asked } = rig();
  camera.sync(page());
  await settle();
  camera.sync(page({ visible: false }));
  assert.equal(timers[0].ms, 10_000);
  camera.sync(page()); // back in time
  assert.equal(timers[0].live, false);
  assert.equal(camera.state.status, "on");
  camera.sync(page({ focused: false })); // lost focus counts the same as hidden
  timers[1].fn();
  assert.equal(camera.state.status, "off");
  assert.ok(tracks.every((t) => t.stopped));
  camera.sync(page());
  await settle();
  assert.equal(camera.state.status, "on");
  assert.equal(asked.length, 2);
});

test("auto-start: the flag turning off stops it at once, and a late answer to a start is dropped", async () => {
  const { camera, tracks } = rig();
  camera.sync(page());
  await settle();
  camera.sync(page({ coworking: false }));
  assert.equal(camera.state.status, "off");
  assert.ok(tracks.every((t) => t.stopped));

  let open!: () => void;
  const slow = rig({ gate: new Promise<void>((r) => (open = r)) });
  slow.camera.sync(page());
  assert.equal(slow.camera.state.status, "starting");
  slow.camera.sync(page({ coworking: false }));
  open();
  await settle();
  assert.equal(slow.camera.state.status, "off");
  assert.ok(slow.tracks.every((t) => t.stopped));
});

test("auto-start: clearing the canvas (stop) ends it, and a refused camera isn't retried by itself", async () => {
  const { camera, tracks } = rig();
  camera.sync(page());
  await settle();
  camera.stop(); // what unmounting the canvas does
  assert.equal(camera.state.status, "off");
  assert.ok(tracks.every((t) => t.stopped));

  const denied = rig({ fail: { name: "NotAllowedError" } });
  denied.camera.sync(page());
  await settle();
  denied.camera.sync(page()); // another focus event: the error stays up for Retry, no new attempt
  await settle();
  assert.equal(denied.camera.state.status, "error");
  assert.equal(denied.asked.length, 1);
});
