// Hand capture for the Coworking Canvas: finds the operator's hands in the live camera picture and draws their skeleton over it.
// Everything runs in this page (MediaPipe HandLandmarker, WebAssembly, GPU with a CPU fallback), from files HQ itself serves
// (public/mediapipe), never a CDN. It reads the <video> that shows the camera stream; it opens no camera of its own. Nothing is
// recorded, stored or sent anywhere: the landmarks live for one frame and are drawn, and handed
// to PinchControl in this page, which turns a pinch into a left click.
import { useEffect, useRef, useState } from "react";
import { getCameraFit } from "../camera-fit";
import { FrameLimiter, HAND_CONNECTIONS, MAX_HANDS, handSide, videoToBox, type Size } from "../hand-geometry";
import type { FrameHand } from "../pinch-control";

export type HandStatus = { kind: "off" } | { kind: "loading" } | { kind: "ready" } | { kind: "error"; message: string };

const FPS = 24;
const WASM = "/mediapipe/wasm";
const MODEL = "/mediapipe/models/hand_landmarker.task";

const css = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

interface Landmark { x: number; y: number }
interface Detector {
  detectForVideo(v: HTMLVideoElement, ts: number): { landmarks: Landmark[][]; handedness: Array<Array<{ categoryName?: string }>> };
  close(): void;
}

async function loadDetector(): Promise<Detector> {
  const { FilesetResolver, HandLandmarker } = await import("@mediapipe/tasks-vision");
  const files = await FilesetResolver.forVisionTasks(WASM);
  const make = (delegate: "GPU" | "CPU") =>
    HandLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: MODEL, delegate }, runningMode: "VIDEO", numHands: MAX_HANDS });
  try {
    return (await make("GPU")) as unknown as Detector;
  } catch {
    return (await make("CPU")) as unknown as Detector; // no WebGL, or the GPU said no
  }
}

/** One detection, for pinch control: the hands (none when none are seen), the video's picture size, and where the overlay is on screen. In this page only. */
export interface HandFrame { hands: FrameHand[]; video: Size; box: { left: number; top: number; width: number; height: number }; mirrored: boolean; now: number }

/** Sits over the camera <video> (same box) and draws the skeletons. Mounted only while the camera is on. A new `attempt` loads the detector again (the status chip's Retry). */
export function HandLayer({ video, mirrored, attempt, onStatus, onFrame }: { video: HTMLVideoElement | null; mirrored: boolean; attempt: number; onStatus: (s: HandStatus) => void; onFrame?: (f: HandFrame) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mirroredRef = useRef(mirrored);
  mirroredRef.current = mirrored;
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });

  // the overlay is the video's box, at the device's pixel density
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const fit = () => {
      const r = c.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      c.width = Math.max(1, Math.round(r.width * dpr));
      c.height = Math.max(1, Math.round(r.height * dpr));
      setSize({ width: r.width, height: r.height });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  const sizeRef = useRef(size);
  sizeRef.current = size;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const clear = () => {
      if (!canvas || !ctx) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
    if (!video || !canvas || !ctx) {
      clear();
      onStatus({ kind: "off" });
      return;
    }
    let dead = false;
    let detector: Detector | null = null;
    let handle = 0;
    let viaVideoFrame = false;
    let lastTime = -1;
    const limiter = new FrameLimiter(FPS);
    onStatus({ kind: "loading" });

    const draw = (hands: Array<{ points: Landmark[]; side: "left" | "right" | "unknown" }>) => {
      const dpr = window.devicePixelRatio || 1;
      const box = sizeRef.current;
      const vid: Size = { width: video.videoWidth, height: video.videoHeight };
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, box.width, box.height);
      const cyan = css("--cyan", "#4fd1ff"), violet = css("--violet", "#9b7bff");
      ctx.lineCap = "round";
      for (const h of hands) {
        const colour = h.side === "right" ? violet : cyan; // left cyan, right violet (unknown shares cyan)
        const pts = h.points.map((p) => videoToBox(p, vid, box, mirroredRef.current, getCameraFit()));
        ctx.strokeStyle = colour;
        ctx.fillStyle = colour;
        ctx.shadowColor = colour;
        ctx.shadowBlur = 6;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        for (const [a, b] of HAND_CONNECTIONS) {
          ctx.moveTo(pts[a].x, pts[a].y);
          ctx.lineTo(pts[b].x, pts[b].y);
        }
        ctx.stroke();
        for (const p of pts) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.shadowBlur = 0;
    };

    const tick = () => {
      if (dead) return;
      schedule();
      if (!detector || document.hidden || video.readyState < 2 || !video.videoWidth) return;
      if (video.currentTime === lastTime) return; // no new picture yet
      if (!limiter.take(performance.now())) return;
      lastTime = video.currentTime;
      try {
        const r = detector.detectForVideo(video, performance.now());
        const found = r.landmarks.slice(0, MAX_HANDS).map((points, i) => ({ points, side: handSide(r.handedness[i]?.[0]?.categoryName, mirroredRef.current) }));
        draw(found);
        // pinch control reads the same landmarks, in this page, for this one frame; nothing is kept or sent
        onFrameRef.current?.({ hands: found, video: { width: video.videoWidth, height: video.videoHeight }, box: canvas.getBoundingClientRect(), mirrored: mirroredRef.current, now: performance.now() });
      } catch (e) {
        dead = true;
        clear();
        onStatus({ kind: "error", message: `Hand tracking stopped: ${(e as Error)?.message ?? "an error"}` });
      }
    };
    const schedule = () => {
      if (dead) return;
      if ("requestVideoFrameCallback" in video) {
        viaVideoFrame = true;
        handle = (video as HTMLVideoElement).requestVideoFrameCallback(tick);
      } else handle = requestAnimationFrame(tick);
    };

    loadDetector().then(
      (d) => {
        if (dead) return d.close();
        detector = d;
        onStatus({ kind: "ready" });
        schedule();
      },
      (e) => {
        if (dead) return;
        const offline = typeof navigator !== "undefined" && navigator.onLine === false;
        onStatus({ kind: "error", message: `Hand tracking couldn't load${offline ? " (offline)" : ""}: ${(e as Error)?.message ?? "unknown error"}. The camera still works.` });
      },
    );

    return () => {
      dead = true;
      if (viaVideoFrame) (video as HTMLVideoElement).cancelVideoFrameCallback?.(handle);
      else cancelAnimationFrame(handle);
      try {
        detector?.close(); // release the model and its WebGL/wasm memory
      } catch {
        /* already gone */
      }
      detector = null;
      clear();
    };
  }, [attempt, video, onStatus]);

  return <canvas ref={canvasRef} className="canvas-hands" aria-hidden="true" />;
}
