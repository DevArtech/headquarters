// The camera behind the Coworking Canvas. It is this device's own camera (getUserMedia in the page), never HQ's or the PC's.
// This controller is the one place the stream and the "camera on" state live (camera.ts holds the page's single instance), so
// anything else that needs the camera reads it from there: state.stream, or grabStill() for one picture. Today the stream goes
// to a <video> on this page and nowhere else: nothing is recorded or streamed. The one thing that ever leaves the page is a single
// snapshot taken on a canvas_look request (canvas-look-page.ts, docs/canvas.md), which calls markStill() so the "Frame taken" note
// shows. No audio is ever asked for. Plain TypeScript with the browser's pieces passed in, so test/camera-controller.test.ts runs
// it with a fake getUserMedia.

export type Facing = "user" | "environment";
export type CameraStatus = "off" | "starting" | "on" | "error";
export type CameraProblem = "insecure" | "unsupported" | "denied" | "no-camera" | "busy" | "other";

export interface CameraState {
  status: CameraStatus;
  facing: Facing;
  /** True for a front camera, whose picture is mirrored like a mirror. Never for the back one. */
  mirrored: boolean;
  problem?: CameraProblem;
  message?: string;
  /** The live stream while status is "on". For a <video>'s srcObject only. */
  stream?: MediaStream;
  /** When the last still was taken with grabStill(), for the page's visible "frame taken" indicator. */
  lastStillAt?: number;
}

interface TrackLike { stop(): void; getSettings?(): { facingMode?: string } }
interface StreamLike { getTracks(): TrackLike[]; getVideoTracks(): TrackLike[] }
export interface MediaDevicesLike {
  getUserMedia(c: MediaStreamConstraints): Promise<StreamLike & MediaStream>;
}

export interface CameraDeps {
  /** navigator.mediaDevices, which a page without a secure context doesn't have. */
  mediaDevices?: MediaDevicesLike;
  isSecureContext?: boolean;
  /** Draws one picture from the live stream (camera.ts does it with a canvas). Without it grabStill() has nothing to do it with. */
  captureStill?: (stream: MediaStream, mirrored: boolean) => Promise<Blob>;
  now?: () => number;
  /** How long the page may stay hidden before the camera goes off. */
  hiddenMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export const CAMERA_HIDDEN_MS = 10_000;

/** The one rule for when this page's camera should run: a coworking canvas, on a page that is visible and has the focus. Nothing else starts it. */
export function cameraWanted(p: { coworking: boolean; visible: boolean; focused: boolean }): boolean {
  return p.coworking && p.visible && p.focused;
}

const WORDS: Record<CameraProblem, string> = {
  insecure: "The camera needs a secure page (https or localhost). Open Headquarters through its https address.",
  unsupported: "This browser can't open a camera.",
  denied: "Camera permission was refused. Allow it for this site in the browser's settings, then tap Retry.",
  "no-camera": "No camera was found on this device.",
  busy: "The camera is in use by another app, or couldn't be opened. Close whatever else has it and try again.",
  other: "The camera couldn't be started.",
};

/** What a getUserMedia failure means for the operator. */
export function cameraProblem(e: unknown): CameraProblem {
  const name = (e as { name?: string } | null)?.name;
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
    case "PermissionDeniedError":
      return "denied";
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return "no-camera";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "busy";
    default:
      return "other";
  }
}

export class CameraController {
  private s: CameraState = { status: "off", facing: "user", mirrored: true };
  private listeners = new Set<(s: CameraState) => void>();
  /** Bumped by every start and stop: an answer to an older request stops its own stream and changes nothing. */
  private token = 0;
  private current: StreamLike | null = null;
  private hiddenTimer: unknown = null;

  constructor(private deps: CameraDeps = {}) {}

  get state(): CameraState {
    return this.s;
  }

  subscribe(fn: (s: CameraState) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private set(next: Partial<CameraState>) {
    this.s = { ...this.s, ...next };
    for (const fn of this.listeners) fn(this.s);
  }

  private release() {
    this.token++;
    const old = this.current;
    this.current = null;
    for (const t of old?.getTracks() ?? []) t.stop();
  }

  /** Ask for the camera. This is what makes the browser ask for permission, the first time on a device. */
  async start(facing: Facing = this.s.facing): Promise<void> {
    this.clearHidden();
    const md = this.deps.mediaDevices;
    if (this.deps.isSecureContext === false) return this.fail("insecure");
    if (!md?.getUserMedia) return this.fail("unsupported");
    this.release();
    const mine = this.token;
    this.set({ status: "starting", facing, problem: undefined, message: undefined, stream: undefined });
    let stream: (StreamLike & MediaStream) | undefined;
    try {
      // video only: the mic is never asked for
      stream = await md.getUserMedia({ video: { facingMode: { ideal: facing } }, audio: false });
    } catch (e) {
      if (mine === this.token) this.fail(cameraProblem(e));
      return;
    }
    if (mine !== this.token) {
      for (const t of stream.getTracks()) t.stop(); // turned off while the browser was asking
      return;
    }
    this.current = stream;
    const reported = stream.getVideoTracks()[0]?.getSettings?.().facingMode;
    // a laptop's webcam says nothing, and is a selfie camera; the back camera asked for and not reported is not mirrored
    const actual: Facing = reported === "environment" ? "environment" : reported === "user" ? "user" : facing;
    // a track that ends by itself (unplugged, or the browser took it away) turns the camera off with a word
    (stream.getVideoTracks()[0] as unknown as Partial<EventTarget> | undefined)?.addEventListener?.("ended", () => {
      if (mine === this.token) this.fail("busy");
    });
    this.set({ status: "on", facing: actual, mirrored: actual === "user", stream, problem: undefined, message: undefined });
  }

  /**
   * One still picture from the live camera, as an image Blob, on request. This is the single door for any later feature that looks at
   * the feed: it only works while the camera is on, and it sets lastStillAt so the page can show that a frame was taken. It does not
   * send the picture anywhere; whoever calls it owns consent and what happens next. Nothing calls it today.
   */
  async grabStill(): Promise<Blob> {
    const { status, stream, mirrored } = this.s;
    if (status !== "on" || !stream) throw new Error("the camera is off");
    if (!this.deps.captureStill) throw new Error("this page can't take a still");
    const blob = await this.deps.captureStill(stream, mirrored);
    if (this.s.stream === stream) this.set({ lastStillAt: (this.deps.now ?? Date.now)() });
    return blob;
  }

  /**
   * Note that a still was taken from the live picture by other means: canvas_look composes its snapshot from the page's own <video>
   * (it needs the picture as the operator sees it, cropped and mirrored, under the windows), not through grabStill(). It sets lastStillAt
   * so the same "Frame taken" note shows, and does nothing while the camera is off.
   */
  markStill() {
    if (this.s.status === "on") this.set({ lastStillAt: (this.deps.now ?? Date.now)() });
  }

  /** Every track stopped. Safe to call whenever, and again. */
  stop() {
    this.clearHidden();
    this.release();
    if (this.s.status !== "off") this.set({ status: "off", stream: undefined, problem: undefined, message: undefined });
  }

  /**
   * Bring the camera in line with the rule (cameraWanted). Not coworking: off now. Coworking on a visible, focused page: the pending
   * hidden timer is dropped and, if the camera is off, it starts (a failed start stays showing until Retry). Coworking on a page that
   * is hidden or without focus: nothing starts, and a running camera goes off after the hidden time.
   */
  sync(p: { coworking: boolean; visible: boolean; focused: boolean }) {
    if (!p.coworking) return this.stop();
    if (cameraWanted(p)) {
      this.pageShown();
      if (this.s.status === "off") void this.start();
    } else this.pageHidden();
  }

  /** The page went to the background: after a while without it coming back, the camera goes off. */
  pageHidden() {
    if (this.s.status === "off" || this.hiddenTimer !== null) return;
    const set = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.hiddenTimer = set(() => {
      this.hiddenTimer = null;
      this.stop();
    }, this.deps.hiddenMs ?? CAMERA_HIDDEN_MS);
  }

  pageShown() {
    this.clearHidden();
  }

  private clearHidden() {
    if (this.hiddenTimer === null) return;
    (this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.hiddenTimer);
    this.hiddenTimer = null;
  }

  private fail(problem: CameraProblem) {
    this.release();
    this.set({ status: "error", problem, message: WORDS[problem], stream: undefined });
  }
}
