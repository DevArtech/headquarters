// This page's one camera: the single place the stream and the "camera on" state live. The Coworking Canvas shows it behind the
// windows (components/Canvas.tsx); anything later that needs the camera reads it here (camera.state.stream, camera.grabStill()).
// Nothing here records or streams a frame; a single snapshot is taken only on a canvas_look request (canvas-look-page.ts).
import { useEffect, useState } from "react";
import { CameraController, type CameraState } from "./camera-controller";

/** Draws the current frame of a stream onto a canvas and returns it as a JPEG. The picture is the same way round as the screen shows it. */
async function captureStill(stream: MediaStream, mirrored: boolean): Promise<Blob> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  try {
    await video.play();
    const w = video.videoWidth, h = video.videoHeight;
    if (!w || !h) throw new Error("the camera has no picture yet");
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d")!;
    if (mirrored) ctx.setTransform(-1, 0, 0, 1, w, 0);
    ctx.drawImage(video, 0, 0, w, h);
    return await new Promise<Blob>((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("couldn't encode the picture"))), "image/jpeg", 0.85));
  } finally {
    video.srcObject = null;
  }
}

export const camera = new CameraController({
  mediaDevices: typeof navigator === "undefined" ? undefined : navigator.mediaDevices,
  isSecureContext: typeof window === "undefined" ? undefined : window.isSecureContext,
  captureStill,
});

/** The camera's state, live. */
export function useCameraState(): CameraState {
  const [state, setState] = useState<CameraState>(camera.state);
  useEffect(() => {
    setState(camera.state);
    return camera.subscribe(setState);
  }, []);
  return state;
}
