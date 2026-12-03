/**
 * A slow drift for everything around G.A.R.T.H., about its true place. One clock moves the nodes and their conduits
 * together, outside React and without touching the layout: a node gets the separate `translate` property, which
 * composes with the inline `transform` React Flow positions it by, and handles move with their node, so their measured
 * offsets stay true. A conduit's <g> gets the rotation, scale and shift that carry its two ends to where its nodes are
 * now, so its line stays straight, and its pulses and bands go with it.
 */
import { miniview } from "./miniview";

const FRAME_MS = 1000 / 24; // the drift is about a pixel a second, so more frames wouldn't show, and would repaint more
export const AMPLITUDE: Record<string, number> = { outpost: 5, agent: 5, task: 2.5, cloud: 2 }; // px; the hub stays put

/** Stable 0..1 values from a node's id, so it keeps its own path across re-renders and new snapshots. */
function seeds(id: string): number[] {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return [0, 1, 2, 3, 4, 5].map(() => {
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  });
}

const cache = new Map<string, number[]>();

/** Two sine waves on each axis, at unrelated periods: it never quite repeats, and averages out at its true place. */
export function driftAt(id: string, amplitude: number, seconds: number): { x: number; y: number } {
  let s = cache.get(id);
  if (!s) cache.set(id, (s = seeds(id)));
  const wave = (slow: number, slowPhase: number, fastPhase: number) =>
    0.72 * Math.sin((seconds * 2 * Math.PI) / slow + slowPhase * 2 * Math.PI) +
    0.28 * Math.sin((seconds * 2 * Math.PI) / (slow * 0.43) + fastPhase * 2 * Math.PI);
  return {
    x: amplitude * wave(14 + s[0] * 8, s[1], s[2]),
    y: amplitude * wave(17 + s[3] * 8, s[4], s[5]),
  };
}

/** Carries a line's ends from (sx, sy), (tx, ty) to those points plus the two offsets, as an SVG matrix. */
export function lineMatrix(sx: number, sy: number, tx: number, ty: number, from: { x: number; y: number }, to: { x: number; y: number }): string {
  const dx = tx - sx, dy = ty - sy;
  const d2 = dx * dx + dy * dy;
  if (!d2) return `translate(${from.x} ${from.y})`;
  const ex = dx + to.x - from.x, ey = dy + to.y - from.y;
  const a = (ex * dx + ey * dy) / d2, b = (ey * dx - ex * dy) / d2;
  const e = sx + from.x - (a * sx - b * sy), f = sy + from.y - (b * sx + a * sy);
  return `matrix(${a} ${b} ${-b} ${a} ${e} ${f})`;
}

const STILL = { x: 0, y: 0 };

/** Starts the drift under this root; returns a function that stops it and puts everything back. */
export function startDrift(root: HTMLElement): () => void {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let raf = 0;
  let last = -FRAME_MS;
  const clear = () => {
    root.querySelectorAll<HTMLElement>(".react-flow__node").forEach((n) => (n.style.translate = ""));
    root.querySelectorAll("g.conduit").forEach((g) => g.removeAttribute("transform"));
  };
  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    if (now - last < FRAME_MS) return;
    last = now;
    if (reduced.matches || miniview.on) return;
    const seconds = now / 1000;
    const at = new Map<string, { x: number; y: number }>();
    root.querySelectorAll<HTMLElement>(".react-flow__node").forEach((n) => {
      const id = n.dataset.id;
      const type = [...n.classList].find((c) => c.startsWith("react-flow__node-"))?.slice(17);
      const amplitude = type ? AMPLITUDE[type] : undefined;
      if (!id || !amplitude) return;
      const p = driftAt(id, amplitude, seconds);
      at.set(id, p);
      n.style.translate = `${p.x.toFixed(2)}px ${p.y.toFixed(2)}px`;
    });
    root.querySelectorAll<SVGGElement>("g.conduit").forEach((g) => {
      const { source, target, sx, sy, tx, ty } = g.dataset;
      if (!source || !target) return;
      g.setAttribute("transform", lineMatrix(+sx!, +sy!, +tx!, +ty!, at.get(source) ?? STILL, at.get(target) ?? STILL));
    });
  };
  const onMotion = () => reduced.matches && clear();
  reduced.addEventListener("change", onMotion);
  raf = requestAnimationFrame(frame);
  return () => {
    cancelAnimationFrame(raf);
    reduced.removeEventListener("change", onMotion);
    clear();
  };
}
