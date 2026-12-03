// How the camera picture fills the Coworking Canvas: always "cover" (fills the screen and crops the edges; the operator's choice
// 2026-11-28). There is no control for it any more. The hand skeleton and the pinch cursor map through the same fixed choice.

export type CameraFit = "contain" | "cover";

export const CAMERA_FIT: CameraFit = "cover";

export function getCameraFit(): CameraFit {
  return CAMERA_FIT;
}
