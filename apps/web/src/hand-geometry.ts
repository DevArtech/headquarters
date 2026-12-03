// The pure parts of hand capture on the Coworking Canvas: where a landmark lands on the displayed video, the skeleton's lines, and
// the frame-rate limiter. No browser pieces here, so apps/hq/test/hand-geometry.test.ts runs it as plain TypeScript.

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }

/** The standard 21-landmark hand skeleton (MediaPipe's HAND_CONNECTIONS): thumb, four fingers, and the palm. */
export const HAND_CONNECTIONS: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4], // thumb
  [0, 5], [5, 6], [6, 7], [7, 8], // index
  [5, 9], [9, 10], [10, 11], [11, 12], // middle
  [9, 13], [13, 14], [14, 15], [15, 16], // ring
  [13, 17], [17, 18], [18, 19], [19, 20], // little
  [0, 17], // palm edge
];
export const HAND_LANDMARKS = 21;
export const MAX_HANDS = 2;

/**
 * A landmark (0..1 across the video's own picture) to a pixel in the box the video is shown in. The video is drawn with
 * object-fit: cover (scaled to fill the box, the overflow cropped evenly on both sides) or, with fit "contain", the whole picture scaled to fit inside it and, for a front camera, flipped left to
 * right about the box's centre (CSS scaleX(-1)). The result is in the box's own, unflipped pixels.
 */
export function videoToBox(p: Point, video: Size, box: Size, mirrored: boolean, fit: "cover" | "contain" = "cover"): Point {
  if (!video.width || !video.height || !box.width || !box.height) return { x: 0, y: 0 };
  const ratios = [box.width / video.width, box.height / video.height];
  const scale = fit === "contain" ? Math.min(...ratios) : Math.max(...ratios);
  const x = (box.width - video.width * scale) / 2 + p.x * video.width * scale;
  const y = (box.height - video.height * scale) / 2 + p.y * video.height * scale;
  return { x: mirrored ? box.width - x : x, y };
}

/**
 * Which hand a model label is, for the person in front of the camera. The model assumes a mirrored (selfie) picture; a front
 * camera's raw frames are not, so its labels come out swapped. A back camera shows the world as it is, so its labels stand.
 */
export function handSide(label: string | undefined, frontCamera: boolean): "left" | "right" | "unknown" {
  const l = label?.toLowerCase();
  if (l !== "left" && l !== "right") return "unknown";
  if (!frontCamera) return l;
  return l === "left" ? "right" : "left";
}

/** Lets at most `fps` frames through. Pass it the clock (ms) at each chance; it says whether to run this one. */
export class FrameLimiter {
  private last = -Infinity;
  private readonly gap: number;
  constructor(fps: number) {
    this.gap = 1000 / fps;
  }
  /** A 1 ms tolerance, so a 60 Hz camera's 16.7 ms ticks aren't pushed to every third frame by rounding. */
  take(nowMs: number): boolean {
    if (nowMs < this.last) this.last = -Infinity; // the clock restarted
    if (nowMs - this.last < this.gap - 1) return false;
    this.last = nowMs;
    return true;
  }
  reset() {
    this.last = -Infinity;
  }
}
