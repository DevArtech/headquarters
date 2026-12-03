// Draws ink strokes (pen.ts) as smooth red lines with a thin dark outline so they show over video. One function for both the page's ink
// layer and canvas_look's snapshot, so the picture G.A.R.T.H. gets has the ink exactly as the operator sees it.
import { PEN_COLOUR, penOutline, penWidth, type Stroke } from "./pen";

/** Drawing commands for one stroke: a dot for one point, otherwise a line through the points, smoothed with quadratic curves through the midpoints. */
export type StrokeOp = { op: "dot"; x: number; y: number } | { op: "M" | "L"; x: number; y: number } | { op: "Q"; cx: number; cy: number; x: number; y: number };

export function strokeOps(s: Stroke): StrokeOp[] {
  const p = s.pts;
  if (p.length === 0) return [];
  if (p.length === 1) return [{ op: "dot", x: p[0].x, y: p[0].y }];
  const ops: StrokeOp[] = [{ op: "M", x: p[0].x, y: p[0].y }];
  if (p.length === 2) return [...ops, { op: "L", x: p[1].x, y: p[1].y }];
  for (let i = 1; i < p.length - 1; i++) ops.push({ op: "Q", cx: p[i].x, cy: p[i].y, x: (p[i].x + p[i + 1].x) / 2, y: (p[i].y + p[i + 1].y) / 2 });
  ops.push({ op: "L", x: p[p.length - 1].x, y: p[p.length - 1].y });
  return ops;
}

/** The strokes in canvas coordinates: the caller sets the context's transform to the canvas's current pan and zoom (inkMatrix) and passes that zoom, for the width floor. */
export function drawInk(ctx: CanvasRenderingContext2D, strokes: readonly Stroke[], zoom = 1) {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const [colour, width] of [["rgba(40, 0, 0, 0.85)", penWidth(zoom) + penOutline(zoom)], [PEN_COLOUR, penWidth(zoom)]] as const) {
    ctx.strokeStyle = colour;
    ctx.fillStyle = colour;
    ctx.lineWidth = width;
    for (const s of strokes) {
      const ops = strokeOps(s);
      if (ops[0]?.op === "dot") {
        ctx.beginPath();
        ctx.arc(ops[0].x, ops[0].y, width / 2, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      ctx.beginPath();
      for (const o of ops) {
        if (o.op === "M") ctx.moveTo(o.x, o.y);
        else if (o.op === "L") ctx.lineTo(o.x, o.y);
        else if (o.op === "Q") ctx.quadraticCurveTo(o.cx, o.cy, o.x, o.y);
      }
      ctx.stroke();
    }
  }
}
