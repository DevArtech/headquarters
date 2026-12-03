// The ink of pen mode (pen.ts): a full-viewport canvas above the windows and below the hand skeleton, taking no pointer. The strokes are vectors in CANVAS
// space held by the page's PenMode, drawn through the canvas's current pan and zoom, so a pan, zoom or resize redraws them crisp. Nothing here leaves the page.
import { useEffect, useRef } from "react";
import { drawInk } from "../ink-draw";
import { inkMatrix, type PenMode } from "../pen";

export function InkLayer({ pen }: { pen: PenMode }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    let raf = 0;
    const paint = () => {
      raf = 0;
      const r = c.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
      if (c.width !== w || c.height !== h) ((c.width = w), (c.height = h));
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      // ink points are canvas coordinates: drawn through the canvas's current pan and zoom (and the device pixel ratio, so it stays crisp)
      const v = pen.viewport();
      ctx.setTransform(...inkMatrix(v, { x: r.left, y: r.top }, dpr));
      drawInk(ctx, pen.board.strokes, v.zoom);
    };
    const schedule = () => void (raf ||= requestAnimationFrame(paint));
    const off = pen.board.subscribe(schedule);
    const offView = pen.onView(schedule); // a pan or zoom: one redraw per animation frame, however many events
    const ro = new ResizeObserver(schedule);
    ro.observe(c);
    schedule();
    return () => {
      off();
      offView();
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [pen]);
  return <canvas ref={ref} className="canvas-ink" aria-hidden="true" data-testid="canvas-ink" />;
}
